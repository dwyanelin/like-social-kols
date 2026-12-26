# AGENTS.md — Engineering Guidelines & SOP

Authoritative engineering rulebook for `like-social-kols` (`v2.0.0`).

## 1. Project Context & Language Policy
- **Product**: Human-like social engagement automation for Facebook, Instagram, Threads, and YouTube —
  enabling consistent daily KOL support at near-zero time cost, zero focus interruption, and account-safe pacing.
- **Language Policy**:
  - **Technical Documentation** (`AGENTS.md`, `README.md`, `ROADMAP.md`, `docs/v*-spec.md`, `.agents/skills/`),
    **Code Identifiers**, and **Conventional Commit / PR Titles**: **English** (except verbatim `zh-TW` CLI log or notification literals).
  - **User Communication, CLI Logs, macOS Notifications, and PR Descriptions** (`.github/pull_request_template.md`):
    **Taiwan Traditional Chinese (`zh-TW`)** using idiomatic Taiwan terminology (e.g., 專案, 腳本, 伺服器, 快取,
    瀏覽器設定檔, 粉專, 串文, 按讚 — avoid Mainland phrasing such as 项目, 服务器, 缓存, 配置文件, 点赞).
  - **Code Comments**: `English` or `zh-TW`.

## 2. Documentation Rules (Single Source of Truth)
- **Pre-Implementation Lookup**:
  - Read [`ROADMAP.md`](ROADMAP.md) and relevant [`docs/v*-spec.md`](docs/v2.0-spec.md) before modifying behavior
    (when specs overlap, the latest active spec takes precedence).
  - Consult [`.agents/skills/self-heal-like-run/SKILL.md`](.agents/skills/self-heal-like-run/SKILL.md) for post-run `needs_agent_heal` recovery.
- **Conditional Sync Matrix** (skip doc updates for pure bug fixes or internal refactors that preserve specified behavior):
  - User-visible behavior, domain rules, caps, log contracts, or acceptance criteria changed
    → update the latest active `docs/v*-spec.md` (or create `docs/vX.Y-spec.md` for a new milestone).
  - Version milestones added/adjusted or major capabilities completed
    → update `ROADMAP.md` (keep `Status` identical to spec headers: `Completed` / `In Progress` / `Planned`).
  - Module structure, dependency boundaries, or core runtime flow changed
    → update `AGENTS.md` Section 4 (maintain single source of truth; never create a parallel `docs/ARCHITECTURE.md`).
  - Local setup, `.env` variables, CLI commands, or top-level highlights changed
    → update `README.md`.

## 3. Tech Stack
- **Runtime & Package Manager**: Node.js `26+`, `pnpm@12.18.0` (`lockfileVersion: '9.0'`).
- **Language & Runner**: TypeScript `^5.9.0` (`strict: true`, `ES2022`, `CommonJS`, `noEmit: true`), executed via `tsx` (`^4.20.0`) + `dotenv` (`^17.3.1`).
- **Browser & API**: Playwright `^1.58.2` (`channel: 'chrome'`, headed Google Chrome with persistent profiles), YouTube Data API v3 (OAuth2 via native `fetch`).
- **Scheduling & Ops**: macOS `launchd` (`com.dwyanelin.like-social-kols`, `pmset`, `caffeinate`, `osascript`), GitHub Actions (`.github/workflows/auto-like.yml`), GitHub CLI (`gh`).
- **Quality Tooling**: Vitest `^5.1.1` + `@vitest/coverage-v8` `^5.1.1`, `tsc --noEmit` (`@types/node` `^24.0.0`).

## 4. Architecture & Hard Rules

```text
index.ts (Orchestrator: recovery/resume plan -> secret sync -> shared Meta session -> YT dispatch)
 ├── scripts/{facebook,instagram,threads}.ts    -> resumeProgress.ts, manualLog.ts, utils.ts
 ├── scripts/youtubeApi.ts                      -> manualLog.ts, utils.ts (Primary YT: OAuth2 Data API v3)
 ├── scripts/youtube.ts                         -> manualLog.ts, utils.ts (Fallback YT: .chrome-profile-yt/)
 ├── scripts/{checkRunHealth,resumeProgress}.ts -> utils.ts (0-token log parser, 1/day heal, breakpoints)
 ├── scripts/manualLog.ts                       -> utils.ts (Interactive TTY stdout/stderr daily log tee)
 └── scripts/syncSecrets.ts                     -> leaf (SHA-256 .env YT_TARGET_URLS -> GitHub Secrets)
Standalone CLI entrypoints:
 ├── scripts/login.ts       -> utils.ts (.chrome-profile/ & native non-CDP Chrome .chrome-profile-yt/)
 ├── scripts/youtubeAuth.ts -> leaf (Localhost OAuth2 callback server on port 8321)
 └── scripts/setupLaunchd.ts -> leaf (macOS LaunchAgent plist builder & launchctl bootstrapper)
```

