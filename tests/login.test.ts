import { EventEmitter } from 'events';
import path from 'path';
import { describe, it, expect, vi, afterEach } from 'vitest';
import {
  LOGIN_STEPS,
  selectLoginSteps,
  groupStepsByProfile,
  getChromeCandidatePaths,
  resolveChromeExecutable,
  buildNativeChromeArgs,
  hasAuthCookieInList,
  isLoginWallUrl,
  terminateChildProcess,
} from '../scripts/login';
import { PROFILE_DIR, YT_PROFILE_DIR } from '../scripts/utils';

describe('scripts/login helpers', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  describe('LOGIN_STEPS', () => {
    it('isolates YouTube in .chrome-profile-yt with native browser and keeps Meta in .chrome-profile', () => {
      const ytStep = LOGIN_STEPS.find(s => s.name === 'YouTube (Google)');
      expect(ytStep).toBeDefined();
      expect(ytStep?.profileDir).toBe(YT_PROFILE_DIR);
      expect(ytStep?.useNativeBrowser).toBe(true);
      expect(ytStep?.cookie.names).toEqual(['SAPISID', '__Secure-3PAPISID']);

      const metaSteps = LOGIN_STEPS.filter(s => s.name !== 'YouTube (Google)');
      expect(metaSteps.length).toBe(3);
      for (const step of metaSteps) {
        expect(step.profileDir).toBe(PROFILE_DIR);
        expect(step.useNativeBrowser).toBeFalsy();
      }
    });
  });

  describe('selectLoginSteps & groupStepsByProfile', () => {
    it('selects all steps by default and groups them into Meta (.chrome-profile) and YT (.chrome-profile-yt)', () => {
      const steps = selectLoginSteps([]);
      expect(steps.map(s => s.id)).toEqual(['facebook', 'instagram', 'threads', 'youtube']);

      const groups = groupStepsByProfile(steps);
      expect(groups.map(g => ({ dir: g.profileDir, ids: g.steps.map(s => s.id) }))).toEqual([
        { dir: PROFILE_DIR, ids: ['facebook', 'instagram', 'threads'] },
        { dir: YT_PROFILE_DIR, ids: ['youtube'] },
      ]);
    });

    it('filters by yt / meta / individual platform aliases', () => {
      expect(selectLoginSteps(['yt']).map(s => s.id)).toEqual(['youtube']);
      expect(selectLoginSteps(['YOUTUBE']).map(s => s.id)).toEqual(['youtube']);
      expect(selectLoginSteps(['meta']).map(s => s.id)).toEqual(['facebook', 'instagram', 'threads']);
      expect(selectLoginSteps(['ig', 'fb']).map(s => s.id)).toEqual(['facebook', 'instagram']);
    });

    it('throws helpful error on unsupported target argument', () => {
      expect(() => selectLoginSteps(['tiktok'])).toThrow(/不支援的登入目標/);
    });
  });

  describe('getChromeCandidatePaths', () => {
    it('returns macOS Chrome paths and prioritizes CHROME_EXECUTABLE_PATH without duplicates', () => {
      const paths = getChromeCandidatePaths('darwin', {
        CHROME_EXECUTABLE_PATH: ' /Applications/Google Chrome.app/Contents/MacOS/Google Chrome ',
        HOME: '/Users/tester',
      });

      expect(paths).toEqual([
        '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
        '/Users/tester/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
      ]);
    });

    it('returns Linux Chrome/Chromium paths', () => {
      const paths = getChromeCandidatePaths('linux', {});
      expect(paths).toEqual([
        '/usr/bin/google-chrome',
        '/usr/bin/google-chrome-stable',
        '/usr/bin/chromium',
        '/usr/bin/chromium-browser',
      ]);
    });

    it('returns Windows Chrome paths from env directories', () => {
      const paths = getChromeCandidatePaths('win32', {
        PROGRAMFILES: 'C:\\Program Files',
        'PROGRAMFILES(X86)': 'C:\\Program Files (x86)',
        LOCALAPPDATA: 'C:\\Users\\dev\\AppData\\Local',
      });

      expect(paths).toEqual([
        'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
        'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
        'C:\\Users\\dev\\AppData\\Local\\Google\\Chrome\\Application\\chrome.exe',
      ]);
    });

    it('returns only CHROME_EXECUTABLE_PATH on unsupported platform', () => {
      expect(getChromeCandidatePaths('freebsd', { CHROME_EXECUTABLE_PATH: '/opt/chrome' })).toEqual(['/opt/chrome']);
      expect(getChromeCandidatePaths('freebsd', {})).toEqual([]);
    });
  });

  describe('resolveChromeExecutable', () => {
    it('returns the first existing candidate path', () => {
      const existsFn = (p: string) => p === '/usr/bin/google-chrome-stable';
      expect(resolveChromeExecutable('linux', {}, existsFn)).toBe('/usr/bin/google-chrome-stable');
    });

    it('prefers CHROME_EXECUTABLE_PATH override when it exists', () => {
      const existsFn = (p: string) =>
        p === '/custom/chrome' || p === '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
      expect(
        resolveChromeExecutable('darwin', { CHROME_EXECUTABLE_PATH: '/custom/chrome' }, existsFn)
      ).toBe('/custom/chrome');
    });

    it('returns null when no candidate exists', () => {
      expect(resolveChromeExecutable('darwin', { HOME: '/Users/tester' }, () => false)).toBeNull();
    });
  });

  describe('buildNativeChromeArgs', () => {
    it('builds pure native Chrome args with Playwright-compatible keychain flags and absolute profile path', () => {
      const args = buildNativeChromeArgs('.chrome-profile', 'https://www.youtube.com', '/repo/app');

      expect(args).toEqual([
        `--user-data-dir=${path.resolve('/repo/app', '.chrome-profile')}`,
        '--password-store=basic',
        '--use-mock-keychain',
        '--no-first-run',
        '--no-default-browser-check',
        'https://www.youtube.com',
      ]);

      // 確保完全不含會觸發 Google 防自動化偵測的旗標
      expect(args.some(a => a.includes('automation') || a.includes('remote-debugging') || a.includes('blink-features'))).toBe(false);
    });
  });

  describe('hasAuthCookieInList', () => {
    const ytStep = LOGIN_STEPS.find(s => s.name === 'YouTube (Google)')!;

    it('matches SAPISID or __Secure-3PAPISID on youtube.com or google.com subdomains', () => {
      expect(hasAuthCookieInList([{ name: 'SAPISID', domain: '.youtube.com' }], ytStep)).toBe(true);
      expect(hasAuthCookieInList([{ name: '__Secure-3PAPISID', domain: '.google.com' }], ytStep)).toBe(true);
      expect(hasAuthCookieInList([{ name: 'SAPISID', domain: 'youtube.com' }], ytStep)).toBe(true);
    });

    it('returns false when cookie name or domain does not match', () => {
      expect(hasAuthCookieInList([{ name: 'VISITOR_INFO1_LIVE', domain: '.youtube.com' }], ytStep)).toBe(false);
      expect(hasAuthCookieInList([{ name: 'SAPISID', domain: '.evil-google.com.example.org' }], ytStep)).toBe(false);
    });
  });

  describe('isLoginWallUrl', () => {
    it('identifies login, checkpoint, recover, and 2FA URLs', () => {
      expect(isLoginWallUrl('https://www.facebook.com/login/?next=https://www.facebook.com')).toBe(true);
      expect(isLoginWallUrl('https://www.instagram.com/accounts/login/')).toBe(true);
      expect(isLoginWallUrl('https://www.facebook.com/checkpoint/123')).toBe(true);
      expect(isLoginWallUrl('https://www.facebook.com/recover/initiate')).toBe(true);
      expect(isLoginWallUrl('https://www.instagram.com/accounts/two_step_verification/')).toBe(true);
    });

    it('returns false for regular logged-in platform pages', () => {
      expect(isLoginWallUrl('https://www.youtube.com/')).toBe(false);
      expect(isLoginWallUrl('https://www.facebook.com/')).toBe(false);
      expect(isLoginWallUrl('https://www.threads.com/@kol')).toBe(false);
    });
  });

  describe('terminateChildProcess', () => {
    it('returns immediately if child already exited', async () => {
      const kill = vi.fn();
      const child = Object.assign(new EventEmitter(), {
        exitCode: 0,
        signalCode: null,
        kill,
      });

      await terminateChildProcess(child);
      expect(kill).not.toHaveBeenCalled();
    });

    it('sends SIGTERM and resolves once the process exits', async () => {
      const emitter = new EventEmitter();
      const kill = vi.fn(() => {
        setTimeout(() => emitter.emit('exit', 0, null), 10);
        return true;
      });
      const child = Object.assign(emitter, {
        exitCode: null,
        signalCode: null,
        kill,
      });

      await terminateChildProcess(child, 5000);
      expect(kill).toHaveBeenCalledTimes(1);
      expect(kill).toHaveBeenCalledWith('SIGTERM');
    });

    it('escalates to SIGKILL if child does not exit within grace period', async () => {
      vi.useFakeTimers();
      const emitter = new EventEmitter();
      const kill = vi.fn(() => true);
      const child = Object.assign(emitter, {
        exitCode: null,
        signalCode: null,
        kill,
      });

      const promise = terminateChildProcess(child, 1000);
      expect(kill).toHaveBeenCalledWith('SIGTERM');

      await vi.advanceTimersByTimeAsync(1000);
      await promise;

      expect(kill).toHaveBeenCalledWith('SIGKILL');
    });

    it('resolves gracefully if SIGTERM throws because process already vanished', async () => {
      const emitter = new EventEmitter();
      const kill = vi.fn(() => {
        throw new Error('ESRCH');
      });
      const child = Object.assign(emitter, {
        exitCode: null,
        signalCode: null,
        kill,
      });

      await expect(terminateChildProcess(child, 1000)).resolves.toBeUndefined();
      expect(kill).toHaveBeenCalledWith('SIGTERM');
    });
  });
});
