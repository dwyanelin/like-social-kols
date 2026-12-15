import { parseUrls, parseStartIndexArg, resolveStartOffset } from './utils';
import { attachManualLogTee } from './manualLog';
import 'dotenv/config';

// YouTube 官方 API 模式：用 OAuth refresh token 換 access token 後呼叫 videos.rate。
// 相比瀏覽器模擬：refresh token 不會像 cookie 一樣過期、不受前端改版影響，
// 且配額內的正常使用不會觸發風控（videos.rate 每次 50 單位，預設每日配額 10,000）。

const OAUTH_TOKEN_URL = 'https://oauth2.googleapis.com/token';
const API_BASE = 'https://www.googleapis.com/youtube/v3';

export interface YouTubeApiOptions {
  urls: string[];
  /** 每個頻道最多處理幾支影片 */
  maxVideos?: number;
  /** 從第幾個目標開始執行（1-based，預設 1） */
  startIndex?: number;
}

export interface YouTubeApiResult {
  likedCount: number;
  quotaExhausted: boolean;
  estimatedUnitsUsed: number;
}

export interface DerivedChannelPlaylists {
  videos: string | null;
  shorts: string | null;
  uploads: string;
}

export class YouTubeApiError extends Error {
  status: number;
  body: string;
  constructor(method: string, path: string, status: number, body: string) {
    super(`YouTube API ${method} ${path} 失敗 (${status}): ${body}`);
    this.status = status;
    this.body = body;
  }
}

/** 判斷是否為 YouTube Data API 每日配額耗盡 (403 quotaExceeded / dailyLimitExceeded) */
export function isQuotaExceededError(err: unknown): boolean {
  if (err instanceof YouTubeApiError) {
    return (
      err.status === 403 &&
      (err.body.includes('quotaExceeded') ||
        err.body.includes('dailyLimitExceeded') ||
        err.body.includes('youtube.quota'))
    );
  }
  const msg = (err as Error)?.message || '';
  return (
    msg.includes('403') &&
    (msg.includes('quotaExceeded') ||
      msg.includes('dailyLimitExceeded') ||
      msg.includes('youtube.quota'))
  );
}

/** 判斷是否為單支影片關閉評分功能導致的 403 videoRatingDisabled */
export function isRatingDisabledError(err: unknown): boolean {
  if (err instanceof YouTubeApiError) {
    return err.status === 403 && err.body.includes('videoRatingDisabled');
  }
  const msg = (err as Error)?.message || '';
  return msg.includes('403') && msg.includes('videoRatingDisabled');
}

/** 判斷是否為頻道尚無對應清單（如無一般影片或無上傳內容）導致的 404 playlistNotFound */
export function isPlaylistNotFoundError(err: unknown): boolean {
  if (err instanceof YouTubeApiError) {
    return err.status === 404 && err.body.includes('playlistNotFound');
  }
  const msg = (err as Error)?.message || '';
  return msg.includes('404') && msg.includes('playlistNotFound');
}

/**
 * 從頻道 ID (`UC...`) 或總上傳清單 ID (`UU...`) 推導出：
 * - `UULF...`：一般長片 (`/videos`) 專屬系統清單
 * - `UUSH...`：Shorts (`/shorts`) 專屬系統清單
 * - `uploads`：原始總上傳清單 (`UU...`，涵蓋一般影片、Shorts 與直播留檔)
 */
export function deriveChannelPlaylists(
  channelId: string | undefined,
  uploadsPlaylist: string,
): DerivedChannelPlaylists {
  let suffix: string | null = null;
  if (channelId && /^UC[A-Za-z0-9_-]{20,}$/.test(channelId)) {
    suffix = channelId.slice(2);
  } else if (/^UU[A-Za-z0-9_-]{20,}$/.test(uploadsPlaylist)) {
    suffix = uploadsPlaylist.slice(2);
  }
  if (!suffix) {
    return { videos: null, shorts: null, uploads: uploadsPlaylist };
  }
  return {
    videos: `UULF${suffix}`,
    shorts: `UUSH${suffix}`,
    uploads: uploadsPlaylist,
  };
}

