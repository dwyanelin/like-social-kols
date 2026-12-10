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
        facebook: { lastVisitedIndex: 65, nextStartIndex: 65, totalTargets: 99, completedAll: false },
        instagram: { lastVisitedIndex: 46, nextStartIndex: 46, totalTargets: 86, completedAll: false },
        threads: { lastVisitedIndex: 68, nextStartIndex: 68, totalTargets: 77, completedAll: false },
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
      expect(parsed.facebook?.nextStartIndex).toBe(100);
      expect(parsed.instagram?.completedAll).toBe(false);
      expect(parsed.instagram?.nextStartIndex).toBe(86);
    });

    it('ignores consecutive network/navigation failure targets so resume does not skip failed accounts', () => {
      const log = [
        '➡️ [IG] 目前目標 (31/89): https://www.instagram.com/ok31/',
        '📊 [IG] 總結本次目標執行:',
        '➡️ [IG] 目前目標 (32/89): https://www.instagram.com/fail32/',
        '⚠️ [IG] 目標載入逾時或網路瞬斷（重試後仍失敗: ERR_INTERNET_DISCONNECTED），略過此目標 [連續失敗 1/3]',
        '➡️ [IG] 目前目標 (33/89): https://www.instagram.com/fail33/',
        '⚠️ [IG] 目標載入逾時或網路瞬斷（重試後仍失敗: ERR_INTERNET_DISCONNECTED），略過此目標 [連續失敗 2/3]',
        '➡️ [IG] 目前目標 (34/89): https://www.instagram.com/fail34/',
        '⚠️ [IG] 目標載入逾時或網路瞬斷（重試後仍失敗: ERR_INTERNET_DISCONNECTED），略過此目標 [連續失敗 3/3]',
        '🛑 [IG] 連續 3 個目標皆無法正常載入，判斷目前網路連線中斷，提早結束 Instagram 任務。',
        '✅ Instagram 任務結束 (本次執行共成功按讚 135 則)',
        '➡️ [Threads] 目前目標 (1/81): https://www.threads.com/@a',
        '⚠️ [Threads] 目標載入逾時或網路瞬斷（重試後仍失敗: ERR_INTERNET_DISCONNECTED），略過此目標 [連續失敗 1/3]',
        '➡️ [Threads] 目前目標 (2/81): https://www.threads.com/@b',
        '⚠️ [Threads] 處理目標時發生錯誤，略過此目標 [連續失敗 2/3]',
        '➡️ [Threads] 目前目標 (3/81): https://www.threads.com/@c',
        '⚠️ [Threads] 目標載入逾時或網路瞬斷（重試後仍失敗: ERR_INTERNET_DISCONNECTED），略過此目標 [連續失敗 3/3]',
        '✅ Threads 任務結束 (本次執行共成功按讚 0 則)',
      ].join('\n');

      const parsed = parseDailyLogProgress(log);
      expect(parsed.instagram).toEqual({
        lastVisitedIndex: 31,
        nextStartIndex: 32,
        totalTargets: 89,
        completedAll: false,
      });
      // Threads failed on targets 1, 2, 3 -> no completed progress -> starts at 1
      expect(parsed.threads).toBeUndefined();
    });

    it('treats legitimately skipped unavailable profiles as completed progress', () => {
      const log = [
        '➡️ [FB] 目前目標 (10/10): https://www.facebook.com/deleted',
        '⚠️ [FB] 目標頁面無法查看（可能已改名、刪除或暫時停權），略過: https://www.facebook.com/deleted',
        '✅ Facebook 任務結束 (本次執行共成功按讚 5 則)',
      ].join('\n');

      const parsed = parseDailyLogProgress(log);
      expect(parsed.facebook).toEqual({
        lastVisitedIndex: 10,
        nextStartIndex: 11,
        totalTargets: 10,
        completedAll: true,
      });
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
        nextStartIndex: 65,
        totalTargets: 99,
        completedAll: false,
      });
      expect(state?.platforms.instagram).toEqual({
        lastVisitedIndex: 86,
        nextStartIndex: 87,
        totalTargets: 86,
        completedAll: true,
      });

      // Completing target 65 advances nextStartIndex to 66; completing final target sets completedAll=true
      recordDailyPlatformProgress('facebook', 65, 99, {
        targetCompleted: true,
        logDir: tmpDir,
        now: fixedNow,
      });
      expect(readTodayProgressFile(tmpDir, '2026-12-07')?.platforms.facebook).toEqual({
        lastVisitedIndex: 65,
        nextStartIndex: 66,
        totalTargets: 99,
        completedAll: false,
      });

      recordDailyPlatformProgress('threads', 77, 77, {
        targetCompleted: true,
        logDir: tmpDir,
        now: fixedNow,
      });
      expect(readTodayProgressFile(tmpDir, '2026-12-07')?.platforms.threads).toEqual({
        lastVisitedIndex: 77,
        nextStartIndex: 78,
        totalTargets: 77,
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

    it('supports legacy daily-progress.json entries without nextStartIndex field', () => {
      fs.writeFileSync(
        path.join(tmpDir, DAILY_PROGRESS_FILE),
        JSON.stringify({
          date: '2026-12-07',
          updatedAt: '2026-12-07 12:00:00',
          platforms: {
            facebook: { lastVisitedIndex: 50, totalTargets: 99, completedAll: false },
            instagram: { lastVisitedIndex: 86, totalTargets: 86, completedAll: true },
          },
        }),
        'utf8'
      );

      const plan = resolveTodayMetaResumePlan({
        targets: { facebook: 99, instagram: 86, threads: 10 },
        logDir: tmpDir,
        now: fixedNow,
      });

      expect(plan.platforms.facebook).toMatchObject({ startIndex: 50, skip: false });
      expect(plan.platforms.instagram).toMatchObject({ skip: true });
      expect(plan.platforms.threads).toMatchObject({ startIndex: 1, skip: false });
    });
  });
});
