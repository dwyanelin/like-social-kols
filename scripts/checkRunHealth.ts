import fs from 'fs';
import path from 'path';
import { execFileSync } from 'child_process';
import { formatLogTimestamp } from './utils';

export type MetaPlatformKey = 'facebook' | 'instagram' | 'threads';

export interface PlatformRunStats {
  totalTargets: number;
  visitedTargets: number;
  visitedCountInSegment: number;
  reachedSafetyCap: boolean;
  likesConfirmed: number;
  totalItemsScanned: number;
  effectiveCompletionRatio: number;
}

export type RunHealthClassification =
  | 'healthy'
  | 'rate_limited'
  | 'manual_login_required'
  | 'user_closed_browser'
  | 'needs_agent_heal';

export interface UnavailableTargetInfo {
  platform: 'FB' | 'IG' | 'Threads';
  url: string;
}

export interface RunHealthReport {
  requestId: string;
  date: string;
  checkedAt: string;
  logFile: string;
  exitCode: number;
  classification: RunHealthClassification;
  needsAgentHeal: boolean;
  mostlyIncomplete: boolean;
  autoHealAlreadyUsedToday: boolean;
  shouldRerunAfterFix: boolean;
  completedPlatforms: MetaPlatformKey[];
  incompletePlatforms: MetaPlatformKey[];
  zeroScanPlatforms: MetaPlatformKey[];
  anomalies: string[];
  unavailableTargets: UnavailableTargetInfo[];
  notifyTitle?: string;
  notifyMessage?: string;
  platforms: Record<MetaPlatformKey, PlatformRunStats>;
}

export const ONE_TIME_RECOVERY_FILE = 'one-time-recovery.json';

export interface OneTimeRecoveryDirective {
  date: string;
  resume: boolean;
  skipPlatforms: MetaPlatformKey[];
  forceRestartPlatforms: MetaPlatformKey[];
}

/**
 * 若同一天的日誌檔包含多次執行（例如修復後補跑），只擷取最後一次「🚀 [...] 開始執行自動按讚...」之後的區段。
 */
export function extractLatestRunSegment(fullLog: string): string {
  const marker = '🚀 [';
  const lastIdx = fullLog.lastIndexOf(marker);
  return lastIdx >= 0 ? fullLog.slice(lastIdx) : fullLog;
}

function countVisitedTargets(segment: string, tag: 'FB' | 'IG' | 'Threads'): {
  visited: number;
  visitedCountInSegment: number;
  reportedTotal: number;
} {
  const re = new RegExp(`➡️ \\[${tag}\\] 目前目標 \\((\\d+)\\/(\\d+)\\):`, 'g');
  let visited = 0;
  let reportedTotal = 0;
  const distinctIndices = new Set<number>();
  let match: RegExpExecArray | null;
  while ((match = re.exec(segment)) !== null) {
    const idx = parseInt(match[1], 10);
    visited = Math.max(visited, idx);
    reportedTotal = Math.max(reportedTotal, parseInt(match[2], 10));
    distinctIndices.add(idx);
  }
  return { visited, visitedCountInSegment: distinctIndices.size, reportedTotal };
}

function sumScannedItems(segment: string, pattern: RegExp): number {
  let sum = 0;
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(segment)) !== null) {
    sum += parseInt(match[1], 10);
  }
  return sum;
}

function extractConfirmedLikes(segment: string, platformLabel: string): number {
  const re = new RegExp(`✅ ${platformLabel} 任務結束 \\(本次執行共成功按讚 (\\d+) 則\\)`);
  const m = segment.match(re);
  return m ? parseInt(m[1], 10) : 0;
}

export function extractUnavailableTargets(segment: string): UnavailableTargetInfo[] {
  const re = /⚠️ \[(FB|IG|Threads)\] 目標頁面無法查看[^:]*:\s*(https?:\/\/\S+)/g;
  const seen = new Set<string>();
  const results: UnavailableTargetInfo[] = [];
  let match: RegExpExecArray | null;
  while ((match = re.exec(segment)) !== null) {
    const platform = match[1] as 'FB' | 'IG' | 'Threads';
    const url = match[2];
    const key = `${platform}|${url}`;
    if (!seen.has(key)) {
      seen.add(key);
      results.push({ platform, url });
    }
  }
  return results;
}

