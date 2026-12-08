import { chromium, type BrowserContext, type Page } from 'playwright';
import fs from 'fs';

export const PROFILE_DIR = '.chrome-profile';
export const YT_PROFILE_DIR = '.chrome-profile-yt';

export type Platform = 'facebook' | 'youtube' | 'instagram' | 'threads';

/** 檢查本機持久化 Chrome Profile（預設 .chrome-profile/）是否存在 */
export function hasBrowserProfile(profileDir: string = PROFILE_DIR): boolean {
  return fs.existsSync(profileDir);
}

/** 確保本機持久化 Chrome Profile 存在，缺失時印出明確提示並回傳 false */
export function ensureBrowserProfile(profileDir: string = PROFILE_DIR): boolean {
  if (!hasBrowserProfile(profileDir)) {
    const loginCmd = profileDir === YT_PROFILE_DIR ? 'pnpm login:yt' : 'pnpm login-social';
    console.error(`❌ 未找到瀏覽器設定檔 (${profileDir}/)，請先執行 \`${loginCmd}\` 登入。`);
    return false;
  }
  return true;
}

const PROFILE_IN_USE_PATTERNS = [
  /正於現有瀏覽器工作階段中開啟/,
  /正在现有的浏览器会话中打开/,
  /opening in existing browser session/i,
  /processsingleton/i,
  /profile appears to be in use/i,
  /singletonlock/i,
];

/** 判斷 Playwright 啟動錯誤是否為 Chrome profile 正被另一個實例鎖定佔用 */
export function isProfileInUseError(error: unknown): boolean {
  if (!error) return false;
  const parts: string[] = [];
  if (typeof error === 'string') {
    parts.push(error);
  } else if (typeof error === 'object') {
    const errObj = error as { message?: unknown; log?: unknown };
    if (typeof errObj.message === 'string') parts.push(errObj.message);
    if (Array.isArray(errObj.log)) {
      for (const entry of errObj.log) {
        if (typeof entry === 'string') parts.push(entry);
      }
    }
  }
  const combined = parts.join('\n');
  return PROFILE_IN_USE_PATTERNS.some(pattern => pattern.test(combined));
}

export class ProfileLockedError extends Error {
  readonly profileDir: string;

  constructor(profileDir: string) {
    super(`⚠️ ${profileDir}/ 正被另一個任務使用中，請等它結束後再重試。`);
    this.name = 'ProfileLockedError';
    this.profileDir = profileDir;
  }
}

interface Cookie {
  name: string;
  value?: string;
  domain: string;
  path?: string;
  expires: number;
  httpOnly?: boolean;
  secure?: boolean;
  sameSite?: 'Strict' | 'Lax' | 'None';
}

/** 各平台判斷「登入是否有效」的關鍵 Cookie */
const PLATFORM_AUTH_COOKIES: Record<Platform, { domainPattern: RegExp; names: string[] }> = {
  facebook: { domainPattern: /facebook\.com$/, names: ['c_user', 'xs'] },
  youtube: { domainPattern: /(youtube|google)\.com$/, names: ['SAPISID', '__Secure-3PAPISID'] },
  instagram: { domainPattern: /instagram\.com$/, names: ['sessionid'] },
  threads: { domainPattern: /threads\.(com|net)$/, names: ['sessionid'] },
};

/**
 * 評估一組 Cookie 在各平台的登入有效性（至少找到一個關鍵 Cookie 且全部未過期）。
 */
export function evaluateCookiesForPlatforms(
  cookies: Array<Pick<Cookie, 'name' | 'domain' | 'expires'>>,
  nowSec: number = Date.now() / 1000
): Record<Platform, boolean> {
  const result = {} as Record<Platform, boolean>;

  for (const [platform, rule] of Object.entries(PLATFORM_AUTH_COOKIES)) {
    const found = rule.names.map(name =>
      cookies.find(c => c.name === name && rule.domainPattern.test(c.domain.replace(/^\./, '')))
    );
    // 至少要找到一個關鍵 Cookie，且找到的全部都不能過期
    const anyFound = found.some(Boolean);
    const anyExpired = found.some(c => c && c.expires > 0 && c.expires < nowSec);
    result[platform as Platform] = anyFound && !anyExpired;
  }

  return result;
}

