import fs from 'fs';
import path from 'path';
import { execFileSync } from 'child_process';
import { formatLogTimestamp } from './utils';

export type MetaPlatformKey = 'facebook' | 'instagram' | 'threads';

export interface PlatformRunStats {
  totalTargets: number;
  visitedTargets: number;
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
  anomalies: string[];
  notifyTitle?: string;
  notifyMessage?: string;
  platforms: Record<MetaPlatformKey, PlatformRunStats>;
}

/**
 * 若同一天的日誌檔包含多次執行（例如修復後補跑），只擷取最後一次「🚀 [...] 開始執行自動按讚...」之後的區段。
 */
export function extractLatestRunSegment(fullLog: string): string {
  const marker = '🚀 [';
  const lastIdx = fullLog.lastIndexOf(marker);
  return lastIdx >= 0 ? fullLog.slice(lastIdx) : fullLog;
}

function countMaxVisitedIndex(segment: string, tag: 'FB' | 'IG' | 'Threads'): {
  visited: number;
  reportedTotal: number;
} {
  const re = new RegExp(`➡️ \\[${tag}\\] 目前目標 \\((\\d+)\\/(\\d+)\\):`, 'g');
  let visited = 0;
  let reportedTotal = 0;
  let match: RegExpExecArray | null;
  while ((match = re.exec(segment)) !== null) {
    visited = Math.max(visited, parseInt(match[1], 10));
    reportedTotal = Math.max(reportedTotal, parseInt(match[2], 10));
  }
  return { visited, reportedTotal };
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

  const fbProg = countMaxVisitedIndex(segment, 'FB');
  const igProg = countMaxVisitedIndex(segment, 'IG');
  const thProg = countMaxVisitedIndex(segment, 'Threads');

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
      reachedSafetyCap: fbCap,
      likesConfirmed: extractConfirmedLikes(segment, 'Facebook'),
      totalItemsScanned: fbScanned,
      effectiveCompletionRatio: calcRatio(fbProg.visited, fbTotal, fbCap),
    },
    instagram: {
      totalTargets: igTotal,
      visitedTargets: igProg.visited,
      reachedSafetyCap: igCap,
      likesConfirmed: extractConfirmedLikes(segment, 'Instagram'),
      totalItemsScanned: igScanned,
      effectiveCompletionRatio: calcRatio(igProg.visited, igTotal, igCap),
    },
    threads: {
      totalTargets: thTotal,
      visitedTargets: thProg.visited,
      reachedSafetyCap: thCap,
      likesConfirmed: extractConfirmedLikes(segment, 'Threads'),
      totalItemsScanned: thScanned,
      effectiveCompletionRatio: calcRatio(thProg.visited, thTotal, thCap),
    },
  };

  const anomalies: string[] = [];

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

  // 偵測疑似前端改版導致選擇器完全失效（某平台掃描了 >= 5 個帳號卻 0 個物件被掃到）
  const zeroScanPlatforms: MetaPlatformKey[] = [];
  for (const [key, stats] of Object.entries(platforms) as Array<[MetaPlatformKey, PlatformRunStats]>) {
    if (stats.visitedTargets >= 5 && stats.totalItemsScanned === 0 && !stats.reachedSafetyCap) {
      zeroScanPlatforms.push(key);
      anomalies.push(
        `疑似選擇器失效：${key} 造訪了 ${stats.visitedTargets} 個目標但累計掃描物件數為 0`
      );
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
      anomalies,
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
      anomalies,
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
      anomalies,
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
      anomalies,
      platforms,
    };
  }

  // 5. 完全健康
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
    anomalies: [],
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

export function parseCliArgs(argv: string[]): { exitCode: number; logFile: string; logDir?: string } {
  let exitCode = 0;
  let logFile = '';
  let logDir: string | undefined;

  for (const arg of argv) {
    if (arg.startsWith('--exit-code=')) {
      exitCode = parseInt(arg.slice('--exit-code='.length), 10) || 0;
    } else if (arg.startsWith('--log-file=')) {
      logFile = arg.slice('--log-file='.length);
    } else if (arg.startsWith('--log-dir=')) {
      logDir = arg.slice('--log-dir='.length);
    }
  }

  return { exitCode, logFile, logDir };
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
  }

  return report;
}

if (require.main === module) {
  const args = parseCliArgs(process.argv.slice(2));
  runHealthCheck(args);
}
