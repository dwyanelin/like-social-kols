import fs from 'fs';
import path from 'path';
import { formatLogTimestamp } from './utils';

export const MANUAL_LOG_PREFIX = 'manual-';
export const MANUAL_LATEST_LINK = 'manual-latest.log';
export const MANUAL_LOG_RETENTION_DAYS = 14;

const MANUAL_LOG_FILE_RE = /^manual-(\d{4}-\d{2}-\d{2})\.log$/;
const MS_PER_DAY = 24 * 60 * 60 * 1000;

export interface ManualLogGuardInput {
  env?: NodeJS.ProcessEnv;
  argv?: string[];
  isStdoutTty?: boolean;
}

/**
 * 判斷目前執行是否應啟用手動日誌同步寫檔（logs/manual-YYYY-MM-DD.log）：
 * - launchd 排程、CI、單元測試、--dry-run 預覽、或明確停用時一律不啟用
 * - 一般互動式終端機（isTTY === true）自動啟用；非 TTY 導向預設略過（即使舊版 launchd plist 尚未重載也能安全防呆）
 * - 若使用者自行管線導向仍想保留日誌，可設 FORCE_MANUAL_LOG=true
 */
export function shouldEnableManualLog(input: ManualLogGuardInput = {}): boolean {
  const {
    env = process.env,
    argv = process.argv.slice(2),
    isStdoutTty = Boolean(process.stdout.isTTY),
  } = input;

  if (env.DISABLE_MANUAL_LOG === 'true') return false;
  if (env.LAUNCHD_MANAGED === 'true') return false;
  if (env.CI === 'true') return false;
  if (Boolean(env.VITEST)) return false;
  if (argv.includes('--dry-run')) return false;
  if (env.FORCE_MANUAL_LOG === 'true') return true;

  return Boolean(isStdoutTty);
}

/**
 * 組合清楚的執行指令標籤，寫入每日手動日誌的開頭與結尾分隔線。
 */
export function formatManualCommandLabel(
  commandName: string,
  argv: string[] = process.argv.slice(2),
  env: NodeJS.ProcessEnv = process.env
): string {
  const base = env.npm_lifecycle_event ? `pnpm ${env.npm_lifecycle_event}` : commandName;
  const extraArgs = argv.filter(arg => arg.trim().length > 0);
  return extraArgs.length > 0 ? `${base} ${extraArgs.join(' ')}` : base;
}

function parseLocalDateMidnightMs(dateStr: string): number {
  const [y, m, d] = dateStr.split('-').map(Number);
  return new Date(y, m - 1, d).getTime();
}

/**
 * 清理超過保留天數（預設 14 天）的舊手動日誌 `manual-YYYY-MM-DD.log`。
 */
export function cleanupOldManualLogs(
  logDir: string = 'logs',
  retentionDays: number = MANUAL_LOG_RETENTION_DAYS,
  now: Date = new Date()
): string[] {
  if (!fs.existsSync(logDir)) return [];

  const todayMidnight = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  const deleted: string[] = [];

  try {
    const entries = fs.readdirSync(logDir);
    for (const name of entries) {
      const match = name.match(MANUAL_LOG_FILE_RE);
      if (!match) continue;
      const fileMidnight = parseLocalDateMidnightMs(match[1]);
      const ageDays = Math.floor((todayMidnight - fileMidnight) / MS_PER_DAY);
      if (ageDays > retentionDays) {
        try {
          fs.unlinkSync(path.join(logDir, name));
          deleted.push(name);
        } catch {
          // 忽略單檔刪除失敗，不影響主流程
        }
      }
    }
  } catch {
    // 忽略目錄讀取失敗
  }

  return deleted;
}

/**
 * 更新 `logs/manual-latest.log` 軟連結指向當日手動日誌檔。
 */
export function updateManualLatestSymlink(logDir: string, dailyFileName: string): void {
  const linkPath = path.join(logDir, MANUAL_LATEST_LINK);
  try {
    try {
      fs.lstatSync(linkPath);
      fs.unlinkSync(linkPath);
    } catch {
      // 軟連結尚未存在
    }
    fs.symlinkSync(dailyFileName, linkPath);
  } catch {
    // 忽略軟連結建立失敗（例如不支援 symlink 的環境）
  }
}

