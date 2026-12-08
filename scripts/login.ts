import { spawn } from 'child_process';
import fs from 'fs';
import path from 'path';
import { chromium, type BrowserContext, type Page } from 'playwright';
import {
  PAGE_INIT_SCRIPT,
  PROFILE_DIR,
  YT_PROFILE_DIR,
  hasBrowserProfile,
  isProfileInUseError,
  ProfileLockedError,
} from './utils';

// 使用專用的常駐 Chrome profile（已被 .gitignore 排除）：
// - Meta 三平台（FB / IG / Threads）：.chrome-profile/
// - YouTube (Google)：.chrome-profile-yt/
// 兩者分開存放，讓 Meta 與 YouTube 瀏覽器任務可以同時執行互不鎖定，
// 且完全與你平常使用的 Chrome 隔離互不干擾。
// （無法直接用日常的 Chrome 視窗：Chrome 136+ 禁止對正式 profile 進行遠端控制）

export interface LoginStep {
  id: 'facebook' | 'instagram' | 'threads' | 'youtube';
  group: 'meta' | 'youtube';
  name: string;
  url: string;
  /** 該平台使用的持久化 Chrome profile 目錄 */
  profileDir: string;
  /** 判斷已登入的關鍵 Cookie（符合任一名稱即視為具備該 Cookie） */
  cookie: { domainPattern: RegExp; names: string[] };
  /**
   * 是否改以「純淨原生 Chrome」（不經 Playwright / CDP）進行手動登入：
   * Google 登入頁會封鎖自動化瀏覽器，因此 YouTube 需改以純淨原生 Chrome
   * 開啟專屬 .chrome-profile-yt/ 完成登入後，再接回 Playwright 驗證。
   */
  useNativeBrowser?: boolean;
}

export const LOGIN_STEPS: LoginStep[] = [
  {
    id: 'facebook',
    group: 'meta',
    name: 'Facebook',
    url: 'https://www.facebook.com',
    profileDir: PROFILE_DIR,
    cookie: { domainPattern: /facebook\.com$/, names: ['c_user'] },
  },
  {
    id: 'instagram',
    group: 'meta',
    name: 'Instagram',
    url: 'https://www.instagram.com',
    profileDir: PROFILE_DIR,
    cookie: { domainPattern: /instagram\.com$/, names: ['sessionid'] },
  },
  {
    id: 'threads',
    group: 'meta',
    name: 'Threads',
    url: 'https://www.threads.com',
    profileDir: PROFILE_DIR,
    cookie: { domainPattern: /threads\.(com|net)$/, names: ['sessionid'] },
  },
  {
    id: 'youtube',
    group: 'youtube',
    name: 'YouTube (Google)',
    url: 'https://www.youtube.com',
    profileDir: YT_PROFILE_DIR,
    cookie: { domainPattern: /(youtube|google)\.com$/, names: ['SAPISID', '__Secure-3PAPISID'] },
    useNativeBrowser: true,
  },
];

const LOGIN_TARGET_ALIASES: Record<string, Array<LoginStep['id']>> = {
  all: ['facebook', 'instagram', 'threads', 'youtube'],
  meta: ['facebook', 'instagram', 'threads'],
  fb: ['facebook'],
  facebook: ['facebook'],
  ig: ['instagram'],
  instagram: ['instagram'],
  threads: ['threads'],
  yt: ['youtube'],
  youtube: ['youtube'],
};

/** 依 CLI 參數篩選要登入/驗證的平台（省略時預設全部平台） */
export function selectLoginSteps(args: string[] = process.argv.slice(2)): LoginStep[] {
  const tokens = args.map(a => a.trim().toLowerCase()).filter(Boolean);
  if (tokens.length === 0) return [...LOGIN_STEPS];

  const selectedIds = new Set<LoginStep['id']>();
  for (const token of tokens) {
    const matched = LOGIN_TARGET_ALIASES[token];
    if (!matched) {
      throw new Error(
        `不支援的登入目標 "${token}"。可用參數：meta、yt（或 fb / ig / threads / youtube / all），省略則檢查全部平台。`
      );
    }
    for (const id of matched) {
      selectedIds.add(id);
    }
  }

  return LOGIN_STEPS.filter(step => selectedIds.has(step.id));
}

export interface ProfileStepGroup {
  profileDir: string;
  steps: LoginStep[];
}

/** 依 profileDir 將登入步驟分組並保留原始順序 */
export function groupStepsByProfile(steps: LoginStep[]): ProfileStepGroup[] {
  const groups = new Map<string, LoginStep[]>();
  for (const step of steps) {
    const existing = groups.get(step.profileDir);
    if (existing) {
      existing.push(step);
    } else {
      groups.set(step.profileDir, [step]);
    }
  }
  return Array.from(groups.entries()).map(([profileDir, groupSteps]) => ({
    profileDir,
    steps: groupSteps,
  }));
}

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

