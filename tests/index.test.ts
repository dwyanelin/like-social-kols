import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

const {
  autoLikeFacebookMock,
  autoLikeYouTubeMock,
  autoLikeYouTubeViaApiMock,
  hasYouTubeApiCredentialsMock,
  autoLikeInstagramMock,
  autoLikeThreadsMock,
  ensureBrowserProfileMock,
  openSessionSafelyMock,
  syncYouTubeSecretsToGitHubMock,
  consumeOneTimeRecoveryDirectiveMock,
  resolveTodayMetaResumePlanMock,
} = vi.hoisted(() => ({
  autoLikeFacebookMock: vi.fn(),
  autoLikeYouTubeMock: vi.fn(),
  autoLikeYouTubeViaApiMock: vi.fn(),
  hasYouTubeApiCredentialsMock: vi.fn(),
  autoLikeInstagramMock: vi.fn(),
  autoLikeThreadsMock: vi.fn(),
  ensureBrowserProfileMock: vi.fn(),
  openSessionSafelyMock: vi.fn(),
  syncYouTubeSecretsToGitHubMock: vi.fn(),
  consumeOneTimeRecoveryDirectiveMock: vi.fn(),
  resolveTodayMetaResumePlanMock: vi.fn(),
}));

vi.mock('../scripts/facebook', () => ({ default: autoLikeFacebookMock }));
vi.mock('../scripts/youtube', () => ({ default: autoLikeYouTubeMock }));
vi.mock('../scripts/youtubeApi', () => ({
  autoLikeYouTubeViaApi: autoLikeYouTubeViaApiMock,
  hasYouTubeApiCredentials: hasYouTubeApiCredentialsMock,
}));
vi.mock('../scripts/instagram', () => ({ default: autoLikeInstagramMock }));
vi.mock('../scripts/threads', () => ({ default: autoLikeThreadsMock }));
vi.mock('../scripts/syncSecrets', () => ({
  syncYouTubeSecretsToGitHub: syncYouTubeSecretsToGitHubMock,
}));
vi.mock('../scripts/checkRunHealth', () => ({
  consumeOneTimeRecoveryDirective: consumeOneTimeRecoveryDirectiveMock,
}));
vi.mock('../scripts/resumeProgress', () => ({
  resolveTodayMetaResumePlan: resolveTodayMetaResumePlanMock,
}));
vi.mock('../scripts/utils', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../scripts/utils')>();
  return {
    ...actual,
    ensureBrowserProfile: ensureBrowserProfileMock,
    openSessionSafely: openSessionSafelyMock,
  };
});

import { main } from '../index';
import { PROFILE_DIR, YT_PROFILE_DIR, type BrowserSession } from '../scripts/utils';

function createMockMetaSession(closed = false) {
  const isClosed = vi.fn().mockReturnValue(closed);
  const close = vi.fn().mockResolvedValue(undefined);
  const session = {
    context: {} as BrowserSession['context'],
    page: { isClosed } as unknown as BrowserSession['page'],
    close,
  } satisfies BrowserSession;
  return { session, isClosed, close };
}