export function hasYouTubeApiCredentials(): boolean {
  return !!(
    process.env.YT_OAUTH_CLIENT_ID &&
    process.env.YT_OAUTH_CLIENT_SECRET &&
    process.env.YT_OAUTH_REFRESH_TOKEN
  );
}

async function getAccessToken(): Promise<string> {
  const res = await fetch(OAUTH_TOKEN_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      client_id: process.env.YT_OAUTH_CLIENT_ID!,
      client_secret: process.env.YT_OAUTH_CLIENT_SECRET!,
      refresh_token: process.env.YT_OAUTH_REFRESH_TOKEN!,
      grant_type: 'refresh_token',
    }),
  });
  if (!res.ok) {
    throw new Error(`OAuth token 更新失敗 (${res.status}): ${await res.text()}\n` +
      '   請確認 YT_OAUTH_CLIENT_ID / YT_OAUTH_CLIENT_SECRET / YT_OAUTH_REFRESH_TOKEN，' +
      '必要時重新執行 `pnpm auth:yt` 取得新的 refresh token。');
  }
  return (await res.json() as { access_token: string }).access_token;
}

async function apiFetch(token: string, method: 'GET' | 'POST', path: string, params: Record<string, string>): Promise<any> {
  const url = `${API_BASE}${path}?${new URLSearchParams(params)}`;
  const res = await fetch(url, { method, headers: { Authorization: `Bearer ${token}` } });
  if (!res.ok) {
    const body = await res.text();
    throw new YouTubeApiError(method, path, res.status, body);
  }
  return res.status === 204 ? null : res.json();
}

async function fetchPlaylistVideoIds(
  token: string,
  playlistId: string,
  maxVideos: number,
  onUnitUsed: () => void,
): Promise<string[]> {
  const videoIds: string[] = [];
  let pageToken: string | undefined;
  try {
    while (videoIds.length < maxVideos) {
      const remaining = maxVideos - videoIds.length;
      const pageParams: Record<string, string> = {
        part: 'contentDetails',
        playlistId,
        maxResults: String(Math.min(remaining, 50)),
      };
      if (pageToken) pageParams.pageToken = pageToken;

      onUnitUsed();
      const playlist = await apiFetch(token, 'GET', '/playlistItems', pageParams);
      const pageIds: string[] = (playlist.items || []).map((i: any) => i.contentDetails.videoId);
      videoIds.push(...pageIds);

      pageToken = playlist.nextPageToken;
      if (!pageToken || pageIds.length === 0) break;
    }
  } catch (err) {
    if (isPlaylistNotFoundError(err)) {
      return [];
    }
    throw err;
  }
  return videoIds.slice(0, maxVideos);
}

/** 從頻道 URL 解析出 channels.list 的查詢參數（支援 @handle 與 /channel/UC... 兩種格式） */
export function channelParamsFromUrl(targetUrl: string): Record<string, string> | null {
  const path = decodeURIComponent(new URL(targetUrl).pathname);
  const handleMatch = path.match(/^\/(@[^/]+)/);
  if (handleMatch) return { forHandle: handleMatch[1] };
  const idMatch = path.match(/^\/channel\/([^/]+)/);
  if (idMatch) return { id: idMatch[1] };
  return null;
}