function formatUnavailableTargetLabel(item: UnavailableTargetInfo): string {
  try {
    const parsed = new URL(item.url);
    const cleanPath = parsed.pathname.replace(/^\/+|\/+$/g, '');
    const slug = cleanPath
      ? parsed.search
        ? `${cleanPath}${parsed.search}`
        : cleanPath
      : parsed.hostname;
    return `[${item.platform}] ${slug}`;
  } catch {
    return `[${item.platform}] ${item.url}`;
  }
}

/**
 * 純邏輯分析單次執行日誌區段，決定是否健康、是否需要通知使用者手動處理、或是否需要喚醒 Agent 自動修復與補跑。
 */
export function analyzeRunLog(
  fullLog: string,
  options: {
    exitCode: number;
    date: string;
    logFile: string;
    autoHealAlreadyUsedToday: boolean;
    now?: Date;
  }
): RunHealthReport {
  const { exitCode, date, logFile, autoHealAlreadyUsedToday, now = new Date() } = options;
  const segment = extractLatestRunSegment(fullLog);

  const overviewMatch = segment.match(
    /📋 目標總覽: FB (\d+) 個 \| YT \d+ 個 \| IG (\d+) 個 \| Threads (\d+) 個/
  );

  const fbProg = countVisitedTargets(segment, 'FB');
  const igProg = countVisitedTargets(segment, 'IG');
  const thProg = countVisitedTargets(segment, 'Threads');

  const fbTotal = overviewMatch ? parseInt(overviewMatch[1], 10) : fbProg.reportedTotal;
  const igTotal = overviewMatch ? parseInt(overviewMatch[2], 10) : igProg.reportedTotal;
  const thTotal = overviewMatch ? parseInt(overviewMatch[3], 10) : thProg.reportedTotal;

  const fbCap = /🛡️ \[FB\] 已達單次執行安全按讚上限/.test(segment);
  const igCap = /🛡️ \[IG\] 已達單次執行安全按讚上限/.test(segment);
  const thCap = /🛡️ \[Threads\] 已達單次執行安全按讚上限/.test(segment);

  const fbScanned = sumScannedItems(segment, /- 累計掃描到的讚物件[^:]*: (\d+)/g);
  const igScanned = sumScannedItems(segment, /- 累計掃描到的貼文[^:]*: (\d+)/g);
  const thScanned = sumScannedItems(segment, /- 累計掃描到的串文[^:]*: (\d+)/g);

  const calcRatio = (visited: number, total: number, reachedCap: boolean): number => {
    if (total === 0) return 1;
    if (reachedCap) return 1;
    return Number(Math.min(1, visited / total).toFixed(3));
  };

  const platforms: Record<MetaPlatformKey, PlatformRunStats> = {
    facebook: {
      totalTargets: fbTotal,
      visitedTargets: fbProg.visited,
      visitedCountInSegment: fbProg.visitedCountInSegment,
      reachedSafetyCap: fbCap,
      likesConfirmed: extractConfirmedLikes(segment, 'Facebook'),
      totalItemsScanned: fbScanned,
      effectiveCompletionRatio: calcRatio(fbProg.visited, fbTotal, fbCap),
    },
    instagram: {
      totalTargets: igTotal,
      visitedTargets: igProg.visited,
      visitedCountInSegment: igProg.visitedCountInSegment,
      reachedSafetyCap: igCap,
      likesConfirmed: extractConfirmedLikes(segment, 'Instagram'),
      totalItemsScanned: igScanned,
      effectiveCompletionRatio: calcRatio(igProg.visited, igTotal, igCap),
    },
    threads: {
      totalTargets: thTotal,
      visitedTargets: thProg.visited,
      visitedCountInSegment: thProg.visitedCountInSegment,
      reachedSafetyCap: thCap,
      likesConfirmed: extractConfirmedLikes(segment, 'Threads'),
      totalItemsScanned: thScanned,
      effectiveCompletionRatio: calcRatio(thProg.visited, thTotal, thCap),
    },
  };

  const anomalies: string[] = [];
  const unavailableTargets = extractUnavailableTargets(segment);

  const rateLimitMatches = segment.match(/🛑 \[(FB|IG|Threads)\] 偵測到 Meta 暫時限制[^\n]*/g);
  if (rateLimitMatches) {
    anomalies.push(...rateLimitMatches);
  }

  const authMatches = segment.match(
    /🚫 \[(FB|IG|Threads)\] (偵測到未登入狀態|偵測到瀏覽器缺少有效的|偵測到.*安全驗證|Instagram 連動登入失敗)[^\n]*/g
  );
  if (authMatches) {
    anomalies.push(...authMatches);
  }
  if (/以下平台因登入失效被跳過/.test(segment)) {
    anomalies.push('部分平台因登入 Cookie 失效被跳過');
  }

  const hasBrowserClosed =
    /偵測到瀏覽器視窗已關閉|Target page, context or browser has been closed|Browser has been closed/i.test(
      segment
    );
  if (hasBrowserClosed) {
    anomalies.push('執行途中瀏覽器視窗被關閉');
  }

  const networkAbortMatches = segment.match(
    /🛑 \[(FB|IG|Threads)\] 連續 \d+ 個目標皆無法正常載入[^\n]*/g
  );
  if (networkAbortMatches) {
    anomalies.push(...networkAbortMatches);
  }

  const scriptErrMatches = segment.match(/❌ (Facebook|Instagram|Threads) 腳本發生錯誤:[^\n]*/g);
  if (scriptErrMatches) {
    anomalies.push(...scriptErrMatches);
  }

  // 偵測疑似前端改版導致選擇器完全失效（本輪實際造訪了 >= 5 個帳號卻 0 個物件被掃到，避免續跑剩餘少數帳號誤報）
  const zeroScanPlatforms: MetaPlatformKey[] = [];
  const completedPlatforms: MetaPlatformKey[] = [];
  const incompletePlatforms: MetaPlatformKey[] = [];

  for (const [key, stats] of Object.entries(platforms) as Array<[MetaPlatformKey, PlatformRunStats]>) {
    if (stats.visitedCountInSegment >= 5 && stats.totalItemsScanned === 0 && !stats.reachedSafetyCap) {
      zeroScanPlatforms.push(key);
      anomalies.push(
        `疑似選擇器失效：${key} 本輪造訪了 ${stats.visitedCountInSegment} 個目標但累計掃描物件數為 0`
      );
    }

    if (stats.totalTargets > 0) {
      if (stats.effectiveCompletionRatio === 1 && !zeroScanPlatforms.includes(key)) {
        completedPlatforms.push(key);
      } else {
        incompletePlatforms.push(key);
      }
    }
  }

  // 判斷是否有大面積目標漏跑（任一有設定目標的平台有效完成率 < 60%，或疑似選擇器全面失效）
  const mostlyIncomplete =
    zeroScanPlatforms.length > 0 ||
    Object.values(platforms).some(
      p => p.totalTargets > 0 && p.effectiveCompletionRatio < 0.6
    );

  const checkedAt = formatLogTimestamp(now);
  const requestId = `${date}-${now.getTime()}`;

  // 分類優先序：
  // 1. 風控限流 -> 嚴禁自動重跑，發通知提醒靜置冷卻
  if (rateLimitMatches && rateLimitMatches.length > 0) {
    return {
      requestId,
      date,
      checkedAt,
      logFile,
      exitCode,
      classification: 'rate_limited',
      needsAgentHeal: false,
      mostlyIncomplete,
      autoHealAlreadyUsedToday,
      shouldRerunAfterFix: false,
      completedPlatforms,
      incompletePlatforms,
      zeroScanPlatforms,
      anomalies,
      unavailableTargets,
      notifyTitle: '⚠️ Like Social KOLs：觸發平台風控冷卻',
      notifyMessage: '偵測到 Meta 暫時限制按讚，保護機制已停機冷卻，今日不會自動重跑。',
      platforms,
    };
  }

  // 2. 登入失效 / 安全驗證 -> 需真人手動重登，發通知提醒
  if ((authMatches && authMatches.length > 0) || /以下平台因登入失效被跳過/.test(segment)) {
    return {
      requestId,
      date,
      checkedAt,
      logFile,
      exitCode,
      classification: 'manual_login_required',
      needsAgentHeal: false,
      mostlyIncomplete,
      autoHealAlreadyUsedToday,
      shouldRerunAfterFix: false,
      completedPlatforms,
      incompletePlatforms,
      zeroScanPlatforms,
      anomalies,
      unavailableTargets,
      notifyTitle: '🔑 Like Social KOLs：需要重新登入',
      notifyMessage: '偵測到社群登入狀態失效或需驗證，請執行 pnpm login-social 重新登入。',
      platforms,
    };
  }

  // 3. 使用者手動關閉瀏覽器視窗 -> 尊重使用者操作，不自動喚醒或重跑
  if (hasBrowserClosed) {
    return {
      requestId,
      date,
      checkedAt,
      logFile,
      exitCode,
      classification: 'user_closed_browser',
      needsAgentHeal: false,
      mostlyIncomplete,
      autoHealAlreadyUsedToday,
      shouldRerunAfterFix: false,
      completedPlatforms,
      incompletePlatforms,
      zeroScanPlatforms,
      anomalies,
      unavailableTargets,
      platforms,
    };
  }

  // 4. 腳本錯誤、連續斷網中止、疑似選擇器失效、或非預期非 0 exitCode -> 喚醒 Agent 自動診斷修復！
  if (
    (scriptErrMatches && scriptErrMatches.length > 0) ||
    (networkAbortMatches && networkAbortMatches.length > 0) ||
    zeroScanPlatforms.length > 0 ||
    exitCode !== 0
  ) {
    if (anomalies.length === 0) {
      anomalies.push(`按讚任務以非預期狀態碼結束 (exitCode=${exitCode})`);
    }
    return {
      requestId,
      date,
      checkedAt,
      logFile,
      exitCode,
      classification: 'needs_agent_heal',
      needsAgentHeal: true,
      mostlyIncomplete,
      autoHealAlreadyUsedToday,
      shouldRerunAfterFix: mostlyIncomplete && !autoHealAlreadyUsedToday,
      completedPlatforms,
      incompletePlatforms,
      zeroScanPlatforms,
      anomalies,
      unavailableTargets,
      platforms,
    };
  }

  // 5. 完全健康（若過程中發現無法查看的目標頁面，發送桌面通知提醒使用者確認，不觸發自動修復或重跑）
  const unavailableNotify =
    unavailableTargets.length > 0
      ? {
          notifyTitle: '🔎 Like Social KOLs：發現無法查看的目標頁面',
          notifyMessage: `已略過：${unavailableTargets
            .slice(0, 3)
            .map(formatUnavailableTargetLabel)
            .join('、')}${
            unavailableTargets.length > 3 ? ` 等共 ${unavailableTargets.length} 個` : ''
          }（可能改名、刪除或暫時停權，請確認是否更新 .env）`,
        }
      : {};

  return {
    requestId,
    date,
    checkedAt,
    logFile,
    exitCode,
    classification: 'healthy',
    needsAgentHeal: false,
    mostlyIncomplete: false,
    autoHealAlreadyUsedToday,
    shouldRerunAfterFix: false,
    completedPlatforms,
    incompletePlatforms,
    zeroScanPlatforms,
    anomalies: [],
    unavailableTargets,
    ...unavailableNotify,
    platforms,
  };
}