1. **Split-Plane Execution Boundary**:
   - Meta (`facebook`, `instagram`, `threads`) MUST run locally via macOS `launchd` on residential IP + headed real Chrome (`.chrome-profile/`),
     gated by `pmset -g systemstate` reporting `Graphics` (blocks DarkWake). NEVER run Meta browser automation on cloud/CI datacenter IPs.
   - GitHub Actions runs YouTube Official API mode only (`SKIP_META=true`). Local YouTube browser fallback uses isolated `.chrome-profile-yt/`
     and pure native Chrome (no CDP flags) during Google sign-in.
2. **Single-Window Event-Driven Meta Control**:
   - Share one `BrowserSession` sequentially across `Facebook -> Instagram -> Threads` and always detach `page.off('response', ...)` in `finally`.
   - Confirm likes via event-driven GraphQL/REST waiters (`createOneShotWaiter`) with DOM fallback rather than fixed post-click sleeps.
   - If the user closes Chrome (`page.isClosed()`), skip remaining Meta platforms immediately without reopening Chrome or triggering auto-heal.
3. **Pure Core & Deterministic State Flow**:
   - Keep auth classification, API response inspection, cookie expiry evaluation, log parsing, and resume planning in pure functions
     accepting explicit inputs (`now`, `env`, `argv`, `logDir`) with acyclic dependencies (`scripts/utils.ts` must remain a zero-internal-import leaf).
   - Confine mutable runtime state to gitignored `logs/` (`launchd-YYYY-MM-DD.log`, `manual-YYYY-MM-DD.log`, `daily-progress.json`,
     `last-run-health.json`, `one-time-recovery.json`, `last-success-date.txt`, `last-run-ts.txt`, `last-auto-heal-date.txt`, `.yt-secrets.hash`).
4. **Log Contract Integrity**:
   - `checkRunHealth.ts` and `resumeProgress.ts` regex-parse `zh-TW` CLI banners (`🚀 [`, `📋 目標總覽:`, `➡️ [FB|IG|Threads] 目前目標 (i/N):`,
     `📊 [FB|IG|Threads] 總結本次目標執行:`, `✅ <Platform> 任務結束 (本次執行共成功按讚 N 則)`, `🛡️`, `🚫`, `🛑`, `⚠️`, `❌`).
   - Never alter these banners without updating both parsers and unit tests in lockstep.
5. **Account Safety Over Throughput**:
   - Enforce 0-second pre-flight cookie validation, `humanDelayMs()` / `jitter()`, per-target (`120`) and per-session (`500`) Meta caps,
     20-hour `launchd` cooldowns, 1-per-day auto-heal circuit breaker, and immediate abort (zero auto-rerun) on rate limits
     (`5004002`, `feedback_required`, `sentry_block_data`, HTTP `429`) or security checkpoints.

## 5. Quality Gates & Engineering SOP
- **Mandatory Verification Gate**:
  - Run `pnpm test:coverage && pnpm typecheck` before every commit/PR (no separate linter or Git pre-commit hook is configured).
  - `tsc --noEmit` must pass with 0 errors, and Vitest v8 coverage across `vitest.config.mts` `coverage.include` must meet:
    `Statements >= 90%`, `Branches >= 85%`, `Functions >= 90%`, `Lines >= 90%`.
- **Testing Scope**:
  - Add/update deterministic unit tests in `tests/` for all core logic changes and register new core modules in `vitest.config.mts`.
  - Do not write brittle full-browser DOM mocks for Playwright runner/login scripts; extract pure helpers and unit-test them.
  - Validate `scripts/setupLaunchd.ts` plist output via `plutil -lint`.
- **Git, PR & CI/CD Workflow**:
  - `main` is protected by the `Protect main` GitHub Ruleset (no deletion/force-push, PR required, required status check: `check`).
  - Branch from clean `main` (`<type>/<slug>`), commit and open PRs using English Conventional Commits and `.github/pull_request_template.md`,
    wait for PR checks (`gh pr checks --watch --fail-fast` — `.github/workflows/ci.yml` `check` + `GitGuardian Security Checks`), and squash-merge (`gh pr merge --squash --delete-branch`).
  - `.github/workflows/auto-like.yml` runs `pnpm typecheck` and scheduled (`0 4 * * *` UTC) / manual YouTube API execution.

## 6. Security & Privacy Hard Rules
- This repository is **PUBLIC**. NEVER commit or hardcode in source, docs, comments, or test fixtures:
  - API keys, OAuth secrets/tokens (`YT_OAUTH_CLIENT_ID`, `YT_OAUTH_CLIENT_SECRET`, `YT_OAUTH_REFRESH_TOKEN`), passwords,
    private keys, cookies, or persistent Chrome profiles (`.chrome-profile/`, `.chrome-profile-yt/`).
  - Cloud/GCP Project or Billing Account IDs, credit card details, personal billing identifiers, or local user home paths.
  - `.env`, runtime `logs/`, or real personal/political KOL target URLs (`FB_TARGET_URLS`, `IG_TARGET_URLS`, `THREADS_TARGET_URLS`, `YT_TARGET_URLS`)
    — always use neutral placeholders (e.g., `https://fb.com/kol1`, `@kol`) to protect issue/stance privacy.
