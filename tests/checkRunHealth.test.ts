import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';

const { execFileSyncMock } = vi.hoisted(() => ({
  execFileSyncMock: vi.fn(),
}));

vi.mock('child_process', () => ({
  execFileSync: execFileSyncMock,
}));

import {
  ONE_TIME_RECOVERY_FILE,
  extractLatestRunSegment,
  extractUnavailableTargets,
  analyzeRunLog,
  sendMacNotification,
  parseCliArgs,
  consumeOneTimeRecoveryDirective,
  prepareOneTimeRerun,
  runHealthCheck,
} from '../scripts/checkRunHealth';

describe('scripts/checkRunHealth', () => {
  const originalPlatform = process.platform;
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'health-check-test-'));
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    execFileSyncMock.mockReset();
  });

  afterEach(() => {
    Object.defineProperty(process, 'platform', { value: originalPlatform });
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  describe('extractLatestRunSegment', () => {
    it('extracts only the last run block when multiple runs exist in one daily log', () => {
      const log = [
        '🚀 [11/30/2026, 1:25:30 PM] 開始執行自動按讚...',
        '❌ Facebook 腳本發生錯誤: TimeoutError',
        '🚀 [11/30/2026, 2:32:55 PM] 開始執行自動按讚...',
        '✅ Facebook 任務結束 (本次執行共成功按讚 120 則)',
      ].join('\n');

      const seg = extractLatestRunSegment(log);
      expect(seg).not.toContain('TimeoutError');
      expect(seg).toContain('本次執行共成功按讚 120 則');
    });

    it('returns full log if no start banner is present', () => {
      expect(extractLatestRunSegment('plain log line')).toBe('plain log line');
    });
  });

  describe('analyzeRunLog', () => {
    const fixedNow = new Date(2026, 10, 30, 15, 30, 0);

    it('classifies a clean run (including reaching safety cap early) as healthy', () => {
      const log = [
        '🚀 [11/30/2026, 2:32:55 PM] 開始執行自動按讚...',
        '📋 目標總覽: FB 78 個 | YT 0 個 | IG 61 個 | Threads 54 個',
        '➡️ [FB] 目前目標 (47/78): https://www.facebook.com/kol-page-47',
        '   - 累計掃描到的讚物件 (含留言，不重複): 32',
        '🛡️ [FB] 已達單次執行安全按讚上限 (120/120 讚)，為保護帳號不觸發 Meta 防刷風控，主動結束本次任務。',
        '✅ Facebook 任務結束 (本次執行共成功按讚 120 則)',
        '➡️ [IG] 目前目標 (30/61): https://www.instagram.com/example/',
        '   - 累計掃描到的貼文 (不重複): 20',
        '🛡️ [IG] 已達單次執行安全按讚上限 (100/100 讚)，為保護帳號不觸發 Meta 防刷風控，主動結束本次任務。',
        '✅ Instagram 任務結束 (本次執行共成功按讚 100 則)',
        '➡️ [Threads] 目前目標 (54/54): https://www.threads.com/@last',
        '   - 累計掃描到的串文 (不重複): 15',
        '✅ Threads 任務結束 (本次執行共成功按讚 45 則)',
      ].join('\n');

      const report = analyzeRunLog(log, {
        exitCode: 0,
        date: '2026-11-30',
        logFile: '/tmp/launchd-2026-11-30.log',
        autoHealAlreadyUsedToday: false,
        now: fixedNow,
      });

      expect(report.classification).toBe('healthy');
      expect(report.needsAgentHeal).toBe(false);
      expect(report.shouldRerunAfterFix).toBe(false);
      expect(report.platforms.facebook.effectiveCompletionRatio).toBe(1);
      expect(report.platforms.facebook.likesConfirmed).toBe(120);
    });

    it('classifies Meta rate limit as rate_limited and never sets shouldRerunAfterFix', () => {
      const log = [
        '🚀 [11/30/2026, 2:32:55 PM] 開始執行自動按讚...',
        '📋 目標總覽: FB 10 個 | YT 0 個 | IG 10 個 | Threads 0 個',
        '➡️ [IG] 目前目標 (2/10): https://www.instagram.com/a/',
        '🛑 [IG] 偵測到 Meta 暫時限制 Instagram 按讚功能（愛心彈回 / Rate Limit）！',
        '✅ Instagram 任務結束 (本次執行共成功按讚 3 則)',
      ].join('\n');

      const report = analyzeRunLog(log, {
        exitCode: 0,
        date: '2026-11-30',
        logFile: '/tmp/launchd-2026-11-30.log',
        autoHealAlreadyUsedToday: false,
        now: fixedNow,
      });

      expect(report.classification).toBe('rate_limited');
      expect(report.needsAgentHeal).toBe(false);
      expect(report.shouldRerunAfterFix).toBe(false);
      expect(report.notifyTitle).toContain('風控冷卻');
    });

    it('classifies auth / login failure as manual_login_required with notification', () => {
      const log = [
        '🚀 [11/30/2026, 2:32:55 PM] 開始執行自動按讚...',
        '📋 目標總覽: FB 10 個 | YT 0 個 | IG 10 個 | Threads 10 個',
        '🚫 [IG] 偵測到未登入狀態！Instagram session 已失效，立即中止 Instagram 任務。',
      ].join('\n');

      const report = analyzeRunLog(log, {
        exitCode: 1,
        date: '2026-11-30',
        logFile: '/tmp/launchd-2026-11-30.log',
        autoHealAlreadyUsedToday: false,
        now: fixedNow,
      });

      expect(report.classification).toBe('manual_login_required');
      expect(report.needsAgentHeal).toBe(false);
      expect(report.notifyTitle).toContain('重新登入');
    });

    it('classifies manual browser window closure as user_closed_browser without agent heal', () => {
      const log = [
        '🚀 [11/30/2026, 2:32:55 PM] 開始執行自動按讚...',
        '📋 目標總覽: FB 10 個 | YT 0 個 | IG 0 個 | Threads 0 個',
        '➡️ [FB] 目前目標 (2/10): https://www.facebook.com/a',
        '🛑 [FB] 偵測到瀏覽器視窗已關閉，結束 Facebook 任務。',
      ].join('\n');

      const report = analyzeRunLog(log, {
        exitCode: 0,
        date: '2026-11-30',
        logFile: '/tmp/launchd-2026-11-30.log',
        autoHealAlreadyUsedToday: false,
        now: fixedNow,
      });

      expect(report.classification).toBe('user_closed_browser');
      expect(report.needsAgentHeal).toBe(false);
    });

    it('flags needs_agent_heal and shouldRerunAfterFix on major interruption (unless daily quota used)', () => {
      const log = [
        '🚀 [11/30/2026, 1:25:30 PM] 開始執行自動按讚...',
        '📋 目標總覽: FB 78 個 | YT 0 個 | IG 61 個 | Threads 54 個',
        '➡️ [FB] 目前目標 (4/78): https://www.facebook.com/kol-page-4',
        '❌ Facebook 腳本發生錯誤: TimeoutError',
        '➡️ [Threads] 目前目標 (5/54): https://www.threads.com/@kol_threads_5',
        '🛑 [Threads] 連續 3 個目標皆無法正常載入，判斷目前網路連線中斷，提早結束 Threads 任務。',
      ].join('\n');

      const firstTime = analyzeRunLog(log, {
        exitCode: 1,
        date: '2026-11-30',
        logFile: '/tmp/launchd-2026-11-30.log',
        autoHealAlreadyUsedToday: false,
        now: fixedNow,
      });
      expect(firstTime.classification).toBe('needs_agent_heal');
      expect(firstTime.needsAgentHeal).toBe(true);
      expect(firstTime.mostlyIncomplete).toBe(true);
      expect(firstTime.shouldRerunAfterFix).toBe(true);

      const alreadyUsed = analyzeRunLog(log, {
        exitCode: 1,
        date: '2026-11-30',
        logFile: '/tmp/launchd-2026-11-30.log',
        autoHealAlreadyUsedToday: true,
        now: fixedNow,
      });
      expect(alreadyUsed.needsAgentHeal).toBe(true);
      expect(alreadyUsed.shouldRerunAfterFix).toBe(false);
    });

    it('detects silent DOM selector breakage when >= 5 targets are visited in segment with 0 scanned items', () => {
      const log = [
        '🚀 [11/30/2026, 2:32:55 PM] 開始執行自動按讚...',
        '➡️ [FB] 目前目標 (1/6): https://www.facebook.com/one',
        '   - 累計掃描到的讚物件 (含留言，不重複): 0',
        '➡️ [FB] 目前目標 (2/6): https://www.facebook.com/two',
        '   - 累計掃描到的讚物件 (含留言，不重複): 0',
        '➡️ [FB] 目前目標 (3/6): https://www.facebook.com/three',
        '   - 累計掃描到的讚物件 (含留言，不重複): 0',
        '➡️ [FB] 目前目標 (4/6): https://www.facebook.com/four',
        '   - 累計掃描到的讚物件 (含留言，不重複): 0',
        '➡️ [FB] 目前目標 (5/6): https://www.facebook.com/five',
        '   - 累計掃描到的讚物件 (含留言，不重複): 0',
        '➡️ [FB] 目前目標 (6/6): https://www.facebook.com/six',
        '   - 累計掃描到的讚物件 (含留言，不重複): 0',
        '✅ Facebook 任務結束 (本次執行共成功按讚 0 則)',
      ].join('\n');

      const report = analyzeRunLog(log, {
        exitCode: 0,
        date: '2026-11-30',
        logFile: '/tmp/launchd-2026-11-30.log',
        autoHealAlreadyUsedToday: false,
        now: fixedNow,
      });
      expect(report.classification).toBe('needs_agent_heal');
      expect(report.zeroScanPlatforms).toEqual(['facebook']);
      expect(report.anomalies.some(a => a.includes('疑似選擇器失效'))).toBe(true);
      expect(report.shouldRerunAfterFix).toBe(true);
    });

    it('does not false-positive selector breakage when a resumed run only visits < 5 remaining targets with 0 items', () => {
      const log = [
        '🚀 [11/30/2026, 4:00:00 PM] 開始執行自動按讚（自癒智慧續跑模式）...',
        '📋 目標總覽: FB 0 個 | YT 0 個 | IG 89 個 | Threads 0 個',
        '➡️ [IG] 目前目標 (88/89): https://www.instagram.com/private1/',
        '   - 累計掃描到的貼文 (不重複): 0',
        '➡️ [IG] 目前目標 (89/89): https://www.instagram.com/private2/',
        '   - 累計掃描到的貼文 (不重複): 0',
        '✅ Instagram 任務結束 (本次執行共成功按讚 0 則)',
      ].join('\n');

      const report = analyzeRunLog(log, {
        exitCode: 0,
        date: '2026-11-30',
        logFile: '/tmp/launchd-2026-11-30.log',
        autoHealAlreadyUsedToday: true,
        now: fixedNow,
      });
      expect(report.classification).toBe('healthy');
      expect(report.zeroScanPlatforms).toEqual([]);
      expect(report.platforms.instagram.visitedTargets).toBe(89);
      expect(report.platforms.instagram.visitedCountInSegment).toBe(2);
      expect(report.platforms.facebook.totalTargets).toBe(0);
    });

    it('handles non-zero exitCode even without explicit log markers', () => {
      const report = analyzeRunLog('🚀 [11/30/2026] start', {
        exitCode: 2,
        date: '2026-11-30',
        logFile: '/tmp/log',
        autoHealAlreadyUsedToday: false,
        now: fixedNow,
      });
      expect(report.classification).toBe('needs_agent_heal');
      expect(report.anomalies[0]).toContain('exitCode=2');
    });
  });

  describe('sendMacNotification & parseCliArgs', () => {
    it('calls osascript on darwin and skips on non-darwin', () => {
      Object.defineProperty(process, 'platform', { value: 'darwin' });
      sendMacNotification('Title "test"', 'Hello');
      expect(execFileSyncMock).toHaveBeenCalledOnce();

      execFileSyncMock.mockReset();
      Object.defineProperty(process, 'platform', { value: 'linux' });
      sendMacNotification('Title', 'Hello');
      expect(execFileSyncMock).not.toHaveBeenCalled();
    });

    it('parses CLI flags accurately', () => {
      expect(
        parseCliArgs([
          '--prepare-rerun',
          '--exit-code=1',
          '--log-file=/tmp/a.log',
          '--log-dir=/tmp',
        ])
      ).toEqual({
        exitCode: 1,
        logFile: '/tmp/a.log',
        logDir: '/tmp',
        prepareRerun: true,
      });
    });
  });

  describe('consumeOneTimeRecoveryDirective & prepareOneTimeRerun', () => {
    it('consumes one-time recovery directive once for matching date and deletes it immediately', () => {
      const recoveryPath = path.join(tmpDir, ONE_TIME_RECOVERY_FILE);
      fs.writeFileSync(
        recoveryPath,
        JSON.stringify({
          date: '2026-11-30',
          resume: true,
          skipPlatforms: ['facebook'],
          forceRestartPlatforms: ['instagram'],
        }),
        'utf8'
      );

      const first = consumeOneTimeRecoveryDirective(tmpDir, '2026-11-30');
      expect(first).toEqual({
        date: '2026-11-30',
        resume: true,
        skipPlatforms: ['facebook'],
        forceRestartPlatforms: ['instagram'],
      });
      expect(fs.existsSync(recoveryPath)).toBe(false);

      // Second call returns null because file was atomically consumed
      const second = consumeOneTimeRecoveryDirective(tmpDir, '2026-11-30');
      expect(second).toBeNull();
    });

    it('ignores stale date or corrupt recovery file and cleans it up', () => {
      const recoveryPath = path.join(tmpDir, ONE_TIME_RECOVERY_FILE);
      fs.writeFileSync(
        recoveryPath,
        JSON.stringify({ date: '2026-11-29', resume: true, skipPlatforms: ['facebook'] }),
        'utf8'
      );
      expect(consumeOneTimeRecoveryDirective(tmpDir, '2026-11-30')).toBeNull();
      expect(fs.existsSync(recoveryPath)).toBe(false);

      fs.writeFileSync(recoveryPath, '{broken json', 'utf8');
      expect(consumeOneTimeRecoveryDirective(tmpDir, '2026-11-30')).toBeNull();
      expect(fs.existsSync(recoveryPath)).toBe(false);
    });

    it('prepares smart recovery once per day with skip/resume/forceRestart split and blocks second attempt', () => {
      const fixedNow = new Date(2026, 10, 30, 16, 0, 0);
      fs.writeFileSync(path.join(tmpDir, 'last-success-date.txt'), '2026-11-30\n', 'utf8');
      fs.writeFileSync(path.join(tmpDir, 'last-run-ts.txt'), '1796000000\n', 'utf8');
      fs.writeFileSync(
        path.join(tmpDir, 'last-dispatched-heal.json'),
        JSON.stringify({
          date: '2026-11-30',
          completedPlatforms: ['facebook'],
          incompletePlatforms: ['instagram', 'threads'],
          zeroScanPlatforms: ['instagram'],
        }),
        'utf8'
      );

      const res = prepareOneTimeRerun({ logDir: tmpDir, now: fixedNow });
      expect(res).toEqual({
        triggered: true,
        mode: 'same_day_rerun',
        consumedTodayQuota: true,
        skipPlatforms: ['facebook'],
        resumePlatforms: ['threads'],
        forceRestartPlatforms: ['instagram'],
      });
      expect(fs.existsSync(path.join(tmpDir, 'last-success-date.txt'))).toBe(false);
      expect(fs.existsSync(path.join(tmpDir, 'last-run-ts.txt'))).toBe(false);
      expect(fs.readFileSync(path.join(tmpDir, 'last-auto-heal-date.txt'), 'utf8').trim()).toBe(
        '2026-11-30'
      );
      expect(
        JSON.parse(fs.readFileSync(path.join(tmpDir, ONE_TIME_RECOVERY_FILE), 'utf8'))
      ).toEqual({
        date: '2026-11-30',
        resume: true,
        skipPlatforms: ['facebook'],
        forceRestartPlatforms: ['instagram'],
      });

      // Second attempt on same day is blocked by 1-per-day circuit breaker
      const second = prepareOneTimeRerun({ logDir: tmpDir, now: fixedNow });
      expect(second.triggered).toBe(false);
      expect(second.consumedTodayQuota).toBe(false);
      expect(second.reason).toContain('熔斷保護');
    });

    it('unlocks yesterday 20h cooldown on cross-day major failure without consuming today rerun quota', () => {
      const todayNow = new Date(2026, 11, 7, 11, 50, 0);
      fs.writeFileSync(path.join(tmpDir, 'last-success-date.txt'), '2026-12-06\n', 'utf8');
      fs.writeFileSync(path.join(tmpDir, 'last-run-ts.txt'), '1796548500\n', 'utf8');
      fs.writeFileSync(
        path.join(tmpDir, ONE_TIME_RECOVERY_FILE),
        JSON.stringify({
          date: '2026-12-06',
          resume: true,
          skipPlatforms: ['facebook'],
          forceRestartPlatforms: [],
        }),
        'utf8'
      );
      fs.writeFileSync(
        path.join(tmpDir, 'last-dispatched-heal.json'),
        JSON.stringify({
          date: '2026-12-06',
          mostlyIncomplete: true,
          completedPlatforms: ['facebook'],
          incompletePlatforms: ['instagram', 'threads'],
          zeroScanPlatforms: [],
        }),
        'utf8'
      );

      const unlock = prepareOneTimeRerun({ logDir: tmpDir, now: todayNow });
      expect(unlock).toEqual({
        triggered: true,
        mode: 'cross_day_unlock',
        consumedTodayQuota: false,
        skipPlatforms: [],
        resumePlatforms: [],
        forceRestartPlatforms: [],
      });
      // Cooldown lock and stale recovery file are cleared; yesterday's success date remains (< today)
      expect(fs.existsSync(path.join(tmpDir, 'last-run-ts.txt'))).toBe(false);
      expect(fs.existsSync(path.join(tmpDir, ONE_TIME_RECOVERY_FILE))).toBe(false);
      expect(fs.readFileSync(path.join(tmpDir, 'last-success-date.txt'), 'utf8').trim()).toBe(
        '2026-12-06'
      );
      // Circuit breaker is stamped to yesterday (2026-12-06), NOT today (2026-12-07)
      expect(fs.readFileSync(path.join(tmpDir, 'last-auto-heal-date.txt'), 'utf8').trim()).toBe(
        '2026-12-06'
      );

      // Calling again for the same yesterday report is blocked
      const duplicateCrossDay = prepareOneTimeRerun({ logDir: tmpDir, now: todayNow });
      expect(duplicateCrossDay.triggered).toBe(false);
      expect(duplicateCrossDay.reason).toContain('2026-12-06');

      // If today's first run (2026-12-07) later fails, today STILL has its full 1-time rerun quota
      fs.writeFileSync(path.join(tmpDir, 'last-success-date.txt'), '2026-12-07\n', 'utf8');
      fs.writeFileSync(path.join(tmpDir, 'last-run-ts.txt'), '1796615400\n', 'utf8');
      fs.writeFileSync(
        path.join(tmpDir, 'last-dispatched-heal.json'),
        JSON.stringify({
          date: '2026-12-07',
          mostlyIncomplete: true,
          completedPlatforms: ['facebook'],
          incompletePlatforms: ['instagram', 'threads'],
          zeroScanPlatforms: [],
        }),
        'utf8'
      );

      const sameDayRerun = prepareOneTimeRerun({ logDir: tmpDir, now: todayNow });
      expect(sameDayRerun).toEqual({
        triggered: true,
        mode: 'same_day_rerun',
        consumedTodayQuota: true,
        skipPlatforms: ['facebook'],
        resumePlatforms: ['instagram', 'threads'],
        forceRestartPlatforms: [],
      });
      expect(fs.readFileSync(path.join(tmpDir, 'last-auto-heal-date.txt'), 'utf8').trim()).toBe(
        '2026-12-07'
      );
    });

    it('skips cross-day unlock when today already ran, yesterday was not mostlyIncomplete, or today quota was already used', () => {
      const todayNow = new Date(2026, 11, 7, 14, 0, 0);
      fs.writeFileSync(path.join(tmpDir, 'last-run-ts.txt'), '1796548500\n', 'utf8');
      fs.writeFileSync(
        path.join(tmpDir, 'last-dispatched-heal.json'),
        JSON.stringify({
          date: '2026-12-06',
          mostlyIncomplete: true,
          completedPlatforms: [],
          incompletePlatforms: ['facebook'],
        }),
        'utf8'
      );

      // Case 1: today already ran
      fs.writeFileSync(path.join(tmpDir, 'last-success-date.txt'), '2026-12-07\n', 'utf8');
      const alreadyRan = prepareOneTimeRerun({ logDir: tmpDir, now: todayNow });
      expect(alreadyRan.triggered).toBe(false);
      expect(alreadyRan.reason).toContain('已執行過當日正常任務');
      expect(fs.existsSync(path.join(tmpDir, 'last-run-ts.txt'))).toBe(true);

      // Case 2: today quota already used (never downgrade stamp to yesterday)
      fs.writeFileSync(path.join(tmpDir, 'last-success-date.txt'), '2026-12-06\n', 'utf8');
      fs.writeFileSync(path.join(tmpDir, 'last-auto-heal-date.txt'), '2026-12-07\n', 'utf8');
      const quotaUsed = prepareOneTimeRerun({ logDir: tmpDir, now: todayNow });
      expect(quotaUsed.triggered).toBe(false);
      expect(quotaUsed.reason).toContain('2026-12-07');
      expect(fs.readFileSync(path.join(tmpDir, 'last-auto-heal-date.txt'), 'utf8').trim()).toBe(
        '2026-12-07'
      );

      // Case 3: yesterday was not mostlyIncomplete -> keep 20h cooldown
      fs.unlinkSync(path.join(tmpDir, 'last-auto-heal-date.txt'));
      fs.writeFileSync(
        path.join(tmpDir, 'last-dispatched-heal.json'),
        JSON.stringify({
          date: '2026-12-06',
          mostlyIncomplete: false,
          completedPlatforms: ['facebook', 'instagram'],
          incompletePlatforms: ['threads'],
        }),
        'utf8'
      );
      const minorFail = prepareOneTimeRerun({ logDir: tmpDir, now: todayNow });
      expect(minorFail.triggered).toBe(false);
      expect(minorFail.reason).toContain('保留 20 小時冷卻鎖');
      expect(fs.existsSync(path.join(tmpDir, 'last-run-ts.txt'))).toBe(true);
    });

    it('refuses to prepare rerun if .launchd.lock currently exists', () => {
      fs.mkdirSync(path.join(tmpDir, '.launchd.lock'));
      const res = prepareOneTimeRerun({ logDir: tmpDir, now: new Date(2026, 10, 30, 16, 0, 0) });
      expect(res.triggered).toBe(false);
      expect(res.reason).toContain('.launchd.lock');
    });
  });

  describe('runHealthCheck file orchestration', () => {
    it('returns null when logFile is missing', () => {
      expect(runHealthCheck({ exitCode: 0, logFile: path.join(tmpDir, 'nope.log') })).toBeNull();
    });

    it('writes pending-heal-request.json on failure and removes it once healthy', () => {
      const logFile = path.join(tmpDir, 'launchd-2026-11-30.log');
      fs.writeFileSync(
        logFile,
        '🚀 [11/30/2026] start\n❌ Facebook 腳本發生錯誤: Boom\n',
        'utf8'
      );

      const failReport = runHealthCheck({ exitCode: 1, logFile });
      expect(failReport?.needsAgentHeal).toBe(true);
      expect(fs.existsSync(path.join(tmpDir, 'pending-heal-request.json'))).toBe(true);
      expect(fs.existsSync(path.join(tmpDir, 'last-run-health.json'))).toBe(true);

      // Append a healthy second run and verify pending-heal-request.json is cleaned up
      fs.appendFileSync(
        logFile,
        '🚀 [11/30/2026] rerun\n📋 目標總覽: FB 2 個 | YT 0 個 | IG 0 個 | Threads 0 個\n➡️ [FB] 目前目標 (2/2): https://fb.com/b\n   - 累計掃描到的讚物件 (含留言，不重複): 5\n✅ Facebook 任務結束 (本次執行共成功按讚 2 則)\n',
        'utf8'
      );
      const okReport = runHealthCheck({ exitCode: 0, logFile });
      expect(okReport?.classification).toBe('healthy');
      expect(fs.existsSync(path.join(tmpDir, 'pending-heal-request.json'))).toBe(false);
    });

    it('sends macOS notification when manual_login_required is detected', () => {
      Object.defineProperty(process, 'platform', { value: 'darwin' });
      const logFile = path.join(tmpDir, 'launchd-2026-11-30.log');
      fs.writeFileSync(
        logFile,
        '🚀 [11/30/2026] start\n以下平台因登入失效被跳過: instagram\n',
        'utf8'
      );

      const report = runHealthCheck({ exitCode: 1, logFile });
      expect(report?.classification).toBe('manual_login_required');
      expect(execFileSyncMock).toHaveBeenCalledOnce();
    });

    it('extracts deduplicated unavailable targets and notifies user without triggering agent heal or rerun', () => {
      Object.defineProperty(process, 'platform', { value: 'darwin' });
      const logFile = path.join(tmpDir, 'launchd-2026-12-08.log');
      const logBody = [
        '🚀 [2026-12-08 09:00:00] start',
        '📋 目標總覽: FB 2 個 | YT 0 個 | IG 2 個 | Threads 1 個',
        '➡️ [FB] 目前目標 (1/2): https://www.facebook.com/renamed-fb-page',
        '[2026-12-08 09:01:00] ⚠️ [FB] 目標頁面無法查看（可能已改名、刪除或暫時停權），略過: https://www.facebook.com/renamed-fb-page',
        '[2026-12-08 09:01:01] ⚠️ [FB] 目標頁面無法查看（可能已改名、刪除或暫時停權），略過: https://www.facebook.com/renamed-fb-page',
        '➡️ [FB] 目前目標 (2/2): https://www.facebook.com/profile.php?id=10001',
        '[2026-12-08 09:01:20] ⚠️ [FB] 目標頁面無法查看（可能已改名、刪除或暫時停權），略過: https://www.facebook.com/profile.php?id=10001',
        '   - 累計掃描到的讚物件 (含留言，不重複): 4',
        '✅ Facebook 任務結束 (本次執行共成功按讚 2 則)',
        '➡️ [IG] 目前目標 (1/2): https://www.instagram.com/renamed_ig/',
        '[2026-12-08 09:02:00] ⚠️ [IG] 目標頁面無法查看（可能已改名、刪除或暫時停權），略過: https://www.instagram.com/renamed_ig/',
        '➡️ [IG] 目前目標 (2/2): https://www.instagram.com/normal_ig/',
        '   - 累計掃描到的貼文 (不重複): 3',
        '✅ Instagram 任務結束 (本次執行共成功按讚 1 則)',
        '➡️ [Threads] 目前目標 (1/1): https://www.threads.com/@gone_threads',
        '[2026-12-08 09:03:00] ⚠️ [Threads] 目標頁面無法查看（可能已改名、刪除或暫時停權），略過: https://www.threads.com/@gone_threads',
        '✅ Threads 任務結束 (本次執行共成功按讚 0 則)',
      ].join('\n');
      fs.writeFileSync(logFile, logBody, 'utf8');

      const extracted = extractUnavailableTargets(logBody);
      expect(extracted).toEqual([
        { platform: 'FB', url: 'https://www.facebook.com/renamed-fb-page' },
        { platform: 'FB', url: 'https://www.facebook.com/profile.php?id=10001' },
        { platform: 'IG', url: 'https://www.instagram.com/renamed_ig/' },
        { platform: 'Threads', url: 'https://www.threads.com/@gone_threads' },
      ]);

      const report = runHealthCheck({ exitCode: 0, logFile });
      expect(report?.classification).toBe('healthy');
      expect(report?.needsAgentHeal).toBe(false);
      expect(report?.shouldRerunAfterFix).toBe(false);
      expect(report?.unavailableTargets).toHaveLength(4);
      expect(report?.notifyTitle).toBe('🔎 Like Social KOLs：發現無法查看的目標頁面');
      expect(report?.notifyMessage).toContain('[FB] renamed-fb-page');
      expect(report?.notifyMessage).toContain('[FB] profile.php?id=10001');
      expect(report?.notifyMessage).toContain('[IG] renamed_ig');
      expect(report?.notifyMessage).toContain('等共 4 個');
      expect(fs.existsSync(path.join(tmpDir, 'pending-heal-request.json'))).toBe(false);
      expect(execFileSyncMock).toHaveBeenCalledOnce();
    });

    it('formats healthy notification cleanly without overflow suffix when <= 3 unavailable targets exist', () => {
      const report = analyzeRunLog(
        [
          '🚀 [2026-12-08 09:00:00] start',
          '📋 目標總覽: FB 2 個 | YT 0 個 | IG 0 個 | Threads 0 個',
          '➡️ [FB] 目前目標 (1/2): https://www.facebook.com/',
          '[2026-12-08 09:01:00] ⚠️ [FB] 目標頁面無法查看（可能已改名、刪除或暫時停權），略過: https://www.facebook.com/',
          '➡️ [FB] 目前目標 (2/2): https://www.facebook.com/ok',
          '   - 累計掃描到的讚物件 (含留言，不重複): 2',
          '✅ Facebook 任務結束 (本次執行共成功按讚 1 則)',
        ].join('\n'),
        {
          exitCode: 0,
          date: '2026-12-08',
          logFile: 'logs/launchd-2026-12-08.log',
          autoHealAlreadyUsedToday: false,
        }
      );
      expect(report.classification).toBe('healthy');
      expect(report.notifyMessage).toContain('[FB] www.facebook.com');
      expect(report.notifyMessage).not.toContain('等共');
    });
  });
});
