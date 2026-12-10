import fs from 'fs';
import path from 'path';
import { formatLogTimestamp } from './utils';
import type { MetaPlatformKey } from './checkRunHealth';

export const DAILY_PROGRESS_FILE = 'daily-progress.json';

export interface PlatformDailyProgress {
  lastVisitedIndex: number;
  /** 下次續跑應開始的 1-based 目標編號（目標已完成則為 lastVisitedIndex + 1；若於目標中途停止則為 lastVisitedIndex） */
  nextStartIndex?: number;
  totalTargets: number;
  completedAll: boolean;
}

export interface DailyProgressState {
  date: string;
  updatedAt: string;
  platforms: Partial<Record<MetaPlatformKey, PlatformDailyProgress>>;
}

export interface PlatformResumeDecision {
  platform: MetaPlatformKey;
  totalTargets: number;
  startIndex: number;
  skip: boolean;
  reason: string;
}

export interface MetaResumePlan {
  date: string;
  hasAnyProgressToday: boolean;
  platforms: Record<MetaPlatformKey, PlatformResumeDecision>;
}

const META_LOG_SPEC: Record<
  MetaPlatformKey,
  { tag: 'FB' | 'IG' | 'Threads'; label: 'Facebook' | 'Instagram' | 'Threads' }
> = {
  facebook: { tag: 'FB', label: 'Facebook' },
  instagram: { tag: 'IG', label: 'Instagram' },
  threads: { tag: 'Threads', label: 'Threads' },
};

/**
 * 從當日日誌檔（包含當日所有執行區段）解析各 Meta 平台今天最遠有效進度，
 * 排除載入逾時／網路瞬斷等失敗目標，並判斷該平台是否已完整跑完最後一個目標且未觸發上限或異常中止。
 */
export function parseDailyLogProgress(
  fullLog: string
): Partial<Record<MetaPlatformKey, PlatformDailyProgress>> {
  const result: Partial<Record<MetaPlatformKey, PlatformDailyProgress>> = {};

  for (const [key, spec] of Object.entries(META_LOG_SPEC) as Array<
    [MetaPlatformKey, { tag: 'FB' | 'IG' | 'Threads'; label: string }]
  >) {
    const targetRe = new RegExp(`➡️ \\[${spec.tag}\\] 目前目標 \\((\\d+)\\/(\\d+)\\):`, 'g');
    const occurrences: Array<{
      visited: number;
      total: number;
      matchStart: number;
      matchEnd: number;
    }> = [];

    let match: RegExpExecArray | null;
    while ((match = targetRe.exec(fullLog)) !== null) {
      occurrences.push({
        visited: parseInt(match[1], 10),
        total: parseInt(match[2], 10),
        matchStart: match.index,
        matchEnd: match.index + match[0].length,
      });
    }

    let maxNextStart = 0;
    let maxVisited = 0;
    let totalAtMax = 0;
    let completedAll = false;
    const endBannerRe = new RegExp(`✅ ${spec.label} 任務結束`);

    for (let i = 0; i < occurrences.length; i++) {
      const curr = occurrences[i];
      const nextStart = i + 1 < occurrences.length ? occurrences[i + 1].matchStart : fullLog.length;
      const rawBlock = fullLog.slice(curr.matchEnd, nextStart);
      const endBannerMatch = rawBlock.match(endBannerRe);
      const block =
        endBannerMatch && endBannerMatch.index !== undefined
          ? rawBlock.slice(0, endBannerMatch.index)
          : rawBlock;

      // 若該目標因網路瞬斷、導覽逾時或處理錯誤被略過，不應往前推進進度（避免續跑時漏掉這些失敗目標）
      const failedToLoad =
        block.includes(`⚠️ [${spec.tag}] 目標載入逾時或網路瞬斷`) ||
        block.includes(`⚠️ [${spec.tag}] 處理目標時發生錯誤`);
      if (failedToLoad) continue;

      const hitCapOrAbort =
        block.includes(`🛡️ [${spec.tag}] 已達單次執行安全按讚上限`) ||
        block.includes(`🛑 [${spec.tag}]`) ||
        block.includes(`🚫 [${spec.tag}]`) ||
        block.includes(`❌ ${spec.label} 腳本發生錯誤`);

      const hasCleanFinish =
        block.includes(`📊 [${spec.tag}] 總結本次目標執行:`) ||
        block.includes(`⚠️ [${spec.tag}] 目標頁面無法查看`) ||
        block.includes(`⚠️ [${spec.tag}] 目標頁面無法顯示或未載入導覽列`);

      const targetDone = hasCleanFinish && !hitCapOrAbort;
      const candidateNextStart = targetDone ? curr.visited + 1 : curr.visited;
      const candidateCompletedAll = targetDone && curr.total > 0 && curr.visited >= curr.total;

      if (
        candidateNextStart > maxNextStart ||
        (candidateNextStart === maxNextStart && candidateCompletedAll && !completedAll)
      ) {
        maxNextStart = candidateNextStart;
        totalAtMax = curr.total;
        completedAll = candidateCompletedAll;
      }
      maxVisited = Math.max(maxVisited, curr.visited);
    }

    if (maxNextStart === 0) continue;

    result[key] = {
      lastVisitedIndex: maxVisited,
      nextStartIndex: maxNextStart,
      totalTargets: totalAtMax,
      completedAll,
    };
  }

  return result;
}

