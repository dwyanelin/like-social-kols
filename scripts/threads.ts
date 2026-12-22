import type { Response } from 'playwright';
import {
  openSessionSafely,
  ensureBrowserProfile,
  PROFILE_DIR,
  parseUrls,
  parseStartIndexArg,
  resolveStartOffset,
  getContextPlatformSessions,
  humanDelayMs,
  jitter,
  formatLogTimestamp,
  MAX_CONSECUTIVE_NAV_FAILURES,
  isBrowserClosedError,
  isTransientNavigationError,
  gotoWithRetry,
  waitForPageSignals,
  classifyPageAuthState,
  isUnavailableProfilePage,
  inspectThreadsLikeApiResponse,
  createOneShotWaiter,
  type BrowserSession,
  type ThreadsLikeApiInspection,
  type OneShotWaiter,
} from './utils';
import { recordDailyPlatformProgress } from './resumeProgress';
import { attachManualLogTee } from './manualLog';
import 'dotenv/config';

export interface ThreadsOptions {
  urls: string[];
  /** 最大捲動次數 */
  maxScrolls?: number;
  /** 單一帳號最大按讚數 */
  maxClicks?: number;
  /** 單次執行總按讚安全上限 */
  maxSessionClicks?: number;
  /** 從第幾個目標開始執行（1-based，預設 1） */
  startIndex?: number;
  /** 共用的外部瀏覽器 Session（由主流程傳入時不自行關閉，避免重複啟動 Chrome 搶焦點） */
  session?: BrowserSession;
}

const THREADS_CHECKPOINT_URL_RE = /\/(login|challenge|checkpoint|two_factor)\b/i;

const LOGGED_IN_SELECTOR = [
  'a[href="/activity"]',
  'a[href="/liked/"]',
  'svg[aria-label="通知"]',
  'svg[aria-label="Notifications"]',
  'svg[aria-label="訊息"]',
  'svg[aria-label="Messages"]',
  'svg[aria-label="首頁"]',
  'svg[aria-label="Home"]',
].join(', ');

const THREADS_LOGIN_WALL_SELECTOR = 'a[href*="/login"], input[autocomplete="username"]';

