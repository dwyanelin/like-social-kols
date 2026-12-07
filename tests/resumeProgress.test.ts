import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import {
  DAILY_PROGRESS_FILE,
  parseDailyLogProgress,
  readTodayProgressFile,
  recordDailyPlatformProgress,
  resolveTodayMetaResumePlan,
} from '../scripts/resumeProgress';

describe('scripts/resumeProgress', () => {
  let tmpDir: string;
  const fixedNow = new Date(2026, 11, 7, 19, 30, 0); // 2026-12-07 19:30:00 local

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'resume-progress-test-'));
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  describe('parseDailyLogProgress', () => {
    it('extracts furthest visited targets across FB, IG, and Threads when each hit safety cap', () => {
      const log = [
        '➡️ [FB] 目前目標 (64/99): https://www.facebook.com/a',
        '➡️ [FB] 目前目標 (65/99): https://www.facebook.com/b',
        '🛡️ [FB] 已達單次執行安全按讚上限 (180/180 讚)',
        '✅ Facebook 任務結束 (本次執行共成功按讚 180 則)',
        '➡️ [IG] 目前目標 (46/86): https://www.instagram.com/c/',
        '🛡️ [IG] 已達單次執行安全按讚上限 (100/100 讚)',
        '✅ Instagram 任務結束 (本次執行共成功按讚 100 則)',
        '➡️ [Threads] 目前目標 (68/77): https://www.threads.com/@d',
        '🛡️ [Threads] 已達單次執行安全按讚上限 (250/250 讚)',
        '✅ Threads 任務結束 (本次執行共成功按讚 250 則)',
      ].join('\n');

      expect(parseDailyLogProgress(log)).toEqual({
        facebook: { lastVisitedIndex: 65, totalTargets: 99, completedAll: false },
        instagram: { lastVisitedIndex: 46, totalTargets: 86, completedAll: false },
        threads: { lastVisitedIndex: 68, totalTargets: 77, completedAll: false },
      });
    });

    it('marks completedAll=true only when last target finished cleanly without cap or abort', () => {
      const log = [
        '➡️ [FB] 目前目標 (99/99): https://www.facebook.com/last',
        '📊 [FB] 總結本次目標執行:',
        '✅ Facebook 任務結束 (本次執行共成功按讚 80 則)',
        '➡️ [IG] 目前目標 (86/86): https://www.instagram.com/last/',
        '🛡️ [IG] 已達單次執行安全按讚上限 (150/150 讚)',
        '📊 [IG] 總結本次目標執行:',
        '✅ Instagram 任務結束 (本次執行共成功按讚 150 則)',
      ].join('\n');

      const parsed = parseDailyLogProgress(log);
      expect(parsed.facebook?.completedAll).toBe(true);
      expect(parsed.instagram?.completedAll).toBe(false);
    });
  });

  describe('readTodayProgressFile & recordDailyPlatformProgress', () => {
    it('records monotonic progress for today and ignores stale or corrupt files', () => {
      expect(readTodayProgressFile(tmpDir, '2026-12-07')).toBeNull();

      recordDailyPlatformProgress('facebook', 65, 99, { logDir: tmpDir, now: fixedNow });
      recordDailyPlatformProgress('facebook', 40, 99, { logDir: tmpDir, now: fixedNow });
      recordDailyPlatformProgress('instagram', 86, 86, {
        completedAll: true,
        logDir: tmpDir,
        now: fixedNow,
      });

      const state = readTodayProgressFile(tmpDir, '2026-12-07');
      expect(state?.platforms.facebook).toEqual({
        lastVisitedIndex: 65,
        totalTargets: 99,
        completedAll: false,
      });
      expect(state?.platforms.instagram).toEqual({
        lastVisitedIndex: 86,
        totalTargets: 86,
        completedAll: true,
      });

      // Stale date returns null
      expect(readTodayProgressFile(tmpDir, '2026-12-08')).toBeNull();

      // Corrupt JSON returns null
      fs.writeFileSync(path.join(tmpDir, DAILY_PROGRESS_FILE), '{broken', 'utf8');
      expect(readTodayProgressFile(tmpDir, '2026-12-07')).toBeNull();
    });
  });

  describe('resolveTodayMetaResumePlan', () => {
    it('starts from index 1 for all platforms when no progress exists today', () => {
      const plan = resolveTodayMetaResumePlan({
        targets: { facebook: 99, instagram: 86, threads: 0 },
        logDir: tmpDir,
        now: fixedNow,
      });

      expect(plan.hasAnyProgressToday).toBe(false);
      expect(plan.platforms.facebook).toMatchObject({ startIndex: 1, skip: false });
      expect(plan.platforms.instagram).toMatchObject({ startIndex: 1, skip: false });
      expect(plan.platforms.threads).toMatchObject({ skip: true });
    });

    it('merges daily log and daily-progress.json by taking furthest progress and skips completed platforms', () => {
      // Morning launchd log reached FB 65/99, IG 46/86, Threads 68/77
      fs.writeFileSync(
        path.join(tmpDir, 'launchd-2026-12-07.log'),
        [
          '➡️ [FB] 目前目標 (65/99): https://fb.com/65',
          '➡️ [IG] 目前目標 (46/86): https://ig.com/46',
          '➡️ [Threads] 目前目標 (68/77): https://threads.com/68',
        ].join('\n'),
        'utf8'
      );

      // Later manual run pushed FB to 99/99 completedAll and IG to 60/86
      recordDailyPlatformProgress('facebook', 99, 99, {
        completedAll: true,
        logDir: tmpDir,
        now: fixedNow,
      });
      recordDailyPlatformProgress('instagram', 60, 86, {
        logDir: tmpDir,
        now: fixedNow,
      });

      const plan = resolveTodayMetaResumePlan({
        targets: { facebook: 99, instagram: 86, threads: 77 },
        logDir: tmpDir,
        now: fixedNow,
      });

      expect(plan.hasAnyProgressToday).toBe(true);
      expect(plan.platforms.facebook).toMatchObject({ skip: true });
      expect(plan.platforms.instagram).toMatchObject({ startIndex: 60, skip: false });
      expect(plan.platforms.threads).toMatchObject({ startIndex: 68, skip: false });
    });

    it('resumes at nextIndex when platform completed earlier list and user later added more targets', () => {
      recordDailyPlatformProgress('facebook', 99, 99, {
        completedAll: true,
        logDir: tmpDir,
        now: fixedNow,
      });

      const plan = resolveTodayMetaResumePlan({
        targets: { facebook: 104, instagram: 0, threads: 0 },
        logDir: tmpDir,
        now: fixedNow,
      });

      expect(plan.platforms.facebook).toMatchObject({ startIndex: 100, skip: false });
    });
  });
});
