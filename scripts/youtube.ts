import type { Page } from 'playwright';
import {
  openSessionSafely,
  ensureBrowserProfile,
  YT_PROFILE_DIR,
  getContextPlatformSessions,
  parseUrls,
  parseStartIndexArg,
  resolveStartOffset,
  humanDelayMs,
  createOneShotWaiter,
  gotoWithRetry,
  isBrowserClosedError,
  isTransientNavigationError,
  MAX_CONSECUTIVE_NAV_FAILURES,
  YOUTUBE_LIKE_API_URL_RE,
  inspectYouTubeLikeApiResponse,
  evaluateYouTubeLikeOutcome,
  shouldRecycleYouTubeTab,
  type OneShotWaiter,
  type YouTubeLikeApiInspection,
} from './utils';
import { attachManualLogTee } from './manualLog';
import 'dotenv/config';

export interface YouTubeOptions {
  urls: string[];
  /** 每個頻道最多處理幾支影片 */
  maxVideos?: number;
  /** 從第幾個目標開始執行（1-based，預設 1） */
  startIndex?: number;
}

// YouTube 頻道頁的影片清單經歷過多次改版，新舊 DOM 都要支援：
// - 舊版: ytd-rich-item-renderer a#video-title-link
// - 2025+ 新版: yt-lockup-view-model 內的 a[href*="/watch?v="]
const VIDEO_LINK_SELECTOR = [
  'ytd-rich-item-renderer a[href*="/watch?v="]',
  'yt-lockup-view-model a[href*="/watch?v="]',
  'ytd-grid-video-renderer a[href*="/watch?v="]',
].join(', ');

// Shorts 分頁內的短影音卡片連結
const SHORTS_LINK_SELECTOR = [
  'ytm-shorts-lockup-view-model a[href*="/shorts/"]',
  'ytd-rich-item-renderer a[href*="/shorts/"]',
  'a[href^="/shorts/"]',
].join(', ');

// 嚴格只鎖定 like-button-view-model 內的按讚鈕，絕不匹配 segmented-like-dislike-button-view-model 內的倒讚鈕！
const LIKE_BUTTON_BASE_SELECTOR = 'ytd-watch-metadata like-button-view-model button';

/** 將頻道網址轉換為對應的 `/shorts` 分頁網址；若原本已是 `/shorts` 或非頻道網址則回傳 null */
export function toShortsTabUrl(targetUrl: string): string | null {
  try {
    const parsed = new URL(targetUrl);
    const decodedPath = decodeURIComponent(parsed.pathname).replace(/\/+$/, '');
    const match = decodedPath.match(/^\/(@[^/]+|channel\/[^/]+)(?:\/(videos|streams|featured|shorts))?$/);
    if (!match || match[2] === 'shorts') return null;
    parsed.pathname = `/${encodeURI(match[1])}/shorts`;
    parsed.search = '';
    return parsed.toString();
  } catch {
    return null;
  }
}

/**
 * 將從頁面上擷取的 `/watch?v=<id>` 或 `/shorts/<id>` 連結去重，
 * 並統一轉為 `/watch?v=<id>` 標準觀看頁路徑（讓 Shorts 也能共用標準觀看頁的安全按讚按鈕選擇器）。
 */
export function normalizeYouTubeWatchHrefs(rawHrefs: (string | null | undefined)[]): string[] {
  const seen = new Set<string>();
  const result: string[] = [];
  for (const href of rawHrefs) {
    if (!href) continue;
    let id: string | null = null;
    if (href.includes('/watch')) {
      id = new URLSearchParams(href.split('?')[1] || '').get('v');
    } else {
      const shortsMatch = href.match(/\/shorts\/([A-Za-z0-9_-]{6,})/);
      if (shortsMatch) id = shortsMatch[1];
    }
    if (!id || seen.has(id)) continue;
    seen.add(id);
    result.push(`/watch?v=${id}`);
  }
  return result;
}