export async function autoLikeThreads({
  urls,
  maxScrolls = 30,
  maxClicks = 120,
  maxSessionClicks,
  startIndex = 1,
  session: providedSession,
}: ThreadsOptions): Promise<void> {
  if (!urls || urls.length === 0) {
    console.log('ℹ️ 沒有 Threads 目標 URL，跳過。');
    return;
  }

  const startOffset = resolveStartOffset(urls.length, startIndex);
  if (startOffset >= urls.length) {
    console.warn(`⚠️ [Threads] 指定的起始編號 (${startIndex}) 超過目標總數 (${urls.length})，跳過。`);
    return;
  }

  const sessionCap =
    maxSessionClicks ?? (parseInt(process.env.THREADS_MAX_LIKES_PER_RUN || '', 10) || 500);

  const startNote =
    startOffset > 0 ? `，從第 ${startOffset + 1} 個開始（尚餘 ${urls.length - startOffset} 個）` : '';
  console.log(
    `🤖 啟動 Threads 自動按讚，共 ${urls.length} 個目標${startNote} (每帳號最多捲動 ${maxScrolls} 次、按 ${maxClicks} 讚；單次執行安全上限 ${sessionCap} 讚)...`
  );

  const ownsSession = !providedSession;
  const session = providedSession ?? await openSessionSafely(PROFILE_DIR);
  if (!session) return;
  const { context, page } = session;

  // 純事件驅動監聽 Threads 後端 GraphQL 按讚回應：一收到成功或頻率限制即 0ms 喚醒，不再固定盲等 1.8 秒
  let activeLikeWaiter: OneShotWaiter<ThreadsLikeApiInspection> | null = null;
  const onResponse = async (res: Response) => {
    try {
      if (!activeLikeWaiter || res.request().method() !== 'POST') return;
      const url = res.url();
      if (!url.includes('/api/graphql') && !url.includes('/graphql/query')) return;
      const status = res.status();
      const postData = res.request().postData();
      const bodyText = status === 429 || status === 400 || status === 403 ? '' : await res.text();
      const inspection = inspectThreadsLikeApiResponse({ url, status, bodyText, postData });
      if (inspection.kind !== 'unrelated') {
        activeLikeWaiter?.notify(inspection);
      }
    } catch {
      // 忽略讀取回應失敗
    }
  };
  page.on('response', onResponse);

  let totalSessionClicks = 0;
  let consecutiveBlockedClicks = 0;
  let consecutiveNavFailures = 0;
  let rateLimitedAbort = false;
  let ssoAttempted = false;

  const inspectThreadsDomAuth = async () =>
    page.evaluate(navSelector => {
      const loginAnchors = Array.from(document.querySelectorAll('a[href*="/login"]'));
      const hasGuestLoginBtn =
        loginAnchors.some(a => !a.closest('div[data-pressable-container="true"]')) ||
        document.querySelector('input[autocomplete="username"]') !== null;
      const hasNav = document.querySelector(navSelector) !== null && !hasGuestLoginBtn;
      const hasPosts = document.querySelector('div[data-pressable-container="true"]') !== null;
      const bodyText = document.body ? document.body.innerText : '';
      return { hasNav, hasGuestLoginBtn, hasPosts, bodyText };
    }, LOGGED_IN_SELECTOR);

  const tryInstagramSsoOnce = async (): Promise<boolean> => {
    if (ssoAttempted) return false;
    ssoAttempted = true;
    console.log('🔄 [Threads] 偵測到尚未登入，嘗試使用 Instagram 連動一鍵登入（單次）...');
    try {
      await gotoWithRetry(page, 'https://www.threads.com/login', { timeoutMs: 20000, retries: 1 });
      await page.waitForTimeout(3500);

      const beforeClick = await inspectThreadsDomAuth();
      if (beforeClick.hasNav && !THREADS_CHECKPOINT_URL_RE.test(page.url())) {
        return true;
      }

      const ssoClicked = await page.evaluate(() => {
        const btns = document.querySelectorAll('div[role="button"]');
        for (const b of btns) {
          const txt = (b.textContent || '').trim();
          if (
            txt &&
            txt !== '登入' &&
            txt !== 'Log in' &&
            txt !== '回報問題' &&
            txt !== 'Report a problem'
          ) {
            (b as HTMLElement).click();
            return true;
          }
        }
        return false;
      });

      if (ssoClicked) {
        await page.waitForTimeout(6000);
        const afterClickSessions = await getContextPlatformSessions(context);
        const afterClickDom = await inspectThreadsDomAuth();
        if (afterClickSessions.threads || afterClickDom.hasNav) {
          return true;
        }
      }
    } catch {
      // 交給呼叫端判定未登入
    }
    return false;
  };

  try {
    // 第 0 秒快篩：直接檢查開啟中瀏覽器的真實 Cookie，若 Threads 與 IG 皆無有效登入則立即秒停
    const initialSessions = await getContextPlatformSessions(context);
    if (!initialSessions.threads && !initialSessions.instagram) {
      console.error(
        '🚫 [Threads] 偵測到瀏覽器缺少有效的 Threads 與 Instagram 登入 Cookie（sessionid），立即中止 Threads 任務！'
      );
      console.error(
        '   請在本機執行 `pnpm login-social` 重新登入。'
      );
      process.exitCode = 1;
      return;
    }

    if (!initialSessions.threads && initialSessions.instagram) {
      const ssoOk = await tryInstagramSsoOnce();
      if (!ssoOk) {
        console.error('🚫 [Threads] Instagram 連動登入失敗！Threads session 已失效，立即中止 Threads 任務。');
        console.error(
          '   請在本機執行 `pnpm login-social` 重新登入。'
        );
        process.exitCode = 1;
        return;
      }
    }

    for (let uIdx = startOffset; uIdx < urls.length; uIdx++) {
      if (rateLimitedAbort) break;
      if (totalSessionClicks >= sessionCap) {
        console.log(
          `\n🛡️ [Threads] 已達單次執行安全按讚上限 (${totalSessionClicks}/${sessionCap} 讚)，為保護帳號不觸發 Meta 防刷風控，主動結束本次任務。`
        );
        break;
      }

      const targetUrl = urls[uIdx];
      console.log(`\n➡️ [Threads] 目前目標 (${uIdx + 1}/${urls.length}): ${targetUrl}`);

      try {
        await gotoWithRetry(page, targetUrl);
        consecutiveNavFailures = 0;

        console.log('⏳ [Threads] 正在等待頁面載入內容...');
        await waitForPageSignals(page, {
          readySelector: `div[data-pressable-container="true"], ${LOGGED_IN_SELECTOR}`,
          loginWallSelector: THREADS_LOGIN_WALL_SELECTOR,
          checkpointUrlPattern: THREADS_CHECKPOINT_URL_RE,
          timeoutMs: 8000,
        });
        await page.waitForTimeout(1000);

        let liveSessions = await getContextPlatformSessions(context);
        let domAuth = await inspectThreadsDomAuth();

        // 若該帳號尚未開通 Threads、改名或已停權（且頁面無串文、無訪客登入按鈕、Cookie 有效），直接快速略過
        const isPageUnavailable = isUnavailableProfilePage({
          bodyText: domAuth.bodyText,
          hasContent: domAuth.hasPosts,
        });
        if (isPageUnavailable && !domAuth.hasGuestLoginBtn && liveSessions.threads) {
          console.warn(
            `[${formatLogTimestamp()}] ⚠️ [Threads] 目標頁面無法查看（可能已改名、刪除或暫時停權），略過: ${targetUrl}`
          );
          recordDailyPlatformProgress('threads', uIdx + 1, urls.length, {
            targetCompleted: true,
          });
          continue;
        }

        let verdict = classifyPageAuthState({
          currentUrl: page.url(),
          checkpointUrlPattern: THREADS_CHECKPOINT_URL_RE,
          hasValidCookie: liveSessions.threads,
          hasLoggedInNav: domAuth.hasNav,
          hasLoginWall: domAuth.hasGuestLoginBtn,
        });

        // 若單一頁面既無導覽列也無登入按鈕（空白或異常頁），退回 Threads 首頁二次確認，絕不誤判登出
        if (verdict === 'inconclusive') {
          await gotoWithRetry(page, 'https://www.threads.com/', { timeoutMs: 20000, retries: 1 });
          await waitForPageSignals(page, {
            readySelector: LOGGED_IN_SELECTOR,
            loginWallSelector: THREADS_LOGIN_WALL_SELECTOR,
            checkpointUrlPattern: THREADS_CHECKPOINT_URL_RE,
            timeoutMs: 8000,
          });
          liveSessions = await getContextPlatformSessions(context);
          const homeDom = await inspectThreadsDomAuth();
          const homeVerdict = classifyPageAuthState({
            currentUrl: page.url(),
            checkpointUrlPattern: THREADS_CHECKPOINT_URL_RE,
            hasValidCookie: liveSessions.threads,
            hasLoggedInNav: homeDom.hasNav,
            hasLoginWall: homeDom.hasGuestLoginBtn,
          });

          if (homeVerdict === 'authenticated') {
            console.warn(
              `[${formatLogTimestamp()}] ⚠️ [Threads] 目標頁面無法顯示或未載入導覽列，經首頁確認登入狀態仍有效，略過此目標: ${targetUrl}`
            );
            recordDailyPlatformProgress('threads', uIdx + 1, urls.length, {
              targetCompleted: true,
            });
            continue;
          }
          if (homeVerdict === 'inconclusive') {
            throw new Error('TimeoutError: Threads 首頁亦未載入導覽列（疑似網路連線不穩）');
          }
          verdict = homeVerdict;
        }

        // 若伺服器端撤銷了 Threads session，但 IG session 仍有效且尚未試過 SSO，給予唯一一次連動登入機會
        if (verdict === 'logged_out' && liveSessions.instagram && !ssoAttempted) {
          const ssoRecovered = await tryInstagramSsoOnce();
          if (ssoRecovered) {
            await gotoWithRetry(page, targetUrl);
            await waitForPageSignals(page, {
              readySelector: 'div[data-pressable-container="true"]',
              loginWallSelector: THREADS_LOGIN_WALL_SELECTOR,
              checkpointUrlPattern: THREADS_CHECKPOINT_URL_RE,
              timeoutMs: 8000,
            });
            liveSessions = await getContextPlatformSessions(context);
            domAuth = await inspectThreadsDomAuth();
            verdict = classifyPageAuthState({
              currentUrl: page.url(),
              checkpointUrlPattern: THREADS_CHECKPOINT_URL_RE,
              hasValidCookie: liveSessions.threads || domAuth.hasNav,
              hasLoggedInNav: domAuth.hasNav,
              hasLoginWall: domAuth.hasGuestLoginBtn,
            });
          }
        }

        if (verdict === 'checkpoint' || verdict === 'logged_out') {
          if (verdict === 'checkpoint') {
            console.error(
              `🚫 [Threads] 偵測到安全驗證或登入轉址 (${page.url()})！為保護帳號立即中止 Threads 任務。`
            );
          } else {
            console.error('🚫 [Threads] 偵測到未登入狀態！Threads session 已失效，立即中止 Threads 任務。');
          }
          console.error(
            '   請在本機執行 `pnpm login-social` 重新登入。'
          );
          process.exitCode = 1;
          break;
        }

      // 確認目標頁面成功載入且通過登入檢查後才記錄目前目標進度（避免斷網載入失敗時誤推進進度）
      recordDailyPlatformProgress('threads', uIdx + 1, urls.length);

        await page
          .waitForSelector('div[data-pressable-container="true"]', { timeout: 5000 })
          .catch(() => null);
        await page.waitForTimeout(1200);

      let clickCount = 0;
      let validPostLikeCount = 0;
      let totalPostsScanned = 0;
      let consecutiveZeroLikes = 0;

      for (let scroll = 0; scroll < maxScrolls; scroll++) {
        if (clickCount >= maxClicks || totalSessionClicks >= sessionCap || rateLimitedAbort) {
          break;
        }

        console.log(`\n🔍 [Threads] 進行第 ${scroll + 1} 次頁面掃描...`);
        let likesThisScroll = 0;

        // 每則貼文容器內的第一顆「讚」svg（支援 <svg><title>讚</title></svg> 與 svg[aria-label="讚"]）
        const scanResult = await page.evaluate(() => {
          let scanned = 0;
          let marked = 0;
          const posts = document.querySelectorAll(
            'div[data-pressable-container="true"]:not([data-checked="true"])'
          );
          for (const post of posts) {
            post.setAttribute('data-checked', 'true');
            scanned++;
            const svgs = post.querySelectorAll('svg');
            for (const svg of svgs) {
              const titleEl = svg.querySelector('title');
              const label = (
                (titleEl ? titleEl.textContent : null) ||
                svg.getAttribute('aria-label') ||
                ''
              ).trim();
              if (label === '讚' || label === 'Like') {
                const btn = svg.closest('[role="button"], button');
                if (btn) {
                  btn.setAttribute('data-threads-like-target', 'true');
                  marked++;
                }
                break;
              }
              if (label === '收回讚' || label === 'Unlike') {
                break;
              }
            }
          }
          return { scanned, marked };
        });

        totalPostsScanned += scanResult.scanned;
        validPostLikeCount += scanResult.marked;

        if (scroll === 0 && scanResult.scanned === 0) {
          console.log('⚠️ [Threads] 在個人頁面上找不到任何串文，可能是尚未發文或帳號不存在。');
          break;
        }

        for (
          let i = 0;
          i < scanResult.marked &&
          clickCount < maxClicks &&
          totalSessionClicks < sessionCap &&
          !rateLimitedAbort;
          i++
        ) {
          const btn = await page.$('[data-threads-like-target="true"]');
          if (!btn) break;

          try {
            await btn.evaluate(el => el.removeAttribute('data-threads-like-target'));
            await btn.scrollIntoViewIfNeeded();
            await btn.hover();
            await page.waitForTimeout(jitter(600));

            // 先掛好一次性事件監聽再點擊，避免極快回應在 click() 返回前漏接
            const likeWaiter = createOneShotWaiter<ThreadsLikeApiInspection>();
            activeLikeWaiter = likeWaiter;
            let apiResult: ThreadsLikeApiInspection | null = null;
            try {
              await btn.click();
              apiResult = await likeWaiter.wait(3000);
            } finally {
              activeLikeWaiter = null;
              likeWaiter.cancel();
            }

            let isLikedConfirmed = false;
            let failureReason: string | undefined;

            if (apiResult?.kind === 'success') {
              // 後端 API 明確回傳按讚成功 -> 0 多餘等待、免讀 DOM 直接放行
              isLikedConfirmed = true;
            } else if (apiResult?.kind === 'error') {
              // 後端 API 明確拒絕 -> 直接記錄失敗並依連續次數觸發風控保護
              isLikedConfirmed = false;
              failureReason = apiResult.reason;
            } else {
              // 超過 3 秒仍未收到可辨識的按讚 API 回應 -> 退回檢查 DOM 愛心狀態與錯誤提示作保底
              const verifyResult = await btn.evaluate(el => {
                const bodyText = document.body ? document.body.innerText : '';
                const hasErrorToast =
                  /發生錯誤，請再試一次|請稍後再試|我們限制了某些活動|Try Again Later|We restrict certain activity|Action Blocked/i.test(
                    bodyText
                  );
                const svg = el.querySelector('svg');
                let afterLabel = 'notfound';
                if (svg) {
                  const titleEl = svg.querySelector('title');
                  afterLabel = (
                    (titleEl ? titleEl.textContent : null) ||
                    svg.getAttribute('aria-label') ||
                    ''
                  ).trim();
                }
                return { afterLabel, hasErrorToast };
              });

              isLikedConfirmed =
                (verifyResult.afterLabel === '收回讚' || verifyResult.afterLabel === 'Unlike') &&
                !verifyResult.hasErrorToast;
              if (!isLikedConfirmed) {
                failureReason = verifyResult.hasErrorToast
                  ? '畫面出現「發生錯誤 / 限制活動」提示'
                  : `愛心狀態被彈回 (${verifyResult.afterLabel})`;
              }
            }

            if (isLikedConfirmed) {
              consecutiveBlockedClicks = 0;
              clickCount++;
              totalSessionClicks++;
              likesThisScroll++;
              console.log(
                `[${formatLogTimestamp()}] 👍 [Threads] 成功點擊並確認第 ${clickCount} 個新貼文的讚 (本次總累計: ${totalSessionClicks}/${sessionCap})`
              );
              await page.waitForTimeout(humanDelayMs());
            } else {
              consecutiveBlockedClicks++;
              const reason = failureReason || '按讚狀態未確認';
              console.warn(
                `[${formatLogTimestamp()}] ⚠️ [Threads] 按讚未生效！原因: ${reason} [連續被拒 ${consecutiveBlockedClicks}/2]`
              );

              if (consecutiveBlockedClicks >= 2) {
                console.error(
                  '\n🛑 [Threads] 偵測到 Meta 暫時限制 Threads 按讚功能（愛心彈回 / Rate Limit）！'
                );
                console.error(
                  '   保護機制已啟動：立即停止點擊（避免繼續點擊延長冷卻時間），請靜置數小時後再執行。'
                );
                rateLimitedAbort = true;
                break;
              }
              await page.waitForTimeout(5000);
            }
          } catch {
            console.log('⚠️ [Threads] 處理按鈕時發生錯誤或元素已失效，跳過。');
          }
        }

        if (clickCount >= maxClicks || totalSessionClicks >= sessionCap || rateLimitedAbort) {
          break;
        }

        if (likesThisScroll === 0) {
          consecutiveZeroLikes++;
        } else {
          consecutiveZeroLikes = 0;
        }

        if (consecutiveZeroLikes >= 3) {
          console.log('ℹ️ [Threads] 連續 3 次掃描都沒有按到任何一個讚，判斷近期貼文皆已按過，提早結束...');
          break;
        }

        if (scroll < maxScrolls - 1) {
          console.log(`⬇️ [Threads] 往下捲動載入更多貼文 (第 ${scroll + 1} 次捲動)...`);
          await page.evaluate(dist => window.scrollBy(0, dist), jitter(1500));
          await page.waitForTimeout(jitter(2500));
        }
      }

      console.log(`\n📊 [Threads] 總結本次目標執行:`);
      console.log(`   - 累計掃描到的串文 (不重複): ${totalPostsScanned}`);
      console.log(`   - 符合「尚未按讚的串文」數量: ${validPostLikeCount}`);
      console.log(`   - 實際確認生效的新按讚數量: ${clickCount}`);

      if (clickCount === 0 && !rateLimitedAbort) {
        console.log(
          `ℹ️ [Threads] 該目標未找到新的按讚按鍵，可能這 ${maxScrolls} 次掃描範圍內的貼文都已經按過或尚無貼文。`
        );
      }

      if (!rateLimitedAbort && totalSessionClicks < sessionCap) {
        recordDailyPlatformProgress('threads', uIdx + 1, urls.length, { targetCompleted: true });
      }
      } catch (targetErr) {
        if (isBrowserClosedError(targetErr)) {
          console.warn(
            `\n🛑 [Threads] 偵測到瀏覽器視窗已關閉，結束 Threads 任務。`
          );
          break;
        }
        consecutiveNavFailures++;
        const firstLineReason = ((targetErr as Error).message || String(targetErr)).split('\n')[0];
        if (isTransientNavigationError(targetErr)) {
          console.warn(
            `[${formatLogTimestamp()}] ⚠️ [Threads] 目標載入逾時或網路瞬斷（重試後仍失敗: ${firstLineReason}），略過此目標 [連續失敗 ${consecutiveNavFailures}/${MAX_CONSECUTIVE_NAV_FAILURES}]: ${targetUrl}`
          );
        } else {
          console.warn(
            `[${formatLogTimestamp()}] ⚠️ [Threads] 處理目標時發生錯誤，略過此目標 [連續失敗 ${consecutiveNavFailures}/${MAX_CONSECUTIVE_NAV_FAILURES}]: ${firstLineReason}`
          );
        }

        if (consecutiveNavFailures >= MAX_CONSECUTIVE_NAV_FAILURES) {
          console.error(
            `\n🛑 [Threads] 連續 ${MAX_CONSECUTIVE_NAV_FAILURES} 個目標皆無法正常載入，判斷目前網路連線中斷，提早結束 Threads 任務。`
          );
          process.exitCode = 1;
          break;
        }
      }
    }
  } catch (error) {
    console.error('❌ Threads 腳本發生錯誤:', error);
    process.exitCode = 1;
  } finally {
    page.off('response', onResponse);
    if (ownsSession) {
      await session.close();
    }
    console.log(`✅ Threads 任務結束 (本次執行共成功按讚 ${totalSessionClicks} 則)`);
  }
}

export default autoLikeThreads;

// 若直接執行此檔案
if (require.main === module) {
  attachManualLogTee({ commandName: 'like:threads' });
  let startIndex = 1;
  try {
    startIndex = parseStartIndexArg();
  } catch (e) {
    console.error(`❌ ${(e as Error).message}`);
    process.exit(1);
  }
  if (!ensureBrowserProfile()) {
    process.exit(1);
  }
  autoLikeThreads({ urls: parseUrls('THREADS_TARGET_URLS'), startIndex });
}
