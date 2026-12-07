import { spawn } from 'child_process';
import fs from 'fs';
import path from 'path';
import { chromium, type BrowserContext, type Page } from 'playwright';
import { PAGE_INIT_SCRIPT, PROFILE_DIR } from './utils';

// 使用專用的常駐 Chrome profile（.chrome-profile/，已被 .gitignore 排除）：
// 第一次需要手動登入各平台，之後 session 會一直活在 profile 裡，
// 且完全與你平常使用的 Chrome 隔離互不干擾。
// （無法直接用日常的 Chrome 視窗：Chrome 136+ 禁止對正式 profile 進行遠端控制）

export interface LoginStep {
  name: string;
  url: string;
  /** 判斷已登入的關鍵 Cookie（符合任一名稱即視為具備該 Cookie） */
  cookie: { domainPattern: RegExp; names: string[] };
  /**
   * 是否改以「純淨原生 Chrome」（不經 Playwright / CDP）進行手動登入：
   * Google 登入頁會封鎖自動化瀏覽器，因此 YouTube 需先關閉 Playwright 釋放 profile 鎖定，
   * 改以純淨原生 Chrome 開啟同一個 .chrome-profile/ 完成登入後，再接回 Playwright 驗證與匯出。
   */
  useNativeBrowser?: boolean;
}

export const LOGIN_STEPS: LoginStep[] = [
  { name: 'Facebook', url: 'https://www.facebook.com', cookie: { domainPattern: /facebook\.com$/, names: ['c_user'] } },
  { name: 'Instagram', url: 'https://www.instagram.com', cookie: { domainPattern: /instagram\.com$/, names: ['sessionid'] } },
  { name: 'Threads', url: 'https://www.threads.com', cookie: { domainPattern: /threads\.(com|net)$/, names: ['sessionid'] } },
  {
    name: 'YouTube (Google)',
    url: 'https://www.youtube.com',
    cookie: { domainPattern: /(youtube|google)\.com$/, names: ['SAPISID', '__Secure-3PAPISID'] },
    useNativeBrowser: true,
  },
];

/** 依作業系統與環境變數列出系統原生 Chrome 執行檔候選路徑 */
export function getChromeCandidatePaths(
  platform: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env
): string[] {
  const candidates: string[] = [];
  const override = env.CHROME_EXECUTABLE_PATH?.trim();
  if (override) {
    candidates.push(override);
  }

  if (platform === 'darwin') {
    candidates.push('/Applications/Google Chrome.app/Contents/MacOS/Google Chrome');
    if (env.HOME) {
      candidates.push(path.posix.join(env.HOME, 'Applications/Google Chrome.app/Contents/MacOS/Google Chrome'));
    }
  } else if (platform === 'linux') {
    candidates.push(
      '/usr/bin/google-chrome',
      '/usr/bin/google-chrome-stable',
      '/usr/bin/chromium',
      '/usr/bin/chromium-browser'
    );
  } else if (platform === 'win32') {
    const winRoots = [env.PROGRAMFILES, env['PROGRAMFILES(X86)'], env.LOCALAPPDATA].filter(
      (dir): dir is string => Boolean(dir)
    );
    for (const root of winRoots) {
      candidates.push(path.win32.join(root, 'Google', 'Chrome', 'Application', 'chrome.exe'));
    }
  }

  return Array.from(new Set(candidates));
}

/** 找出本機可用的系統原生 Chrome 執行檔路徑；找不到時回傳 null */
export function resolveChromeExecutable(
  platform: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env,
  existsFn: (filePath: string) => boolean = fs.existsSync
): string | null {
  for (const candidate of getChromeCandidatePaths(platform, env)) {
    if (existsFn(candidate)) return candidate;
  }
  return null;
}

/**
 * 組合純淨原生 Chrome 啟動參數：
 * - 不帶任何自動化旗標或 CDP 除錯埠，避免觸發 Google「瀏覽器可能有安全疑慮」封鎖
 * - 帶入 `--password-store=basic` 與 `--use-mock-keychain`，與 Playwright 啟動同一個
 *   `.chrome-profile/` 時使用一致的 Cookie 加密金鑰，確保現有 Meta Cookie 不受影響且
 *   新登入的 Google/YouTube Cookie 能被 Playwright 正確解密讀取
 */
export function buildNativeChromeArgs(
  profileDir: string,
  targetUrl: string,
  cwd: string = process.cwd()
): string[] {
  const resolvedProfileDir = path.resolve(cwd, profileDir);
  return [
    `--user-data-dir=${resolvedProfileDir}`,
    '--password-store=basic',
    '--use-mock-keychain',
    '--no-first-run',
    '--no-default-browser-check',
    targetUrl,
  ];
}

