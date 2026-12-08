import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import fs from 'fs';

const { launchPersistentContextMock } = vi.hoisted(() => ({
  launchPersistentContextMock: vi.fn(),
}));

vi.mock('playwright', () => ({
  chromium: {
    launchPersistentContext: launchPersistentContextMock,
  },
}));

import {
  PROFILE_DIR,
  YT_PROFILE_DIR,
  PAGE_INIT_SCRIPT,
  hasBrowserProfile,
  ensureBrowserProfile,
  isProfileInUseError,
  ProfileLockedError,
  evaluateCookiesForPlatforms,
  getContextPlatformSessions,
  createSession,
  openSessionSafely,
  parseUrls,
  parseStartIndexArg,
  resolveStartOffset,
  humanDelayMs,
  jitter,
  sleep,
  formatLogTimestamp,
  isBrowserClosedError,
  isTransientNavigationError,
  gotoWithRetry,
  waitForPageSignals,
  classifyPageAuthState,
  inspectInstagramLikeApiResponse,
  inspectFacebookLikeApiResponse,
  inspectThreadsLikeApiResponse,
  evaluateInstagramLikeOutcome,
  createOneShotWaiter,
  isUnavailableProfilePage,
  inspectYouTubeLikeApiResponse,
  evaluateYouTubeLikeOutcome,
  isYouTubeMediaStreamUrl,
  shouldRecycleYouTubeTab,
  YT_TAB_RECYCLE_INTERVAL,
} from '../scripts/utils';