export function sendMacNotification(title: string, message: string): void {
  if (process.platform !== 'darwin') return;
  try {
    const safeTitle = title.replace(/["\\]/g, '');
    const safeMsg = message.replace(/["\\]/g, '');
    execFileSync('/usr/bin/osascript', [
      '-e',
      `display notification "${safeMsg}" with title "${safeTitle}"`,
    ]);
  } catch {
    // 忽略桌面通知失敗
  }
}

export function parseCliArgs(argv: string[]): {
  exitCode: number;
  logFile: string;
  logDir?: string;
  prepareRerun: boolean;
} {
  let exitCode = 0;
  let logFile = '';
  let logDir: string | undefined;
  let prepareRerun = false;

  for (const arg of argv) {
    if (arg === '--prepare-rerun') {
      prepareRerun = true;
    } else if (arg.startsWith('--exit-code=')) {
      exitCode = parseInt(arg.slice('--exit-code='.length), 10) || 0;
    } else if (arg.startsWith('--log-file=')) {
      logFile = arg.slice('--log-file='.length);
    } else if (arg.startsWith('--log-dir=')) {
      logDir = arg.slice('--log-dir='.length);
    }
  }

  return { exitCode, logFile, logDir, prepareRerun };
}

/**
 * 啟動主程式時讀取並立即刪除單次自癒續跑指令（確保只對該次自癒生效，隔天恢復全平台正常首輪執行）。
 */
export function consumeOneTimeRecoveryDirective(
  logDir: string = 'logs',
  today: string = formatLogTimestamp().slice(0, 10)
): OneTimeRecoveryDirective | null {
  const recoveryFile = path.join(logDir, ONE_TIME_RECOVERY_FILE);
  if (!fs.existsSync(recoveryFile)) {
    return null;
  }

  try {
    const raw = fs.readFileSync(recoveryFile, 'utf8');
    fs.unlinkSync(recoveryFile);
    const parsed = JSON.parse(raw) as Partial<OneTimeRecoveryDirective>;
    if (parsed.date === today) {
      return {
        date: parsed.date,
        resume: parsed.resume !== false,
        skipPlatforms: Array.isArray(parsed.skipPlatforms) ? parsed.skipPlatforms : [],
        forceRestartPlatforms: Array.isArray(parsed.forceRestartPlatforms)
          ? parsed.forceRestartPlatforms
          : [],
      };
    }
  } catch {
    try {
      if (fs.existsSync(recoveryFile)) fs.unlinkSync(recoveryFile);
    } catch {
      // 忽略清理失敗
    }
  }

  return null;
}

export type PrepareRerunMode = 'same_day_rerun' | 'cross_day_unlock';

export interface PrepareRerunResult {
  triggered: boolean;
  mode?: PrepareRerunMode;
  consumedTodayQuota: boolean;
  reason?: string;
  skipPlatforms: MetaPlatformKey[];
  resumePlatforms: MetaPlatformKey[];
  forceRestartPlatforms: MetaPlatformKey[];
}

/**
 * 供自癒 Agent 呼叫的單次智慧續跑補救準備工具：
 * 1. 同日失敗（report.date === today）：硬性強制「每日最多補跑 1 次」熔斷保護，寫入單次自癒續跑指令
 *    （跳過已完成或已達 500 讚安全上限的平台；疑似選擇器失效者強制從第 1 個重跑；其餘未完成平台精準斷點續跑），
 *    並清除今日標記與冷卻時間戳交由 launchd 自動接手執行。
 * 2. 跨日失敗（report.date < today）：若今日尚未執行且昨日屬大面積漏跑，僅解除昨日 20 小時冷卻鎖以啟動今日正常首輪，
 *    並將熔斷標記記在昨日 (report.date)，絕不消耗今日 (today) 的 1 次自動補跑額度。
 */
export function prepareOneTimeRerun(
  options: { logDir?: string; now?: Date } = {}
): PrepareRerunResult {
  const logDir = path.resolve(options.logDir || 'logs');
  const today = formatLogTimestamp(options.now || new Date()).slice(0, 10);

  const lockDir = path.join(logDir, '.launchd.lock');
  if (fs.existsSync(lockDir)) {
    const reason = '目前已有執行中的按讚任務 (.launchd.lock 存在)，取消重複觸發。';
    console.warn(`⚠️ [PrepareRerun] ${reason}`);
    return {
      triggered: false,
      consumedTodayQuota: false,
      reason,
      skipPlatforms: [],
      resumePlatforms: [],
      forceRestartPlatforms: [],
    };
  }

  const autoHealStampFile = path.join(logDir, 'last-auto-heal-date.txt');
  const lastAutoHealDate = fs.existsSync(autoHealStampFile)
    ? fs.readFileSync(autoHealStampFile, 'utf8').trim()
    : '';

  let report: Partial<RunHealthReport> | null = null;
  const dispatchedFile = path.join(logDir, 'last-dispatched-heal.json');
  const lastHealthFile = path.join(logDir, 'last-run-health.json');
  const sourceFile = fs.existsSync(dispatchedFile)
    ? dispatchedFile
    : fs.existsSync(lastHealthFile)
      ? lastHealthFile
      : '';

  if (sourceFile) {
    try {
      report = JSON.parse(fs.readFileSync(sourceFile, 'utf8')) as Partial<RunHealthReport>;
    } catch {
      report = null;
    }
  }

  const reportDate = typeof report?.date === 'string' && report.date ? report.date : today;
  const isCrossDayReport = reportDate < today;

  if (isCrossDayReport) {
    const successStampFile = path.join(logDir, 'last-success-date.txt');
    const lastSuccessDate = fs.existsSync(successStampFile)
      ? fs.readFileSync(successStampFile, 'utf8').trim()
      : '';
    if (lastSuccessDate === today) {
      const reason = `今日 (${today}) 已執行過當日正常任務，略過昨日 (${reportDate}) 的過期補跑請求。`;
      console.warn(`ℹ️ [PrepareRerun] ${reason}`);
      return {
        triggered: false,
        consumedTodayQuota: false,
        reason,
        skipPlatforms: [],
        resumePlatforms: [],
        forceRestartPlatforms: [],
      };
    }

    if (lastAutoHealDate === today) {
      const reason = `今日 (${today}) 已動用過 1 次自動補跑額度，熔斷保護生效，不再重複觸發。`;
      console.warn(`🛑 [PrepareRerun] ${reason}`);
      return {
        triggered: false,
        consumedTodayQuota: false,
        reason,
        skipPlatforms: [],
        resumePlatforms: [],
        forceRestartPlatforms: [],
      };
    }

    if (lastAutoHealDate === reportDate) {
      const reason = `該日 (${reportDate}) 已觸發過跨日解鎖，熔斷保護生效，不再重複觸發。`;
      console.warn(`🛑 [PrepareRerun] ${reason}`);
      return {
        triggered: false,
        consumedTodayQuota: false,
        reason,
        skipPlatforms: [],
        resumePlatforms: [],
        forceRestartPlatforms: [],
      };
    }

    if (report?.mostlyIncomplete === false) {
      const reason = `昨日 (${reportDate}) 非大面積漏跑，保留 20 小時冷卻鎖，待冷卻期滿由今日正常排程自動執行。`;
      console.warn(`ℹ️ [PrepareRerun] ${reason}`);
      return {
        triggered: false,
        consumedTodayQuota: false,
        reason,
        skipPlatforms: [],
        resumePlatforms: [],
        forceRestartPlatforms: [],
      };
    }

    fs.mkdirSync(logDir, { recursive: true });
    // 1. 將熔斷標記記在昨日 (reportDate)，保留今日 (today) 的 1 次自動補跑額度
    fs.writeFileSync(autoHealStampFile, `${reportDate}\n`, 'utf8');

    // 2. 今日是全新一天的正常首輪執行，不應繼承任何舊的單次自癒指令
    const recoveryFile = path.join(logDir, ONE_TIME_RECOVERY_FILE);
    if (fs.existsSync(recoveryFile)) {
      fs.unlinkSync(recoveryFile);
    }

    // 3. 僅清除昨日的 20 小時冷卻時間戳（last-success-date.txt 本身即為昨日，不影響今日啟動）
    const lastRunTsFile = path.join(logDir, 'last-run-ts.txt');
    if (fs.existsSync(lastRunTsFile)) {
      fs.unlinkSync(lastRunTsFile);
    }

    console.log(
      `🩹 [PrepareRerun] 偵測到跨日失敗報告 (${reportDate} -> 今日 ${today}) 且今日尚未執行：已解除昨日 20 小時冷卻鎖以啟動今日正常首輪（保留今日 ${today} 的自動補跑額度）`
    );
    return {
      triggered: true,
      mode: 'cross_day_unlock',
      consumedTodayQuota: false,
      skipPlatforms: [],
      resumePlatforms: [],
      forceRestartPlatforms: [],
    };
  }

  if (lastAutoHealDate === today) {
    const reason = `今日 (${today}) 已動用過 1 次自動補跑額度，熔斷保護生效，不再重複觸發。`;
    console.warn(`🛑 [PrepareRerun] ${reason}`);
    return {
      triggered: false,
      consumedTodayQuota: false,
      reason,
      skipPlatforms: [],
      resumePlatforms: [],
      forceRestartPlatforms: [],
    };
  }

  let skipPlatforms: MetaPlatformKey[] = [];
  let forceRestartPlatforms: MetaPlatformKey[] = [];
  let resumePlatforms: MetaPlatformKey[] = [];

  if (report && report.date === today) {
    skipPlatforms = Array.isArray(report.completedPlatforms) ? report.completedPlatforms : [];
    forceRestartPlatforms = Array.isArray(report.zeroScanPlatforms)
      ? report.zeroScanPlatforms.filter(p => !skipPlatforms.includes(p))
      : [];
    const incomplete = Array.isArray(report.incompletePlatforms) ? report.incompletePlatforms : [];
    resumePlatforms = incomplete.filter(
      p => !skipPlatforms.includes(p) && !forceRestartPlatforms.includes(p)
    );
  }

  fs.mkdirSync(logDir, { recursive: true });
  // 1. 先寫入今日熔斷標記
  fs.writeFileSync(autoHealStampFile, `${today}\n`, 'utf8');

  // 2. 寫入單次自癒續跑指令，讓 launchd 啟動的 index.ts 自動接上目標級別續跑（同時保護達上限平台與重頭跑選擇器修復平台）
  const recoveryFile = path.join(logDir, ONE_TIME_RECOVERY_FILE);
  const directive: OneTimeRecoveryDirective = {
    date: today,
    resume: true,
    skipPlatforms,
    forceRestartPlatforms,
  };
  fs.writeFileSync(recoveryFile, JSON.stringify(directive, null, 2), 'utf8');

  // 3. 清除今日執行標記與冷卻時間戳，交由 launchd 下次檢查自動啟動續跑補救
  for (const stamp of ['last-success-date.txt', 'last-run-ts.txt']) {
    const p = path.join(logDir, stamp);
    if (fs.existsSync(p)) {
      fs.unlinkSync(p);
    }
  }

  console.log(
    `🩹 [PrepareRerun] 已啟動今日單次智慧續跑補救 (跳過已完成/達上限: ${skipPlatforms.join(', ') || '無'} | 斷點續跑: ${resumePlatforms.join(', ') || '全部未完成'} | 重頭重跑: ${forceRestartPlatforms.join(', ') || '無'})`
  );
  return {
    triggered: true,
    mode: 'same_day_rerun',
    consumedTodayQuota: true,
    skipPlatforms,
    resumePlatforms,
    forceRestartPlatforms,
  };
}

export function runHealthCheck(options: {
  exitCode: number;
  logFile: string;
  logDir?: string;
  now?: Date;
}): RunHealthReport | null {
  const { exitCode, logFile, now = new Date() } = options;
  if (!logFile || !fs.existsSync(logFile)) {
    console.warn('⚠️ [HealthCheck] 找不到指定的日誌檔，跳過健康檢查:', logFile);
    return null;
  }

  const resolvedLogFile = path.resolve(logFile);
  const logDir = options.logDir ? path.resolve(options.logDir) : path.dirname(resolvedLogFile);
  const dateMatch = path.basename(resolvedLogFile).match(/(\d{4}-\d{2}-\d{2})/);
  const date = dateMatch ? dateMatch[1] : formatLogTimestamp(now).slice(0, 10);

  const autoHealStampFile = path.join(logDir, 'last-auto-heal-date.txt');
  const autoHealAlreadyUsedToday =
    fs.existsSync(autoHealStampFile) && fs.readFileSync(autoHealStampFile, 'utf8').trim() === date;

  const fullLog = fs.readFileSync(resolvedLogFile, 'utf8');
  const report = analyzeRunLog(fullLog, {
    exitCode,
    date,
    logFile: resolvedLogFile,
    autoHealAlreadyUsedToday,
    now,
  });

  const healthFile = path.join(logDir, 'last-run-health.json');
  const pendingHealFile = path.join(logDir, 'pending-heal-request.json');

  fs.writeFileSync(healthFile, JSON.stringify(report, null, 2), 'utf8');

  if (report.notifyTitle && report.notifyMessage) {
    sendMacNotification(report.notifyTitle, report.notifyMessage);
  }

  if (report.needsAgentHeal) {
    fs.writeFileSync(pendingHealFile, JSON.stringify(report, null, 2), 'utf8');
    console.log(
      `\n🩺 [HealthCheck] 偵測到執行異常 (${report.classification})，已寫入自癒請求: ${pendingHealFile}`
    );
  } else {
    if (fs.existsSync(pendingHealFile)) {
      fs.unlinkSync(pendingHealFile);
    }
    console.log(`\n💚 [HealthCheck] 本次執行健康檢查結果: ${report.classification}`);
    if (report.unavailableTargets.length > 0) {
      console.log(
        `🔎 [HealthCheck] 本次略過 ${report.unavailableTargets.length} 個無法查看的目標頁面: ${report.unavailableTargets.map(formatUnavailableTargetLabel).join(', ')}`
      );
    }
  }

  return report;
}

if (require.main === module) {
  const args = parseCliArgs(process.argv.slice(2));
  if (args.prepareRerun) {
    prepareOneTimeRerun({ logDir: args.logDir });
  } else {
    runHealthCheck(args);
  }
}
