import { describe, it, expect, vi, beforeEach } from 'vitest';
import fs from 'fs';

const { execSyncMock } = vi.hoisted(() => ({
  execSyncMock: vi.fn(),
}));

vi.mock('child_process', () => ({
  execSync: execSyncMock,
}));

import {
  LABEL,
  LOG_RETENTION_DAYS,
  WAKE_STABILIZE_SECONDS,
  DARKWAKE_GUARD_CMD,
  buildRunnerCommand,
  buildPlistContent,
  setupLaunchd,
} from '../scripts/setupLaunchd';

describe('scripts/setupLaunchd', () => {
  beforeEach(() => {
    vi.spyOn(console, 'log').mockImplementation(() => {});
  });

  describe('buildRunnerCommand', () => {
    it('includes stamp check, 20h cooldown check, DarkWake guard, lock dir, 2-stage network stabilization, 14-day cleanup, and caffeinate', () => {
      const cmd = buildRunnerCommand('/tmp/logs');
      expect(cmd).toContain('TODAY=$(date +%Y-%m-%d)');
      expect(cmd).toContain('NOW_TS=$(date +%s)');
      expect(cmd).toContain('/tmp/logs/last-success-date.txt');
      expect(cmd).toContain('/tmp/logs/last-run-ts.txt');
      expect(cmd).toContain('-lt 72000');
      expect(cmd).toContain(DARKWAKE_GUARD_CMD);
      expect(cmd).toContain('/tmp/logs/.launchd.lock');
      expect(cmd).toContain('https://www.facebook.com');
      expect(cmd).toContain(`sleep ${WAKE_STABILIZE_SECONDS}`);
      expect(cmd).toContain('https://www.instagram.com');
      expect(cmd).toContain(
        `find "/tmp/logs" -maxdepth 1 -type f -name 'launchd-????-??-??.log' -mtime +${LOG_RETENTION_DAYS} -delete`
      );
      expect(cmd).toContain('ln -sf "launchd-$TODAY.log" "/tmp/logs/launchd-latest.log"');
      expect(cmd).toContain(
        '/usr/bin/caffeinate -i pnpm start:meta >> "/tmp/logs/launchd-$TODAY.log" 2>&1'
      );
      expect(cmd).toContain('RUN_EXIT=$?');
      expect(cmd).toContain(
        'pnpm check:health --exit-code="$RUN_EXIT" --log-file="/tmp/logs/launchd-$TODAY.log"'
      );
      expect(cmd).toContain('exit $RUN_EXIT');
    });

    it('guards against DarkWake both before acquiring the lock and after wake stabilization sleep', () => {
      const cmd = buildRunnerCommand('/tmp/logs');
      const firstGuardIdx = cmd.indexOf(DARKWAKE_GUARD_CMD);
      const lockIdx = cmd.indexOf('mkdir "/tmp/logs/.launchd.lock"');
      const sleepIdx = cmd.indexOf(`sleep ${WAKE_STABILIZE_SECONDS}`);
      const secondGuardIdx = cmd.indexOf(DARKWAKE_GUARD_CMD, sleepIdx);
      const secondCurlIdx = cmd.indexOf('https://www.instagram.com');

      expect(firstGuardIdx).toBeGreaterThan(-1);
      expect(firstGuardIdx).toBeLessThan(lockIdx);
      expect(secondGuardIdx).toBeGreaterThan(sleepIdx);
      expect(secondGuardIdx).toBeLessThan(secondCurlIdx);
    });

    it('supports custom minCooldownSeconds, logRetentionDays, and wakeStabilizeSeconds', () => {
      const cmd = buildRunnerCommand('/tmp/logs', 3600, 30, 8);
      expect(cmd).toContain('-lt 3600');
      expect(cmd).toContain('-mtime +30 -delete');
      expect(cmd).toContain('sleep 8');
    });
  });

  describe('buildPlistContent', () => {
    it('escapes XML special characters in runnerCmd', () => {
      const plist = buildPlistContent({
        repoDir: '/repo',
        logDir: '/repo/logs',
        userPath: '/usr/bin',
        runnerCmd: 'a && b > /dev/null < /tmp/in',
      });

      expect(plist).toContain(`<string>${LABEL}</string>`);
      expect(plist).toContain('<key>LAUNCHD_MANAGED</key>');
      expect(plist).toContain('<string>a &amp;&amp; b &gt; /dev/null &lt; /tmp/in</string>');
      expect(plist).toContain('<string>/repo/logs/launchd.log</string>');
    });
  });

  describe('setupLaunchd', () => {
    it('writes plist and bootstraps launchctl even if bootout throws', () => {
      const mkdirSpy = vi.spyOn(fs, 'mkdirSync').mockImplementation(() => undefined);
      const writeSpy = vi.spyOn(fs, 'writeFileSync').mockImplementation(() => {});
      execSyncMock.mockImplementationOnce(() => {
        throw new Error('not loaded');
      });

      const plistPath = setupLaunchd();

      expect(plistPath).toContain(`${LABEL}.plist`);
      expect(mkdirSpy).toHaveBeenCalledTimes(2);
      expect(writeSpy).toHaveBeenCalledWith(plistPath, expect.stringContaining(LABEL), 'utf8');
      expect(execSyncMock).toHaveBeenCalledTimes(2);
      expect(execSyncMock.mock.calls[0][0]).toContain('launchctl bootout');
      expect(execSyncMock.mock.calls[1][0]).toContain('launchctl bootstrap');
    });
  });
});