type WriteFn = typeof process.stdout.write;

export interface WritableLike {
  write: WriteFn;
  isTTY?: boolean;
}

export interface ManualLogOptions {
  commandName: string;
  logDir?: string;
  retentionDays?: number;
  now?: Date;
  env?: NodeJS.ProcessEnv;
  argv?: string[];
  stdout?: WritableLike;
  stderr?: WritableLike;
  registerExitHooks?: boolean;
}

export interface ManualLogHandle {
  active: boolean;
  logFilePath: string | null;
  detach: (reason?: string) => void;
}

function chunkToUtf8(chunk: string | Uint8Array, encoding?: BufferEncoding): string {
  if (typeof chunk === 'string') return chunk;
  return Buffer.from(chunk).toString(encoding || 'utf8');
}

/**
 * 為手動執行指令掛載 stdout / stderr 即時分流（tee），同步寫入 `logs/manual-YYYY-MM-DD.log`：
 * - 逐次以 appendFileSync 落檔，即使中途 Ctrl+C 也不會遺失任何已輸出的日誌
 * - 絕不碰觸 launchd 日誌、checkRunHealth 或 Auto-Heal 狀態檔
 */
export function attachManualLogTee(options: ManualLogOptions): ManualLogHandle {
  const {
    commandName,
    logDir = 'logs',
    retentionDays = MANUAL_LOG_RETENTION_DAYS,
    now = new Date(),
    env = process.env,
    argv = process.argv.slice(2),
    stdout = process.stdout,
    stderr = process.stderr,
    registerExitHooks = true,
  } = options;

  if (!shouldEnableManualLog({ env, argv, isStdoutTty: Boolean(stdout.isTTY) })) {
    return {
      active: false,
      logFilePath: null,
      detach: () => {},
    };
  }

  fs.mkdirSync(logDir, { recursive: true });
  cleanupOldManualLogs(logDir, retentionDays, now);

  const timestamp = formatLogTimestamp(now);
  const dateStr = timestamp.slice(0, 10);
  const dailyFileName = `${MANUAL_LOG_PREFIX}${dateStr}.log`;
  const logFilePath = path.join(logDir, dailyFileName);
  const label = formatManualCommandLabel(commandName, argv, env);

  updateManualLatestSymlink(logDir, dailyFileName);

  const safeAppend = (text: string): void => {
    try {
      fs.appendFileSync(logFilePath, text, 'utf8');
    } catch {
      // 日誌寫入失敗絕不中斷主流程
    }
  };

  safeAppend(`\n========== [${timestamp}] Manual Run Start: ${label} ==========\n`);

  const originalStdoutWrite = stdout.write.bind(stdout);
  const originalStderrWrite = stderr.write.bind(stderr);

  originalStdoutWrite(`📝 手動執行日誌同步寫入: ${logFilePath}\n`);

  const wrapWrite = (origWrite: WriteFn): WriteFn =>
    ((
      chunk: string | Uint8Array,
      encodingOrCb?: BufferEncoding | ((err?: Error | null) => void),
      cb?: (err?: Error | null) => void
    ): boolean => {
      const encoding = typeof encodingOrCb === 'string' ? encodingOrCb : undefined;
      safeAppend(chunkToUtf8(chunk, encoding));
      if (typeof encodingOrCb === 'function') {
        return origWrite(chunk, encodingOrCb);
      }
      if (encoding !== undefined) {
        return origWrite(chunk, encoding, cb);
      }
      return origWrite(chunk, cb);
    }) as WriteFn;

  stdout.write = wrapWrite(originalStdoutWrite);
  stderr.write = wrapWrite(originalStderrWrite);

  let detached = false;
  const detach = (reason?: string): void => {
    if (detached) return;
    detached = true;
    stdout.write = originalStdoutWrite;
    stderr.write = originalStderrWrite;
    const endTime = formatLogTimestamp();
    const detail = reason ?? `exitCode=${process.exitCode ?? 0}`;
    safeAppend(`========== [${endTime}] Manual Run End: ${label} (${detail}) ==========\n`);
  };

  if (registerExitHooks) {
    process.once('exit', code => {
      detach(`exitCode=${code}`);
    });
  }

  return {
    active: true,
    logFilePath,
    detach,
  };
}
