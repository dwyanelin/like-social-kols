import 'dotenv/config';
import autoLikeFacebook from './scripts/facebook';
import autoLikeYouTube from './scripts/youtube';
import { autoLikeYouTubeViaApi, hasYouTubeApiCredentials } from './scripts/youtubeApi';
import autoLikeInstagram from './scripts/instagram';
import autoLikeThreads from './scripts/threads';
import { ensureBrowserProfile, openSessionSafely, parseUrls, PROFILE_DIR, YT_PROFILE_DIR } from './scripts/utils';
import { syncYouTubeSecretsToGitHub } from './scripts/syncSecrets';
import { consumeOneTimeRecoveryDirective } from './scripts/checkRunHealth';
import { resolveTodayMetaResumePlan } from './scripts/resumeProgress';
import { attachManualLogTee } from './scripts/manualLog';

export interface MainOptions {
  /** 是否依今日進度（daily-progress.json + 今日 launchd 日誌）從各平台最後造訪的目標續跑 */
  resume?: boolean;
  /** 僅預覽續跑計畫，不開啟瀏覽器 */
  dryRun?: boolean;
  /** 自訂日誌與進度檔目錄（預設 'logs'） */
  logDir?: string;
}

export async function main(options: MainOptions = {}): Promise<void> {
  const manualResume = options.resume ?? process.argv.includes('--resume');
  const dryRun = options.dryRun ?? process.argv.includes('--dry-run');

  // 手動續跑模式不消耗自動自癒排程的單次指令；launchd 啟動的一般模式則優先讀取並消耗單次自癒續跑指令
  const recoveryDirective = manualResume ? null : consumeOneTimeRecoveryDirective(options.logDir);
  const effectiveResume = manualResume || recoveryDirective?.resume === true;

  const modeLabel = manualResume
    ? '（今日進度續跑模式）'
    : recoveryDirective
      ? '（自癒智慧續跑模式）'
      : '';
  console.log(`\n🚀 [${new Date().toLocaleString()}] 開始執行自動按讚${modeLabel}...`);

  // 本機執行時，若 .env 的 YT_TARGET_URLS 有異動，自動同步至 GitHub Actions Secrets
  syncYouTubeSecretsToGitHub();

  const recoverySkips = new Set(recoveryDirective?.skipPlatforms ?? []);
  const recoveryForceRestarts = new Set(recoveryDirective?.forceRestartPlatforms ?? []);

  const skipYouTube = process.env.SKIP_YOUTUBE === 'true';
  const skipMeta = process.env.SKIP_META === 'true';
  const skipFacebook =
    skipMeta || process.env.SKIP_FACEBOOK === 'true' || recoverySkips.has('facebook');
  const skipInstagram =
    skipMeta || process.env.SKIP_INSTAGRAM === 'true' || recoverySkips.has('instagram');
  const skipThreads =
    skipMeta || process.env.SKIP_THREADS === 'true' || recoverySkips.has('threads');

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

  if (effectiveResume) {
    const plan = resolveTodayMetaResumePlan({
      targets: {
        facebook: fbUrls.length,
        instagram: igUrls.length,
        threads: threadsUrls.length,
      },
      logDir: options.logDir,
    });

    const resolvePlatformExecution = (
      platform: 'facebook' | 'instagram' | 'threads',
      urls: string[]
    ): { run: boolean; startIndex: number; reason: string } => {
      if (recoverySkips.has(platform)) {
        return { run: false, startIndex: 1, reason: '今日已達標或達安全上限，自動跳過' };
      }
      if (recoveryForceRestarts.has(platform) && urls.length > 0) {
        return {
          run: true,
          startIndex: 1,
          reason: `先前偵測到選擇器異常，強制從第 1/${urls.length} 個目標重新執行`,
        };
      }
      const decision = plan.platforms[platform];
      return {
        run: !decision.skip,
        startIndex: decision.startIndex,
        reason: decision.reason,
      };
    };

    const fbExec = resolvePlatformExecution('facebook', fbUrls);
    const igExec = resolvePlatformExecution('instagram', igUrls);
    const threadsExec = resolvePlatformExecution('threads', threadsUrls);

    if (recoveryDirective) {
      console.log(`🩹 [自癒續跑模式] 依據今日 (${plan.date}) 異常診斷與進度規劃補救執行：`);
    } else {
      console.log(
        plan.hasAnyProgressToday
          ? `⏩ [續跑模式] 已讀取今日 (${plan.date}) 進度：`
          : `ℹ️ [續跑模式] 今日 (${plan.date}) 尚無執行進度紀錄，將從各平台第 1 個目標開始：`
      );
    }
    console.log(`   - Facebook: ${fbExec.reason}`);
    console.log(`   - Instagram: ${igExec.reason}`);
    console.log(`   - Threads: ${threadsExec.reason}`);

    runFb = fbExec.run;
    runIg = igExec.run;
    runThreads = threadsExec.run;
    fbStartIndex = fbExec.startIndex;
    igStartIndex = igExec.startIndex;
    threadsStartIndex = threadsExec.startIndex;

    if (dryRun) {
      console.log('\n🧪 [Dry-Run] 僅預覽續跑計畫，不開啟瀏覽器。');
      return;
    }
  }

  const needsMetaBrowser = runFb || runIg || runThreads;
  const needsYtBrowser = ytUrls.length > 0 && !hasYouTubeApiCredentials();

  console.log(
    `📋 目標總覽: FB ${runFb ? fbUrls.length : 0} 個 | ` +
    `YT ${ytUrls.length} 個 | ` +
    `IG ${runIg ? igUrls.length : 0} 個 | ` +
    `Threads ${runThreads ? threadsUrls.length : 0} 個`
  );

  if (needsMetaBrowser) {
    if (!ensureBrowserProfile(PROFILE_DIR)) {
      process.exitCode = 1;
      return;
    }
    console.log(`🧩 Meta 使用持久化 Chrome Profile (${PROFILE_DIR}/)，共用單一瀏覽器視窗依序執行任務。`);
  }

  if (needsYtBrowser) {
    if (!ensureBrowserProfile(YT_PROFILE_DIR)) {
      process.exitCode = 1;
      return;
    }
    console.log(`🧩 YouTube 瀏覽器模式使用獨立 Chrome Profile (${YT_PROFILE_DIR}/)。`);
  }

  // 嚴格單視窗依序執行：Facebook → Instagram → Threads（→ YouTube），
  // Meta 三平台共用同一個已開啟的 Chrome 視窗，避免切換平台時重複啟動瀏覽器跳到最上層搶焦點，
  // 同時確保無併發鎖定衝突，也避免併發請求觸發 Meta 風控。
  if (needsMetaBrowser) {
    const metaSession = await openSessionSafely(PROFILE_DIR);
    if (metaSession) {
      const isMetaSessionClosed = () => metaSession.page?.isClosed?.() === true;
      let abortedByClosedBrowser = false;

      try {
        if (runFb) {
          await autoLikeFacebook({
            urls: fbUrls,
            maxScrolls: 30,
            maxClicks: 120,
            maxSessionClicks: 500,
            session: metaSession,
            ...(fbStartIndex > 1 ? { startIndex: fbStartIndex } : {}),
          });
        }

        if (runIg) {
          if (isMetaSessionClosed()) {
            abortedByClosedBrowser = true;
          } else {
            await autoLikeInstagram({
              urls: igUrls,
              maxScrolls: 30,
              maxClicks: 120,
              maxSessionClicks: 500,
              session: metaSession,
              ...(igStartIndex > 1 ? { startIndex: igStartIndex } : {}),
            });
          }
        }

        if (runThreads && !abortedByClosedBrowser) {
          if (isMetaSessionClosed()) {
            abortedByClosedBrowser = true;
          } else {
            await autoLikeThreads({
              urls: threadsUrls,
              maxScrolls: 30,
              maxClicks: 120,
              maxSessionClicks: 500,
              session: metaSession,
              ...(threadsStartIndex > 1 ? { startIndex: threadsStartIndex } : {}),
            });
          }
        }

        if (abortedByClosedBrowser) {
          console.warn('🛑 偵測到瀏覽器視窗已關閉，略過剩餘 Meta 平台任務。');
        }
      } finally {
        await metaSession.close();
      }
    }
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
  attachManualLogTee({ commandName: 'start' });
  main();
}