/**
 * 讀取今日的結構化進度檔（logs/daily-progress.json）；若非今日或檔案不存在／損毀則回傳 null。
 */
export function readTodayProgressFile(
  logDir: string = 'logs',
  today: string = formatLogTimestamp().slice(0, 10)
): DailyProgressState | null {
  const filePath = path.join(logDir, DAILY_PROGRESS_FILE);
  if (!fs.existsSync(filePath)) return null;

  try {
    const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8')) as Partial<DailyProgressState>;
    if (parsed.date !== today || !parsed.platforms || typeof parsed.platforms !== 'object') {
      return null;
    }
    return {
      date: parsed.date,
      updatedAt: parsed.updatedAt || '',
      platforms: parsed.platforms,
    };
  } catch {
    return null;
  }
}

/**
 * 即時更新某平台今日的進度（在目標頁面成功載入並開始處理、以及目標完整處理完畢時呼叫）。
 * 僅向前推進（不會把今天較大的進度覆蓋成較小的編號），且寫入失敗不影響主流程。
 */
export function recordDailyPlatformProgress(
  platform: MetaPlatformKey,
  visitedIndex: number,
  totalTargets: number,
  options: {
    completedAll?: boolean;
    targetCompleted?: boolean;
    logDir?: string;
    now?: Date;
  } = {}
): void {
  const {
    completedAll = false,
    targetCompleted = false,
    logDir = 'logs',
    now = new Date(),
  } = options;
  const today = formatLogTimestamp(now).slice(0, 10);
  const filePath = path.join(logDir, DAILY_PROGRESS_FILE);

  try {
    fs.mkdirSync(logDir, { recursive: true });
    const existing = readTodayProgressFile(logDir, today);
    const platforms: Partial<Record<MetaPlatformKey, PlatformDailyProgress>> = existing
      ? { ...existing.platforms }
      : {};

    const prev = platforms[platform];
    const prevVisited = prev?.lastVisitedIndex ?? 0;
    const prevNextStart =
      prev?.nextStartIndex ?? (prev ? (prev.completedAll ? prev.lastVisitedIndex + 1 : prev.lastVisitedIndex) : 0);
    const incomingNextStart = completedAll || targetCompleted ? visitedIndex + 1 : visitedIndex;

    const nextVisited = Math.max(prevVisited, visitedIndex);
    const nextStartIndex = Math.max(prevNextStart, incomingNextStart);
    const isCompletedAll = completedAll || (targetCompleted && visitedIndex >= totalTargets);
    const nextCompletedAll =
      isCompletedAll ||
      (prev?.completedAll === true && nextVisited >= totalTargets && nextStartIndex > totalTargets);

    platforms[platform] = {
      lastVisitedIndex: nextVisited,
      nextStartIndex,
      totalTargets,
      completedAll: nextCompletedAll,
    };

    const state: DailyProgressState = {
      date: today,
      updatedAt: formatLogTimestamp(now),
      platforms,
    };
    fs.writeFileSync(filePath, JSON.stringify(state, null, 2), 'utf8');
  } catch {
    // 忽略非致命寫入失敗，絕不中斷按讚主流程
  }
}