export function hasAuthCookieInList(
  cookies: Array<{ name: string; domain: string }>,
  step: Pick<LoginStep, 'cookie'>
): boolean {
  return cookies.some(
    c => step.cookie.names.includes(c.name) && step.cookie.domainPattern.test(c.domain.replace(/^\./, ''))
  );
}

export function isLoginWallUrl(url: string): boolean {
  return /\/(login|accounts\/login|checkpoint|recover|two_step_verification)\b/i.test(url);
}

async function hasAuthCookie(context: BrowserContext, step: LoginStep): Promise<boolean> {
  const cookies = await context.cookies();
  return hasAuthCookieInList(cookies, step);
}

/** 實際檢查目前頁面是否停在登入牆或安全驗證頁（防止 Cookie 未過期但已被伺服器作廢導致誤判） */
async function hasLoginWall(page: Page): Promise<boolean> {
  if (isLoginWallUrl(page.url())) {
    return true;
  }
  const wall = await page.$(
    'input[name="email"], input[name="pass"], input[name="username"], [aria-label="登入"][role="button"], [aria-label="Log In"][role="button"]'
  );
  return !!wall;
}

async function isActuallyLoggedIn(page: Page, context: BrowserContext, step: LoginStep): Promise<boolean> {
  if (!(await hasAuthCookie(context, step))) return false;
  if (await hasLoginWall(page)) return false;
  return true;
}

export interface TerminableChildProcess {
  exitCode: number | null;
  signalCode: NodeJS.Signals | null;
  kill: (signal?: NodeJS.Signals | number) => boolean;
  once: (event: 'exit', listener: () => void) => unknown;
}

/** 優雅關閉外部子程序（先送 SIGTERM 讓 Chrome 完整寫回 Cookie，逾時再補 SIGKILL） */
export async function terminateChildProcess(
  child: TerminableChildProcess,
  graceMs: number = 5000
): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return;

  await new Promise<void>(resolve => {
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve();
    };

    child.once('exit', finish);
    const timer = setTimeout(() => {
      try {
        child.kill('SIGKILL');
      } catch {
        // 子程序可能剛結束，忽略即可
      }
      finish();
    }, graceMs);

    try {
      child.kill('SIGTERM');
    } catch {
      finish();
    }
  });
}

async function openPersistentContext(): Promise<{ context: BrowserContext; page: Page }> {
  const context = await chromium.launchPersistentContext(PROFILE_DIR, {
    headless: false,
    channel: 'chrome', // 使用系統 Chrome，避免自動化指紋與警告列
    chromiumSandbox: process.platform !== 'linux',
    args: process.platform === 'linux' ? ['--no-sandbox'] : [],
    locale: 'zh-TW',
    timezoneId: 'Asia/Taipei',
    viewport: { width: 1280, height: 900 },
  });
  await context.addInitScript(PAGE_INIT_SCRIPT);
  const page = context.pages()[0] ?? await context.newPage();
  return { context, page };
}

function createKeyPressWaiter(): { promise: Promise<void>; cancel: () => void } {
  let onData: (() => void) | null = null;
  const promise = new Promise<void>(resolve => {
    onData = () => {
      onData = null;
      resolve();
    };
    process.stdin.once('data', onData);
    process.stdin.resume();
  });
  const cancel = () => {
    if (onData) {
      process.stdin.off('data', onData);
      onData = null;
    }
  };
  return { promise, cancel };
}

async function waitForPlaywrightLogin(page: Page, context: BrowserContext, step: LoginStep): Promise<void> {
  console.log(`👉 [${step.name}] 尚未登入或 session 已被伺服器失效，請在開啟的視窗中手動登入（不用此平台可直接按 Enter 跳過）...`);

  const keyWaiter = createKeyPressWaiter();
  let polling = true;

  // 每 2 秒偵測一次是否登入成功（需同時具備 Cookie 且已離開登入牆）；按 Enter 可跳過此平台
  const skipped = await Promise.race([
    (async () => {
      while (polling) {
        try {
          if (await isActuallyLoggedIn(page, context, step)) return false;
        } catch {
          return true; // context 已關閉，結束輪詢
        }
        await new Promise(r => setTimeout(r, 2000));
      }
      return true;
    })(),
    keyWaiter.promise.then(() => true),
  ]);

  polling = false;
  keyWaiter.cancel();

  console.log(
    skipped && !(await isActuallyLoggedIn(page, context, step))
      ? `⏭️ [${step.name}] 已跳過。`
      : `✅ [${step.name}] 偵測到登入成功！`
  );
}

