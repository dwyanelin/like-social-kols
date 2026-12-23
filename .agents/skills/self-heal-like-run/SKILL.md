---
name: self-heal-like-run
description: Autonomous post-run diagnosis, bug fixing, PR/merge, and conditional single re-run SOP for like-social-kols when launchd checkRunHealth flags needs_agent_heal.
---

# Post-Run Self-Healing SOP (`like-social-kols`)

When triggered automatically by the `like-kols-self-healer` sidecar (or manually by the user), follow this exact procedure to inspect the latest run, safely fix genuine code/selector/resilience bugs, land a verified PR, and conditionally trigger at most **one** re-run for the day.

## Step 1: Read the Health Report & Run Log

1. Read `/Users/dwyanelin/Github/like-social-kols/logs/last-dispatched-heal.json` (or `logs/last-run-health.json` if invoked manually).
2. Read the referenced `logFile` (specifically the **last** `🚀 [` run segment at the bottom of the file).
3. Verify the root cause of the failure/anomaly:
   - **STOP IMMEDIATELY (Do NOT modify code, do NOT re-run)** if the actual cause is:
     - **Meta Rate Limit / Action Blocked** (`偵測到 Meta 暫時限制` / `5004002` / `feedback_required` / `sentry_block_data`): Re-running will extend account cooldown. Leave a concise summary for the user and stop.
     - **Expired Login / Security Checkpoint** (`偵測到未登入狀態` / `缺少有效的 ... Cookie` / `安全驗證`): Requires human `pnpm login-social`. Leave a concise summary and stop.
     - **User Manually Closed Browser** (`偵測到瀏覽器視窗已關閉`): Intentional user action. Stop.

## Step 2: Diagnose & Decide Action

- **Case A — Pure Transient Network Outage (No Code Bug)**:
  - Example: The user's Wi-Fi genuinely dropped mid-run (`連續 3 個目標皆無法正常載入` with `ERR_INTERNET_DISCONNECTED` / `ERR_NAME_NOT_RESOLVED`), and the code itself behaved properly.
  - Do **not** invent unnecessary code edits. Check if network is now back online (`git status` / `gh pr list`). If `shouldRerunAfterFix` is `true` and network is healthy, jump directly to **Step 4** to trigger the single daily re-run!
- **Case B — Genuine Code / Selector / Timeout / Logic Bug**:
  - Example: Unhandled exception (`❌ ... 腳本發生錯誤`), platform DOM change (`疑似選擇器失效` where 5+ targets scanned 0 items), new modal/overlay blocking clicks, or a newly discovered false-positive check.
  - Proceed to **Step 3** to fix the bug cleanly.

## Step 3: Fix, Test, Open PR & Merge

1. Ensure working tree on `main` is clean (`git checkout main && git pull --ff-only --prune`), then create a descriptive branch (`fix/auto-heal-<short-topic>`).
2. Implement the minimal, root-cause fix in `scripts/`.
3. Add or update unit tests in `tests/` (if adding a core module, include it in `vitest.config.mts`).
4. **Mandatory Verification Gate** (NEVER merge if either fails):
   ```bash
   pnpm test:coverage && pnpm typecheck
   ```
   All tests and coverage thresholds (Statements/Functions/Lines >= 90%, Branches >= 85%) MUST pass.
5. If `scripts/setupLaunchd.ts` was modified, reload launchd while today's stamp is still present (`pnpm setup:launchd && plutil -lint ~/Library/LaunchAgents/com.dwyanelin.like-social-kols.plist`).
6. Stage only task changes, commit, push, create a GitHub PR with a Conventional Commit title and concise Traditional Chinese summary, wait for CI checks (`gh pr checks --watch --fail-fast`, retrying briefly if `no checks reported`), and squash-merge into `main` (`gh pr merge --squash --delete-branch --match-head-commit "$(git rev-parse HEAD)"`).

## Step 4: Conditional Smart Recovery Re-Run (Strict 1-Per-Day Circuit Breaker + Target-Level Resume)

When `shouldRerunAfterFix` is `true` (significant targets were missed on at least one platform, and the issue was either fixed or a transient network outage that has now recovered):

1. Run the built-in smart recovery preparation command:
   ```bash
   pnpm prepare:rerun
   ```
2. What `pnpm prepare:rerun` enforces automatically in code:
   - Refuses to run if `logs/.launchd.lock` exists or if the target day's circuit breaker in `logs/last-auto-heal-date.txt` has already been used (hard **1-per-day** circuit breaker).
   - **Same-day failure (`report.date === today`)**: Writes today's `YYYY-MM-DD` into `logs/last-auto-heal-date.txt`, writes `logs/one-time-recovery.json` (`resume: true`, `skipPlatforms: completedPlatforms`, `forceRestartPlatforms: zeroScanPlatforms`) so `index.ts` automatically skips already-completed or safety-capped platforms, restarts selector-broken platforms from target #1, and resumes interrupted platforms right from their exact target breakpoint via `resumeProgress`, then clears `logs/last-success-date.txt` and `logs/last-run-ts.txt` so `launchd` picks up the recovery run within 60 seconds.
   - **Cross-day failure (`report.date < today`)**: If today has not run yet and yesterday's run was `mostlyIncomplete`, clears any stale `logs/one-time-recovery.json` and lifts only yesterday's 20-hour cooldown (`logs/last-run-ts.txt`) so today starts its normal full first run immediately, and stamps `report.date` (NOT `today`) into `logs/last-auto-heal-date.txt` so today's own 1-per-day rerun quota stays intact. If today already ran or yesterday was not `mostlyIncomplete`, refuses to trigger.

## Step 5: Report to User

Write a concise Traditional Chinese summary in the conversation stating:
- What anomaly was detected in today's log
- Root cause & PR link (if code was fixed and merged)
- Whether today's single automatic recovery re-run was triggered (or why it was skipped)