describe('index.ts main orchestration', () => {
  const originalEnv = { ...process.env };
  const originalExitCode = process.exitCode;
  let sharedMetaSession: ReturnType<typeof createMockMetaSession>;

  beforeEach(() => {
    process.env = { ...originalEnv };
    delete process.env.SKIP_YOUTUBE;
    delete process.env.SKIP_META;
    delete process.env.SKIP_FACEBOOK;
    delete process.env.SKIP_INSTAGRAM;
    delete process.env.SKIP_THREADS;
    delete process.env.FB_TARGET_URLS;
    delete process.env.YT_TARGET_URLS;
    delete process.env.IG_TARGET_URLS;
    delete process.env.THREADS_TARGET_URLS;
    process.exitCode = undefined;

    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});

    sharedMetaSession = createMockMetaSession();
    openSessionSafelyMock.mockResolvedValue(sharedMetaSession.session);

    autoLikeFacebookMock.mockResolvedValue(undefined);
    autoLikeInstagramMock.mockResolvedValue(undefined);
    autoLikeThreadsMock.mockResolvedValue(undefined);
    autoLikeYouTubeMock.mockResolvedValue(undefined);
    autoLikeYouTubeViaApiMock.mockResolvedValue({ likedCount: 0, quotaExhausted: false, estimatedUnitsUsed: 0 });
    hasYouTubeApiCredentialsMock.mockReturnValue(false);
    ensureBrowserProfileMock.mockReturnValue(true);
    consumeOneTimeRecoveryDirectiveMock.mockReturnValue(null);
  });

  afterEach(() => {
    process.env = { ...originalEnv };
    process.exitCode = originalExitCode;
  });

  it('runs FB -> IG -> Threads in persistent profile mode and uses YT API when credentials exist', async () => {
    process.env.FB_TARGET_URLS = 'https://fb.com/kol1';
    process.env.IG_TARGET_URLS = 'https://ig.com/kol2';
    process.env.THREADS_TARGET_URLS = 'https://threads.com/@kol3';
    process.env.YT_TARGET_URLS = 'https://youtube.com/@kol4';
    hasYouTubeApiCredentialsMock.mockReturnValue(true);

    const callOrder: string[] = [];
    autoLikeFacebookMock.mockImplementation(async () => { callOrder.push('fb'); });
    autoLikeInstagramMock.mockImplementation(async () => { callOrder.push('ig'); });
    autoLikeThreadsMock.mockImplementation(async () => { callOrder.push('threads'); });
    sharedMetaSession.close.mockImplementation(async () => { callOrder.push('meta-close'); });
    autoLikeYouTubeViaApiMock.mockImplementation(async () => { callOrder.push('yt-api'); });

    await main();

    expect(syncYouTubeSecretsToGitHubMock).toHaveBeenCalledOnce();
    expect(ensureBrowserProfileMock).toHaveBeenCalledOnce();
    expect(openSessionSafelyMock).toHaveBeenCalledOnce();
    expect(openSessionSafelyMock).toHaveBeenCalledWith(PROFILE_DIR);
    expect(callOrder).toEqual(['fb', 'ig', 'threads', 'meta-close', 'yt-api']);
    expect(autoLikeFacebookMock).toHaveBeenCalledWith({
      urls: ['https://fb.com/kol1'],
      maxScrolls: 30,
      maxClicks: 120,
      maxSessionClicks: 500,
      session: sharedMetaSession.session,
    });
    expect(autoLikeInstagramMock).toHaveBeenCalledWith({
      urls: ['https://ig.com/kol2'],
      maxScrolls: 30,
      maxClicks: 120,
      maxSessionClicks: 500,
      session: sharedMetaSession.session,
    });
    expect(autoLikeThreadsMock).toHaveBeenCalledWith({
      urls: ['https://threads.com/@kol3'],
      maxScrolls: 30,
      maxClicks: 120,
      maxSessionClicks: 500,
      session: sharedMetaSession.session,
    });
    expect(sharedMetaSession.close).toHaveBeenCalledOnce();
    expect(autoLikeYouTubeMock).not.toHaveBeenCalled();
    expect(process.exitCode).toBeUndefined();
  });

  it('skips browser profile check when only running YT API (e.g. GitHub Actions)', async () => {
    process.env.SKIP_META = 'true';
    process.env.YT_TARGET_URLS = 'https://youtube.com/@kol4';
    hasYouTubeApiCredentialsMock.mockReturnValue(true);
    ensureBrowserProfileMock.mockReturnValue(false);

    await main();

    expect(ensureBrowserProfileMock).not.toHaveBeenCalled();
    expect(openSessionSafelyMock).not.toHaveBeenCalled();
    expect(autoLikeYouTubeViaApiMock).toHaveBeenCalledWith({
      urls: ['https://youtube.com/@kol4'],
      maxVideos: 100,
    });
    expect(process.exitCode).toBeUndefined();
  });

  it('respects SKIP_META and SKIP_YOUTUBE flags', async () => {
    process.env.FB_TARGET_URLS = 'https://fb.com/kol1';
    process.env.IG_TARGET_URLS = 'https://ig.com/kol2';
    process.env.THREADS_TARGET_URLS = 'https://threads.com/@kol3';
    process.env.YT_TARGET_URLS = 'https://youtube.com/@kol4';
    process.env.SKIP_META = 'true';
    process.env.SKIP_YOUTUBE = 'true';

    await main();

    expect(autoLikeFacebookMock).not.toHaveBeenCalled();
    expect(autoLikeInstagramMock).not.toHaveBeenCalled();
    expect(autoLikeThreadsMock).not.toHaveBeenCalled();
    expect(autoLikeYouTubeMock).not.toHaveBeenCalled();
    expect(autoLikeYouTubeViaApiMock).not.toHaveBeenCalled();
    expect(ensureBrowserProfileMock).not.toHaveBeenCalled();
    expect(openSessionSafelyMock).not.toHaveBeenCalled();
  });

  it('aborts with exitCode = 1 when browser session is needed but .chrome-profile is missing', async () => {
    process.env.FB_TARGET_URLS = 'https://fb.com/kol1';
    ensureBrowserProfileMock.mockReturnValue(false);

    await main();

    expect(ensureBrowserProfileMock).toHaveBeenCalledWith(PROFILE_DIR);
    expect(autoLikeFacebookMock).not.toHaveBeenCalled();
    expect(process.exitCode).toBe(1);
  });

  it('aborts with exitCode = 1 when browser YouTube is needed but .chrome-profile-yt is missing', async () => {
    process.env.YT_TARGET_URLS = 'https://youtube.com/@kol4';
    hasYouTubeApiCredentialsMock.mockReturnValue(false);
    ensureBrowserProfileMock.mockReturnValue(false);

    await main();

    expect(ensureBrowserProfileMock).toHaveBeenCalledWith(YT_PROFILE_DIR);
    expect(autoLikeYouTubeMock).not.toHaveBeenCalled();
    expect(process.exitCode).toBe(1);
  });

  it('falls back to browser YouTube using YT_PROFILE_DIR when API credentials are not configured', async () => {
    process.env.YT_TARGET_URLS = 'https://youtube.com/@kol4';
    hasYouTubeApiCredentialsMock.mockReturnValue(false);

    await main();

    expect(ensureBrowserProfileMock).toHaveBeenCalledOnce();
    expect(ensureBrowserProfileMock).toHaveBeenCalledWith(YT_PROFILE_DIR);
    expect(autoLikeYouTubeMock).toHaveBeenCalledWith({
      urls: ['https://youtube.com/@kol4'],
      maxVideos: 100,
    });
    expect(process.exitCode).toBeUndefined();
  });

  it('applies one-time smart recovery directive: skips completed/capped, force-restarts zero-scan, and resumes incomplete platforms', async () => {
    process.env.FB_TARGET_URLS = 'https://fb.com/1,https://fb.com/2';
    process.env.IG_TARGET_URLS = 'https://ig.com/1,https://ig.com/2,https://ig.com/3';
    process.env.THREADS_TARGET_URLS = 'https://threads.com/1,https://threads.com/2,https://threads.com/3';
    process.env.SKIP_YOUTUBE = 'true';

    consumeOneTimeRecoveryDirectiveMock.mockReturnValue({
      date: '2026-12-10',
      resume: true,
      skipPlatforms: ['facebook'],
      forceRestartPlatforms: ['instagram'],
    });
    resolveTodayMetaResumePlanMock.mockReturnValue({
      date: '2026-12-10',
      hasAnyProgressToday: true,
      platforms: {
        facebook: { platform: 'facebook', totalTargets: 0, startIndex: 1, skip: true, reason: 'skipped' },
        // Even if daily-progress marked IG completedAll=true during selector outage, forceRestart overrides it!
        instagram: { platform: 'instagram', totalTargets: 3, startIndex: 3, skip: true, reason: 'done' },
        threads: { platform: 'threads', totalTargets: 3, startIndex: 2, skip: false, reason: 'from 2' },
      },
    });

    const logSpy = vi.spyOn(console, 'log');
    await main();

    expect(autoLikeFacebookMock).not.toHaveBeenCalled();
    expect(autoLikeInstagramMock).toHaveBeenCalledWith({
      urls: ['https://ig.com/1', 'https://ig.com/2', 'https://ig.com/3'],
      maxScrolls: 30,
      maxClicks: 120,
      maxSessionClicks: 500,
      session: sharedMetaSession.session,
    });
    expect(autoLikeThreadsMock).toHaveBeenCalledWith({
      urls: ['https://threads.com/1', 'https://threads.com/2', 'https://threads.com/3'],
      maxScrolls: 30,
      maxClicks: 120,
      maxSessionClicks: 500,
      session: sharedMetaSession.session,
      startIndex: 2,
    });
    expect(logSpy).toHaveBeenCalledWith(
      '📋 目標總覽: FB 0 個 | YT 0 個 | IG 3 個 | Threads 3 個'
    );
  });

  it('resumes Meta platforms from today progress and skips already-completed platforms when resume=true', async () => {
    process.env.FB_TARGET_URLS = 'https://fb.com/1,https://fb.com/2';
    process.env.IG_TARGET_URLS = 'https://ig.com/1,https://ig.com/2';
    process.env.THREADS_TARGET_URLS = 'https://threads.com/1,https://threads.com/2';
    process.env.SKIP_YOUTUBE = 'true';
    resolveTodayMetaResumePlanMock.mockReturnValue({
      date: '2026-12-07',
      hasAnyProgressToday: true,
      platforms: {
        facebook: { platform: 'facebook', totalTargets: 2, startIndex: 2, skip: false, reason: 'from 2' },
        instagram: { platform: 'instagram', totalTargets: 2, startIndex: 2, skip: true, reason: 'done' },
        threads: { platform: 'threads', totalTargets: 2, startIndex: 2, skip: false, reason: 'from 2' },
      },
    });

    const logSpy = vi.spyOn(console, 'log');
    await main({ resume: true });

    expect(consumeOneTimeRecoveryDirectiveMock).not.toHaveBeenCalled();
    expect(autoLikeFacebookMock).toHaveBeenCalledWith({
      urls: ['https://fb.com/1', 'https://fb.com/2'],
      maxScrolls: 30,
      maxClicks: 120,
      maxSessionClicks: 500,
      session: sharedMetaSession.session,
      startIndex: 2,
    });
    expect(autoLikeInstagramMock).not.toHaveBeenCalled();
    expect(autoLikeThreadsMock).toHaveBeenCalledWith({
      urls: ['https://threads.com/1', 'https://threads.com/2'],
      maxScrolls: 30,
      maxClicks: 120,
      maxSessionClicks: 500,
      session: sharedMetaSession.session,
      startIndex: 2,
    });
    // Skipped platform (instagram) must log 0 in overview so health check doesn't flag it incomplete
    expect(logSpy).toHaveBeenCalledWith(
      '📋 目標總覽: FB 2 個 | YT 0 個 | IG 0 個 | Threads 2 個'
    );
  });

  it('prints resume plan and exits without opening browser when resume=true and dryRun=true', async () => {
    process.env.FB_TARGET_URLS = 'https://fb.com/1';
    process.env.SKIP_YOUTUBE = 'true';
    resolveTodayMetaResumePlanMock.mockReturnValue({
      date: '2026-12-07',
      hasAnyProgressToday: false,
      platforms: {
        facebook: { platform: 'facebook', totalTargets: 1, startIndex: 1, skip: false, reason: 'from 1' },
        instagram: { platform: 'instagram', totalTargets: 0, startIndex: 1, skip: true, reason: 'none' },
        threads: { platform: 'threads', totalTargets: 0, startIndex: 1, skip: true, reason: 'none' },
      },
    });

    await main({ resume: true, dryRun: true });

    expect(ensureBrowserProfileMock).not.toHaveBeenCalled();
    expect(openSessionSafelyMock).not.toHaveBeenCalled();
    expect(autoLikeFacebookMock).not.toHaveBeenCalled();
  });

  it('skips Meta platforms cleanly without crashing when openSessionSafely returns null (e.g. locked profile)', async () => {
    process.env.FB_TARGET_URLS = 'https://fb.com/1';
    process.env.IG_TARGET_URLS = 'https://ig.com/1';
    process.env.THREADS_TARGET_URLS = 'https://threads.com/1';
    process.env.YT_TARGET_URLS = 'https://youtube.com/@kol4';
    hasYouTubeApiCredentialsMock.mockReturnValue(true);
    openSessionSafelyMock.mockResolvedValue(null);

    await main();

    expect(openSessionSafelyMock).toHaveBeenCalledOnce();
    expect(autoLikeFacebookMock).not.toHaveBeenCalled();
    expect(autoLikeInstagramMock).not.toHaveBeenCalled();
    expect(autoLikeThreadsMock).not.toHaveBeenCalled();
    expect(autoLikeYouTubeViaApiMock).toHaveBeenCalledOnce();
  });

  it('skips remaining Meta platforms if the shared Chrome window is closed during Facebook', async () => {
    process.env.FB_TARGET_URLS = 'https://fb.com/1';
    process.env.IG_TARGET_URLS = 'https://ig.com/1';
    process.env.THREADS_TARGET_URLS = 'https://threads.com/1';
    process.env.SKIP_YOUTUBE = 'true';

    autoLikeFacebookMock.mockImplementation(async () => {
      sharedMetaSession.isClosed.mockReturnValue(true);
    });

    await main();

    expect(autoLikeFacebookMock).toHaveBeenCalledOnce();
    expect(autoLikeInstagramMock).not.toHaveBeenCalled();
    expect(autoLikeThreadsMock).not.toHaveBeenCalled();
    expect(console.warn).toHaveBeenCalledWith(expect.stringContaining('偵測到瀏覽器視窗已關閉'));
    expect(sharedMetaSession.close).toHaveBeenCalledOnce();
  });

  it('skips Threads if the shared Chrome window is closed during Instagram', async () => {
    process.env.FB_TARGET_URLS = 'https://fb.com/1';
    process.env.IG_TARGET_URLS = 'https://ig.com/1';
    process.env.THREADS_TARGET_URLS = 'https://threads.com/1';
    process.env.SKIP_YOUTUBE = 'true';

    autoLikeInstagramMock.mockImplementation(async () => {
      sharedMetaSession.isClosed.mockReturnValue(true);
    });

    await main();

    expect(autoLikeFacebookMock).toHaveBeenCalledOnce();
    expect(autoLikeInstagramMock).toHaveBeenCalledOnce();
    expect(autoLikeThreadsMock).not.toHaveBeenCalled();
    expect(console.warn).toHaveBeenCalledWith(expect.stringContaining('偵測到瀏覽器視窗已關閉'));
    expect(sharedMetaSession.close).toHaveBeenCalledOnce();
  });

  it('still closes the shared Meta session if a platform throws unexpectedly', async () => {
    process.env.FB_TARGET_URLS = 'https://fb.com/1';
    process.env.IG_TARGET_URLS = 'https://ig.com/1';
    process.env.SKIP_YOUTUBE = 'true';

    autoLikeFacebookMock.mockRejectedValue(new Error('unexpected crash'));

    await expect(main()).rejects.toThrow('unexpected crash');
    expect(sharedMetaSession.close).toHaveBeenCalledOnce();
    expect(autoLikeInstagramMock).not.toHaveBeenCalled();
  });
});