describe('scripts/utils', () => {
  const originalEnv = { ...process.env };
  const originalPlatform = process.platform;

  beforeEach(() => {
    process.env = { ...originalEnv };
    vi.spyOn(console, 'error').mockImplementation(() => {});
  });

  afterEach(() => {
    process.env = { ...originalEnv };
    Object.defineProperty(process, 'platform', { value: originalPlatform });
    vi.useRealTimers();
  });

  describe('hasBrowserProfile & ensureBrowserProfile', () => {
    it('returns true when .chrome-profile exists', () => {
      vi.spyOn(fs, 'existsSync').mockImplementation((p) => p === PROFILE_DIR);
      expect(hasBrowserProfile()).toBe(true);
      expect(ensureBrowserProfile()).toBe(true);
    });

    it('returns false and logs pnpm login-social when Meta profile does not exist', () => {
      vi.spyOn(fs, 'existsSync').mockReturnValue(false);
      expect(hasBrowserProfile()).toBe(false);
      expect(ensureBrowserProfile()).toBe(false);
      expect(console.error).toHaveBeenCalledWith(expect.stringContaining('pnpm login-social'));
    });

    it('checks YT_PROFILE_DIR independently and logs pnpm login:yt when missing', () => {
      vi.spyOn(fs, 'existsSync').mockImplementation((p) => p === PROFILE_DIR);
      expect(hasBrowserProfile(YT_PROFILE_DIR)).toBe(false);
      expect(ensureBrowserProfile(YT_PROFILE_DIR)).toBe(false);
      expect(console.error).toHaveBeenCalledWith(expect.stringContaining('pnpm login:yt'));
      expect(console.error).toHaveBeenCalledWith(expect.stringContaining(YT_PROFILE_DIR));
    });
  });

  describe('isProfileInUseError & ProfileLockedError', () => {
    it('detects zh-TW, en, and ProcessSingleton profile lock errors from message or Playwright log array', () => {
      expect(isProfileInUseError(new Error('[pid=1][out] 正於現有瀏覽器工作階段中開啟。'))).toBe(true);
      expect(isProfileInUseError(new Error('Opening in existing browser session.'))).toBe(true);
      expect(isProfileInUseError('ProcessSingleton: profile appears to be in use')).toBe(true);
      expect(
        isProfileInUseError({
          message: 'Target page, context or browser has been closed',
          log: ['  - [pid=1][out] 正於現有瀏覽器工作階段中開啟。'],
        })
      ).toBe(true);
    });

    it('returns false for unrelated or empty errors', () => {
      expect(isProfileInUseError(null)).toBe(false);
      expect(isProfileInUseError(undefined)).toBe(false);
      expect(isProfileInUseError(new Error('net::ERR_INTERNET_DISCONNECTED'))).toBe(false);
    });
  });

  describe('createSession', () => {
    it('launches persistent Chrome profile without warning-bar flags on macOS and injects PAGE_INIT_SCRIPT', async () => {
      Object.defineProperty(process, 'platform', { value: 'darwin' });
      delete process.env.HEADLESS;
      delete process.env.BROWSER_CHANNEL;
      const fakePage = { id: 'existing-page' };
      const fakeContext = {
        addInitScript: vi.fn().mockResolvedValue(undefined),
        pages: vi.fn().mockReturnValue([fakePage]),
        newPage: vi.fn(),
        close: vi.fn().mockResolvedValue(undefined),
      };
      launchPersistentContextMock.mockResolvedValue(fakeContext);

      const session = await createSession();
      expect(launchPersistentContextMock).toHaveBeenCalledWith(PROFILE_DIR, {
        headless: false,
        channel: 'chrome',
        chromiumSandbox: true,
        args: [],
        locale: 'zh-TW',
        timezoneId: 'Asia/Taipei',
        viewport: { width: 1280, height: 900 },
      });
      expect(fakeContext.addInitScript).toHaveBeenCalledWith(PAGE_INIT_SCRIPT);
      expect(PAGE_INIT_SCRIPT).toContain('window.__name');
      expect(PAGE_INIT_SCRIPT).toContain('webdriver');
      expect(session.context).toBe(fakeContext);
      expect(session.page).toBe(fakePage);
      await session.close();
      expect(fakeContext.close).toHaveBeenCalledOnce();
    });

    it('passes --no-sandbox and disables chromiumSandbox on Linux and creates a page when pages() is empty', async () => {
      Object.defineProperty(process, 'platform', { value: 'linux' });
      process.env.HEADLESS = 'true';
      process.env.BROWSER_CHANNEL = 'chromium';
      const createdPage = { id: 'new-page' };
      const fakeContext = {
        addInitScript: vi.fn().mockResolvedValue(undefined),
        pages: vi.fn().mockReturnValue([]),
        newPage: vi.fn().mockResolvedValue(createdPage),
        close: vi.fn().mockResolvedValue(undefined),
      };
      launchPersistentContextMock.mockResolvedValue(fakeContext);

      const session = await createSession();
      expect(launchPersistentContextMock).toHaveBeenCalledWith(PROFILE_DIR, {
        headless: true,
        channel: 'chromium',
        chromiumSandbox: false,
        args: ['--no-sandbox'],
        locale: 'zh-TW',
        timezoneId: 'Asia/Taipei',
        viewport: { width: 1280, height: 900 },
      });
      expect(session.page).toBe(createdPage);
    });

    it('supports launching a custom profile directory (YT_PROFILE_DIR)', async () => {
      const fakePage = { id: 'yt-page' };
      const fakeContext = {
        addInitScript: vi.fn().mockResolvedValue(undefined),
        pages: vi.fn().mockReturnValue([fakePage]),
        newPage: vi.fn(),
        close: vi.fn().mockResolvedValue(undefined),
      };
      launchPersistentContextMock.mockResolvedValue(fakeContext);

      await createSession(YT_PROFILE_DIR);
      expect(launchPersistentContextMock).toHaveBeenCalledWith(
        YT_PROFILE_DIR,
        expect.objectContaining({ locale: 'zh-TW' }),
      );
    });

    it('converts Playwright profile-in-use launch failure into friendly ProfileLockedError', async () => {
      const playwrightErr = Object.assign(
        new Error('browserType.launchPersistentContext: Target page, context or browser has been closed'),
        { log: ['  - [pid=89598][out] 正於現有瀏覽器工作階段中開啟。'] },
      );
      launchPersistentContextMock.mockRejectedValue(playwrightErr);

      await expect(createSession(YT_PROFILE_DIR)).rejects.toBeInstanceOf(ProfileLockedError);
      await expect(createSession(YT_PROFILE_DIR)).rejects.toThrow(
        `⚠️ ${YT_PROFILE_DIR}/ 正被另一個任務使用中，請等它結束後再重試。`,
      );
    });

    it('rethrows non-lock launch errors unchanged', async () => {
      const otherErr = new Error('Executable does not exist');
      launchPersistentContextMock.mockRejectedValue(otherErr);

      await expect(createSession()).rejects.toBe(otherErr);
    });
  });

  describe('openSessionSafely', () => {
    const originalExitCode = process.exitCode;

    afterEach(() => {
      process.exitCode = originalExitCode;
    });

    it('returns session when launch succeeds', async () => {
      const fakePage = { id: 'ok' };
      const fakeContext = {
        addInitScript: vi.fn().mockResolvedValue(undefined),
        pages: vi.fn().mockReturnValue([fakePage]),
        close: vi.fn().mockResolvedValue(undefined),
      };
      launchPersistentContextMock.mockResolvedValue(fakeContext);

      const session = await openSessionSafely(PROFILE_DIR);
      expect(session?.page).toBe(fakePage);
    });

    it('logs friendly error, sets exitCode = 1, and returns null when profile is locked', async () => {
      process.exitCode = undefined;
      launchPersistentContextMock.mockRejectedValue(
        new Error('Opening in existing browser session.'),
      );

      const session = await openSessionSafely(PROFILE_DIR);
      expect(session).toBeNull();
      expect(process.exitCode).toBe(1);
      expect(console.error).toHaveBeenCalledWith(
        `⚠️ ${PROFILE_DIR}/ 正被另一個任務使用中，請等它結束後再重試。`,
      );
    });

    it('rethrows unexpected non-lock errors', async () => {
      const err = new Error('disk full');
      launchPersistentContextMock.mockRejectedValue(err);
      await expect(openSessionSafely(PROFILE_DIR)).rejects.toBe(err);
    });
  });

  describe('parseUrls', () => {
    it('splits, trims, and filters empty values', () => {
      process.env.TEST_URLS = ' https://a.com , , https://b.com/path ';
      expect(parseUrls('TEST_URLS')).toEqual(['https://a.com', 'https://b.com/path']);
    });

    it('returns empty array when env var is missing or contains placeholder', () => {
      delete process.env.TEST_URLS;
      expect(parseUrls('TEST_URLS')).toEqual([]);

      process.env.TEST_URLS = 'https://facebook.com/your-target-page';
      expect(parseUrls('TEST_URLS')).toEqual([]);
    });
  });

  describe('parseStartIndexArg & resolveStartOffset', () => {
    it('defaults to 1 when no CLI arg is given and parses valid 1-based positive integers', () => {
      expect(parseStartIndexArg([])).toBe(1);
      expect(parseStartIndexArg(['--'])).toBe(1);
      expect(parseStartIndexArg(['36'])).toBe(36);
      expect(parseStartIndexArg(['--', '12'])).toBe(12);
    });

    it('throws clear error on 0, negative numbers, or non-numeric input', () => {
      expect(() => parseStartIndexArg(['0'])).toThrow('>= 1');
      expect(() => parseStartIndexArg(['-5'])).toThrow('正整數');
      expect(() => parseStartIndexArg(['abc'])).toThrow('正整數');
    });

    it('converts 1-based startIndex to bounded 0-based offset', () => {
      expect(resolveStartOffset(86)).toBe(0);
      expect(resolveStartOffset(86, 1)).toBe(0);
      expect(resolveStartOffset(86, 36)).toBe(35);
      expect(resolveStartOffset(86, 999)).toBe(86);
      expect(resolveStartOffset(86, Number.NaN)).toBe(0);
    });
  });

  describe('humanDelayMs, jitter, sleep', () => {
    it('returns default 2000~5000ms delay when env vars are unset', () => {
      delete process.env.DELAY_MIN_MS;
      delete process.env.DELAY_MAX_MS;
      vi.spyOn(Math, 'random').mockReturnValue(0);
      expect(humanDelayMs()).toBe(2000);

      vi.spyOn(Math, 'random').mockReturnValue(0.999999);
      expect(humanDelayMs()).toBe(5000);
    });

    it('handles swapped DELAY_MIN_MS and DELAY_MAX_MS gracefully', () => {
      process.env.DELAY_MIN_MS = '3000';
      process.env.DELAY_MAX_MS = '1000';
      vi.spyOn(Math, 'random').mockReturnValue(0.5);
      expect(humanDelayMs()).toBe(2000);
    });

    it('applies ±ratio jitter around baseMs', () => {
      vi.spyOn(Math, 'random').mockReturnValue(0);
      expect(jitter(1000, 0.4)).toBe(600);

      vi.spyOn(Math, 'random').mockReturnValue(1);
      expect(jitter(1000, 0.4)).toBe(1400);

      vi.spyOn(Math, 'random').mockReturnValue(0.5);
      expect(jitter(1000)).toBe(1000);
    });

    it('resolves sleep after specified ms', async () => {
      vi.useFakeTimers();
      const promise = sleep(250);
      vi.advanceTimersByTime(250);
      await expect(promise).resolves.toBeUndefined();
    });
  });

  describe('formatLogTimestamp', () => {
    it('formats a Date as zero-padded YYYY-MM-DD HH:mm:ss in local time', () => {
      const date = new Date(2026, 2, 5, 8, 4, 9); // 2026-03-05 08:04:09 local
      expect(formatLogTimestamp(date)).toBe('2026-03-05 08:04:09');
    });

    it('handles double-digit months, days, and afternoon 24-hour times', () => {
      const date = new Date(2026, 10, 28, 16, 35, 59); // 2026-11-28 16:35:59 local
      expect(formatLogTimestamp(date)).toBe('2026-11-28 16:35:59');
    });

    it('defaults to the current time when no argument is provided', () => {
      vi.useFakeTimers();
      vi.setSystemTime(new Date(2026, 10, 28, 9, 0, 5));
      expect(formatLogTimestamp()).toBe('2026-11-28 09:00:05');
    });
  });

  describe('evaluateCookiesForPlatforms & getContextPlatformSessions', () => {
    it('evaluates live BrowserContext cookies via getContextPlatformSessions', async () => {
      const future = Math.floor(Date.now() / 1000) + 3600;
      const fakeContext = {
        cookies: vi.fn().mockResolvedValue([
          { name: 'c_user', domain: '.facebook.com', expires: future },
          { name: 'xs', domain: '.facebook.com', expires: future },
          { name: 'sessionid', domain: '.instagram.com', expires: future },
        ]),
      };

      const status = await getContextPlatformSessions(fakeContext as any);
      expect(status).toEqual({
        facebook: true,
        youtube: false,
        instagram: true,
        threads: false,
      });
    });

    it('supports explicit nowSec in evaluateCookiesForPlatforms', () => {
      const status = evaluateCookiesForPlatforms(
        [{ name: 'sessionid', domain: '.instagram.com', expires: 1000 }],
        2000
      );
      expect(status.instagram).toBe(false);
    });
  });

  describe('isTransientNavigationError & gotoWithRetry', () => {
    it('classifies TimeoutError and net::ERR_ errors as transient while separating browser-closed errors', () => {
      expect(isBrowserClosedError(null)).toBe(false);
      expect(
        isBrowserClosedError(new Error('Target page, context or browser has been closed'))
      ).toBe(true);
      expect(
        isTransientNavigationError(new Error('Target page, context or browser has been closed'))
      ).toBe(false);
      expect(isTransientNavigationError(null)).toBe(false);
      expect(isTransientNavigationError({ name: 'TimeoutError', message: 'timed out' })).toBe(true);
      expect(isTransientNavigationError(new Error('page.goto: Timeout 25000ms exceeded.'))).toBe(
        true
      );
      expect(isTransientNavigationError(new Error('net::ERR_NETWORK_CHANGED'))).toBe(true);
      expect(isTransientNavigationError('plain string non-transient')).toBe(false);
      expect(isTransientNavigationError(new Error('SyntaxError: invalid selector'))).toBe(false);
    });

    it('succeeds on first attempt without retrying', async () => {
      const gotoMock = vi.fn().mockResolvedValue(undefined);
      await gotoWithRetry({ goto: gotoMock } as any, 'https://example.com');
      expect(gotoMock).toHaveBeenCalledOnce();
      expect(gotoMock).toHaveBeenCalledWith('https://example.com', {
        waitUntil: 'domcontentloaded',
        timeout: 25000,
      });
    });

    it('retries once on transient TimeoutError and succeeds', async () => {
      vi.spyOn(console, 'warn').mockImplementation(() => {});
      const timeoutErr = Object.assign(new Error('Timeout 25000ms exceeded'), {
        name: 'TimeoutError',
      });
      const gotoMock = vi
        .fn()
        .mockRejectedValueOnce(timeoutErr)
        .mockResolvedValueOnce(undefined);

      await gotoWithRetry({ goto: gotoMock } as any, 'https://example.com', {
        timeoutMs: 10000,
        retries: 1,
        retryDelayMs: 5,
      });
      expect(gotoMock).toHaveBeenCalledTimes(2);
    });

    it('throws immediately without retrying on non-transient errors', async () => {
      const fatalErr = new Error('Protocol error: invalid URL');
      const gotoMock = vi.fn().mockRejectedValue(fatalErr);

      await expect(
        gotoWithRetry({ goto: gotoMock } as any, 'bad://url', { retries: 2, retryDelayMs: 5 })
      ).rejects.toThrow('Protocol error: invalid URL');
      expect(gotoMock).toHaveBeenCalledOnce();
    });

    it('rethrows after exhausting all retries on persistent transient errors', async () => {
      vi.spyOn(console, 'warn').mockImplementation(() => {});
      const netErr = new Error('net::ERR_INTERNET_DISCONNECTED');
      const gotoMock = vi.fn().mockRejectedValue(netErr);

      await expect(
        gotoWithRetry({ goto: gotoMock } as any, 'https://example.com', {
          retries: 1,
          retryDelayMs: 5,
        })
      ).rejects.toThrow('net::ERR_INTERNET_DISCONNECTED');
      expect(gotoMock).toHaveBeenCalledTimes(2);
    });
  });

  describe('waitForPageSignals', () => {
    it('returns immediately when URL already matches checkpointUrlPattern', async () => {
      const queryMock = vi.fn();
      await waitForPageSignals(
        { url: () => 'https://www.instagram.com/accounts/login/', $: queryMock } as any,
        {
          readySelector: '.nav',
          loginWallSelector: '.login',
          checkpointUrlPattern: /\/accounts\/login/i,
          timeoutMs: 500,
          pollIntervalMs: 10,
        }
      );
      expect(queryMock).not.toHaveBeenCalled();
    });

    it('survives mid-navigation query rejections and resolves once selector appears', async () => {
      const queryMock = vi
        .fn()
        .mockRejectedValueOnce(new Error('Execution context was destroyed'))
        .mockResolvedValueOnce(null)
        .mockResolvedValueOnce({ el: true });

      await waitForPageSignals(
        { url: () => 'https://www.instagram.com/target_kol_1/', $: queryMock } as any,
        {
          readySelector: '.nav',
          loginWallSelector: '.login',
          checkpointUrlPattern: /\/accounts\/login/i,
          timeoutMs: 500,
          pollIntervalMs: 5,
        }
      );
      expect(queryMock).toHaveBeenCalledTimes(3);
    });

    it('returns cleanly when timeout expires without signals', async () => {
      const queryMock = vi.fn().mockResolvedValue(null);
      await waitForPageSignals(
        { url: () => 'https://www.instagram.com/target_kol_2/', $: queryMock } as any,
        {
          readySelector: '.nav',
          loginWallSelector: '.login',
          checkpointUrlPattern: /\/accounts\/login/i,
          timeoutMs: 25,
          pollIntervalMs: 10,
        }
      );
      expect(queryMock).toHaveBeenCalled();
    });
  });

  describe('classifyPageAuthState', () => {
    const checkpointRe = /\/(challenge|accounts\/login|checkpoint|two_factor)\b/i;

    it('returns checkpoint when URL matches security/login redirect', () => {
      expect(
        classifyPageAuthState({
          currentUrl: 'https://www.instagram.com/challenge/123',
          checkpointUrlPattern: checkpointRe,
          hasValidCookie: true,
          hasLoggedInNav: false,
          hasLoginWall: false,
        })
      ).toBe('checkpoint');
    });

    it('returns logged_out when browser cookie is missing or expired', () => {
      expect(
        classifyPageAuthState({
          currentUrl: 'https://www.instagram.com/target_kol_1/',
          checkpointUrlPattern: checkpointRe,
          hasValidCookie: false,
          hasLoggedInNav: true,
          hasLoginWall: false,
        })
      ).toBe('logged_out');
    });

    it('returns authenticated when cookie is valid, nav is present, and no login wall exists', () => {
      expect(
        classifyPageAuthState({
          currentUrl: 'https://www.instagram.com/target_kol_1/',
          checkpointUrlPattern: checkpointRe,
          hasValidCookie: true,
          hasLoggedInNav: true,
          hasLoginWall: false,
        })
      ).toBe('authenticated');
    });

    it('returns logged_out when nav is absent and login wall is visible', () => {
      expect(
        classifyPageAuthState({
          currentUrl: 'https://www.instagram.com/target_kol_1/',
          checkpointUrlPattern: checkpointRe,
          hasValidCookie: true,
          hasLoggedInNav: false,
          hasLoginWall: true,
        })
      ).toBe('logged_out');
    });

    it('returns inconclusive (never false-positive logged_out) when page is blank/stalled without login wall', () => {
      expect(
        classifyPageAuthState({
          currentUrl: 'https://www.instagram.com/target_kol_2/',
          checkpointUrlPattern: checkpointRe,
          hasValidCookie: true,
          hasLoggedInNav: false,
          hasLoginWall: false,
        })
      ).toBe('inconclusive');
    });
  });

  describe('inspectInstagramLikeApiResponse & evaluateInstagramLikeOutcome', () => {
    it('detects GraphQL and REST like successes', () => {
      expect(
        inspectInstagramLikeApiResponse({
          url: 'https://www.instagram.com/graphql/query',
          status: 200,
          bodyText: '{"data":{"xig_media_like":{"id":"123"}}}',
        })
      ).toEqual({ kind: 'success' });

      expect(
        inspectInstagramLikeApiResponse({
          url: 'https://www.instagram.com/api/v1/web/likes/123/like/',
          status: 200,
          bodyText: '{"status":"ok"}',
        })
      ).toEqual({ kind: 'success' });
    });

    it('detects HTTP and GraphQL rate-limit / spam errors', () => {
      expect(
        inspectInstagramLikeApiResponse({
          url: 'https://www.instagram.com/api/graphql',
          status: 429,
          bodyText: '',
        })
      ).toEqual({ kind: 'error', reason: 'HTTP 429' });

      expect(
        inspectInstagramLikeApiResponse({
          url: 'https://www.instagram.com/api/graphql',
          status: 200,
          bodyText: '{"data":{"xig_media_like":null},"errors":[{"code":5004002}]}',
        })
      ).toEqual({ kind: 'error', reason: 'GraphQL 5004002 (xig_media_like: null 頻率限制)' });

      expect(
        inspectInstagramLikeApiResponse({
          url: 'https://www.instagram.com/api/graphql',
          status: 200,
          bodyText: '{"feedback_required":true}',
        })
      ).toEqual({ kind: 'error', reason: 'API 拒絕按讚 (feedback_required / spam)' });
    });

    it('ignores unrelated endpoints or unrelated GraphQL queries', () => {
      expect(
        inspectInstagramLikeApiResponse({
          url: 'https://www.instagram.com/logging_client_events',
          status: 200,
          bodyText: '{"status":"ok"}',
        })
      ).toEqual({ kind: 'unrelated' });

      expect(
        inspectInstagramLikeApiResponse({
          url: 'https://www.instagram.com/api/graphql',
          status: 200,
          bodyText: '{"data":{"user":{"username":"abc"}}}',
        })
      ).toEqual({ kind: 'unrelated' });
    });

    it('confirms like via backend API fallback when UI transiently bounces without errors', () => {
      expect(
        evaluateInstagramLikeOutcome({
          afterLabel: '讚',
          hasErrorToast: false,
          apiError: null,
          apiSucceeded: true,
        })
      ).toEqual({ confirmed: true, viaApiFallback: true });
    });

    it('confirms normal UI like and still rejects true API errors, error toasts, or unconfirmed bounces', () => {
      expect(
        evaluateInstagramLikeOutcome({
          afterLabel: '收回讚',
          hasErrorToast: false,
          apiError: null,
          apiSucceeded: false,
        })
      ).toEqual({ confirmed: true, viaApiFallback: false });

      expect(
        evaluateInstagramLikeOutcome({
          afterLabel: '收回讚',
          hasErrorToast: false,
          apiError: 'HTTP 429',
          apiSucceeded: true,
        })
      ).toEqual({ confirmed: false, viaApiFallback: false, failureReason: 'HTTP 429' });

      expect(
        evaluateInstagramLikeOutcome({
          afterLabel: '讚',
          hasErrorToast: true,
          apiError: null,
          apiSucceeded: true,
        })
      ).toEqual({
        confirmed: false,
        viaApiFallback: false,
        failureReason: '畫面出現「發生錯誤，請再試一次 / 限制活動」提示',
      });

      expect(
        evaluateInstagramLikeOutcome({
          afterLabel: '讚',
          hasErrorToast: false,
          apiError: null,
          apiSucceeded: false,
        })
      ).toEqual({
        confirmed: false,
        viaApiFallback: false,
        failureReason: '愛心狀態被彈回 (讚)',
      });
    });
  });

  describe('createOneShotWaiter', () => {
    it('resolves immediately upon notify without polling and ignores subsequent calls', async () => {
      const waiter = createOneShotWaiter<string>();
      const pending = waiter.wait(500);
      waiter.notify('ok');
      waiter.notify('second-ignored');
      await expect(pending).resolves.toBe('ok');
    });

    it('buffers early notify that arrives before wait() is called', async () => {
      const waiter = createOneShotWaiter<string>();
      waiter.notify('early-response');
      await expect(waiter.wait(500)).resolves.toBe('early-response');
    });

    it('resolves null on timeout when no notify arrives', async () => {
      const waiter = createOneShotWaiter<string>();
      await expect(waiter.wait(20)).resolves.toBeNull();
    });

    it('resolves null immediately when cancelled before or during wait', async () => {
      const waiter1 = createOneShotWaiter<string>();
      const pending = waiter1.wait(500);
      waiter1.cancel();
      await expect(pending).resolves.toBeNull();

      const waiter2 = createOneShotWaiter<string>();
      waiter2.cancel();
      await expect(waiter2.wait(500)).resolves.toBeNull();
    });
  });

  describe('isUnavailableProfilePage', () => {
    it('detects Chinese and English unavailable profile pages across FB, IG, and Threads when no content exists', () => {
      const samples = [
        '目前無法查看此內容\n會發生這種情況，通常是因為擁有者僅與一小群用戶分享內容',
        '此頁面目前無法使用',
        '很抱歉，此頁面無法使用。',
        '頁面無法顯示',
        "This content isn't available right now",
        "This Page Isn't Available",
        "Sorry, this page isn't available.",
        "This page isn't available",
        "Profile isn't available",
      ];
      for (const bodyText of samples) {
        expect(isUnavailableProfilePage({ bodyText, hasContent: false })).toBe(true);
      }
    });

    it('never false-positives when real page content exists (e.g. a shared deleted post inside a normal feed)', () => {
      expect(
        isUnavailableProfilePage({
          bodyText: 'KOL 貼文分享了一則連結：目前無法查看此內容',
          hasContent: true,
        })
      ).toBe(false);
    });

    it('returns false for normal pages or empty accounts without unavailable banners', () => {
      expect(
        isUnavailableProfilePage({
          bodyText: '尚無貼文 No Posts Yet',
          hasContent: false,
        })
      ).toBe(false);
    });
  });

  describe('inspectYouTubeLikeApiResponse', () => {
    it('returns unrelated for non-like endpoints including removelike and dislike', () => {
      expect(
        inspectYouTubeLikeApiResponse({
          url: 'https://www.youtube.com/youtubei/v1/like/removelike?prettyPrint=false',
          status: 200,
          bodyText: '{}',
        })
      ).toEqual({ kind: 'unrelated' });
      expect(
        inspectYouTubeLikeApiResponse({
          url: 'https://www.youtube.com/youtubei/v1/like/dislike',
          status: 200,
          bodyText: '{}',
        })
      ).toEqual({ kind: 'unrelated' });
      expect(
        inspectYouTubeLikeApiResponse({
          url: 'https://www.youtube.com/youtubei/v1/player',
          status: 200,
          bodyText: '{}',
        })
      ).toEqual({ kind: 'unrelated' });
    });

    it('returns success on HTTP 200 like/like without top-level error object', () => {
      expect(
        inspectYouTubeLikeApiResponse({
          url: 'https://www.youtube.com/youtubei/v1/like/like?prettyPrint=false',
          status: 200,
          bodyText: JSON.stringify({ responseContext: {}, actions: [] }),
        })
      ).toEqual({ kind: 'success' });

      expect(
        inspectYouTubeLikeApiResponse({
          url: 'https://www.youtube.com/youtubei/v1/like/like',
          status: 200,
          bodyText: 'non-json-ok',
        })
      ).toEqual({ kind: 'success' });
    });

    it('returns error on non-2xx HTTP status or JSON error payload', () => {
      expect(
        inspectYouTubeLikeApiResponse({
          url: 'https://www.youtube.com/youtubei/v1/like/like?prettyPrint=false',
          status: 429,
        })
      ).toEqual({ kind: 'error', reason: 'HTTP 429' });

      expect(
        inspectYouTubeLikeApiResponse({
          url: 'https://www.youtube.com/youtubei/v1/like/like?prettyPrint=false',
          status: 200,
          bodyText: JSON.stringify({ error: { code: 403, message: 'Rate limit exceeded' } }),
        })
      ).toEqual({ kind: 'error', reason: 'Rate limit exceeded' });

      expect(
        inspectYouTubeLikeApiResponse({
          url: 'https://www.youtube.com/youtubei/v1/like/like?prettyPrint=false',
          status: 200,
          bodyText: JSON.stringify({ error: { status: 'PERMISSION_DENIED' } }),
        })
      ).toEqual({ kind: 'error', reason: 'PERMISSION_DENIED' });
    });
  });

  describe('evaluateYouTubeLikeOutcome', () => {
    it('confirms immediately when backend API returns success', () => {
      expect(
        evaluateYouTubeLikeOutcome({
          apiResult: { kind: 'success' },
          afterPressed: 'true',
        })
      ).toEqual({ confirmed: true, shouldRetry: false });
    });

    it('rejects without retry when backend API returns error', () => {
      expect(
        evaluateYouTubeLikeOutcome({
          apiResult: { kind: 'error', reason: 'HTTP 429' },
          afterPressed: 'false',
        })
      ).toEqual({
        confirmed: false,
        shouldRetry: false,
        reason: '後端拒絕按讚 (HTTP 429)',
      });
    });

    it('confirms without retry when API was not captured but UI already flipped to aria-pressed="true"', () => {
      const outcome = evaluateYouTubeLikeOutcome({
        apiResult: null,
        afterPressed: 'true',
      });
      expect(outcome.confirmed).toBe(true);
      expect(outcome.shouldRetry).toBe(false);
    });

    it('marks whiffed click for retry when no API fired and aria-pressed remained false or null', () => {
      const outcomeFalse = evaluateYouTubeLikeOutcome({
        apiResult: null,
        afterPressed: 'false',
      });
      expect(outcomeFalse.confirmed).toBe(false);
      expect(outcomeFalse.shouldRetry).toBe(true);
      expect(outcomeFalse.reason).toContain('aria-pressed=false');

      const outcomeNull = evaluateYouTubeLikeOutcome({
        apiResult: null,
        afterPressed: null,
      });
      expect(outcomeNull.confirmed).toBe(false);
      expect(outcomeNull.shouldRetry).toBe(true);
      expect(outcomeNull.reason).toContain('aria-pressed=null');
    });
  });

  describe('gotoWithRetry onRetry page swap & YouTube tab recycle helper', () => {
    it('switches to the new page returned by onRetry when first attempt times out', async () => {
      vi.spyOn(console, 'warn').mockImplementation(() => {});
      const stuckPage = {
        goto: vi.fn().mockRejectedValue(Object.assign(new Error('Timeout 25000ms exceeded'), { name: 'TimeoutError' })),
      };
      const freshPage = {
        goto: vi.fn().mockResolvedValue(null),
      };
      const onRetry = vi.fn().mockResolvedValue(freshPage);

      await gotoWithRetry(stuckPage, 'https://www.youtube.com/watch?v=abc', {
        timeoutMs: 1000,
        retries: 1,
        retryDelayMs: 0,
        onRetry,
      });

      expect(stuckPage.goto).toHaveBeenCalledTimes(1);
      expect(onRetry).toHaveBeenCalledTimes(1);
      expect(freshPage.goto).toHaveBeenCalledTimes(1);
      expect(freshPage.goto).toHaveBeenCalledWith('https://www.youtube.com/watch?v=abc', {
        waitUntil: 'domcontentloaded',
        timeout: 1000,
      });
    });

    it('matches only googlevideo.com/videoplayback media stream URLs', () => {
      expect(
        isYouTubeMediaStreamUrl('https://rr3---sn-ipoxu-un5s.googlevideo.com/videoplayback?expire=123&itag=248')
      ).toBe(true);
      expect(isYouTubeMediaStreamUrl('https://r1.googlevideo.com/videoplayback')).toBe(true);
      expect(isYouTubeMediaStreamUrl('https://www.youtube.com/youtubei/v1/like/like?prettyPrint=false')).toBe(false);
      expect(isYouTubeMediaStreamUrl('https://www.youtube.com/watch?v=abc')).toBe(false);
      expect(isYouTubeMediaStreamUrl('https://i.ytimg.com/vi/abc/hqdefault.jpg')).toBe(false);
    });

    it('recycles YouTube tab once navigation count reaches interval', () => {
      expect(YT_TAB_RECYCLE_INTERVAL).toBe(20);
      expect(shouldRecycleYouTubeTab(0)).toBe(false);
      expect(shouldRecycleYouTubeTab(19)).toBe(false);
      expect(shouldRecycleYouTubeTab(20)).toBe(true);
      expect(shouldRecycleYouTubeTab(25)).toBe(true);
      expect(shouldRecycleYouTubeTab(5, 5)).toBe(true);
      expect(shouldRecycleYouTubeTab(5, 0)).toBe(false);
    });
  });

  describe('inspectFacebookLikeApiResponse', () => {
    it('ignores non-graphql URLs and unrelated GraphQL queries', () => {
      expect(
        inspectFacebookLikeApiResponse({
          url: 'https://www.facebook.com/ajax/bz',
          status: 200,
          bodyText: '{}',
        })
      ).toEqual({ kind: 'unrelated' });

      expect(
        inspectFacebookLikeApiResponse({
          url: 'https://www.facebook.com/api/graphql/',
          status: 200,
          postData: 'fb_api_req_friendly_name=CometNotificationsDropdownQuery',
          bodyText: '{"data":{"viewer":{}}}',
        })
      ).toEqual({ kind: 'unrelated' });

      expect(
        inspectFacebookLikeApiResponse({
          url: 'https://www.facebook.com/api/graphql/',
          status: 400,
          postData: 'fb_api_req_friendly_name=CometNotificationsDropdownQuery',
          bodyText: '',
        })
      ).toEqual({ kind: 'unrelated' });
    });

    it('detects Facebook GraphQL like success via feedback_react or friendly name', () => {
      expect(
        inspectFacebookLikeApiResponse({
          url: 'https://www.facebook.com/api/graphql/',
          status: 200,
          postData: 'fb_api_req_friendly_name=CometUFIFeedbackReactMutation',
          bodyText: '{"data":{"feedback_react":{"feedback":{"id":"1"}}}}',
        })
      ).toEqual({ kind: 'success' });

      expect(
        inspectFacebookLikeApiResponse({
          url: 'https://www.facebook.com/api/graphql/',
          status: 200,
          postData: 'fb_api_req_friendly_name=CometUFIFeedbackReactMutation',
          bodyText: '{"data":{"renamed_react_field":{"ok":true}}}',
        })
      ).toEqual({ kind: 'success' });
    });

    it('detects Facebook rate limit, HTTP errors, null feedback_react, and GraphQL errors', () => {
      expect(
        inspectFacebookLikeApiResponse({
          url: 'https://www.facebook.com/api/graphql/',
          status: 429,
        })
      ).toEqual({ kind: 'error', reason: 'HTTP 429' });

      expect(
        inspectFacebookLikeApiResponse({
          url: 'https://www.facebook.com/api/graphql/',
          status: 403,
          postData: 'fb_api_req_friendly_name=CometUFIFeedbackReactMutation',
        })
      ).toEqual({ kind: 'error', reason: 'HTTP 403' });

      expect(
        inspectFacebookLikeApiResponse({
          url: 'https://www.facebook.com/api/graphql/',
          status: 200,
          postData: 'fb_api_req_friendly_name=CometUFIFeedbackReactMutation',
          bodyText: '{"errors":[{"code":368,"sentry_block_data":{}}]}',
        })
      ).toEqual({
        kind: 'error',
        reason: 'Facebook GraphQL 暫時封鎖操作 (sentry_block_data)',
      });

      expect(
        inspectFacebookLikeApiResponse({
          url: 'https://www.facebook.com/api/graphql/',
          status: 200,
          bodyText: '{"data":{"feedback_react":null}}',
        })
      ).toEqual({
        kind: 'error',
        reason: 'Facebook GraphQL 按讚回應為 null (feedback_react: null)',
      });

      expect(
        inspectFacebookLikeApiResponse({
          url: 'https://www.facebook.com/api/graphql/',
          status: 200,
          postData: 'fb_api_req_friendly_name=CometUFIFeedbackReactMutation',
          bodyText: '{"data":{},"errors":[{"message":"blocked"}]}',
        })
      ).toEqual({
        kind: 'error',
        reason: 'Facebook GraphQL 回傳錯誤 (errors)',
      });
    });
  });

  describe('inspectThreadsLikeApiResponse', () => {
    it('ignores non-graphql URLs, unlike mutations, and unrelated GraphQL queries', () => {
      expect(
        inspectThreadsLikeApiResponse({
          url: 'https://www.threads.com/api/v1/feed',
          status: 200,
          bodyText: '{}',
        })
      ).toEqual({ kind: 'unrelated' });

      expect(
        inspectThreadsLikeApiResponse({
          url: 'https://www.threads.com/graphql/query',
          status: 200,
          postData: 'fb_api_req_friendly_name=useBarcelonaUnlikeMutation',
          bodyText: '{"data":{"xdt_mark_post_unlike":{}}}',
        })
      ).toEqual({ kind: 'unrelated' });

      expect(
        inspectThreadsLikeApiResponse({
          url: 'https://www.threads.com/graphql/query',
          status: 200,
          postData: 'fb_api_req_friendly_name=BarcelonaProfileThreadsTabQuery',
          bodyText: '{"data":{"mediaData":{}}}',
        })
      ).toEqual({ kind: 'unrelated' });
    });

    it('detects Threads GraphQL like success via response key or friendly name', () => {
      expect(
        inspectThreadsLikeApiResponse({
          url: 'https://www.threads.com/graphql/query',
          status: 200,
          postData: 'fb_api_req_friendly_name=useBarcelonaLikeMutation',
          bodyText: '{"data":{"xdt_mark_post_like":{"__typename":"XDTTextAppLikeResponse"}}}',
        })
      ).toEqual({ kind: 'success' });

      expect(
        inspectThreadsLikeApiResponse({
          url: 'https://www.threads.com/api/graphql',
          status: 200,
          postData: 'fb_api_req_friendly_name=useBarcelonaLikeMutation',
          bodyText: '{"data":{"renamed_like":{"ok":true}}}',
        })
      ).toEqual({ kind: 'success' });
    });

    it('detects Threads HTTP errors, 5004002 rate limit, feedback_required, and GraphQL errors', () => {
      expect(
        inspectThreadsLikeApiResponse({
          url: 'https://www.threads.com/graphql/query',
          status: 429,
        })
      ).toEqual({ kind: 'error', reason: 'HTTP 429' });

      expect(
        inspectThreadsLikeApiResponse({
          url: 'https://www.threads.com/graphql/query',
          status: 400,
          postData: 'fb_api_req_friendly_name=useBarcelonaLikeMutation',
        })
      ).toEqual({ kind: 'error', reason: 'HTTP 400' });

      expect(
        inspectThreadsLikeApiResponse({
          url: 'https://www.threads.com/graphql/query',
          status: 200,
          bodyText: '{"data":{"xdt_mark_post_like":null},"errors":[{"code":5004002}]}',
        })
      ).toEqual({ kind: 'error', reason: 'GraphQL 5004002 (頻率限制)' });

      expect(
        inspectThreadsLikeApiResponse({
          url: 'https://www.threads.com/graphql/query',
          status: 200,
          bodyText: '{"data":{"xig_media_like":null},"feedback_required":true}',
        })
      ).toEqual({ kind: 'error', reason: 'API 拒絕按讚 (feedback_required / spam)' });

      expect(
        inspectThreadsLikeApiResponse({
          url: 'https://www.threads.com/graphql/query',
          status: 200,
          postData: 'fb_api_req_friendly_name=useBarcelonaLikeMutation',
          bodyText: '{"data":{},"errors":[{"message":"failed"}]}',
        })
      ).toEqual({ kind: 'error', reason: 'Threads GraphQL 回傳錯誤 (errors)' });
    });
  });
});
