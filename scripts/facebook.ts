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
  inspectFacebookLikeApiResponse,
  createOneShotWaiter,
  type BrowserSession,
  type FacebookLikeApiInspection,
  type OneShotWaiter,
} from './utils';
import { recordDailyPlatformProgress } from './resumeProgress';
import { attachManualLogTee } from './manualLog';
import 'dotenv/config';

export interface FacebookOptions {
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

const FB_CHECKPOINT_URL_RE = /\/(checkpoint|login|recover|two_step_verification)\b/i;

const FB_LOGGED_IN_NAV_SELECTOR = [
  '[aria-label="你的個人檔案"]',
  '[aria-label="Your profile"]',
  '[aria-label="帳號控制項和設定"]',
  '[aria-label="Account Controls and Settings"]',
  '[aria-label="帳號"]',
  '[aria-label="Account"]',
  '[aria-label="通知"]',
  '[aria-label="Notifications"]',
  '[aria-label="Messenger"]',
].join(', ');

const FB_LOGIN_WALL_SELECTOR = [
  'input[name="email"]',
  'div[role="dialog"] input[name="pass"]',
  'form[action*="/login"]',
  '[aria-label="登入"][role="button"]',
  '[aria-label="Log In"][role="button"]',
  '[aria-label="Log in"][role="button"]',
].join(', ');

// FB 貼文動作列的按讚按鈕 aria-label 已改版：
// - 未按過: 「對{粉專名}的貼文表示讚」 / 英文 "Like this post..."
// - 已按過: 「從{粉專名}的貼文移除讚」（自然被排除）
// - 留言的讚仍是 aria-label="讚" 的 16x16 小按鈕，用尺寸過濾
const LIKE_BUTTON_SELECTOR = [
  'div[role="button"][aria-label*="表示讚"]:not([data-checked="true"])',
  'div[aria-label="讚"][role="button"]:not([data-checked="true"])',
  'div[aria-label="Like"][role="button"]:not([data-checked="true"])',
].join(', ');

// 只要粉專／個人頁有任何真實貼文（含已按讚的貼文或 article 容器），即代表頁面正常存活，絕不誤判為無法查看
const FB_ANY_POST_CONTENT_SELECTOR = [
  LIKE_BUTTON_SELECTOR,
  'div[role="button"][aria-label*="移除讚"]',
  'div[aria-label="收回讚"][role="button"]',
  'div[aria-label="Unlike"][role="button"]',
  'div[role="article"]',
].join(', ');

export async function autoLikeFacebook({
  urls,
  maxScrolls = 30,
  maxClicks = 120,
  maxSessionClicks,
  startIndex = 1,
  session: providedSession,
}: FacebookOptions): Promise<void> {
  if (!urls || urls.length === 0) {
    console.log('ℹ️ 沒有 Facebook 目標 URL，跳過。');
    return;
  }

  const startOffset = resolveStartOffset(urls.length, startIndex);
  if (startOffset >= urls.length) {
    console.warn(`⚠️ [FB] 指定的起始編號 (${startIndex}) 超過目標總數 (${urls.length})，跳過。`);
    return;
  }

  const sessionCap =
    maxSessionClicks ?? (parseInt(process.env.FB_MAX_LIKES_PER_RUN || '', 10) || 500);

  const startNote =
    startOffset > 0 ? `，從第 ${startOffset + 1} 個開始（尚餘 ${urls.length - startOffset} 個）` : '';
  console.log(
    `🤖 啟動 Facebook 自動按讚，共 ${urls.length} 個目標${startNote} (每帳號最多捲動 ${maxScrolls} 次、按 ${maxClicks} 讚；單次執行安全上限 ${sessionCap} 讚)...`
  );

  const ownsSession = !providedSession;
  const session = providedSession ?? await openSessionSafely(PROFILE_DIR);
  if (!session) return;
  const { context, page } = session;

  // 純事件驅動監聽 Facebook 後端 GraphQL 按讚回應：一收到成功或風控攔截即 0ms 喚醒，不再固定盲等 1.8 秒
  let activeLikeWaiter: OneShotWaiter<FacebookLikeApiInspection> | null = null;
  const onResponse = async (res: Response) => {
    try {
      if (!activeLikeWaiter || res.request().method() !== 'POST') return;
      const url = res.url();
      if (!url.includes('/api/graphql')) return;
      const status = res.status();
      const postData = res.request().postData();
      const bodyText = status === 429 || status === 400 || status === 403 ? '' : await res.text();
      const inspection = inspectFacebookLikeApiResponse({ url, status, bodyText, postData });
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

  try {
    // 第 0 秒快篩：直接檢查開啟中瀏覽器的真實 Cookie，若已缺漏或過期立即秒停，連第 1 個網頁都不用開
    const initialSessions = await getContextPlatformSessions(context);
    if (!initialSessions.facebook) {
      console.error(
        '🚫 [FB] 偵測到瀏覽器缺少有效的 Facebook 登入 Cookie（c_user / xs），立即中止 Facebook 任務！'
      );
      console.error(
        '   請在本機執行 `pnpm login-social` 重新登入。'
      );
      process.exitCode = 1;
      return;
    }

    for (let uIdx = startOffset; uIdx < urls.length; uIdx++) {
      if (rateLimitedAbort) break;
      if (totalSessionClicks >= sessionCap) {
        console.log(
          `\n🛡️ [FB] 已達單次執行安全按讚上限 (${totalSessionClicks}/${sessionCap} 讚)，為保護帳號不觸發 Meta 防刷風控，主動結束本次任務。`
        );
        break;
      }

      const targetUrl = urls[uIdx];
      console.log(`\n➡️ [FB] 目前目標 (${uIdx + 1}/${urls.length}): ${targetUrl}`);

      try {
        await gotoWithRetry(page, targetUrl);
        consecutiveNavFailures = 0;

        console.log('⏳ [FB] 正在等待頁面載入內容...');
        await waitForPageSignals(page, {
          readySelector: `${FB_LOGGED_IN_NAV_SELECTOR}, ${LIKE_BUTTON_SELECTOR}`,
          loginWallSelector: FB_LOGIN_WALL_SELECTOR,
          checkpointUrlPattern: FB_CHECKPOINT_URL_RE,
          timeoutMs: 8000,
        });
        await page.waitForTimeout(800);

        // 同步結合 URL、Cookie、正向導覽列與反向登入牆判定登入狀態
        const liveSessions = await getContextPlatformSessions(context);
        const hasLoggedInNav = (await page.$(FB_LOGGED_IN_NAV_SELECTOR)) !== null;
        const hasLoginWall = (await page.$(FB_LOGIN_WALL_SELECTOR)) !== null;
        let verdict = classifyPageAuthState({
          currentUrl: page.url(),
          checkpointUrlPattern: FB_CHECKPOINT_URL_RE,
          hasValidCookie: liveSessions.facebook,
          hasLoggedInNav,
          hasLoginWall,
        });

        // 若單一頁面既無導覽列也無登入牆（例如粉專關閉、網址失效或網路卡在半空白），退回首頁二次確認，絕不誤判登出
        if (verdict === 'inconclusive') {
          await gotoWithRetry(page, 'https://www.facebook.com/', { timeoutMs: 20000, retries: 1 });
          await waitForPageSignals(page, {
            readySelector: FB_LOGGED_IN_NAV_SELECTOR,
            loginWallSelector: FB_LOGIN_WALL_SELECTOR,
            checkpointUrlPattern: FB_CHECKPOINT_URL_RE,
            timeoutMs: 8000,
          });
          const homeSessions = await getContextPlatformSessions(context);
          const homeNav = (await page.$(FB_LOGGED_IN_NAV_SELECTOR)) !== null;
          const homeWall = (await page.$(FB_LOGIN_WALL_SELECTOR)) !== null;
          const homeVerdict = classifyPageAuthState({
            currentUrl: page.url(),
            checkpointUrlPattern: FB_CHECKPOINT_URL_RE,
            hasValidCookie: homeSessions.facebook,
            hasLoggedInNav: homeNav,
            hasLoginWall: homeWall,
          });

          if (homeVerdict === 'authenticated') {
            console.warn(
              `[${formatLogTimestamp()}] ⚠️ [FB] 目標頁面無法顯示或未載入導覽列，經首頁確認登入狀態仍有效，略過此目標: ${targetUrl}`
            );
            recordDailyPlatformProgress('facebook', uIdx + 1, urls.length, {
              targetCompleted: true,
            });
            continue;
          }
          if (homeVerdict === 'inconclusive') {
            throw new Error('TimeoutError: Facebook 首頁亦未載入導覽列（疑似網路連線不穩）');
          }
          verdict = homeVerdict;
        }

        if (verdict === 'checkpoint' || verdict === 'logged_out') {
          if (verdict === 'checkpoint') {
            console.error(
              `🚫 [FB] 偵測到 Meta 安全驗證或登入轉址 (${page.url()})！為保護帳號立即中止 Facebook 任務。`
            );
          } else {
            console.error('🚫 [FB] 偵測到未登入狀態！Facebook session 已失效，立即中止 Facebook 任務。');
          }
          console.error(
            '   請在本機執行 `pnpm login-social` 重新登入。'
          );
          process.exitCode = 1;
          break;
        }

        await page.waitForSelector(LIKE_BUTTON_SELECTOR, { timeout: 2500 }).catch(() => null);
        await page.waitForTimeout(800);

        const hasAnyPostContent = (await page.$(FB_ANY_POST_CONTENT_SELECTOR)) !== null;
        if (!hasAnyPostContent) {
          const bodyText = await page.evaluate(() => document.body?.innerText || '');
          if (isUnavailableProfilePage({ bodyText, hasContent: false })) {
            console.warn(
              `[${formatLogTimestamp()}] ⚠️ [FB] 目標頁面無法查看（可能已改名、刪除或暫時停權），略過: ${targetUrl}`
            );
            recordDailyPlatformProgress('facebook', uIdx + 1, urls.length, {
              targetCompleted: true,
            });
            continue;
          }
        }

      // 確認目標頁面成功載入且通過登入檢查後才記錄目前目標進度（避免斷網載入失敗時誤推進進度）
      recordDailyPlatformProgress('facebook', uIdx + 1, urls.length);

      let clickCount = 0;
      let validPostLikeCount = 0;
      let totalLikeButtonsFound = 0;
      let consecutiveZeroLikes = 0;

      for (let scroll = 0; scroll < maxScrolls; scroll++) {
        if (clickCount >= maxClicks || totalSessionClicks >= sessionCap || rateLimitedAbort) {
          break;
        }

        console.log(`\n🔍 [FB] 進行第 ${scroll + 1} 次頁面掃描...`);
        let likesThisScroll = 0;

        const likeButtons = await page.$$(LIKE_BUTTON_SELECTOR);
        totalLikeButtonsFound += likeButtons.length;

        for (const btn of likeButtons) {
          if (clickCount >= maxClicks || totalSessionClicks >= sessionCap || rateLimitedAbort) {
            break;
          }

          try {
            // 標記為已檢查，避免重複處理
            await btn.evaluate(el => el.setAttribute('data-checked', 'true'));

            const box = await btn.boundingBox();
            if (!box) continue;

            // 尺寸過小 = 留言的讚，跳過（貼文動作列按鈕高度約 32px）
            if (box.height < 25) continue;

            validPostLikeCount++;

            await btn.scrollIntoViewIfNeeded();
            await btn.hover();
            await page.waitForTimeout(jitter(600));

            // 先掛好一次性事件監聽再點擊，避免極快回應在 click() 返回前漏接
            const likeWaiter = createOneShotWaiter<FacebookLikeApiInspection>();
            activeLikeWaiter = likeWaiter;
            let apiResult: FacebookLikeApiInspection | null = null;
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
              // 超過 3 秒仍未收到可辨識的按讚 API 回應 -> 退回檢查 DOM 按鈕狀態與錯誤對話框作保底
              const verifyResult = await btn.evaluate(el => {
                const afterLabel = el.getAttribute('aria-label') || '';
                const dialogs = Array.from(
                  document.querySelectorAll('div[role="dialog"], div[role="alert"]')
                ).map(d => d.textContent || '');
                const hasErrorDialog = dialogs.some(t =>
                  /系統暫時封鎖|我們限制了某些活動|請稍後再試|發生錯誤|Temporarily Blocked|We restrict certain activity|Try Again Later/i.test(
                    t
                  )
                );
                return { afterLabel, hasErrorDialog };
              });

              const isStillUnliked =
                verifyResult.afterLabel === '讚' ||
                verifyResult.afterLabel === 'Like' ||
                verifyResult.afterLabel.includes('表示讚');

              isLikedConfirmed = !isStillUnliked && !verifyResult.hasErrorDialog;
              if (!isLikedConfirmed) {
                failureReason = verifyResult.hasErrorDialog
                  ? '畫面出現「系統暫時封鎖 / 限制活動」提示'
                  : `按讚狀態未變更 (${verifyResult.afterLabel})`;
              }
            }

            if (isLikedConfirmed) {
              consecutiveBlockedClicks = 0;
              clickCount++;
              totalSessionClicks++;
              likesThisScroll++;
              console.log(
                `[${formatLogTimestamp()}] 👍 [FB] 成功點擊並確認第 ${clickCount} 個新貼文的讚 (本次總累計: ${totalSessionClicks}/${sessionCap})`
              );
              await page.waitForTimeout(humanDelayMs());
            } else {
              consecutiveBlockedClicks++;
              const reason = failureReason || '按讚狀態未確認';
              console.warn(
                `[${formatLogTimestamp()}] ⚠️ [FB] 按讚未生效！原因: ${reason} [連續被拒 ${consecutiveBlockedClicks}/2]`
              );

              if (consecutiveBlockedClicks >= 2) {
                console.error(
                  '\n🛑 [FB] 偵測到 Meta 暫時限制 Facebook 按讚功能（按讚被彈回 / Rate Limit）！'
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
            console.log('⚠️ [FB] 處理按鈕時發生錯誤或元素已失效，跳過。');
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
          console.log('ℹ️ [FB] 連續 3 次掃描都沒有按到任何一個讚，判斷近期貼文皆已按過，提早結束...');
          break;
        }

        if (scroll < maxScrolls - 1) {
          console.log(`⬇️ [FB] 往下捲動載入更多貼文 (第 ${scroll + 1} 次捲動)...`);
          await page.evaluate(dist => window.scrollBy(0, dist), jitter(1000));
          await page.waitForTimeout(jitter(2500));
        }
      }

      console.log(`\n📊 [FB] 總結本次目標執行:`);
      console.log(`   - 累計掃描到的讚物件 (含留言，不重複): ${totalLikeButtonsFound}`);
      console.log(`   - 經過尺寸篩選，符合「尚未按讚的貼文」數量: ${validPostLikeCount}`);
      console.log(`   - 實際確認生效的新按讚數量: ${clickCount}`);

      if (clickCount === 0 && !rateLimitedAbort) {
        console.log(
          `ℹ️ [FB] 該目標未找到新的按讚按鍵，可能這 ${maxScrolls} 次掃描範圍內的貼文都已經按過或選擇器失效。`
        );
      }

      if (!rateLimitedAbort && totalSessionClicks < sessionCap) {
        recordDailyPlatformProgress('facebook', uIdx + 1, urls.length, { targetCompleted: true });
      }
      } catch (targetErr) {
        if (isBrowserClosedError(targetErr)) {
          console.warn(
            `\n🛑 [FB] 偵測到瀏覽器視窗已關閉，結束 Facebook 任務。`
          );
          break;
        }
        consecutiveNavFailures++;
        const firstLineReason = ((targetErr as Error).message || String(targetErr)).split('\n')[0];
        if (isTransientNavigationError(targetErr)) {
          console.warn(
            `[${formatLogTimestamp()}] ⚠️ [FB] 目標載入逾時或網路瞬斷（重試後仍失敗: ${firstLineReason}），略過此目標 [連續失敗 ${consecutiveNavFailures}/${MAX_CONSECUTIVE_NAV_FAILURES}]: ${targetUrl}`
          );
        } else {
          console.warn(
            `[${formatLogTimestamp()}] ⚠️ [FB] 處理目標時發生錯誤，略過此目標 [連續失敗 ${consecutiveNavFailures}/${MAX_CONSECUTIVE_NAV_FAILURES}]: ${firstLineReason}`
          );
        }

        if (consecutiveNavFailures >= MAX_CONSECUTIVE_NAV_FAILURES) {
          console.error(
            `\n🛑 [FB] 連續 ${MAX_CONSECUTIVE_NAV_FAILURES} 個目標皆無法正常載入，判斷目前網路連線中斷，提早結束 Facebook 任務。`
          );
          process.exitCode = 1;
          break;
        }
      }
    }
  } catch (error) {
    console.error('❌ Facebook 腳本發生錯誤:', error);
    process.exitCode = 1;
  } finally {
    page.off('response', onResponse);
    if (ownsSession) {
      await session.close();
    }
    console.log(`✅ Facebook 任務結束 (本次執行共成功按讚 ${totalSessionClicks} 則)`);
  }
}

export default autoLikeFacebook;

// 若直接執行此檔案
if (require.main === module) {
  attachManualLogTee({ commandName: 'like:fb' });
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
  autoLikeFacebook({ urls: parseUrls('FB_TARGET_URLS'), startIndex });
}
