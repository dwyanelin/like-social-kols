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
  inspectInstagramLikeApiResponse,
  evaluateInstagramLikeOutcome,
  createOneShotWaiter,
  type BrowserSession,
  type InstagramLikeApiInspection,
  type OneShotWaiter,
} from './utils';
import { recordDailyPlatformProgress } from './resumeProgress';
import { attachManualLogTee } from './manualLog';
import 'dotenv/config';

export interface InstagramOptions {
  urls: string[];
  /** 最大捲動次數 */
  maxScrolls?: number;
  /** 單一帳號最大按讚數 */
  maxClicks?: number;
  /** 單次執行總按讚安全上限（避免短時間大量按讚觸發 Meta 防刷風控） */
  maxSessionClicks?: number;
  /** (相容舊參數) 每個帳號最多處理幾則貼文 */
  maxPosts?: number;
  /** 從第幾個目標開始執行（1-based，預設 1） */
  startIndex?: number;
  /** 共用的外部瀏覽器 Session（由主流程傳入時不自行關閉，避免重複啟動 Chrome 搶焦點） */
  session?: BrowserSession;
}

const IG_CHECKPOINT_URL_RE = /\/(challenge|accounts\/login|checkpoint|two_factor)\b/i;

const IG_LOGGED_IN_NAV_SELECTOR = [
  'svg[aria-label="首頁"]',
  'svg[aria-label="Home"]',
  'a[href="/direct/inbox/"]',
  'svg[aria-label="通知"]',
  'svg[aria-label="Notifications"]',
  'svg[aria-label="新貼文"]',
  'svg[aria-label="New post"]',
].join(', ');

const IG_LOGIN_WALL_SELECTOR = [
  'input[name="username"]',
  'form#loginForm',
  'a[href*="/accounts/login/"]',
].join(', ');

// IG 貼文視窗的主按讚按鈕是 24x24 的 svg[aria-label="讚"]（已按過 = 「收回讚」），
// 留言的讚是 12x12 小 svg，用尺寸 >= 20 過濾
const MAIN_LIKE_MIN_SIZE = 20;

