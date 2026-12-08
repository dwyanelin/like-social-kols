import 'dotenv/config';
import autoLikeFacebook from './scripts/facebook';
import autoLikeYouTube from './scripts/youtube';
import { autoLikeYouTubeViaApi, hasYouTubeApiCredentials } from './scripts/youtubeApi';
import autoLikeInstagram from './scripts/instagram';
import autoLikeThreads from './scripts/threads';
import { ensureBrowserProfile, parseUrls, PROFILE_DIR, YT_PROFILE_DIR } from './scripts/utils';
import { syncYouTubeSecretsToGitHub } from './scripts/syncSecrets';
import { consumeOneTimeRerunSkips } from './scripts/checkRunHealth';
import { resolveTodayMetaResumePlan } from './scripts/resumeProgress';

export interface MainOptions {
  /** 是否依今日進度（daily-progress.json + 今日 launchd 日誌）從各平台最後造訪的目標續跑 */
  resume?: boolean;
  /** 僅預覽續跑計畫，不開啟瀏覽器 */
  dryRun?: boolean;
  /** 自訂日誌與進度檔目錄（預設 'logs'） */
  logDir?: string;
}

export async function main(options: MainOptions = {}): Promise<void> {
  const resumeMode = options.resume ?? process.argv.includes('--resume');
  const dryRun = options.dryRun ?? process.argv.includes('--dry-run');

  console.log(
    `\n🚀 [${new Date().toLocaleString()}] 開始執行自動按讚${resumeMode ? '（今日進度續跑模式）' : ''}...`
  );

  // 本機執行時，若 .env 的 YT_TARGET_URLS 有異動，自動同步至 GitHub Actions Secrets
  syncYouTubeSecretsToGitHub();

  const oneTimeSkips = resumeMode ? new Set() : consumeOneTimeRerunSkips();
  if (oneTimeSkips.size > 0) {
    console.log(
      `🩹 [自癒補跑模式] 自動跳過今日已達標完成的平台: ${Array.from(oneTimeSkips).join(', ')}`
    );
  }

  const skipYouTube = process.env.SKIP_YOUTUBE === 'true';
  const skipMeta = process.env.SKIP_META === 'true';
  const skipFacebook =
    skipMeta || process.env.SKIP_FACEBOOK === 'true' || oneTimeSkips.has('facebook');
  const skipInstagram =
    skipMeta || process.env.SKIP_INSTAGRAM === 'true' || oneTimeSkips.has('instagram');
  const skipThreads =
    skipMeta || process.env.SKIP_THREADS === 'true' || oneTimeSkips.has('threads');

  const fbUrls = skipFacebook ? [] : parseUrls('FB_TARGET_URLS');
  const ytUrls = skipYouTube ? [] : parseUrls('YT_TARGET_URLS');
  const igUrls = skipInstagram ? [] : parseUrls('IG_TARGET_URLS');
  const threadsUrls = skipThreads ? [] : parseUrls('THREADS_TARGET_URLS');

  let fbStartIndex = 1;
  let igStartIndex = 1;
  let threadsStartIndex = 1;
  let runFb = fbUrls.length > 0;
  let runIg = igUrls.length > 0;
  let runThreads = threadsUrls.length > 0;

  if (resumeMode) {
    const plan = resolveTodayMetaResumePlan({
      targets: {
        facebook: fbUrls.length,
        instagram: igUrls.length,
        threads: threadsUrls.length,
      },
      logDir: options.logDir,
    });

    console.log(
      plan.hasAnyProgressToday
        ? `⏩ [續跑模式] 已讀取今日 (${plan.date}) 進度：`
        : `ℹ️ [續跑模式] 今日 (${plan.date}) 尚無執行進度紀錄，將從各平台第 1 個目標開始：`
    );
    console.log(`   - Facebook: ${plan.platforms.facebook.reason}`);
    console.log(`   - Instagram: ${plan.platforms.instagram.reason}`);
    console.log(`   - Threads: ${plan.platforms.threads.reason}`);

    runFb = !plan.platforms.facebook.skip;
    runIg = !plan.platforms.instagram.skip;
    runThreads = !plan.platforms.threads.skip;
    fbStartIndex = plan.platforms.facebook.startIndex;
    igStartIndex = plan.platforms.instagram.startIndex;
    threadsStartIndex = plan.platforms.threads.startIndex;

    if (dryRun) {
      console.log('\n🧪 [Dry-Run] 僅預覽續跑計畫，不開啟瀏覽器。');
      return;
    }
  }

  const needsMetaBrowser = runFb || runIg || runThreads;
  const needsYtBrowser = ytUrls.length > 0 && !hasYouTubeApiCredentials();

  console.log(
    `📋 目標總覽: FB ${fbUrls.length} 個 | ` +
    `YT ${ytUrls.length} 個 | ` +
    `IG ${igUrls.length} 個 | ` +
    `Threads ${threadsUrls.length} 個`
  );

  if (needsMetaBrowser) {
    if (!ensureBrowserProfile(PROFILE_DIR)) {
      process.exitCode = 1;
      return;
    }
    console.log(`🧩 Meta 使用持久化 Chrome Profile (${PROFILE_DIR}/)，單視窗依序執行瀏覽器任務。`);
  }

  if (needsYtBrowser) {
    if (!ensureBrowserProfile(YT_PROFILE_DIR)) {
      process.exitCode = 1;
      return;
    }
    console.log(`🧩 YouTube 瀏覽器模式使用獨立 Chrome Profile (${YT_PROFILE_DIR}/)。`);
  }

  // 嚴格單視窗依序執行：Facebook → Instagram → Threads（→ YouTube），
  // 確保永遠同一時間只開啟 1 個瀏覽器視窗、不共用鎖定衝突，也避免併發請求觸發 Meta 風控。
  if (runFb) {
    await autoLikeFacebook({
      urls: fbUrls,
      maxScrolls: 30,
      maxClicks: 120,
      maxSessionClicks: 500,
      ...(fbStartIndex > 1 ? { startIndex: fbStartIndex } : {}),
    });
  }

  if (runIg) {
    await autoLikeInstagram({
      urls: igUrls,
      maxScrolls: 30,
      maxClicks: 120,
      maxSessionClicks: 500,
      ...(igStartIndex > 1 ? { startIndex: igStartIndex } : {}),
    });
  }

  if (runThreads) {
    await autoLikeThreads({
      urls: threadsUrls,
      maxScrolls: 30,
      maxClicks: 120,
      maxSessionClicks: 500,
      ...(threadsStartIndex > 1 ? { startIndex: threadsStartIndex } : {}),
    });
  }

  if (ytUrls.length > 0) {
    // 優先走官方 API（refresh token 不過期、不受前端改版影響）；沒設定憑證才退回瀏覽器模擬
    if (hasYouTubeApiCredentials()) {
      console.log('🔑 偵測到 YouTube OAuth 憑證，使用官方 API 模式。');
      await autoLikeYouTubeViaApi({ urls: ytUrls, maxVideos: 100 });
    } else {
      await autoLikeYouTube({ urls: ytUrls, maxVideos: 100 });
    }
  }

  console.log(`\n✅ [${new Date().toLocaleString()}] 所有按讚任務執行結束！`);
}

if (require.main === module) {
  main();
}