async function openPersistentContext(profileDir: string): Promise<{ context: BrowserContext; page: Page }> {
  let context: BrowserContext;
  try {
    context = await chromium.launchPersistentContext(profileDir, {
      headless: false,
      channel: 'chrome', // 使用系統 Chrome，避免自動化指紋與警告列
      chromiumSandbox: process.platform !== 'linux',
      args: process.platform === 'linux' ? ['--no-sandbox'] : [],
      locale: 'zh-TW',
      timezoneId: 'Asia/Taipei',
      viewport: { width: 1280, height: 900 },
    });
  } catch (err) {
    if (isProfileInUseError(err)) {
      throw new ProfileLockedError(profileDir);
    }
    throw err;
  }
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
 * 以純淨原生 Chrome 開啟該平台專屬 profile（例如 `.chrome-profile-yt/`）供使用者完成 Google/YouTube 登入，
 * 避免 Playwright 遠端控制觸發 Google「這個瀏覽器或應用程式可能有安全疑慮」封鎖。
 */
async function loginWithNativeChrome(
  chromePath: string,
  step: LoginStep
): Promise<{ context: BrowserContext; page: Page }> {
  const args = buildNativeChromeArgs(step.profileDir, step.url);
  const child = spawn(chromePath, args, { stdio: 'ignore' });

  let spawnError: Error | null = null;
  const childExited = new Promise<'closed'>(resolve => {
    child.once('error', err => {
      spawnError = err;
      resolve('closed');
    });
    child.once('exit', () => resolve('closed'));
  });

  console.log(`👉 [${step.name}] 已以「純淨原生 Chrome」開啟 ${step.url}（使用 ${step.profileDir}/，無自動化標記，不會被 Google 擋）。`);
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

  const reopened = await openPersistentContext(step.profileDir);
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
  let selectedSteps: LoginStep[];
  try {
    selectedSteps = selectLoginSteps();
  } catch (err) {
    console.error(`❌ ${(err as Error).message}`);
    process.exit(1);
    return;
  }

  const profileGroups = groupStepsByProfile(selectedSteps);

  try {
    for (const group of profileGroups) {
      const { profileDir, steps } = group;

      // 全新的原生瀏覽器 profile（例如首次建立 .chrome-profile-yt/）：直接開純淨原生 Chrome 登入，省去多開一次 Playwright
      if (steps.length === 1 && steps[0].useNativeBrowser && !hasBrowserProfile(profileDir)) {
        const chromePath = resolveChromeExecutable();
        if (chromePath) {
          console.log(`\n🆕 [${steps[0].name}] 尚未建立 ${profileDir}/，直接以純淨原生 Chrome 開啟供您登入...`);
          const reopened = await loginWithNativeChrome(chromePath, steps[0]);
          await reopened.context.close();
          continue;
        }
      }

      console.log(`\n正在啟動瀏覽器（使用專屬常駐 profile: ${profileDir}/，完全不影響日常 Chrome）...`);
      let { context, page } = await openPersistentContext(profileDir);

      try {
        for (const step of steps) {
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
              console.log(`⚠️ [${step.name}] Google 會封鎖自動化瀏覽器登入，暫時關閉目前視窗並改以純淨原生 Chrome 開啟 ${profileDir}/...`);
              await context.close();
              ({ context, page } = await loginWithNativeChrome(chromePath, step));
              continue;
            }
            console.warn(`⚠️ [${step.name}] 找不到系統原生 Chrome 執行檔，退回目前視窗登入（可設定 CHROME_EXECUTABLE_PATH 指定路徑，或改用 \`pnpm auth:yt\`）。`);
          }

          await waitForPlaywrightLogin(page, context, step);
        }
      } finally {
        await context.close().catch(() => {});
      }
    }
  } catch (err) {
    if (err instanceof ProfileLockedError) {
      console.error(`\n${err.message}`);
      process.exit(1);
      return;
    }
    throw err;
  }

  const savedDirs = profileGroups.map(g => `${g.profileDir}/`).join('、');
  console.log(`\n🎉 所有指定平台驗證完成！登入狀態已保存在專屬 profile (${savedDirs}) 中。`);
  console.log('💡 下次 Cookie 過期時再跑一次本指令即可：profile 裡的登入通常還活著，全程不用輸入帳密。');
  process.exit(0);
}

if (require.main === module) {
  runLogin();
}