export async function autoLikeYouTubeViaApi({
  urls,
  maxVideos = 100,
  startIndex = 1,
}: YouTubeApiOptions): Promise<YouTubeApiResult> {
  if (!urls || urls.length === 0) {
    console.log('ℹ️ 沒有 YouTube 目標 URL，跳過。');
    return { likedCount: 0, quotaExhausted: false, estimatedUnitsUsed: 0 };
  }

  const startOffset = resolveStartOffset(urls.length, startIndex);
  if (startOffset >= urls.length) {
    console.warn(`⚠️ [YT-API] 指定的起始編號 (${startIndex}) 超過目標總數 (${urls.length})，跳過。`);
    return { likedCount: 0, quotaExhausted: false, estimatedUnitsUsed: 0 };
  }

  const startNote =
    startOffset > 0 ? `，從第 ${startOffset + 1} 個開始（尚餘 ${urls.length - startOffset} 個）` : '';
  console.log(
    `🤖 啟動 YouTube 自動按讚 (官方 API 模式)，共 ${urls.length} 個目標${startNote} (每頻道最多 ${maxVideos} 支，無一般影片時自動轉按 Shorts，遇 403 配額耗盡將優雅熔斷)...`
  );

  let token: string;
  try {
    token = await getAccessToken();
  } catch (e) {
    console.error(`🚫 [YT-API] ${(e as Error).message}`);
    process.exitCode = 1;
    return { likedCount: 0, quotaExhausted: false, estimatedUnitsUsed: 0 };
  }

  let totalLikes = 0;
  let estimatedUnitsUsed = 0;
  let checkedChannels = 0;
  let quotaExhausted = false;
  const countUnit = () => {
    estimatedUnitsUsed += 1;
  };

  for (let idx = startOffset; idx < urls.length; idx++) {
    const targetUrl = urls[idx];
    console.log(`\n➡️ [YT-API] 目前目標 (${idx + 1}/${urls.length}): ${targetUrl}`);
    try {
      const params = channelParamsFromUrl(targetUrl);
      if (!params) {
        console.log(`⚠️ [YT-API] 無法從 URL 解析頻道（支援 youtube.com/@handle 或 /channel/UC...）: ${targetUrl}`);
        continue;
      }

      // 查詢頻道資訊 (channels.list 消耗 1 點)
      estimatedUnitsUsed += 1;
      const channels = await apiFetch(token, 'GET', '/channels', { part: 'contentDetails,snippet', ...params });
      const channel = channels.items?.[0];
      if (!channel) {
        console.log('⚠️ [YT-API] 找不到頻道。');
        continue;
      }

      const channelTitle: string = channel.snippet.title;
      const uploadsPlaylist: string = channel.contentDetails.relatedPlaylists.uploads;
      const playlists = deriveChannelPlaylists(channel.id, uploadsPlaylist);

      let targetVideoIds: string[] = [];
      if (playlists.videos && playlists.shorts) {
        // 規則：優先針對一般影片 (videos / UULF) 按讚；若無一般影片，自動轉而對 Shorts (UUSH) 按讚
        targetVideoIds = await fetchPlaylistVideoIds(token, playlists.videos, maxVideos, countUnit);
        if (targetVideoIds.length > 0) {
          console.log(`🎥 [YT-API] 頻道「${channelTitle}」最新 ${targetVideoIds.length} 支一般影片 (videos)，檢查按讚狀態...`);
        } else {
          console.log(`ℹ️ [YT-API] 頻道「${channelTitle}」無一般影片 (videos)，轉而檢查 Shorts 清單...`);
          targetVideoIds = await fetchPlaylistVideoIds(token, playlists.shorts, maxVideos, countUnit);
          if (targetVideoIds.length > 0) {
            console.log(`🎬 [YT-API] 頻道「${channelTitle}」最新 ${targetVideoIds.length} 支 Shorts，檢查按讚狀態...`);
          } else {
            // 若連 Shorts 也沒有（例如僅有直播留檔 streams），最後退回總上傳清單 UU 檢查
            targetVideoIds = await fetchPlaylistVideoIds(token, playlists.uploads, maxVideos, countUnit);
            if (targetVideoIds.length > 0) {
              console.log(`🎥 [YT-API] 頻道「${channelTitle}」最新 ${targetVideoIds.length} 支直播／其他上傳內容，檢查按讚狀態...`);
            }
          }
        }
      } else {
        targetVideoIds = await fetchPlaylistVideoIds(token, playlists.uploads, maxVideos, countUnit);
        if (targetVideoIds.length > 0) {
          console.log(`🎥 [YT-API] 頻道「${channelTitle}」最新 ${targetVideoIds.length} 支影片，檢查按讚狀態...`);
        }
      }

      checkedChannels++;
      if (targetVideoIds.length === 0) {
        console.log('ℹ️ [YT-API] 此頻道目前尚無公開影片或 Shorts，跳到下一個目標。');
        continue;
      }

      // 查詢哪些還沒按過讚（videos.getRating 每次上限 50 支 ID，分批查詢、每批消耗 1 點）
      const notLiked: string[] = [];
      for (let i = 0; i < targetVideoIds.length; i += 50) {
        const batch = targetVideoIds.slice(i, i + 50);
        estimatedUnitsUsed += 1;
        const ratings = await apiFetch(token, 'GET', '/videos/getRating', { id: batch.join(',') });
        const batchNotLiked: string[] = (ratings.items || [])
          .filter((r: any) => r.rating !== 'like')
          .map((r: any) => r.videoId);
        notLiked.push(...batchNotLiked);
      }

      if (notLiked.length === 0) {
        console.log('ℹ️ [YT-API] 這些內容全都按過讚了，跳到下一個目標。');
        continue;
      }

      let likeCount = 0;
      for (const videoId of notLiked) {
        try {
          // videos.rate 每次消耗 50 點
          await apiFetch(token, 'POST', '/videos/rate', { id: videoId, rating: 'like' });
          estimatedUnitsUsed += 50;
          likeCount++;
          totalLikes++;
          console.log(
            `🎉 [YT-API] https://youtu.be/${videoId} 按讚成功！(${likeCount}/${notLiked.length}，本次總累計: ${totalLikes} 讚)`
          );
          await new Promise(r => setTimeout(r, 300));
        } catch (rateErr) {
          if (isRatingDisabledError(rateErr)) {
            estimatedUnitsUsed += 50;
            console.log(`ℹ️ [YT-API] https://youtu.be/${videoId} 已關閉評分功能 (videoRatingDisabled)，略過此片。`);
            continue;
          }
          throw rateErr;
        }
      }

      console.log(`📊 [YT-API] 目標 [${targetUrl}] 結束，共實際按了 ${likeCount} 個讚`);
    } catch (e) {
      if (isQuotaExceededError(e)) {
        console.log(
          '\n🛑 [YT-API] 偵測到 YouTube Data API 每日配額已用罄 (403 quotaExceeded)，觸發優雅熔斷！'
        );
        console.log(
          `ℹ️ [YT-API] 本次已成功按讚 ${totalLikes} 支影片；剩餘目標將於配額重置後（台灣時間每日 16:00 / 夏令 15:00）由下次排程自動接續處理。`
        );
        quotaExhausted = true;
        break;
      }
      console.error(`❌ [YT-API] 處理 ${targetUrl} 時發生錯誤: ${(e as Error).message}`);
      process.exitCode = 1;
    }
  }

  console.log(
    `\n✅ YouTube (API) 任務結束：共檢查 ${checkedChannels}/${urls.length} 個頻道，累計新按讚 ${totalLikes} 支影片（預估消耗配額 ~${estimatedUnitsUsed} 點）`
  );
  return { likedCount: totalLikes, quotaExhausted, estimatedUnitsUsed };
}

export default autoLikeYouTubeViaApi;

// 若直接執行此檔案
if (require.main === module) {
  attachManualLogTee({ commandName: 'like:yt:api' });
  let startIndex = 1;
  try {
    startIndex = parseStartIndexArg();
  } catch (e) {
    console.error(`❌ ${(e as Error).message}`);
    process.exit(1);
  }
  if (!hasYouTubeApiCredentials()) {
    console.error('❌ 缺少 YT_OAUTH_CLIENT_ID / YT_OAUTH_CLIENT_SECRET / YT_OAUTH_REFRESH_TOKEN，請先執行 `pnpm auth:yt`。');
    process.exit(1);
  }
  autoLikeYouTubeViaApi({ urls: parseUrls('YT_TARGET_URLS'), startIndex });
}
