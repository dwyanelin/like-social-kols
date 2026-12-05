import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import fs from 'fs';

const { launchMock, launchPersistentContextMock } = vi.hoisted(() => ({
  launchMock: vi.fn(),
  launchPersistentContextMock: vi.fn(),
}));

vi.mock('playwright', () => ({
  chromium: {
    launch: launchMock,
    launchPersistentContext: launchPersistentContextMock,
  },
}));

import {
  PROFILE_DIR,
  PAGE_INIT_SCRIPT,
  usePersistentProfile,
  validatePlatformSessions,
  evaluateCookiesForPlatforms,
  getContextPlatformSessions,
  createBrowser,
  createContext,
  createSession,
  saveStorageState,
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
  evaluateInstagramLikeOutcome,
  createOneShotWaiter,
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

  describe('usePersistentProfile', () => {
    it('returns true locally when .chrome-profile exists', () => {
      delete process.env.GITHUB_ACTIONS;
      vi.spyOn(fs, 'existsSync').mockImplementation((p) => p === PROFILE_DIR);
      expect(usePersistentProfile()).toBe(true);
    });

    it('returns false in GITHUB_ACTIONS even if profile dir exists', () => {
      process.env.GITHUB_ACTIONS = 'true';
      vi.spyOn(fs, 'existsSync').mockReturnValue(true);
      expect(usePersistentProfile()).toBe(false);
    });

    it('returns false when profile dir does not exist', () => {
      delete process.env.GITHUB_ACTIONS;
      vi.spyOn(fs, 'existsSync').mockReturnValue(false);
      expect(usePersistentProfile()).toBe(false);
    });
  });

  describe('validatePlatformSessions', () => {
    it('returns null when state.json does not exist', () => {
      vi.spyOn(fs, 'existsSync').mockReturnValue(false);
      expect(validatePlatformSessions()).toBeNull();
    });

    it('returns null when state.json contains invalid JSON', () => {
      vi.spyOn(fs, 'existsSync').mockReturnValue(true);
      vi.spyOn(fs, 'readFileSync').mockReturnValue('{invalid json');
      expect(validatePlatformSessions()).toBeNull();
    });

    it('returns null when cookies array is empty', () => {
      vi.spyOn(fs, 'existsSync').mockReturnValue(true);
      vi.spyOn(fs, 'readFileSync').mockReturnValue(JSON.stringify({ cookies: [] }));
      expect(validatePlatformSessions()).toBeNull();
    });

    it('validates each platform based on cookie existence and expiration', () => {
      const future = Math.floor(Date.now() / 1000) + 3600;
      const past = Math.floor(Date.now() / 1000) - 3600;

      vi.spyOn(fs, 'existsSync').mockReturnValue(true);
      vi.spyOn(fs, 'readFileSync').mockReturnValue(
        JSON.stringify({
          cookies: [
            // facebook: c_user valid, xs expired -> false
            { name: 'c_user', domain: '.facebook.com', expires: future },
            { name: 'xs', domain: '.facebook.com', expires: past },
            // youtube: session cookie (expires = -1) -> true
            { name: 'SAPISID', domain: '.google.com', expires: -1 },
            // instagram: valid -> true
            { name: 'sessionid', domain: '.instagram.com', expires: future },
            // threads: missing -> false
          ],
        }),
      );

      expect(validatePlatformSessions()).toEqual({
        facebook: false,
        youtube: true,
        instagram: true,
        threads: false,
      });
    });

    it('supports threads.net and threads.com domains', () => {
      const future = Math.floor(Date.now() / 1000) + 3600;
      vi.spyOn(fs, 'existsSync').mockReturnValue(true);
      vi.spyOn(fs, 'readFileSync').mockReturnValue(
        JSON.stringify({
          cookies: [
            { name: 'sessionid', domain: '.threads.net', expires: future },
          ],
        }),
      );

      expect(validatePlatformSessions()).toEqual({
        facebook: false,
        youtube: false,
        instagram: false,
        threads: true,
      });
    });
  });

  describe('createBrowser & createContext', () => {
    it('launches chrome with linux --no-sandbox when on linux', async () => {
      Object.defineProperty(process, 'platform', { value: 'linux' });
      process.env.HEADLESS = 'true';
      process.env.BROWSER_CHANNEL = 'chromium';
      const fakeBrowser = { close: vi.fn() };
      launchMock.mockResolvedValue(fakeBrowser);

      const browser = await createBrowser();
      expect(browser).toBe(fakeBrowser);
      expect(launchMock).toHaveBeenCalledWith({
        headless: true,
        channel: 'chromium',
        chromiumSandbox: false,
        args: ['--no-sandbox'],
      });
    });

    it('launches headed chrome without warning-bar flags on macOS by default', async () => {
      Object.defineProperty(process, 'platform', { value: 'darwin' });
      delete process.env.HEADLESS;
      delete process.env.BROWSER_CHANNEL;
      const fakeBrowser = { close: vi.fn() };
      launchMock.mockResolvedValue(fakeBrowser);

      await createBrowser();
      expect(launchMock).toHaveBeenCalledWith({
        headless: false,
        channel: 'chrome',
        chromiumSandbox: true,
        args: [],
      });
    });

    it('creates context with zh-TW locale and PAGE_INIT_SCRIPT (hiding webdriver and __name)', async () => {
      const fakeContext = { addInitScript: vi.fn().mockResolvedValue(undefined) };
      const fakeBrowser = { newContext: vi.fn().mockResolvedValue(fakeContext) } as any;

      const ctx = await createContext(fakeBrowser);
      expect(ctx).toBe(fakeContext);
      expect(fakeBrowser.newContext).toHaveBeenCalledWith({
        storageState: 'state.json',
        locale: 'zh-TW',
        timezoneId: 'Asia/Taipei',
        viewport: { width: 1280, height: 900 },
      });
      expect(fakeContext.addInitScript).toHaveBeenCalledWith(PAGE_INIT_SCRIPT);
      expect(PAGE_INIT_SCRIPT).toContain('window.__name');
      expect(PAGE_INIT_SCRIPT).toContain('webdriver');
    });
  });

  describe('createSession', () => {
    it('uses launchPersistentContext when persistent profile is available', async () => {
      Object.defineProperty(process, 'platform', { value: 'darwin' });
      delete process.env.GITHUB_ACTIONS;
      vi.spyOn(fs, 'existsSync').mockImplementation((p) => p === PROFILE_DIR);
      const fakePage = { id: 'existing-page' };
      const fakeContext = {
        addInitScript: vi.fn().mockResolvedValue(undefined),
        pages: vi.fn().mockReturnValue([fakePage]),
        newPage: vi.fn(),
        close: vi.fn().mockResolvedValue(undefined),
      };
      launchPersistentContextMock.mockResolvedValue(fakeContext);

      const session = await createSession();
      expect(launchPersistentContextMock).toHaveBeenCalledWith(
        PROFILE_DIR,
        expect.objectContaining({ chromiumSandbox: true }),
      );
      expect(session.context).toBe(fakeContext);
      expect(session.page).toBe(fakePage);
      await session.close();
      expect(fakeContext.close).toHaveBeenCalledOnce();
    });

    it('creates a new page in persistent context when pages() is empty', async () => {
      delete process.env.GITHUB_ACTIONS;
      vi.spyOn(fs, 'existsSync').mockImplementation((p) => p === PROFILE_DIR);
      const createdPage = { id: 'new-page' };
      const fakeContext = {
        addInitScript: vi.fn().mockResolvedValue(undefined),
        pages: vi.fn().mockReturnValue([]),
        newPage: vi.fn().mockResolvedValue(createdPage),
        close: vi.fn().mockResolvedValue(undefined),
      };
      launchPersistentContextMock.mockResolvedValue(fakeContext);

      const session = await createSession();
      expect(session.page).toBe(createdPage);
    });

    it('falls back to standard browser + context when persistent profile is unavailable', async () => {
      process.env.GITHUB_ACTIONS = 'true';
      const fakePage = { id: 'ci-page' };
      const fakeContext = {
        addInitScript: vi.fn().mockResolvedValue(undefined),
        newPage: vi.fn().mockResolvedValue(fakePage),
      };
      const fakeBrowser = {
        newContext: vi.fn().mockResolvedValue(fakeContext),
        close: vi.fn().mockResolvedValue(undefined),
      };
      launchMock.mockResolvedValue(fakeBrowser);

      const session = await createSession();
      expect(session.context).toBe(fakeContext);
      expect(session.page).toBe(fakePage);
      await session.close();
      expect(fakeBrowser.close).toHaveBeenCalledOnce();
    });
  });

  describe('saveStorageState', () => {
    it('merges new cookies with existing state.json without losing other domains', async () => {
      vi.spyOn(fs, 'existsSync').mockReturnValue(true);
      vi.spyOn(fs, 'readFileSync').mockReturnValue(
        JSON.stringify({
          cookies: [
            { name: 'c_user', domain: '.facebook.com', path: '/', value: 'old', expires: 100 },
            { name: 'sessionid', domain: '.instagram.com', path: '/', value: 'ig1', expires: 200 },
          ],
          origins: [{ origin: 'https://www.instagram.com' }],
        }),
      );
      const writeSpy = vi.spyOn(fs, 'writeFileSync').mockImplementation(() => {});

      const fakeContext = {
        cookies: vi.fn().mockResolvedValue([
          { name: 'c_user', domain: '.facebook.com', path: '/', value: 'new', expires: 300 },
        ]),
      } as any;

      await saveStorageState(fakeContext);

      expect(writeSpy).toHaveBeenCalledOnce();
      const written = JSON.parse(writeSpy.mock.calls[0][1] as string);
      expect(written.origins).toEqual([{ origin: 'https://www.instagram.com' }]);
      expect(written.cookies).toEqual([
        { name: 'c_user', domain: '.facebook.com', path: '/', value: 'new', expires: 300 },
        { name: 'sessionid', domain: '.instagram.com', path: '/', value: 'ig1', expires: 200 },
      ]);
    });

    it('creates state.json from scratch when file does not exist', async () => {
      vi.spyOn(fs, 'existsSync').mockReturnValue(false);
      const writeSpy = vi.spyOn(fs, 'writeFileSync').mockImplementation(() => {});
      const fakeContext = {
        cookies: vi.fn().mockResolvedValue([
          { name: 'a', domain: '.example.com', value: '1', expires: -1 },
        ]),
      } as any;

      await saveStorageState(fakeContext);

      const written = JSON.parse(writeSpy.mock.calls[0][1] as string);
      expect(written).toEqual({
        cookies: [{ name: 'a', domain: '.example.com', value: '1', expires: -1 }],
        origins: [],
      });
    });

    it('swallows non-fatal errors when saving fails', async () => {
      const fakeContext = {
        cookies: vi.fn().mockRejectedValue(new Error('context closed')),
      } as any;

      await expect(saveStorageState(fakeContext)).resolves.toBeUndefined();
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
});