/**
 * 直接讀取開啟中的 BrowserContext 即時 Cookie（.chrome-profile 持久化模式），
 * 用於進平台第 0 秒快篩與導頁後驗證伺服器是否撤銷 Cookie。
 */
export async function getContextPlatformSessions(
  context: Pick<BrowserContext, 'cookies'>
): Promise<Record<Platform, boolean>> {
  const cookies = await context.cookies();
  return evaluateCookiesForPlatforms(cookies);
}

/**
 * 注入至每個頁面的初始化腳本：
 * 1. 防止 tsx / esbuild 編譯時注入的 __name 在 page.evaluate 瀏覽器環境中拋出 ReferenceError
 * 2. 改由 JS 隱藏 navigator.webdriver，取代會觸發 Chrome 警告列的 --disable-blink-features=AutomationControlled
 */
export const PAGE_INIT_SCRIPT = [
  'window.__name = (fn) => fn;',
  "Object.defineProperty(Navigator.prototype, 'webdriver', { get: () => undefined, configurable: true });",
].join('\n');

/** 組合 Chrome 啟動參數：僅在 Linux 環境加 --no-sandbox，macOS 本機保持完整沙盒且不傳入會觸發 Chrome 警告列的旗標 */
function getChromeArgs(): string[] {
  return process.platform === 'linux' ? ['--no-sandbox'] : [];
}

export interface BrowserSession {
  context: BrowserContext;
  page: Page;
  close: () => Promise<void>;
}

/**
 * 建立持久化 Chrome Profile Session（Meta 預設 `.chrome-profile/`；YouTube 可指定 `.chrome-profile-yt/`）：
 * 保留完整快取、IndexedDB 與裝置指紋，大幅延長登入壽命，
 * 且與使用者日常 Chrome 完全隔離互不干擾。
 */
