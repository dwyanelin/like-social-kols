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
  extractLatestRunSegment,
  analyzeRunLog,
  sendMacNotification,
  parseCliArgs,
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

    it('detects silent DOM selector breakage when >= 5 targets are visited with 0 scanned items', () => {
      const log = [
        '🚀 [11/30/2026, 2:32:55 PM] 開始執行自動按讚...',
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
      expect(report.anomalies.some(a => a.includes('疑似選擇器失效'))).toBe(true);
      expect(report.shouldRerunAfterFix).toBe(true);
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
        parseCliArgs(['--exit-code=1', '--log-file=/tmp/a.log', '--log-dir=/tmp'])
      ).toEqual({
        exitCode: 1,
        logFile: '/tmp/a.log',
        logDir: '/tmp',
      });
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
  });
});