/**
 * 雙來源合併解析今日 Meta 三平台的續跑計畫：
 * 1. 讀取結構化進度檔 logs/daily-progress.json（涵蓋手動執行、重複續跑、Ctrl+C 中斷）
 * 2. 讀取今日 launchd 日誌 logs/launchd-YYYY-MM-DD.log（涵蓋排程執行與舊版尚未產生進度檔的紀錄）
 * 兩者取最遠有效進度，決定每個平台應該從哪個 1-based 目標編號開始，或今日已全部跑完直接跳過。
 */
export function resolveTodayMetaResumePlan(options: {
  targets: Record<MetaPlatformKey, number>;
  logDir?: string;
  now?: Date;
}): MetaResumePlan {
  const { targets, logDir = 'logs', now = new Date() } = options;
  const today = formatLogTimestamp(now).slice(0, 10);

  const fileState = readTodayProgressFile(logDir, today);
  const dailyLogPath = path.join(logDir, `launchd-${today}.log`);
  const logProgress = fs.existsSync(dailyLogPath)
    ? parseDailyLogProgress(fs.readFileSync(dailyLogPath, 'utf8'))
    : {};

  let hasAnyProgressToday = false;
  const decisions = {} as Record<MetaPlatformKey, PlatformResumeDecision>;

  const getNextStart = (progress?: PlatformDailyProgress): number => {
    if (!progress) return 0;
    return progress.nextStartIndex ?? (progress.completedAll ? progress.lastVisitedIndex + 1 : progress.lastVisitedIndex);
  };

  for (const key of ['facebook', 'instagram', 'threads'] as MetaPlatformKey[]) {
    const total = targets[key];
    if (total <= 0) {
      decisions[key] = {
        platform: key,
        totalTargets: 0,
        startIndex: 1,
        skip: true,
        reason: '未設定目標或已略過',
      };
      continue;
    }

    const fromFile = fileState?.platforms[key];
    const fromLog = logProgress[key];
    const fileNextStart = getNextStart(fromFile);
    const logNextStart = getNextStart(fromLog);
    const maxNextStart = Math.max(fileNextStart, logNextStart);
    const maxVisited = Math.max(fromFile?.lastVisitedIndex ?? 0, fromLog?.lastVisitedIndex ?? 0);

    if (maxNextStart > 0) {
      hasAnyProgressToday = true;
    }

    // 判斷兩來源中到達最遠進度的那一方是否標記為已完整跑完
    const completedAllAtMax =
      (fromFile?.completedAll === true && fileNextStart === maxNextStart) ||
      (fromLog?.completedAll === true && logNextStart === maxNextStart);

    if (maxNextStart === 0) {
      decisions[key] = {
        platform: key,
        totalTargets: total,
        startIndex: 1,
        skip: false,
        reason: '今日尚未執行，從第 1 個目標開始',
      };
    } else if (completedAllAtMax && maxVisited >= total) {
      decisions[key] = {
        platform: key,
        totalTargets: total,
        startIndex: total,
        skip: true,
        reason: `今日已完整跑完所有 ${total} 個目標，自動跳過`,
      };
    } else if (completedAllAtMax && maxVisited < total) {
      const nextIndex = maxVisited + 1;
      decisions[key] = {
        platform: key,
        totalTargets: total,
        startIndex: nextIndex,
        skip: false,
        reason: `前 ${maxVisited} 個今日已跑完，從新增的第 ${nextIndex}/${total} 個目標開始（尚餘 ${total - nextIndex + 1} 個）`,
      };
    } else {
      const resumeAt = Math.min(maxNextStart, total);
      decisions[key] = {
        platform: key,
        totalTargets: total,
        startIndex: resumeAt,
        skip: false,
        reason: `從今日進度第 ${resumeAt}/${total} 個目標繼續（尚餘 ${total - resumeAt + 1} 個）`,
      };
    }
  }

  return {
    date: today,
    hasAnyProgressToday,
    platforms: decisions,
  };
}
