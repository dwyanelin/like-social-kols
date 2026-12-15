import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import {
  MANUAL_LATEST_LINK,
  MANUAL_LOG_RETENTION_DAYS,
  shouldEnableManualLog,
  formatManualCommandLabel,
  cleanupOldManualLogs,
  updateManualLatestSymlink,
  attachManualLogTee,
  type WritableLike,
} from '../scripts/manualLog';

describe('scripts/manualLog', () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'manual-log-test-'));
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
    vi.restoreAllMocks();
  });

  describe('shouldEnableManualLog', () => {
    it('enables for clean interactive TTY manual runs', () => {
      expect(shouldEnableManualLog({ env: {}, argv: [], isStdoutTty: true })).toBe(true);
    });

    it('disables for non-TTY redirection by default (protects un-reloaded launchd plists)', () => {
      expect(shouldEnableManualLog({ env: {}, argv: [], isStdoutTty: false })).toBe(false);
    });

    it('allows opting in on non-TTY via FORCE_MANUAL_LOG=true when not otherwise blocked', () => {
      expect(
        shouldEnableManualLog({
          env: { FORCE_MANUAL_LOG: 'true' },
          argv: [],
          isStdoutTty: false,
        })
      ).toBe(true);
    });

    it('disables when LAUNCHD_MANAGED, CI, VITEST, DISABLE_MANUAL_LOG, or --dry-run is active', () => {
      expect(
        shouldEnableManualLog({ env: { LAUNCHD_MANAGED: 'true' }, argv: [], isStdoutTty: true })
      ).toBe(false);
      expect(
        shouldEnableManualLog({
          env: { LAUNCHD_MANAGED: 'true', FORCE_MANUAL_LOG: 'true' },
          argv: [],
          isStdoutTty: true,
        })
      ).toBe(false);
      expect(shouldEnableManualLog({ env: { CI: 'true' }, argv: [], isStdoutTty: true })).toBe(
        false
      );
      expect(shouldEnableManualLog({ env: { VITEST: 'true' }, argv: [], isStdoutTty: true })).toBe(
        false
      );
      expect(
        shouldEnableManualLog({ env: { DISABLE_MANUAL_LOG: 'true' }, argv: [], isStdoutTty: true })
      ).toBe(false);
      expect(
        shouldEnableManualLog({ env: {}, argv: ['--resume', '--dry-run'], isStdoutTty: true })
      ).toBe(false);
    });
  });

  describe('formatManualCommandLabel', () => {
    it('uses npm_lifecycle_event when launched via pnpm script and preserves extra args', () => {
      expect(
        formatManualCommandLabel('like:ig', ['36'], { npm_lifecycle_event: 'like:ig' })
      ).toBe('pnpm like:ig 36');
      expect(
        formatManualCommandLabel('start', [], { npm_lifecycle_event: 'start:meta' })
      ).toBe('pnpm start:meta');
    });

    it('falls back to commandName when invoked directly without pnpm lifecycle env', () => {
      expect(formatManualCommandLabel('like:fb', ['12'], {})).toBe('like:fb 12');
      expect(formatManualCommandLabel('start', ['   '], {})).toBe('start');
    });
  });

  describe('cleanupOldManualLogs', () => {
    it('returns empty list when log directory does not exist', () => {
      expect(cleanupOldManualLogs(path.join(tmpDir, 'missing'))).toEqual([]);
    });

    it('deletes only manual-YYYY-MM-DD.log files strictly older than retentionDays and never touches launchd logs', () => {
      const now = new Date(2026, 11, 15, 20, 0, 0); // 2026-12-15
      const files = [
        'manual-2026-11-30.log', // 15 days old -> delete
        'manual-2026-12-01.log', // 14 days old -> keep
        'manual-2026-12-15.log', // today -> keep
        'launchd-2026-11-01.log', // launchd log -> never touch
        'daily-progress.json', // unrelated -> never touch
      ];
      for (const f of files) {
        fs.writeFileSync(path.join(tmpDir, f), 'x', 'utf8');
      }

      const deleted = cleanupOldManualLogs(tmpDir, MANUAL_LOG_RETENTION_DAYS, now);

      expect(deleted).toEqual(['manual-2026-11-30.log']);
      expect(fs.existsSync(path.join(tmpDir, 'manual-2026-11-30.log'))).toBe(false);
      expect(fs.existsSync(path.join(tmpDir, 'manual-2026-12-01.log'))).toBe(true);
      expect(fs.existsSync(path.join(tmpDir, 'manual-2026-12-15.log'))).toBe(true);
      expect(fs.existsSync(path.join(tmpDir, 'launchd-2026-11-01.log'))).toBe(true);
      expect(fs.existsSync(path.join(tmpDir, 'daily-progress.json'))).toBe(true);
    });
  });

  describe('updateManualLatestSymlink', () => {
    it('creates and updates manual-latest.log symlink to target file', () => {
      updateManualLatestSymlink(tmpDir, 'manual-2026-12-14.log');
      const linkPath = path.join(tmpDir, MANUAL_LATEST_LINK);
      expect(fs.readlinkSync(linkPath)).toBe('manual-2026-12-14.log');

      updateManualLatestSymlink(tmpDir, 'manual-2026-12-15.log');
      expect(fs.readlinkSync(linkPath)).toBe('manual-2026-12-15.log');
    });
  });

  describe('attachManualLogTee', () => {
    function createFakeStream(isTTY: boolean): { stream: WritableLike; output: string[] } {
      const output: string[] = [];
      const stream: WritableLike = {
        isTTY,
        write: ((
          chunk: string | Uint8Array,
          encodingOrCb?: BufferEncoding | ((err?: Error | null) => void),
          cb?: (err?: Error | null) => void
        ) => {
          const text =
            typeof chunk === 'string'
              ? chunk
              : Buffer.from(chunk).toString(
                  typeof encodingOrCb === 'string' ? encodingOrCb : 'utf8'
                );
          output.push(text);
          if (typeof encodingOrCb === 'function') encodingOrCb(null);
          if (typeof cb === 'function') cb(null);
          return true;
        }) as WritableLike['write'],
      };
      return { stream, output };
    }

    it('returns inactive no-op handle when disabled (e.g. non-TTY or LAUNCHD_MANAGED)', () => {
      const out = createFakeStream(false);
      const err = createFakeStream(false);
      const origWrite = out.stream.write;

      const handle = attachManualLogTee({
        commandName: 'start',
        logDir: tmpDir,
        env: {},
        argv: [],
        stdout: out.stream,
        stderr: err.stream,
        registerExitHooks: false,
      });

      expect(handle.active).toBe(false);
      expect(handle.logFilePath).toBeNull();
      expect(out.stream.write).toBe(origWrite);
      handle.detach();
      expect(fs.readdirSync(tmpDir)).toEqual([]);
    });

    it('tees stdout and stderr live to manual-YYYY-MM-DD.log, appends across same-day runs, and restores streams cleanly on detach', () => {
      const now1 = new Date(2026, 11, 15, 19, 45, 0);
      const now2 = new Date(2026, 11, 15, 21, 10, 5);
      const out = createFakeStream(true);
      const err = createFakeStream(true);
      const cbSpy = vi.fn();

      // Seed an expired manual log to verify cleanup happens on attach
      fs.writeFileSync(path.join(tmpDir, 'manual-2026-11-20.log'), 'old', 'utf8');

      const handle1 = attachManualLogTee({
        commandName: 'start',
        logDir: tmpDir,
        now: now1,
        env: { npm_lifecycle_event: 'start:meta' },
        argv: [],
        stdout: out.stream,
        stderr: err.stream,
        registerExitHooks: false,
      });

      expect(handle1.active).toBe(true);
      expect(handle1.logFilePath).toBe(path.join(tmpDir, 'manual-2026-12-15.log'));
      expect(fs.existsSync(path.join(tmpDir, 'manual-2026-11-20.log'))).toBe(false);
      expect(fs.readlinkSync(path.join(tmpDir, MANUAL_LATEST_LINK))).toBe('manual-2026-12-15.log');

      out.stream.write('hello stdout\n');
      out.stream.write(Buffer.from('buffer chunk\n'), 'utf8', cbSpy);
      err.stream.write('warn stderr\n', cbSpy);
      expect(cbSpy).toHaveBeenCalledTimes(2);

      // Detach twice -> idempotent, only one end banner written
      handle1.detach('exitCode=0');
      handle1.detach('exitCode=99');

      // Writes after detach go only to terminal, not to the log file
      out.stream.write('after detach\n');

      // Second manual run on same day appends cleanly
      const handle2 = attachManualLogTee({
        commandName: 'like:ig',
        logDir: tmpDir,
        now: now2,
        env: { npm_lifecycle_event: 'like:ig' },
        argv: ['36'],
        stdout: out.stream,
        stderr: err.stream,
        registerExitHooks: false,
      });
      out.stream.write('ig run #36\n');
      handle2.detach();

      // Terminal received everything live
      expect(out.output.join('')).toContain('📝 手動執行日誌同步寫入:');
      expect(out.output.join('')).toContain('hello stdout\n');
      expect(out.output.join('')).toContain('buffer chunk\n');
      expect(out.output.join('')).toContain('after detach\n');
      expect(out.output.join('')).toContain('ig run #36\n');
      expect(err.output.join('')).toBe('warn stderr\n');

      // Daily log contains both runs cleanly separated and omits post-detach writes
      const logContent = fs.readFileSync(path.join(tmpDir, 'manual-2026-12-15.log'), 'utf8');
      expect(logContent).toContain('========== [2026-12-15 19:45:00] Manual Run Start: pnpm start:meta ==========');
      expect(logContent).toContain('hello stdout\nbuffer chunk\nwarn stderr\n');
      expect(logContent).toContain('Manual Run End: pnpm start:meta (exitCode=0)');
      expect(logContent).not.toContain('exitCode=99');
      expect(logContent).not.toContain('after detach');
      expect(logContent).toContain('========== [2026-12-15 21:10:05] Manual Run Start: pnpm like:ig 36 ==========');
      expect(logContent).toContain('ig run #36\n');
      expect(logContent).toContain('Manual Run End: pnpm like:ig 36 (exitCode=0)');
    });

    it('never throws if writing to the manual log file fails mid-run', () => {
      const out = createFakeStream(true);
      const err = createFakeStream(true);
      const handle = attachManualLogTee({
        commandName: 'start',
        logDir: tmpDir,
        env: {},
        argv: [],
        stdout: out.stream,
        stderr: err.stream,
        registerExitHooks: false,
      });

      vi.spyOn(fs, 'appendFileSync').mockImplementation(() => {
        throw new Error('ENOSPC');
      });

      expect(() => out.stream.write('still prints to terminal\n')).not.toThrow();
      expect(out.output.join('')).toContain('still prints to terminal\n');
      expect(() => handle.detach('exitCode=0')).not.toThrow();
    });
  });
});