/**
 * 以純淨原生 Chrome 開啟同一個 `.chrome-profile/` 供使用者完成 Google/YouTube 登入，
 * 避免 Playwright 遠端控制觸發 Google「這個瀏覽器或應用程式可能有安全疑慮」封鎖。
 */
async function loginWithNativeChrome(
  chromePath: string,
  step: LoginStep
): Promise<{ context: BrowserContext; page: Page }> {
  const args = buildNativeChromeArgs(PROFILE_DIR, step.url);
  const child = spawn(chromePath, args, { stdio: 'ignore' });

  let spawnError: Error | null = null;
  const childExited = new Promise<'closed'>(resolve => {
    child.once('error', err => {
      spawnError = err;
      resolve('closed');
    });
    child.once('exit', () => resolve('closed'));
  });

  console.log(`👉 [${step.name}] 已以「純淨原生 Chrome」開啟 ${step.url}（無自動化標記，不會被 Google 擋）。`);
  if (process.platform === 'darwin') {
    console.log('   請在該視窗完成 Google 登入，完成後按「⌘Q 結束該 Chrome 視窗」，或回到終端機按 Enter（腳本會自動關閉該視窗並繼續；不用此平台可直接按 Enter 跳過）...');
  } else {
    console.log('   請在該視窗完成 Google 登入，完成後關閉該 Chrome 視窗，或回到終端機按 Enter 繼續（不用此平台可直接按 Enter 跳過）...');
  }

  const keyWaiter = createKeyPressWaiter();
  const outcome = await Promise.race([childExited, keyWaiter.promise.then(() => 'enter' as const)]);
  keyWaiter.cancel();

  if (spawnError) {
    console.error(`❌ 啟動純淨原生 Chrome 失敗: ${(spawnError as Error).message}`);
  } else if (outcome === 'enter' && child.exitCode === null && child.signalCode === null) {
    console.log('🔄 正在關閉純淨原生 Chrome 並寫回登入狀態...');
    await terminateChildProcess(child);
  }

  // 稍候 Chrome 完成釋放 profile SingletonLock 與寫入 Cookie 資料庫
  await new Promise(r => setTimeout(r, 500));

  const reopened = await openPersistentContext();
  await reopened.page.goto(step.url, { waitUntil: 'domcontentloaded' }).catch(() => {});
  await reopened.page.waitForTimeout(2500);

  console.log(
    (await isActuallyLoggedIn(reopened.page, reopened.context, step))
      ? `✅ [${step.name}] 偵測到登入成功！`
      : `⏭️ [${step.name}] 尚未完成登入，已跳過。`
  );

  return reopened;
}

export async function runLogin(): Promise<void> {
  console.log(`正在啟動瀏覽器（使用專屬常駐 profile: ${PROFILE_DIR}/，完全不影響日常 Chrome）...`);
  let { context, page } = await openPersistentContext();

  for (const step of LOGIN_STEPS) {
    console.log(`\n🔍 [${step.name}] 正在開啟 ${step.url} 驗證登入狀態...`);
    await page.goto(step.url, { waitUntil: 'domcontentloaded' }).catch(() => {});
    await page.waitForTimeout(2500);

    if (await isActuallyLoggedIn(page, context, step)) {
      console.log(`✅ [${step.name}] 驗證已登入，跳過。`);
      continue;
    }

    if (step.useNativeBrowser) {
      const chromePath = resolveChromeExecutable();
      if (chromePath) {
        console.log(`⚠️ [${step.name}] Google 會封鎖自動化瀏覽器登入，暫時關閉目前視窗並改以純淨原生 Chrome 開啟 ${PROFILE_DIR}/...`);
        await context.close();
        ({ context, page } = await loginWithNativeChrome(chromePath, step));
        continue;
      }
      console.warn(`⚠️ [${step.name}] 找不到系統原生 Chrome 執行檔，退回目前視窗登入（可設定 CHROME_EXECUTABLE_PATH 指定路徑，或改用 \`pnpm auth:yt\`）。`);
    }

    await waitForPlaywrightLogin(page, context, step);
  }

  console.log('\n正在儲存瀏覽器狀態 (Cookies, Session) 至 state.json...');
  await context.storageState({ path: 'state.json' });
  console.log('🎉 狀態已成功儲存！');
  console.log('📤 若要更新 GitHub Actions，請接著執行 `pnpm export-state` 並依指示更新 Secret。');
  console.log('💡 下次 Cookie 過期時再跑一次本指令即可：profile 裡的登入通常還活著，全程不用輸入帳密。');

  await context.close();
  process.exit(0);
}

if (require.main === module) {
  runLogin();
}