export async function autoLikeYouTube({
  urls,
  maxVideos = 100,
  startIndex = 1,
}: YouTubeOptions): Promise<void> {
  if (!urls || urls.length === 0) {
    console.log('ℹ️ 沒有 YouTube 目標 URL，跳過。');
    return;
  }

  const startOffset = resolveStartOffset(urls.length, startIndex);
  if (startOffset >= urls.length) {
    console.warn(`⚠️ [YT] 指定的起始編號 (${startIndex}) 超過目標總數 (${urls.length})，跳過。`);
    return;
  }

  const startNote =
    startOffset > 0 ? `，從第 ${startOffset + 1} 個開始（尚餘 ${urls.length - startOffset} 個）` : '';
  console.log(
    `🤖 啟動 YouTube 自動按讚，共 ${urls.length} 個目標${startNote} (每頻道最多 ${maxVideos} 支，無一般影片時自動轉按 Shorts)...`
  );

  const session = await openSessionSafely(YT_PROFILE_DIR);
  if (!session) return;
  const { context } = session;
  let page: Page = session.page;

  // 注意：不可在此呼叫 context.route() 攔截請求！
  // Playwright 一啟用 route 攔截就會送出 Network.setCacheDisabled(true) 關閉整個瀏覽器快取，
  // 導致每支影片重下 YouTube 肥大的 JS bundle（載入慢 4~5 倍、偶發白畫面與找不到按讚按鈕）。

  // 純事件驅動監聽 YouTube 後端按讚 API (POST /youtubei/v1/like/like)，確保送達且收到回應才切下一支影片
  let activeLikeWaiter: OneShotWaiter<YouTubeLikeApiInspection> | null = null;
  const attachLikeResponseListener = (targetPage: Page) => {
    targetPage.on('response', async res => {
      try {
        if (!activeLikeWaiter || res.request().method() !== 'POST') return;
        const url = res.url();
        if (!YOUTUBE_LIKE_API_URL_RE.test(url)) return;
        const status = res.status();
        const bodyText = status >= 200 && status < 300 ? await res.text() : '';
        const inspection = inspectYouTubeLikeApiResponse({ url, status, bodyText });
        if (inspection.kind !== 'unrelated') {
          activeLikeWaiter?.notify(inspection);
        }
      } catch {
        // 忽略讀取回應失敗
      }
    });
  };
  attachLikeResponseListener(page);

  let navigationsSinceRecycle = 0;
  let consecutiveNavFailures = 0;
  let totalSessionLikes = 0;

  /** 開啟乾淨新分頁並關閉舊分頁，釋放 YouTube 單一分頁累積的 Renderer 記憶體與卡住的連線佇列 */
  const recycleTab = async (reason: string): Promise<Page> => {
    console.log(`♻️ [YT] 正在換開新分頁 (${reason})...`);
    const oldPage = page;
    const freshPage = await context.newPage();
    attachLikeResponseListener(freshPage);
    page = freshPage;
    navigationsSinceRecycle = 0;
    await oldPage.close().catch(() => {});
    return page;
  };

  /** 具防卡死機制的導頁：定期自動換分頁 + 逾時自動換分頁重試 1 次 */
  const navigateTo = async (url: string): Promise<void> => {
    if (shouldRecycleYouTubeTab(navigationsSinceRecycle)) {
      await recycleTab(`已累計導頁 ${navigationsSinceRecycle} 次，釋放分頁記憶體`);
    }
    await gotoWithRetry(page, url, {
      timeoutMs: 25000,
      retries: 1,
      retryDelayMs: 2000,
      onRetry: () => recycleTab('導頁逾時，換新分頁重試'),
    });
    navigationsSinceRecycle++;
    consecutiveNavFailures = 0;
  };

  const readLikeState = async (): Promise<'liked' | 'unliked' | 'notfound'> =>
    page.evaluate(sel => {
      const btn = document.querySelector<HTMLButtonElement>(sel);
      if (!btn) return 'notfound';
      // 雙重保險：確保絕不是倒讚鈕
      if (btn.closest('dislike-button-view-model')) return 'notfound';
      const aria = (btn.getAttribute('aria-label') || '').toLowerCase();
      if (aria.includes('不喜歡') || aria.includes('dislike')) return 'notfound';
      const pressed = btn.getAttribute('aria-pressed');
      if (pressed === 'true') return 'liked';
      if (pressed === 'false') return 'unliked';
      return 'notfound';
    }, LIKE_BUTTON_BASE_SELECTOR);

  const readLikePressedAttr = async (): Promise<string | null> =>
    page.evaluate(sel => {
      const btn = document.querySelector<HTMLButtonElement>(sel);
      if (!btn || btn.closest('dislike-button-view-model')) return null;
      return btn.getAttribute('aria-pressed');
    }, LIKE_BUTTON_BASE_SELECTOR);

  try {
    // 第 0 秒快篩：直接檢查開啟中瀏覽器的真實 Cookie，若已缺漏或過期立即秒停
    const initialSessions = await getContextPlatformSessions(context);
    if (!initialSessions.youtube) {
      console.error('🚫 [YT] 偵測到瀏覽器缺少有效的 YouTube 登入 Cookie（SAPISID / __Secure-3PAPISID），中止 YouTube 任務。');
      console.error('   請在本機執行 `pnpm login:yt` 重新登入。');
      process.exitCode = 1;
      return;
    }
    for (let idx = startOffset; idx < urls.length; idx++) {
      const targetUrl = urls[idx];
      console.log(`\n➡️ [YT] 目前目標 (${idx + 1}/${urls.length}): ${targetUrl}`);
      try {
        await navigateTo(targetUrl);
      } catch (navErr) {
        if (isBrowserClosedError(navErr)) {
          console.error('🛑 [YT] 瀏覽器視窗已被關閉，中止 YouTube 任務。');
          process.exitCode = 1;
          break;
        }
        if (isTransientNavigationError(navErr)) {
          consecutiveNavFailures++;
          console.warn(
            `⚠️ [YT] 無法載入頻道頁面（連續失敗 ${consecutiveNavFailures}/${MAX_CONSECUTIVE_NAV_FAILURES}），跳過此目標: ${(navErr as Error).message}`
          );
          if (consecutiveNavFailures >= MAX_CONSECUTIVE_NAV_FAILURES) {
            console.error(
              `🚫 [YT] 連續 ${MAX_CONSECUTIVE_NAV_FAILURES} 次導頁失敗，判斷網路異常，中止 YouTube 任務。`
            );
            process.exitCode = 1;
            break;
          }
          continue;
        }
        throw navErr;
      }

      console.log('⏳ [YT] 正在等待頁面載入內容...');
      try {
        await page.waitForSelector(VIDEO_LINK_SELECTOR, { timeout: 10000 });
      } catch {
        // 交給下方的數量檢查與 Shorts fallback 處理
      }
      await page.waitForTimeout(2000);

      // 未登入偵測：頁面出現「登入」按鈕且沒有頭像。
      const signedOut = await page.evaluate(() => {
        const avatar = document.querySelector('#avatar-btn');
        const signInLink = document.querySelector('a[href*="accounts.google.com/ServiceLogin"]');
        return !avatar && !!signInLink;
      });
      if (signedOut) {
        console.error('🚫 [YT] 偵測到未登入狀態！YouTube session 已失效，中止 YouTube 任務。');
        console.error('   請在本機執行 `pnpm login:yt` 重新登入。');
        process.exitCode = 1;
        break;
      }

      const scrollForMore = async () => {
        if (maxVideos > 30) {
          const extraScrolls = Math.ceil((maxVideos - 30) / 30);
          for (let s = 0; s < extraScrolls; s++) {
            await page.evaluate(() => window.scrollBy(0, 2500));
            await page.waitForTimeout(1500);
          }
        }
      };

      await scrollForMore();

      const rawVideoHrefs = await page.$$eval(VIDEO_LINK_SELECTOR, els =>
        els.map(el => el.getAttribute('href')),
      );
      let videoHrefs = normalizeYouTubeWatchHrefs(rawVideoHrefs);

      // 規則：若無一般影片 (videos)，自動轉往該頻道的 Shorts 分頁按讚
      if (videoHrefs.length === 0) {
        const shortsUrl = toShortsTabUrl(targetUrl);
        if (shortsUrl) {
          console.log(`ℹ️ [YT] 此頻道無一般影片 (videos)，轉而前往 Shorts 分頁: ${shortsUrl}`);
          try {
            await navigateTo(shortsUrl);
          } catch (navErr) {
            if (isBrowserClosedError(navErr)) {
              console.error('🛑 [YT] 瀏覽器視窗已被關閉，中止 YouTube 任務。');
              process.exitCode = 1;
              break;
            }
            if (isTransientNavigationError(navErr)) {
              consecutiveNavFailures++;
              console.warn(
                `⚠️ [YT] 無法載入 Shorts 分頁（連續失敗 ${consecutiveNavFailures}/${MAX_CONSECUTIVE_NAV_FAILURES}），跳過此目標: ${(navErr as Error).message}`
              );
              if (consecutiveNavFailures >= MAX_CONSECUTIVE_NAV_FAILURES) {
                console.error(
                  `🚫 [YT] 連續 ${MAX_CONSECUTIVE_NAV_FAILURES} 次導頁失敗，判斷網路異常，中止 YouTube 任務。`
                );
                process.exitCode = 1;
                break;
              }
              continue;
            }
            throw navErr;
          }
          try {
            await page.waitForSelector(SHORTS_LINK_SELECTOR, { timeout: 10000 });
          } catch {
            // 交給下方數量檢查回報
          }
          await page.waitForTimeout(2000);
          await scrollForMore();
          const rawShortsHrefs = await page.$$eval(SHORTS_LINK_SELECTOR, els =>
            els.map(el => el.getAttribute('href')),
          );
          videoHrefs = normalizeYouTubeWatchHrefs(rawShortsHrefs);
          if (videoHrefs.length > 0) {
            console.log(`🎬 [YT] Shorts 分頁找到 ${videoHrefs.length} 支 Shorts，準備處理前 ${maxVideos} 支...`);
          }
        }
      } else {
        console.log(`🎥 [YT] 頁面上找到 ${videoHrefs.length} 支一般影片，準備處理前 ${maxVideos} 支...`);
      }

      const targets = videoHrefs.slice(0, maxVideos);

      if (targets.length === 0) {
        console.log('⚠️ [YT] 在頻道影片與 Shorts 分頁皆找不到任何內容，跳過。');
        continue;
      }

      let likeCount = 0;
      let notLikedConsecutiveCount = 0;
      let abortAllTargets = false;

      for (let i = 0; i < targets.length; i++) {
        const videoPath = targets[i];
        const videoFullUrl = new URL(videoPath, 'https://www.youtube.com').href;
        console.log(`▶️ [YT] 準備進入第 ${i + 1} 支影片 (${videoPath})...`);
        try {
          await navigateTo(videoFullUrl);
        } catch (navErr) {
          if (isBrowserClosedError(navErr)) {
            console.error('🛑 [YT] 瀏覽器視窗已被關閉，中止 YouTube 任務。');
            process.exitCode = 1;
            abortAllTargets = true;
            break;
          }
          if (isTransientNavigationError(navErr)) {
            consecutiveNavFailures++;
            console.warn(
              `⚠️ [YT] 第 ${i + 1} 支影片 (${videoPath}) 載入逾時（連續失敗 ${consecutiveNavFailures}/${MAX_CONSECUTIVE_NAV_FAILURES}），跳過此影片...`
            );
            if (consecutiveNavFailures >= MAX_CONSECUTIVE_NAV_FAILURES) {
              console.error(
                `🚫 [YT] 連續 ${MAX_CONSECUTIVE_NAV_FAILURES} 次導頁失敗，判斷網路異常，中止 YouTube 任務。`
              );
              process.exitCode = 1;
              abortAllTargets = true;
              break;
            }
            continue;
          }
          throw navErr;
        }
        try {
          await page.waitForSelector(LIKE_BUTTON_BASE_SELECTOR, { timeout: 12000 });
        } catch {
          // 交給下方的狀態檢查與白畫面重載機制處理
        }
        // 等待 YouTube Web Component 完成 hydration，避免點擊事件空包彈
        await page.waitForTimeout(1500);

        let likeState = await readLikeState();

        // 若偶發白畫面或 Polymer 尚未渲染出按讚按鈕，自動換新分頁重載一次再判定
        if (likeState === 'notfound') {
          try {
            await recycleTab(`第 ${i + 1} 支影片未渲染出按讚按鈕，換新分頁重載`);
            await navigateTo(videoFullUrl);
            await page.waitForSelector(LIKE_BUTTON_BASE_SELECTOR, { timeout: 12000 }).catch(() => {});
            await page.waitForTimeout(1500);
            likeState = await readLikeState();
          } catch (reloadErr) {
            if (isBrowserClosedError(reloadErr)) {
              console.error('🛑 [YT] 瀏覽器視窗已被關閉，中止 YouTube 任務。');
              process.exitCode = 1;
              abortAllTargets = true;
              break;
            }
          }
        }

        if (likeState === 'unliked') {
          let confirmed = false;

          for (let attempt = 1; attempt <= 2; attempt++) {
            // 每次點擊前重新確認仍為未按讚，杜絕重試時誤把已按讚的影片收回讚
            const currentState = attempt === 1 ? likeState : await readLikeState();
            if (currentState === 'liked') {
              confirmed = true;
              break;
            }
            if (currentState !== 'unliked') {
              console.log(`⚠️ [YT] 第 ${i + 1} 支影片 (${videoPath}) 重試前找不到按讚按鈕，跳過。`);
              break;
            }

            const likeButton = await page.$(LIKE_BUTTON_BASE_SELECTOR);
            if (!likeButton) {
              console.log(`⚠️ [YT] 未找到第 ${i + 1} 支影片 (${videoPath}) 的按讚按鈕，跳過。`);
              break;
            }

            const waiter = createOneShotWaiter<YouTubeLikeApiInspection>();
            activeLikeWaiter = waiter;

            try {
              if (attempt === 1) {
                console.log(`👍 [YT] 正在點擊第 ${i + 1} 支影片的讚...`);
              } else {
                console.log(`🔄 [YT] 正在重試點擊第 ${i + 1} 支影片的讚 (${videoPath})...`);
              }

              // 捲動至視窗中央，避免被 YouTube 固定置頂導覽列 (#masthead-container) 遮擋
              await likeButton.evaluate(b => (b as HTMLElement).scrollIntoView({ block: 'center', behavior: 'instant' })).catch(() => {});
              await page.waitForTimeout(400);

              try {
                await likeButton.click({ timeout: 5000 });
              } catch {
                console.log('   (真實點擊受阻或超時，改用 JS 強制點擊...)');
                await likeButton.evaluate(b => (b as HTMLElement).click());
              }

              // 等後端 POST /youtubei/v1/like/like 回應（一收到即 0ms 喚醒，最長等 5 秒），避免切頁中斷請求
              const apiResult = await waiter.wait(5000);
              const afterPressed = await readLikePressedAttr();
              const outcome = evaluateYouTubeLikeOutcome({ apiResult, afterPressed });

              if (outcome.confirmed) {
                confirmed = true;
                const note = outcome.reason ? ` (${outcome.reason})` : '';
                console.log(`🎉 [YT] 第 ${i + 1} 支影片按讚成功！${note}`);
                break;
              }

              if (outcome.shouldRetry && attempt < 2) {
                console.log(`   ⚠️ [YT] 初次點擊未生效（${outcome.reason}），1.5 秒後重試...`);
                await page.waitForTimeout(1500);
              } else {
                console.log(`⚠️ [YT] 第 ${i + 1} 支影片 (${videoPath}) 按讚未確認：${outcome.reason}`);
              }
            } catch (e) {
              console.log(`⚠️ [YT] 點擊失敗 (${videoPath}): ${(e as Error).message}`);
            } finally {
              activeLikeWaiter = null;
              waiter.cancel();
            }
          }

          if (confirmed) {
            likeCount++;
            totalSessionLikes++;
            notLikedConsecutiveCount = 0;
          }
          await page.waitForTimeout(humanDelayMs());
        } else if (likeState === 'liked') {
          console.log(`ℹ️ [YT] 第 ${i + 1} 支影片已經按過讚了。`);
          notLikedConsecutiveCount++;

          if (notLikedConsecutiveCount >= 3) {
            console.log('ℹ️ [YT] 連續 3 支影片皆已按過讚，判斷後面無新片，提早結束此目標...');
            break;
          }
        } else {
          console.log(`⚠️ [YT] 未找到第 ${i + 1} 支影片 (${videoPath}) 的按讚按鈕，跳過。`);
        }
      }

      console.log(`\n📊 [YT] 目標 [${targetUrl}] 結束，共實際按了 ${likeCount} 個讚`);
      if (abortAllTargets) break;
    }
  } catch (error) {
    console.error('❌ YouTube 腳本發生錯誤:', error);
  } finally {
    await session.close();
    console.log(`✅ YouTube 任務結束 (本次執行共成功按讚 ${totalSessionLikes} 支影片)`);
  }
}

export default autoLikeYouTube;

// 若直接執行此檔案
if (require.main === module) {
  attachManualLogTee({ commandName: 'like:yt' });
  let startIndex = 1;
  try {
    startIndex = parseStartIndexArg();
  } catch (e) {
    console.error(`❌ ${(e as Error).message}`);
    process.exit(1);
  }
  if (!ensureBrowserProfile(YT_PROFILE_DIR)) {
    process.exit(1);
  }
  autoLikeYouTube({ urls: parseUrls('YT_TARGET_URLS'), startIndex });
}