export async function createSession(profileDir: string = PROFILE_DIR): Promise<BrowserSession> {
  const channel = process.env.BROWSER_CHANNEL || 'chrome';
  let context: BrowserContext;
  try {
    context = await chromium.launchPersistentContext(profileDir, {
      headless: process.env.HEADLESS === 'true',
      channel,
      chromiumSandbox: process.platform !== 'linux',
      args: getChromeArgs(),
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
  return {
    context,
    page,
    close: () => context.close(),
  };
}

/**
 * 安全建立持久化瀏覽器 Session：若目標 profile 正被另一個任務鎖定佔用，
 * 直接印出友善提示、設定 process.exitCode = 1 並回傳 null，不噴出一整串 Playwright stack trace。
 */
export async function openSessionSafely(
  profileDir: string = PROFILE_DIR
): Promise<BrowserSession | null> {
  try {
    return await createSession(profileDir);
  } catch (err) {
    if (err instanceof ProfileLockedError) {
      console.error(err.message);
      process.exitCode = 1;
      return null;
    }
    throw err;
  }
}

/** 從環境變數解析 URL 陣列 */
export function parseUrls(envVar: string): string[] {
  const str = process.env[envVar];
  if (!str || str.includes('your-target')) return [];
  return str.split(',').map(url => url.trim()).filter(url => url);
}

/**
 * 解析 CLI 傳入的 1-based 起始目標編號（例如 `pnpm like:ig 36` -> 回傳 36）。
 * - 未傳入時回傳 1（從第 1 個目標開始）
 * - 自動忽略 pnpm 可能傳入的 `--` 分隔符
 * - 若傳入非正整數則拋出清楚錯誤訊息
 */
export function parseStartIndexArg(argv: string[] = process.argv.slice(2)): number {
  const args = argv.filter(a => a !== '--');
  if (args.length === 0) return 1;

  const raw = args[0].trim();
  if (!/^\d+$/.test(raw)) {
    throw new Error(`起始目標編號必須為正整數（從 1 開始），收到: "${args[0]}"`);
  }
  const oneBased = parseInt(raw, 10);
  if (oneBased < 1) {
    throw new Error(`起始目標編號必須 >= 1，收到: ${oneBased}`);
  }
  return oneBased;
}

/**
 * 將 1-based 起始目標編號轉為安全的 0-based 陣列起點（預設 1 -> 0；若超過總數則回傳 total）。
 */
export function resolveStartOffset(total: number, startIndex: number = 1): number {
  if (!Number.isFinite(startIndex) || startIndex <= 1) return 0;
  return Math.min(Math.floor(startIndex) - 1, total);
}

/**
 * 每次按讚之間的「擬人化」隨機間隔（毫秒）。
 * 預設為 2~5 秒，可透過環境變數 DELAY_MIN_MS / DELAY_MAX_MS 調整。
 */
export function humanDelayMs(): number {
  const min = parseInt(process.env.DELAY_MIN_MS || '', 10) || 2000;
  const max = parseInt(process.env.DELAY_MAX_MS || '', 10) || 5000;
  const lo = Math.min(min, max);
  const hi = Math.max(min, max);
  return lo + Math.floor(Math.random() * (hi - lo + 1));
}

/** 在基準值附近加入 ±ratio 抖動，用於捲動距離、等待時間等原本寫死的數值。 */
export function jitter(baseMs: number, ratio = 0.4): number {
  const delta = baseMs * ratio;
  return Math.round(baseMs - delta + Math.random() * delta * 2);
}

/** 隨機睡眠一段時間（毫秒），供腳本插入不規律停頓。 */
export function sleep(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms));
}

/**
 * 產生本機時區的固定寬度時間戳（YYYY-MM-DD HH:mm:ss），
 * 方便在 launchd.log 中直接觀察每次按讚之間的實際秒數間隔。
 */
export function formatLogTimestamp(date: Date = new Date()): string {
  const pad = (n: number): string => String(n).padStart(2, '0');
  const year = date.getFullYear();
  const month = pad(date.getMonth() + 1);
  const day = pad(date.getDate());
  const hours = pad(date.getHours());
  const minutes = pad(date.getMinutes());
  const seconds = pad(date.getSeconds());
  return `${year}-${month}-${day} ${hours}:${minutes}:${seconds}`;
}

/** 連續幾個不同目標皆連線／載入失敗時判定為斷網並提早中止 */
export const MAX_CONSECUTIVE_NAV_FAILURES = 3;

export interface GotoRetryOptions {
  timeoutMs?: number;
  retries?: number;
  retryDelayMs?: number;
  /** 發生逾時重試前可執行的恢復動作（例如換新分頁）；若回傳新 Page 則改用新 Page 重試 */
  onRetry?: () => Promise<Pick<Page, 'goto'> | void>;
}

/**
 * 判斷是否為瀏覽器視窗／Context 已被關閉（例如使用者手動關掉 Chrome 視窗），此時不應重試或誤判為斷網。
 */
export function isBrowserClosedError(error: unknown): boolean {
  if (!error) return false;
  const msg = (error as { message?: string }).message || String(error);
  return /Target page, context or browser has been closed|Browser has been closed/i.test(msg);
}

/**
 * 判斷是否屬於導頁逾時或暫時性網路中斷（可重試或略過單一目標，不應直接炸毀整批任務）。
 */
export function isTransientNavigationError(error: unknown): boolean {
  if (!error || isBrowserClosedError(error)) return false;
  const err = error as { name?: string; message?: string };
  if (err.name === 'TimeoutError') return true;
  const msg = err.message || String(error);
  return /Timeout \d+ms exceeded|net::ERR_|Execution context was destroyed/i.test(msg);
}

/**
 * 帶自動重試的 page.goto：
 * - 單次預設 25 秒逾時
 * - 遇到 Timeout 或暫時性網路抖動時，先等 retryDelayMs（預設 3 秒）自動重試 1 次
 */
export async function gotoWithRetry(
  page: Pick<Page, 'goto'>,
  url: string,
  options: GotoRetryOptions = {}
): Promise<void> {
  const { timeoutMs = 25000, retries = 1, retryDelayMs = 3000, onRetry } = options;
  let activePage = page;
  let lastError: unknown;

  for (let attempt = 0; attempt <= retries; attempt++) {
    try {
      await activePage.goto(url, { waitUntil: 'domcontentloaded', timeout: timeoutMs });
      return;
    } catch (err) {
      lastError = err;
      if (!isTransientNavigationError(err) || attempt >= retries) {
        throw err;
      }
      console.warn(
        `[${formatLogTimestamp()}] 🔄 導覽逾時或網路瞬斷，${Math.round(retryDelayMs / 1000)} 秒後重試 (${attempt + 1}/${retries}): ${url}`
      );
      await sleep(retryDelayMs);
      if (onRetry) {
        const nextPage = await onRetry();
        if (nextPage) activePage = nextPage;
      }
    }
  }

  throw lastError;
}

/**
 * 導頁後快速輪詢等待「已登入導覽列／內容」或「登入牆／Checkpoint 轉址」任一出現：
 * - 只要伺服器撤銷 Session 跳出登入牆或轉址，250ms 內立即返回，不再傻等 10 秒貼文逾時
 * - 自動忽略 SPA 前端轉址過程中的短暫 context 重建錯誤
 */
export async function waitForPageSignals(
  page: Pick<Page, 'url' | '$'>,
  options: {
    readySelector: string;
    loginWallSelector: string;
    checkpointUrlPattern: RegExp;
    timeoutMs?: number;
    pollIntervalMs?: number;
  }
): Promise<void> {
  const {
    readySelector,
    loginWallSelector,
    checkpointUrlPattern,
    timeoutMs = 8000,
    pollIntervalMs = 250,
  } = options;
  const combinedSelector = `${readySelector}, ${loginWallSelector}`;
  const deadline = Date.now() + timeoutMs;

  while (Date.now() < deadline) {
    if (checkpointUrlPattern.test(page.url())) {
      return;
    }
    const found = await page.$(combinedSelector).catch(() => null);
    if (found) {
      return;
    }
    await sleep(pollIntervalMs);
  }
}

export interface PageAuthSignals {
  currentUrl: string;
  checkpointUrlPattern: RegExp;
  hasValidCookie: boolean;
  hasLoggedInNav: boolean;
  hasLoginWall: boolean;
}

export type PageAuthVerdict =
  | 'authenticated' // 明確已登入（Cookie 有效、無驗證轉址、有已登入導覽列且無登入牆）
  | 'checkpoint' // 明確觸發安全驗證或登入轉址（URL 命中 checkpoint/login）
  | 'logged_out' // 明確未登入（Cookie 已失效，或無導覽列且出現明確登入牆）
  | 'inconclusive'; // 畫面未完整載入或單一頁面異常（Cookie 有效且無登入牆，但也沒看到導覽列 -> 需二次確認，絕不直接誤判登出）

/**
 * 綜合 URL、Cookie、正向導覽列與反向登入牆訊號判定頁面登入狀態，杜絕單頁卡頓造成的假警報。
 */
export function classifyPageAuthState(signals: PageAuthSignals): PageAuthVerdict {
  const { currentUrl, checkpointUrlPattern, hasValidCookie, hasLoggedInNav, hasLoginWall } =
    signals;

  if (checkpointUrlPattern.test(currentUrl)) {
    return 'checkpoint';
  }
  if (!hasValidCookie) {
    return 'logged_out';
  }
  if (hasLoggedInNav && !hasLoginWall) {
    return 'authenticated';
  }
  if (!hasLoggedInNav && hasLoginWall) {
    return 'logged_out';
  }
  return 'inconclusive';
}

export interface InstagramLikeApiInspection {
  kind: 'success' | 'error' | 'unrelated';
  reason?: string;
}

/**
 * 解析 Instagram POST GraphQL / REST 按讚 API 回應：
 * - 捕捉真正的風控與頻率限制（HTTP 429/400/403、xig_media_like: null、5004002、feedback_required、spam）
 * - 識別後端明確按讚成功（HTTP 2xx 且 xig_media_like / xdt_mark_media_like 回傳物件或 /likes/ 回傳 status: "ok"）
 */
export function inspectInstagramLikeApiResponse(params: {
  url: string;
  status: number;
  bodyText: string;
}): InstagramLikeApiInspection {
  const { url, status, bodyText } = params;
  const isLikeEndpoint =
    url.includes('/api/graphql') || url.includes('/graphql/query') || url.includes('/likes/');
  if (!isLikeEndpoint) {
    return { kind: 'unrelated' };
  }

  if (status === 429 || status === 400 || status === 403) {
    return { kind: 'error', reason: `HTTP ${status}` };
  }

  if (
    bodyText.includes('"xig_media_like":null') ||
    bodyText.includes('"feedback_required"') ||
    bodyText.includes('"spam":true') ||
    bodyText.includes('5004002')
  ) {
    return {
      kind: 'error',
      reason: bodyText.includes('5004002')
        ? 'GraphQL 5004002 (xig_media_like: null 頻率限制)'
        : 'API 拒絕按讚 (feedback_required / spam)',
    };
  }

  if (status >= 200 && status < 300) {
    const isGraphqlLikeSuccess =
      /"xig_media_like"\s*:\s*\{/.test(bodyText) ||
      /"xdt_mark_media_like"\s*:\s*\{/.test(bodyText);
    const isRestLikeSuccess =
      url.includes('/likes/') && /"status"\s*:\s*"ok"/.test(bodyText);
    if (isGraphqlLikeSuccess || isRestLikeSuccess) {
      return { kind: 'success' };
    }
  }

  return { kind: 'unrelated' };
}

export interface InstagramLikeOutcome {
  confirmed: boolean;
  viaApiFallback: boolean;
  failureReason?: string;
}

/**
 * 綜合 UI 愛心狀態、畫面錯誤提示與後端 API 回應，判定 Instagram 按讚是否生效。
 * 若後端 API 已明確回傳按讚成功且無任何錯誤／提示，即使前端因舊貼文詳情覆蓋導致愛心短暫彈回白心，
 * 仍視為成功而非 Rate Limit，杜絕假風控誤停機。
 */
export function evaluateInstagramLikeOutcome(params: {
  afterLabel: string;
  hasErrorToast: boolean;
  apiError: string | null;
  apiSucceeded: boolean;
}): InstagramLikeOutcome {
  const { afterLabel, hasErrorToast, apiError, apiSucceeded } = params;

  if (apiError) {
    return { confirmed: false, viaApiFallback: false, failureReason: apiError };
  }
  if (hasErrorToast) {
    return {
      confirmed: false,
      viaApiFallback: false,
      failureReason: '畫面出現「發生錯誤，請再試一次 / 限制活動」提示',
    };
  }
  if (afterLabel === '收回讚' || afterLabel === 'Unlike') {
    return { confirmed: true, viaApiFallback: false };
  }
  if (apiSucceeded) {
    return { confirmed: true, viaApiFallback: true };
  }
  return {
    confirmed: false,
    viaApiFallback: false,
    failureReason: `愛心狀態被彈回 (${afterLabel})`,
  };
}

export interface OneShotWaiter<T> {
  /** 純事件驅動等待 notify(value) 觸發，或逾時 timeoutMs 後回傳 null（0 輪詢、自動 clearTimeout） */
  wait: (timeoutMs: number) => Promise<T | null>;
  /** 收到事件時立刻喚醒等待中的 Promise（若在 wait() 前就先抵達也會暫存不漏接） */
  notify: (value: T) => void;
  /** 取消等待並清除逾時計時器 */
  cancel: () => void;
}

export function createOneShotWaiter<T>(): OneShotWaiter<T> {
  let settled = false;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let resolveWait: ((value: T | null) => void) | null = null;
  let hasEarlyValue = false;
  let earlyValue: T | undefined;

  const finish = (value: T | null) => {
    if (settled) return;
    settled = true;
    if (timer) {
      clearTimeout(timer);
      timer = null;
    }
    if (resolveWait) {
      const fn = resolveWait;
      resolveWait = null;
      fn(value);
    }
  };

  return {
    notify(value: T) {
      if (settled) return;
      if (resolveWait) {
        finish(value);
      } else {
        hasEarlyValue = true;
        earlyValue = value;
      }
    },
    wait(timeoutMs: number): Promise<T | null> {
      if (hasEarlyValue) {
        settled = true;
        return Promise.resolve(earlyValue as T);
      }
      if (settled) {
        return Promise.resolve(null);
      }
      return new Promise(resolve => {
        resolveWait = resolve;
        timer = setTimeout(() => finish(null), timeoutMs);
      });
    },
    cancel() {
      finish(null);
    },
  };
}

export const UNAVAILABLE_PAGE_TEXT_RE =
  /目前無法查看此內容|此頁面目前無法使用|很抱歉，此頁面無法使用|頁面無法顯示|This content isn't available right now|This Page Isn't Available|Sorry, this page isn't available|This page isn't available|Profile isn't available/i;

/**
 * 判斷目標帳號頁面是否處於「改名／刪除／暫時停權」等無法查看狀態。
 * 防誤判保護：只要頁面已偵測到任何真實貼文或互動內容 (hasContent === true)，一律回傳 false，
 * 避免 KOL 轉發已刪除貼文或貼文內文提到相關字眼時被誤判跳過。
 */
export function isUnavailableProfilePage(params: {
  bodyText: string;
  hasContent: boolean;
}): boolean {
  if (params.hasContent) return false;
  return UNAVAILABLE_PAGE_TEXT_RE.test(params.bodyText);
}

/** 嚴格只匹配 YouTube 網頁版「按讚」API（排除 removelike 與 dislike） */
export const YOUTUBE_LIKE_API_URL_RE = /\/youtubei\/v1\/like\/like(?:\?|$)/;

/** 嚴格只匹配 YouTube 影音串流封包（googlevideo.com/videoplayback），不影響頁面 HTML/JS 與按讚 API */
export const YOUTUBE_MEDIA_STREAM_URL_RE =
  /^https?:\/\/[^/]*\.googlevideo\.com\/videoplayback(?:\?|$)/i;

/** 判斷是否為可安全攔截的 YouTube 背景影音串流請求，減少記憶體累積與導頁逾時 */
export function isYouTubeMediaStreamUrl(url: string): boolean {
  return YOUTUBE_MEDIA_STREAM_URL_RE.test(url);
}

/** YouTube 瀏覽器模式每累計導頁幾次就自動換新分頁以釋放 Chromium Renderer 記憶體 */
export const YT_TAB_RECYCLE_INTERVAL = 20;

/** 判斷是否達到應自動換新分頁的導頁門檻 */
export function shouldRecycleYouTubeTab(
  navigationsSinceRecycle: number,
  interval: number = YT_TAB_RECYCLE_INTERVAL
): boolean {
  return interval > 0 && navigationsSinceRecycle >= interval;
}

export interface YouTubeLikeApiInspection {
  kind: 'success' | 'error' | 'unrelated';
  reason?: string;
}

/**
 * 檢查 YouTube 網頁版按讚 API (`POST /youtubei/v1/like/like`) 的回應結果。
 */
export function inspectYouTubeLikeApiResponse(params: {
  url: string;
  status: number;
  bodyText?: string;
}): YouTubeLikeApiInspection {
  const { url, status, bodyText = '' } = params;
  if (!YOUTUBE_LIKE_API_URL_RE.test(url)) {
    return { kind: 'unrelated' };
  }
  if (status < 200 || status >= 300) {
    return { kind: 'error', reason: `HTTP ${status}` };
  }

  const trimmed = bodyText.trim();
  if (trimmed.startsWith('{')) {
    try {
      const parsed = JSON.parse(trimmed) as { error?: { message?: string; status?: string; code?: number } };
      if (parsed.error) {
        const detail = parsed.error.message || parsed.error.status || String(parsed.error.code || 'API error');
        return { kind: 'error', reason: detail };
      }
    } catch {
      // 非標準 JSON 時依 HTTP 2xx 視為成功
    }
  }

  return { kind: 'success' };
}

export interface YouTubeLikeOutcome {
  confirmed: boolean;
  shouldRetry: boolean;
  reason?: string;
}

/**
 * 綜合 YouTube 後端 `like/like` API 回應與點擊後按鈕 `aria-pressed` 狀態，判定按讚是否真正生效：
 * - 後端明確回錯誤 → 判定失敗且不盲目重試
 * - 後端明確回成功 → 確認按讚成功
 * - 未攔截到 API 回應但 UI 已為 `aria-pressed="true"` → 視為成功且絕不重試（避免誤按成收回讚）
 * - 未攔截到 API 回應且 UI 仍非 `"true"` → 判定點擊空包彈（例如尚未 hydration 或版面位移），允許重試
 */
export function evaluateYouTubeLikeOutcome(params: {
  apiResult: YouTubeLikeApiInspection | null;
  afterPressed: string | null;
}): YouTubeLikeOutcome {
  const { apiResult, afterPressed } = params;

  if (apiResult?.kind === 'error') {
    return {
      confirmed: false,
      shouldRetry: false,
      reason: `後端拒絕按讚 (${apiResult.reason || 'unknown'})`,
    };
  }

  if (apiResult?.kind === 'success') {
    return { confirmed: true, shouldRetry: false };
  }

  if (afterPressed === 'true') {
    return {
      confirmed: true,
      shouldRetry: false,
      reason: 'UI 已顯示按讚（未攔截到 API 回應）',
    };
  }

  return {
    confirmed: false,
    shouldRetry: true,
    reason: `點擊未生效（未收到 API 回應且 aria-pressed=${afterPressed ?? 'null'}）`,
  };
}

export interface FacebookLikeApiInspection {
  kind: 'success' | 'error' | 'unrelated';
  reason?: string;
}

const FB_LIKE_MUTATION_NAME_RE =
  /fb_api_req_friendly_name=[^&]*(?:FeedbackReact|CometUFIFeedbackReact|StoryLike)/i;

/**
 * 檢查 Facebook 後端 GraphQL (`POST /api/graphql`) 是否為按讚回應，以及其成功／風控失敗結果。
 * 結合 `postData` (`fb_api_req_friendly_name`) 與回應內容精準過濾，避免被背景通知／動態牆請求誤喚醒。
 */
export function inspectFacebookLikeApiResponse(params: {
  url: string;
  status: number;
  bodyText?: string;
  postData?: string | null;
}): FacebookLikeApiInspection {
  const { url, status, bodyText = '', postData = '' } = params;
  if (!url.includes('/api/graphql')) {
    return { kind: 'unrelated' };
  }

  const reqData = postData || '';
  const isLikeRequest = FB_LIKE_MUTATION_NAME_RE.test(reqData);
  const hasFriendlyName = /fb_api_req_friendly_name=/.test(reqData);

  if (status === 429) {
    return { kind: 'error', reason: 'HTTP 429' };
  }
  if ((status === 400 || status === 403) && (isLikeRequest || !hasFriendlyName)) {
    return { kind: 'error', reason: `HTTP ${status}` };
  }

  const hasBlockSignal =
    bodyText.includes('"sentry_block_data"') ||
    bodyText.includes('1404078') ||
    bodyText.includes('"code":368');
  if (hasBlockSignal && (isLikeRequest || !hasFriendlyName || bodyText.includes('"feedback_react"'))) {
    return {
      kind: 'error',
      reason: 'Facebook GraphQL 暫時封鎖操作 (sentry_block_data)',
    };
  }

  if (/"feedback_react"\s*:\s*null/.test(bodyText)) {
    return {
      kind: 'error',
      reason: 'Facebook GraphQL 按讚回應為 null (feedback_react: null)',
    };
  }

  if (status >= 200 && status < 300) {
    if (/"feedback_react"\s*:\s*\{/.test(bodyText)) {
      return { kind: 'success' };
    }
    if (isLikeRequest && /"errors"\s*:\s*\[/.test(bodyText)) {
      return { kind: 'error', reason: 'Facebook GraphQL 回傳錯誤 (errors)' };
    }
    if (isLikeRequest && /"data"\s*:\s*\{/.test(bodyText)) {
      return { kind: 'success' };
    }
  }

  return { kind: 'unrelated' };
}

export interface ThreadsLikeApiInspection {
  kind: 'success' | 'error' | 'unrelated';
  reason?: string;
}

const THREADS_LIKE_MUTATION_NAME_RE =
  /fb_api_req_friendly_name=[^&]*(?:BarcelonaLike|PostLike|MediaLike|MarkPostLike|LikeMutation)/i;

/**
 * 檢查 Threads 後端 GraphQL (`POST /api/graphql` 或 `/graphql/query`) 是否為按讚回應，以及其成功／風控失敗結果。
 */
export function inspectThreadsLikeApiResponse(params: {
  url: string;
  status: number;
  bodyText?: string;
  postData?: string | null;
}): ThreadsLikeApiInspection {
  const { url, status, bodyText = '', postData = '' } = params;
  if (!url.includes('/api/graphql') && !url.includes('/graphql/query')) {
    return { kind: 'unrelated' };
  }

  const reqData = postData || '';
  if (/fb_api_req_friendly_name=[^&]*Unlike/i.test(reqData)) {
    return { kind: 'unrelated' };
  }
  const isLikeRequest = THREADS_LIKE_MUTATION_NAME_RE.test(reqData);
  const hasFriendlyName = /fb_api_req_friendly_name=/.test(reqData);

  if (status === 429) {
    return { kind: 'error', reason: 'HTTP 429' };
  }
  if ((status === 400 || status === 403) && (isLikeRequest || !hasFriendlyName)) {
    return { kind: 'error', reason: `HTTP ${status}` };
  }

  if (
    bodyText.includes('"xdt_mark_post_like":null') ||
    bodyText.includes('"xdt_mark_media_like":null') ||
    bodyText.includes('"xig_media_like":null') ||
    bodyText.includes('"feedback_required"') ||
    bodyText.includes('"spam":true') ||
    bodyText.includes('5004002')
  ) {
    return {
      kind: 'error',
      reason: bodyText.includes('5004002')
        ? 'GraphQL 5004002 (頻率限制)'
        : 'API 拒絕按讚 (feedback_required / spam)',
    };
  }

  if (status >= 200 && status < 300) {
    const isGraphqlLikeSuccess =
      /"(?:xdt_mark_post_like|xdt_mark_media_like|xdt_like_media|xig_media_like)"\s*:\s*(?:\{|true|"[^"]+")/.test(
        bodyText
      );
    if (isGraphqlLikeSuccess) {
      return { kind: 'success' };
    }
    if (isLikeRequest && /"errors"\s*:\s*\[/.test(bodyText)) {
      return { kind: 'error', reason: 'Threads GraphQL 回傳錯誤 (errors)' };
    }
    if (isLikeRequest && /"data"\s*:\s*\{/.test(bodyText)) {
      return { kind: 'success' };
    }
  }

  return { kind: 'unrelated' };
}
