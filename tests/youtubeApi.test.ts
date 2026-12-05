import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import {
  YouTubeApiError,
  isQuotaExceededError,
  isRatingDisabledError,
  isPlaylistNotFoundError,
  deriveChannelPlaylists,
  hasYouTubeApiCredentials,
  channelParamsFromUrl,
  autoLikeYouTubeViaApi,
} from '../scripts/youtubeApi';
import { toShortsTabUrl, normalizeYouTubeWatchHrefs } from '../scripts/youtube';

function jsonResponse(data: unknown, status = 200): Response {
  return new Response(status === 204 ? null : JSON.stringify(data), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

describe('scripts/youtubeApi & youtube helpers', () => {
  const originalEnv = { ...process.env };
  const originalExitCode = process.exitCode;

  beforeEach(() => {
    process.env = {
      ...originalEnv,
      YT_OAUTH_CLIENT_ID: 'cid',
      YT_OAUTH_CLIENT_SECRET: 'csecret',
      YT_OAUTH_REFRESH_TOKEN: 'rtoken',
    };
    process.exitCode = undefined;
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
  });

  afterEach(() => {
    process.env = { ...originalEnv };
    process.exitCode = originalExitCode;
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  describe('pure helpers', () => {
    it('detects YouTube API credentials presence', () => {
      expect(hasYouTubeApiCredentials()).toBe(true);
      delete process.env.YT_OAUTH_REFRESH_TOKEN;
      expect(hasYouTubeApiCredentials()).toBe(false);
    });

    it('parses @handle and /channel/UC... URLs', () => {
      expect(channelParamsFromUrl('https://www.youtube.com/@SomeKOL/videos')).toEqual({
        forHandle: '@SomeKOL',
      });
      expect(channelParamsFromUrl('https://www.youtube.com/%40%E4%B8%AD%E6%96%87')).toEqual({
        forHandle: '@中文',
      });
      expect(channelParamsFromUrl('https://www.youtube.com/channel/UC123456')).toEqual({
        id: 'UC123456',
      });
      expect(channelParamsFromUrl('https://www.youtube.com/watch?v=abc')).toBeNull();
    });

    it('derives UULF (videos) and UUSH (shorts) playlists from standard UC/UU IDs', () => {
      expect(
        deriveChannelPlaylists('UC5srf5AzgpDShOCMiIxm6Rw', 'UU5srf5AzgpDShOCMiIxm6Rw'),
      ).toEqual({
        videos: 'UULF5srf5AzgpDShOCMiIxm6Rw',
        shorts: 'UUSH5srf5AzgpDShOCMiIxm6Rw',
        uploads: 'UU5srf5AzgpDShOCMiIxm6Rw',
      });
      expect(deriveChannelPlaylists(undefined, 'UU5srf5AzgpDShOCMiIxm6Rw')).toEqual({
        videos: 'UULF5srf5AzgpDShOCMiIxm6Rw',
        shorts: 'UUSH5srf5AzgpDShOCMiIxm6Rw',
        uploads: 'UU5srf5AzgpDShOCMiIxm6Rw',
      });
      expect(deriveChannelPlaylists('custom', 'UU_SHORT')).toEqual({
        videos: null,
        shorts: null,
        uploads: 'UU_SHORT',
      });
    });

    it('converts channel URLs to /shorts tab URLs and normalizes watch/shorts hrefs', () => {
      expect(toShortsTabUrl('https://www.youtube.com/@%E4%B8%89%E8%98%86%E9%99%B3%E5%BD%A5%E5%BB%B7/videos')).toBe(
        'https://www.youtube.com/@%E4%B8%89%E8%98%86%E9%99%B3%E5%BD%A5%E5%BB%B7/shorts',
      );
      expect(toShortsTabUrl('https://www.youtube.com/channel/UC123456/videos')).toBe(
        'https://www.youtube.com/channel/UC123456/shorts',
      );
      expect(toShortsTabUrl('https://www.youtube.com/@kol')).toBe(
        'https://www.youtube.com/@kol/shorts',
      );
      expect(toShortsTabUrl('https://www.youtube.com/@kol/shorts')).toBeNull();
      expect(toShortsTabUrl('https://www.youtube.com/watch?v=abc')).toBeNull();
      expect(toShortsTabUrl('not-a-url')).toBeNull();

      expect(
        normalizeYouTubeWatchHrefs([
          null,
          undefined,
          '/watch?v=vid12345678&pp=abc',
          '/watch?v=vid12345678',
          '/shorts/sht87654321',
          '/shorts/sht87654321?feature=share',
          '/about',
        ]),
      ).toEqual(['/watch?v=vid12345678', '/watch?v=sht87654321']);
    });

    it('identifies quotaExceeded, videoRatingDisabled, and playlistNotFound errors', () => {
      expect(
        isQuotaExceededError(new YouTubeApiError('POST', '/videos/rate', 403, 'quotaExceeded')),
      ).toBe(true);
      expect(
        isQuotaExceededError(new YouTubeApiError('GET', '/channels', 403, 'dailyLimitExceeded')),
      ).toBe(true);
      expect(
        isQuotaExceededError(new YouTubeApiError('GET', '/channels', 403, 'youtube.quota')),
      ).toBe(true);
      expect(
        isQuotaExceededError(new YouTubeApiError('GET', '/channels', 403, 'forbidden')),
      ).toBe(false);
      expect(isQuotaExceededError(new Error('HTTP 403 quotaExceeded'))).toBe(true);
      expect(isQuotaExceededError(new Error('HTTP 500 internal'))).toBe(false);

      expect(
        isRatingDisabledError(new YouTubeApiError('POST', '/videos/rate', 403, 'videoRatingDisabled')),
      ).toBe(true);
      expect(
        isRatingDisabledError(new YouTubeApiError('POST', '/videos/rate', 403, 'quotaExceeded')),
      ).toBe(false);
      expect(isRatingDisabledError(new Error('403 videoRatingDisabled'))).toBe(true);
      expect(isRatingDisabledError(new Error('403 forbidden'))).toBe(false);

      expect(
        isPlaylistNotFoundError(new YouTubeApiError('GET', '/playlistItems', 404, 'playlistNotFound')),
      ).toBe(true);
      expect(
        isPlaylistNotFoundError(new YouTubeApiError('GET', '/playlistItems', 404, 'other')),
      ).toBe(false);
      expect(isPlaylistNotFoundError(new Error('404 playlistNotFound'))).toBe(true);
      expect(isPlaylistNotFoundError(new Error('404 notFound'))).toBe(false);
    });
  });

  describe('autoLikeYouTubeViaApi', () => {
    it('returns immediately when urls is empty', async () => {
      const fetchMock = vi.fn();
      vi.stubGlobal('fetch', fetchMock);

      const res = await autoLikeYouTubeViaApi({ urls: [] });
      expect(res).toEqual({ likedCount: 0, quotaExhausted: false, estimatedUnitsUsed: 0 });
      expect(fetchMock).not.toHaveBeenCalled();
    });

    it('sets exitCode = 1 when OAuth token exchange fails', async () => {
      vi.stubGlobal(
        'fetch',
        vi.fn().mockResolvedValue(new Response('invalid_grant', { status: 400 })),
      );

      const res = await autoLikeYouTubeViaApi({ urls: ['https://www.youtube.com/@kol'] });
      expect(res).toEqual({ likedCount: 0, quotaExhausted: false, estimatedUnitsUsed: 0 });
      expect(process.exitCode).toBe(1);
    });

    it('likes regular UULF videos when present without querying UUSH shorts', async () => {
      vi.useFakeTimers();
      const requestedPlaylists: string[] = [];
      const fetchMock = vi.fn(async (input: string | URL) => {
        const url = String(input);
        if (url.includes('oauth2.googleapis.com/token')) {
          return jsonResponse({ access_token: 'access-123' });
        }
        if (url.includes('/channels?')) {
          return jsonResponse({
            items: [
              {
                id: 'UCCgX_T7h2mH5JgISoSjy-Ig',
                snippet: { title: 'Test KOL' },
                contentDetails: { relatedPlaylists: { uploads: 'UUCgX_T7h2mH5JgISoSjy-Ig' } },
              },
            ],
          });
        }
        if (url.includes('/playlistItems?')) {
          const pid = new URL(url).searchParams.get('playlistId')!;
          requestedPlaylists.push(pid);
          if (!url.includes('pageToken=p2')) {
            return jsonResponse({
              items: [
                { contentDetails: { videoId: 'v1' } },
                { contentDetails: { videoId: 'v2' } },
              ],
              nextPageToken: 'p2',
            });
          }
          return jsonResponse({
            items: [{ contentDetails: { videoId: 'v3' } }],
          });
        }
        if (url.includes('/videos/getRating?')) {
          return jsonResponse({
            items: [
              { videoId: 'v1', rating: 'like' },
              { videoId: 'v2', rating: 'none' },
              { videoId: 'v3', rating: 'none' },
            ],
          });
        }
        if (url.includes('/videos/rate?')) {
          return jsonResponse(null, 204);
        }
        throw new Error(`Unexpected URL: ${url}`);
      });
      vi.stubGlobal('fetch', fetchMock);

      const promise = autoLikeYouTubeViaApi({
        urls: ['https://www.youtube.com/@testkol/videos'],
        maxVideos: 3,
      });
      await vi.runAllTimersAsync();
      const result = await promise;

      expect(requestedPlaylists).toEqual([
        'UULFCgX_T7h2mH5JgISoSjy-Ig',
        'UULFCgX_T7h2mH5JgISoSjy-Ig',
      ]);
      expect(result).toEqual({
        likedCount: 2,
        quotaExhausted: false,
        estimatedUnitsUsed: 104,
      });
      expect(process.exitCode).toBeUndefined();
    });

    it('falls back from UULF (404/empty) to UUSH Shorts when channel has no regular videos', async () => {
      vi.useFakeTimers();
      const requestedPlaylists: string[] = [];
      const fetchMock = vi.fn(async (input: string | URL) => {
        const url = String(input);
        if (url.includes('oauth2.googleapis.com/token')) {
          return jsonResponse({ access_token: 'access-shorts' });
        }
        if (url.includes('forHandle=%40shortsOnly')) {
          return jsonResponse({
            items: [
              {
                id: 'UC5srf5AzgpDShOCMiIxm6Rw',
                snippet: { title: '三蘆陳彥廷' },
                contentDetails: { relatedPlaylists: { uploads: 'UU5srf5AzgpDShOCMiIxm6Rw' } },
              },
            ],
          });
        }
        if (url.includes('forHandle=%40streamsOnly')) {
          return jsonResponse({
            items: [
              {
                id: 'UC9999999999999999999999',
                snippet: { title: 'Streams Only' },
                contentDetails: { relatedPlaylists: { uploads: 'UU9999999999999999999999' } },
              },
            ],
          });
        }
        if (url.includes('/playlistItems?')) {
          const pid = new URL(url).searchParams.get('playlistId')!;
          requestedPlaylists.push(pid);
          if (pid === 'UULF5srf5AzgpDShOCMiIxm6Rw') {
            return new Response(JSON.stringify({ error: { reason: 'playlistNotFound' } }), {
              status: 404,
            });
          }
          if (pid === 'UUSH5srf5AzgpDShOCMiIxm6Rw') {
            return jsonResponse({
              items: [{ contentDetails: { videoId: 'short1' } }],
            });
          }
          if (pid === 'UULF9999999999999999999999' || pid === 'UUSH9999999999999999999999') {
            return jsonResponse({ items: [] });
          }
          if (pid === 'UU9999999999999999999999') {
            return jsonResponse({
              items: [{ contentDetails: { videoId: 'stream1' } }],
            });
          }
        }
        if (url.includes('/videos/getRating?')) {
          const id = new URL(url).searchParams.get('id')!;
          return jsonResponse({ items: [{ videoId: id, rating: 'none' }] });
        }
        if (url.includes('/videos/rate?')) {
          return jsonResponse(null, 204);
        }
        throw new Error(`Unexpected URL: ${url}`);
      });
      vi.stubGlobal('fetch', fetchMock);

      const promise = autoLikeYouTubeViaApi({
        urls: [
          'https://www.youtube.com/@shortsOnly/videos',
          'https://www.youtube.com/@streamsOnly/videos',
        ],
      });
      await vi.runAllTimersAsync();
      const res = await promise;

      expect(requestedPlaylists).toEqual([
        'UULF5srf5AzgpDShOCMiIxm6Rw',
        'UUSH5srf5AzgpDShOCMiIxm6Rw',
        'UULF9999999999999999999999',
        'UUSH9999999999999999999999',
        'UU9999999999999999999999',
      ]);
      expect(res.likedCount).toBe(2);
      expect(process.exitCode).toBeUndefined();
    });

    it('skips individual 403 videoRatingDisabled videos and continues liking remaining videos', async () => {
      vi.useFakeTimers();
      const fetchMock = vi.fn(async (input: string | URL) => {
        const url = String(input);
        if (url.includes('oauth2.googleapis.com/token')) {
          return jsonResponse({ access_token: 'tok' });
        }
        if (url.includes('/channels?')) {
          return jsonResponse({
            items: [
              {
                snippet: { title: 'KOL' },
                contentDetails: { relatedPlaylists: { uploads: 'UU_CUSTOM' } },
              },
            ],
          });
        }
        if (url.includes('/playlistItems?')) {
          return jsonResponse({
            items: [
              { contentDetails: { videoId: 'disabledVid' } },
              { contentDetails: { videoId: 'okVid' } },
            ],
          });
        }
        if (url.includes('/videos/getRating?')) {
          return jsonResponse({
            items: [
              { videoId: 'disabledVid', rating: 'none' },
              { videoId: 'okVid', rating: 'none' },
            ],
          });
        }
        if (url.includes('/videos/rate?')) {
          if (url.includes('id=disabledVid')) {
            return new Response(JSON.stringify({ error: { reason: 'videoRatingDisabled' } }), {
              status: 403,
            });
          }
          return jsonResponse(null, 204);
        }
        throw new Error(`Unexpected URL: ${url}`);
      });
      vi.stubGlobal('fetch', fetchMock);

      const promise = autoLikeYouTubeViaApi({ urls: ['https://www.youtube.com/@kol'] });
      await vi.runAllTimersAsync();
      const res = await promise;

      expect(res.likedCount).toBe(1);
      expect(res.quotaExhausted).toBe(false);
      expect(process.exitCode).toBeUndefined();
    });

    it('handles invalid URLs, missing channels, empty playlists, and all-liked channels', async () => {
      const fetchMock = vi.fn(async (input: string | URL) => {
        const url = String(input);
        if (url.includes('oauth2.googleapis.com/token')) {
          return jsonResponse({ access_token: 'tok' });
        }
        if (url.includes('forHandle=%40missing')) {
          return jsonResponse({ items: [] });
        }
        if (url.includes('forHandle=%40empty')) {
          return jsonResponse({
            items: [
              {
                id: 'UC0000000000000000000000',
                snippet: { title: 'Empty' },
                contentDetails: { relatedPlaylists: { uploads: 'UU0000000000000000000000' } },
              },
            ],
          });
        }
        if (
          url.includes('playlistId=UULF0000000000000000000000') ||
          url.includes('playlistId=UUSH0000000000000000000000') ||
          url.includes('playlistId=UU0000000000000000000000')
        ) {
          return new Response(JSON.stringify({ error: { reason: 'playlistNotFound' } }), {
            status: 404,
          });
        }
        if (url.includes('forHandle=%40already')) {
          return jsonResponse({
            items: [
              {
                snippet: { title: 'Already Liked' },
                contentDetails: { relatedPlaylists: { uploads: 'UU_ALREADY' } },
              },
            ],
          });
        }
        if (url.includes('playlistId=UU_ALREADY')) {
          return jsonResponse({ items: [{ contentDetails: { videoId: 'v1' } }] });
        }
        if (url.includes('/videos/getRating?')) {
          return jsonResponse({ items: [{ videoId: 'v1', rating: 'like' }] });
        }
        throw new Error(`Unexpected URL: ${url}`);
      });
      vi.stubGlobal('fetch', fetchMock);

      const res = await autoLikeYouTubeViaApi({
        urls: [
          'https://www.youtube.com/watch?v=invalid',
          'https://www.youtube.com/@missing',
          'https://www.youtube.com/@empty',
          'https://www.youtube.com/@already',
        ],
      });

      expect(res.likedCount).toBe(0);
      expect(res.quotaExhausted).toBe(false);
      expect(process.exitCode).toBeUndefined();
    });

    it('gracefully circuit-breaks on 403 quotaExceeded without setting exitCode = 1', async () => {
      const fetchMock = vi.fn(async (input: string | URL) => {
        const url = String(input);
        if (url.includes('oauth2.googleapis.com/token')) {
          return jsonResponse({ access_token: 'tok' });
        }
        if (url.includes('/channels?')) {
          return jsonResponse({
            items: [
              {
                snippet: { title: 'KOL' },
                contentDetails: { relatedPlaylists: { uploads: 'UU_1' } },
              },
            ],
          });
        }
        if (url.includes('/playlistItems?')) {
          return jsonResponse({ items: [{ contentDetails: { videoId: 'v1' } }] });
        }
        if (url.includes('/videos/getRating?')) {
          return jsonResponse({ items: [{ videoId: 'v1', rating: 'none' }] });
        }
        if (url.includes('/videos/rate?')) {
          return new Response(JSON.stringify({ error: { reason: 'quotaExceeded' } }), {
            status: 403,
          });
        }
        throw new Error(`Unexpected URL: ${url}`);
      });
      vi.stubGlobal('fetch', fetchMock);

      const res = await autoLikeYouTubeViaApi({
        urls: ['https://www.youtube.com/@kol1', 'https://www.youtube.com/@kol2'],
      });

      expect(res.quotaExhausted).toBe(true);
      expect(res.likedCount).toBe(0);
      expect(process.exitCode).toBeUndefined();
    });

    it('records exitCode = 1 on unexpected API errors during playlist fetch or channel lookup', async () => {
      const fetchMock = vi.fn(async (input: string | URL) => {
        const url = String(input);
        if (url.includes('oauth2.googleapis.com/token')) {
          return jsonResponse({ access_token: 'tok' });
        }
        if (url.includes('forHandle=%40playlist500')) {
          return jsonResponse({
            items: [
              {
                snippet: { title: 'Broken Playlist' },
                contentDetails: { relatedPlaylists: { uploads: 'UU_BROKEN' } },
              },
            ],
          });
        }
        return new Response('Internal Server Error', { status: 500 });
      });
      vi.stubGlobal('fetch', fetchMock);

      await autoLikeYouTubeViaApi({
        urls: ['https://www.youtube.com/@broken', 'https://www.youtube.com/@playlist500'],
      });
      expect(process.exitCode).toBe(1);
    });

    it('starts from the specified 1-based startIndex and skips when startIndex exceeds total', async () => {
      vi.spyOn(console, 'warn').mockImplementation(() => {});
      const requestedHandles: string[] = [];
      const fetchMock = vi.fn(async (input: string | URL) => {
        const url = String(input);
        if (url.includes('oauth2.googleapis.com/token')) {
          return jsonResponse({ access_token: 'tok' });
        }
        if (url.includes('/channels?')) {
          const handle = new URL(url).searchParams.get('forHandle') || '';
          requestedHandles.push(handle);
          return jsonResponse({ items: [] });
        }
        throw new Error(`Unexpected URL: ${url}`);
      });
      vi.stubGlobal('fetch', fetchMock);

      await autoLikeYouTubeViaApi({
        urls: ['https://www.youtube.com/@first', 'https://www.youtube.com/@second'],
        startIndex: 2,
      });
      expect(requestedHandles).toEqual(['@second']);

      fetchMock.mockClear();
      const skipped = await autoLikeYouTubeViaApi({
        urls: ['https://www.youtube.com/@first'],
        startIndex: 5,
      });
      expect(skipped).toEqual({ likedCount: 0, quotaExhausted: false, estimatedUnitsUsed: 0 });
      expect(fetchMock).not.toHaveBeenCalled();
    });
  });
});
