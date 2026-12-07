import 'dotenv/config';
import autoLikeFacebook from './scripts/facebook';
import autoLikeYouTube from './scripts/youtube';
import { autoLikeYouTubeViaApi, hasYouTubeApiCredentials } from './scripts/youtubeApi';
import autoLikeInstagram from './scripts/instagram';
import autoLikeThreads from './scripts/threads';
import { ensureBrowserProfile, parseUrls, PROFILE_DIR } from './scripts/utils';
import { syncYouTubeSecretsToGitHub } from './scripts/syncSecrets';
import { consumeOneTimeRerunSkips } from './scripts/checkRunHealth';

export async function main(): Promise<void> {
  console.log(`\n🚀 [${new Date().toLocaleString()}] 開始執行自動按讚...`);

  // 本機執行時，若 .env 的 YT_TARGET_URLS 有異動，自動同步至 GitHub Actions Secrets
  syncYouTubeSecretsToGitHub();

  const oneTimeSkips = consumeOneTimeRerunSkips();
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

  const needsBrowserSession =
    fbUrls.length + igUrls.length + threadsUrls.length > 0 ||
    (ytUrls.length > 0 && !hasYouTubeApiCredentials());

  console.log(
    `📋 目標總覽: FB ${fbUrls.length} 個 | ` +
    `YT ${ytUrls.length} 個 | ` +
    `IG ${igUrls.length} 個 | ` +
    `Threads ${threadsUrls.length} 個`
  );

  if (needsBrowserSession) {
    if (!ensureBrowserProfile()) {
      process.exitCode = 1;
      return;
    }
    console.log(`🧩 使用持久化 Chrome Profile (${PROFILE_DIR}/)，單視窗依序執行瀏覽器任務。`);
  }

  // 嚴格單視窗依序執行：Facebook → Instagram → Threads（→ YouTube），
  // 確保永遠同一時間只開啟 1 個瀏覽器視窗、不共用鎖定衝突，也避免併發請求觸發 Meta 風控。
  if (fbUrls.length > 0) {
    await autoLikeFacebook({ urls: fbUrls, maxScrolls: 30, maxClicks: 200, maxSessionClicks: 200 });
  }

  if (igUrls.length > 0) {
    await autoLikeInstagram({ urls: igUrls, maxScrolls: 30, maxClicks: 150, maxSessionClicks: 150 });
  }

  if (threadsUrls.length > 0) {
    await autoLikeThreads({ urls: threadsUrls, maxScrolls: 30, maxClicks: 250, maxSessionClicks: 250 });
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