export async function autoLikeInstagram({
  urls,
  maxScrolls = 30,
  maxClicks = 120,
  maxSessionClicks,
  maxPosts,
  startIndex = 1,
  session: providedSession,
}: InstagramOptions): Promise<void> {
  if (!urls || urls.length === 0) {
    console.log('ℹ️ 沒有 Instagram 目標 URL，跳過。');
    return;
  }

  const startOffset = resolveStartOffset(urls.length, startIndex);
  if (startOffset >= urls.length) {
    console.warn(`⚠️ [IG] 指定的起始編號 (${startIndex}) 超過目標總數 (${urls.length})，跳過。`);
    return;
  }

  const effectiveMaxClicks = maxPosts ?? maxClicks;
  const sessionCap =
    maxSessionClicks ?? (parseInt(process.env.IG_MAX_LIKES_PER_RUN || '', 10) || 500);

  const startNote =
    startOffset > 0 ? `，從第 ${startOffset + 1} 個開始（尚餘 ${urls.length - startOffset} 個）` : '';
  console.log(
    `🤖 啟動 Instagram 自動按讚，共 ${urls.length} 個目標${startNote} (每帳號最多捲動 ${maxScrolls} 次、按 ${effectiveMaxClicks} 讚；單次執行安全上限 ${sessionCap} 讚)...`
  );

  const ownsSession = !providedSession;
  const session = providedSession ?? await openSessionSafely(PROFILE_DIR);
  if (!session) return;
  const { context, page } = session;

  // 純事件驅動監聽 Instagram 後端 GraphQL / REST 按讚回應：一收到成功或失敗即 0ms 喚醒，不再輪詢
  let activeLikeWaiter: OneShotWaiter<InstagramLikeApiInspection> | null = null;
  const onResponse = async (res: Response) => {
    try {
      if (!activeLikeWaiter || res.request().method() !== 'POST') return;
      const url = res.url();
      if (
        !url.includes('/api/graphql') &&
        !url.includes('/graphql/query') &&
        !url.includes('/likes/')
      ) {
        return;
      }
      const status = res.status();
      const bodyText = status === 429 || status === 400 || status === 403 ? '' : await res.text();
      const inspection = inspectInstagramLikeApiResponse({ url, status, bodyText });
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
    // 第 0 秒快篩：直接檢查開啟中瀏覽器的真實 Cookie，若已缺漏或過期立即秒停
    const initialSessions = await getContextPlatformSessions(context);
    if (!initialSessions.instagram) {
      console.error(
        '🚫 [IG] 偵測到瀏覽器缺少有效的 Instagram 登入 Cookie（sessionid），立即中止 Instagram 任務！'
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
          `\n🛡️ [IG] 已達單次執行安全按讚上限 (${totalSessionClicks}/${sessionCap} 讚)，為保護帳號不觸發 Meta 防刷風控，主動結束本次任務。`
        );
        break;
      }

      const targetUrl = urls[uIdx];
      console.log(`\n➡️ [IG] 目前目標 (${uIdx + 1}/${urls.length}): ${targetUrl}`);

      try {
        await gotoWithRetry(page, targetUrl);
        consecutiveNavFailures = 0;

        console.log('⏳ [IG] 正在等待頁面載入內容...');
        // 先同步競速等待「已登入導覽列」或「登入牆／Checkpoint 轉址」，1~2 秒內即可抓到未登入，不再傻等 10 秒貼文逾時
        await waitForPageSignals(page, {
          readySelector: IG_LOGGED_IN_NAV_SELECTOR,
          loginWallSelector: IG_LOGIN_WALL_SELECTOR,
          checkpointUrlPattern: IG_CHECKPOINT_URL_RE,
          timeoutMs: 8000,
        });
        await page.waitForTimeout(800);

        const liveSessions = await getContextPlatformSessions(context);
        const hasLoggedInNav = (await page.$(IG_LOGGED_IN_NAV_SELECTOR)) !== null;
        const hasLoginWall = (await page.$(IG_LOGIN_WALL_SELECTOR)) !== null;
        let verdict = classifyPageAuthState({
          currentUrl: page.url(),
          checkpointUrlPattern: IG_CHECKPOINT_URL_RE,
          hasValidCookie: liveSessions.instagram,
          hasLoggedInNav,
          hasLoginWall,
        });

        // 關鍵防誤判：若單一頁面既沒有導覽列也沒有登入牆（例如網路卡頓空白頁、帳號停用／找不到頁面），
        // 退回 IG 首頁二次確認，避免把單一異常頁面誤判成「整個 IG 登出」而殺掉後續所有目標！
        if (verdict === 'inconclusive') {
          await gotoWithRetry(page, 'https://www.instagram.com/', { timeoutMs: 20000, retries: 1 });
          await waitForPageSignals(page, {
            readySelector: IG_LOGGED_IN_NAV_SELECTOR,
            loginWallSelector: IG_LOGIN_WALL_SELECTOR,
            checkpointUrlPattern: IG_CHECKPOINT_URL_RE,
            timeoutMs: 8000,
          });
          const homeSessions = await getContextPlatformSessions(context);
          const homeNav = (await page.$(IG_LOGGED_IN_NAV_SELECTOR)) !== null;
          const homeWall = (await page.$(IG_LOGIN_WALL_SELECTOR)) !== null;
          const homeVerdict = classifyPageAuthState({
            currentUrl: page.url(),
            checkpointUrlPattern: IG_CHECKPOINT_URL_RE,
            hasValidCookie: homeSessions.instagram,
            hasLoggedInNav: homeNav,
            hasLoginWall: homeWall,
          });

          if (homeVerdict === 'authenticated') {
            console.warn(
              `[${formatLogTimestamp()}] ⚠️ [IG] 目標頁面無法顯示或未載入導覽列，經首頁確認登入狀態仍有效，略過此目標: ${targetUrl}`
            );
            recordDailyPlatformProgress('instagram', uIdx + 1, urls.length, {
              targetCompleted: true,
            });
            continue;
          }
          if (homeVerdict === 'inconclusive') {
            throw new Error('TimeoutError: Instagram 首頁亦未載入導覽列（疑似網路連線不穩）');
          }
          verdict = homeVerdict;
        }

        if (verdict === 'checkpoint' || verdict === 'logged_out') {
          if (verdict === 'checkpoint') {
            console.error(
              `🚫 [IG] 偵測到安全驗證或登入轉址 (${page.url()})！為保護帳號立即中止 Instagram 任務。`
            );
          } else {
            console.error('🚫 [IG] 偵測到未登入狀態！Instagram session 已失效，立即中止 Instagram 任務。');
          }
          console.error(
            '   請在本機執行 `pnpm login-social` 重新登入。'
          );
          process.exitCode = 1;
          break;
        }

        // 已確認登入有效後，再等待個人頁貼文格狀縮圖載入
        await page.waitForSelector('a[href*="/p/"], a[href*="/reel/"]', { timeout: 6000 }).catch(() => null);
        await page.waitForTimeout(1200);

        const hasPosts = (await page.$('a[href*="/p/"], a[href*="/reel/"]')) !== null;
        if (!hasPosts) {
          const bodyText = await page.evaluate(() => document.body?.innerText || '');
          if (isUnavailableProfilePage({ bodyText, hasContent: false })) {
            console.warn(
              `[${formatLogTimestamp()}] ⚠️ [IG] 目標頁面無法查看（可能已改名、刪除或暫時停權），略過: ${targetUrl}`
            );
            recordDailyPlatformProgress('instagram', uIdx + 1, urls.length, {
              targetCompleted: true,
            });
            continue;
          }
        }

      // 確認目標頁面成功載入且通過登入檢查後才記錄目前目標進度（避免斷網載入失敗時誤推進進度）
      recordDailyPlatformProgress('instagram', uIdx + 1, urls.length);

      const seenHrefs = new Set<string>();
      let clickCount = 0;
      let validPostLikeCount = 0;
      let totalPostsScanned = 0;
      let consecutiveZeroLikes = 0;

      for (let scroll = 0; scroll < maxScrolls; scroll++) {
        if (
          clickCount >= effectiveMaxClicks ||
          totalSessionClicks >= sessionCap ||
          rateLimitedAbort
        ) {
          break;
        }

        console.log(`\n🔍 [IG] 進行第 ${scroll + 1} 次頁面掃描...`);
        let likesThisScroll = 0;
        let alreadyLikedUnpinnedInScroll = 0;

        // 收集目前個人頁格狀清單上的貼文/Reel 連結
        const currentHrefs: string[] = await page.$$eval(
          'a[href*="/p/"], a[href*="/reel/"]',
          els => {
            const hrefs: string[] = [];
            for (const el of els) {
              const href = el.getAttribute('href');
              if (href && !hrefs.includes(href)) {
                hrefs.push(href);
              }
            }
            return hrefs;
          }
        );

        const newHrefs = currentHrefs.filter(href => !seenHrefs.has(href));

        if (scroll === 0 && newHrefs.length === 0) {
          console.log('⚠️ [IG] 在個人頁面上找不到任何貼文，可能是帳號不公開、網址失效或尚無貼文。');
          break;
        }

        for (const href of newHrefs) {
          if (
            clickCount >= effectiveMaxClicks ||
            totalSessionClicks >= sessionCap ||
            rateLimitedAbort
          ) {
            break;
          }

          const postLink = await page.$(`a[href="${href}"]`);
          if (!postLink) continue;

          seenHrefs.add(href);
          totalPostsScanned++;

          try {
            // 檢查是否為置頂貼文（置頂貼文常是舊文，若已按過讚不計入「連續已按讚」提早中止計數）
            const isPinned =
              (await postLink.$('svg[aria-label*="置頂"], svg[aria-label*="Pinned"]')) !== null;

            await postLink.scrollIntoViewIfNeeded();
            await postLink.hover();
            await page.waitForTimeout(jitter(500));
            await postLink.click();

            // 輪詢等待貼文視窗 (div[role="dialog"]) 內 24x24 的主按讚按鈕渲染完成（最長約 7.5 秒）
            let state: 'unliked' | 'liked' | 'notfound' = 'notfound';
            for (let attempt = 0; attempt < 30; attempt++) {
              state = await page.evaluate(minSize => {
                const prev = document.querySelector('[data-ig-like-target="true"]');
                if (prev) prev.removeAttribute('data-ig-like-target');

                const dialog = document.querySelector('div[role="dialog"]');
                const root = dialog || (/\/(p|reel)\//.test(location.pathname) ? document : null);
                if (!root) return 'notfound';

                const svgs = root.querySelectorAll('svg[aria-label]');
                for (const svg of svgs) {
                  const label = svg.getAttribute('aria-label');
                  const r = svg.getBoundingClientRect();
                  if (r.width >= minSize && r.height >= minSize) {
                    if (label === '讚' || label === 'Like') {
                      const btn = svg.closest('[role="button"], button');
                      if (btn) {
                        btn.setAttribute('data-ig-like-target', 'true');
                        return 'unliked';
                      }
                    }
                    if (label === '收回讚' || label === 'Unlike') {
                      return 'liked';
                    }
                  }
                }
                return 'notfound';
              }, MAIN_LIKE_MIN_SIZE);

              if (state !== 'notfound') break;
              await page.waitForTimeout(250);
            }

            if (state === 'unliked') {
              validPostLikeCount++;
              // 點開貼文彈窗後等待 1.6~2.4 秒讓前端貼文詳情載入穩定，避免馬上按讚被背景舊資料覆蓋彈回
              await page.waitForTimeout(jitter(2000, 0.2));

              // 先掛好一次性事件監聽再點擊，避免極快回應在 click() 返回前漏接
              const likeWaiter = createOneShotWaiter<InstagramLikeApiInspection>();
              activeLikeWaiter = likeWaiter;
              let apiResult: InstagramLikeApiInspection | null = null;
              try {
                await page.click('[data-ig-like-target="true"]', { timeout: 5000 });
                apiResult = await likeWaiter.wait(3000);
              } finally {
                activeLikeWaiter = null;
                likeWaiter.cancel();
              }

              let confirmed = false;
              let failureReason: string | undefined;

              if (apiResult?.kind === 'success') {
                // 後端 API 明確回傳按讚成功 -> 0 多餘等待、免讀 DOM 直接放行
                confirmed = true;
              } else if (apiResult?.kind === 'error') {
                // 後端 API 明確拒絕 -> 直接記錄失敗並依連續次數觸發風控保護
                confirmed = false;
                failureReason = apiResult.reason;
              } else {
                // 超過 3 秒仍未收到可辨識的按讚 API 回應 -> 退回檢查 DOM 愛心狀態與錯誤提示作保底
                const verifyResult = await page.evaluate(minSize => {
                  const bodyText = document.body ? document.body.innerText : '';
                  const hasErrorToast =
                    /發生錯誤，請再試一次|請稍後再試|我們限制了某些活動|Try Again Later|We restrict certain activity|Action Blocked/i.test(
                      bodyText
                    );

                  const dialog = document.querySelector('div[role="dialog"]');
                  const root = dialog || (/\/(p|reel)\//.test(location.pathname) ? document : null);
                  let afterLabel = 'notfound';
                  if (root) {
                    const svgs = root.querySelectorAll('svg[aria-label]');
                    for (const svg of svgs) {
                      const label = svg.getAttribute('aria-label') || '';
                      const r = svg.getBoundingClientRect();
                      if (
                        r.width >= minSize &&
                        r.height >= minSize &&
                        ['讚', '收回讚', 'Like', 'Unlike'].includes(label)
                      ) {
                        afterLabel = label;
                        break;
                      }
                    }
                  }
                  return { afterLabel, hasErrorToast };
                }, MAIN_LIKE_MIN_SIZE);

                const outcome = evaluateInstagramLikeOutcome({
                  afterLabel: verifyResult.afterLabel,
                  hasErrorToast: verifyResult.hasErrorToast,
                  apiError: null,
                  apiSucceeded: false,
                });
                confirmed = outcome.confirmed;
                failureReason = outcome.failureReason;
              }

              if (confirmed) {
                consecutiveBlockedClicks = 0;
                clickCount++;
                totalSessionClicks++;
                likesThisScroll++;
                alreadyLikedUnpinnedInScroll = 0;
                console.log(
                  `[${formatLogTimestamp()}] 👍 [IG] 成功點擊並確認第 ${clickCount} 個新貼文的讚 (本次總累計: ${totalSessionClicks}/${sessionCap})`
                );
                await page.waitForTimeout(humanDelayMs());
              } else {
                consecutiveBlockedClicks++;
                const reason = failureReason || '按讚狀態未確認';
                console.warn(
                  `[${formatLogTimestamp()}] ⚠️ [IG] 按讚未生效！原因: ${reason} [連續被拒 ${consecutiveBlockedClicks}/2] (${href})`
                );

                if (consecutiveBlockedClicks >= 2) {
                  console.error(
                    '\n🛑 [IG] 偵測到 Meta 暫時限制 Instagram 按讚功能（愛心彈回 / Rate Limit）！'
                  );
                  console.error(
                    '   說明：因先前短時間內累積大量按讚，帳號目前處於 Instagram 暫時防刷冷卻期。'
                  );
                  console.error(
                    '   保護機制已啟動：立即停止點擊（避免繼續點擊延長冷卻時間），請靜置數小時至一天後再執行。'
                  );
                  rateLimitedAbort = true;
                  break;
                }
                await page.waitForTimeout(5000);
              }
            } else if (state === 'liked') {
              if (!isPinned) {
                alreadyLikedUnpinnedInScroll++;
              }
            }
          } catch {
            console.log('⚠️ [IG] 處理貼文時發生錯誤或元素已失效，跳過。');
          } finally {
            // 關閉貼文視窗回到個人頁格狀清單，保留捲動位置
            const hasDialog = (await page.$('div[role="dialog"]')) !== null;
            if (hasDialog) {
              await page.keyboard.press('Escape').catch(() => {});
              await page
                .waitForSelector('div[role="dialog"]', { state: 'detached', timeout: 3000 })
                .catch(async () => {
                  const closeBtn = await page.$(
                    'svg[aria-label="關閉"], svg[aria-label="Close"]'
                  );
                  if (closeBtn) await closeBtn.click().catch(() => {});
                  await page
                    .waitForSelector('div[role="dialog"]', { state: 'detached', timeout: 2000 })
                    .catch(() => {});
                });
            } else if (/\/(p|reel)\//.test(page.url())) {
              await page.goBack({ waitUntil: 'domcontentloaded' }).catch(() => {});
            }
            await page.waitForTimeout(jitter(600));
          }

          // 若本次捲動尚未按到任何新讚，且已連續遇到 3 則非置頂貼文都按過讚，結束本次捲動掃描並往下捲
          if (likesThisScroll === 0 && alreadyLikedUnpinnedInScroll >= 3) {
            break;
          }
        }

        if (
          clickCount >= effectiveMaxClicks ||
          totalSessionClicks >= sessionCap ||
          rateLimitedAbort
        ) {
          break;
        }

        if (likesThisScroll === 0) {
          consecutiveZeroLikes++;
        } else {
          consecutiveZeroLikes = 0;
        }

        if (consecutiveZeroLikes >= 3) {
          console.log('ℹ️ [IG] 連續 3 次掃描都沒有按到任何一個讚，判斷近期貼文皆已按過，提早結束...');
          break;
        }

        if (scroll < maxScrolls - 1) {
          console.log(`⬇️ [IG] 往下捲動載入更多貼文 (第 ${scroll + 1} 次捲動)...`);
          await page.evaluate(dist => window.scrollBy(0, dist), jitter(1000));
          await page.waitForTimeout(jitter(2500));
        }
      }

      console.log(`\n📊 [IG] 總結本次目標執行:`);
      console.log(`   - 累計掃描到的貼文 (不重複): ${totalPostsScanned}`);
      console.log(`   - 符合「尚未按讚的貼文」數量: ${validPostLikeCount}`);
      console.log(`   - 實際確認生效的新按讚數量: ${clickCount}`);

      if (clickCount === 0 && !rateLimitedAbort) {
        console.log(
          `ℹ️ [IG] 該目標未找到新的按讚按鍵，可能這 ${maxScrolls} 次掃描範圍內的貼文都已經按過或尚無貼文。`
        );
      }

      if (!rateLimitedAbort && totalSessionClicks < sessionCap) {
        recordDailyPlatformProgress('instagram', uIdx + 1, urls.length, { targetCompleted: true });
      }
      } catch (targetErr) {
        if (isBrowserClosedError(targetErr)) {
          console.warn(
            `\n🛑 [IG] 偵測到瀏覽器視窗已關閉，結束 Instagram 任務。`
          );
          break;
        }
        consecutiveNavFailures++;
        const firstLineReason = ((targetErr as Error).message || String(targetErr)).split('\n')[0];
        if (isTransientNavigationError(targetErr)) {
          console.warn(
            `[${formatLogTimestamp()}] ⚠️ [IG] 目標載入逾時或網路瞬斷（重試後仍失敗: ${firstLineReason}），略過此目標 [連續失敗 ${consecutiveNavFailures}/${MAX_CONSECUTIVE_NAV_FAILURES}]: ${targetUrl}`
          );
        } else {
          console.warn(
            `[${formatLogTimestamp()}] ⚠️ [IG] 處理目標時發生錯誤，略過此目標 [連續失敗 ${consecutiveNavFailures}/${MAX_CONSECUTIVE_NAV_FAILURES}]: ${firstLineReason}`
          );
        }

        if (consecutiveNavFailures >= MAX_CONSECUTIVE_NAV_FAILURES) {
          console.error(
            `\n🛑 [IG] 連續 ${MAX_CONSECUTIVE_NAV_FAILURES} 個目標皆無法正常載入，判斷目前網路連線中斷，提早結束 Instagram 任務。`
          );
          process.exitCode = 1;
          break;
        }
      }
    }
  } catch (error) {
    console.error('❌ Instagram 腳本發生錯誤:', error);
    process.exitCode = 1;
  } finally {
    page.off('response', onResponse);
    if (ownsSession) {
      await session.close();
    }
    console.log(`✅ Instagram 任務結束 (本次執行共成功按讚 ${totalSessionClicks} 則)`);
  }
}

export default autoLikeInstagram;

// 若直接執行此檔案
if (require.main === module) {
  attachManualLogTee({ commandName: 'like:ig' });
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
  autoLikeInstagram({ urls: parseUrls('IG_TARGET_URLS'), startIndex });
}
