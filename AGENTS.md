# AGENTS.md — Engineering Guidelines & SOP

Authoritative engineering rulebook for `like-social-kols`.

## 1. Project Context & Language Policy
- Product: Human-like social engagement automation for Facebook, Instagram, Threads, and YouTube — enabling users to consistently support chosen KOLs and express issue stances at near-zero daily time cost, zero focus interruption, and account-safe pacing.
- Documentation:
  - `README.md`: Setup, `.env` variables, login/OAuth flows, and CLI commands.
  - `ROADMAP.md`: Completed milestones and future scope.
  - `.agents/skills/self-heal-like-run/SKILL.md`: Autonomous post-run diagnosis and bounded single-rerun SOP.
- Language:
  - User communication, user-facing CLI logs, `README.md`, code comments, and PR descriptions: Traditional Chinese (繁體中文).
  - Code identifiers and Conventional Commit / PR titles: English.

## 2. Tech Stack
- Runtime & Language: Node.js 26+, pnpm 12+, TypeScript 5.9 (`strict: true`, CommonJS, executed via `tsx`).
- Browser & API: Playwright (`channel: 'chrome'`, headed Google Chrome with isolated persistent profiles), YouTube Data API v3 (OAuth2 refresh token via native `fetch`).
- Scheduling & Ops: macOS `launchd` (`com.dwyanelin.like-social-kols`), GitHub Actions (`.github/workflows/auto-like.yml`), GitHub CLI (`gh`) for secret sync.
- Quality Tooling: Vitest 5 + `@vitest/coverage-v8`, `tsc --noEmit`.

## 3. Architecture: Split-Plane Hybrid Execution & Pure Core

```text
index.ts                                       -> Orchestrator (resume planning, profile checks, shared Meta session, YT dispatch)
scripts/utils.ts                               -> Pure helpers (cookie auth, GraphQL/REST like inspectors, one-shot waiters, jitter) + session factory
scripts/{facebook,instagram,threads}.ts        -> Sequential Meta browser runners sharing one .chrome-profile/ session
scripts/youtubeApi.ts                          -> Primary YouTube runner via official OAuth2 Data API v3 (cloud & local)
scripts/{youtube,youtubeAuth,login}.ts         -> Fallback YouTube browser runner (.chrome-profile-yt/) & interactive auth/login
scripts/setupLaunchd.ts                        -> macOS launchd builder (DarkWake Graphics guard, 1/day + 20h cooldown, mutex, caffeinate)
scripts/{checkRunHealth,resumeProgress}.ts     -> 0-token log health classifier, 1/day recovery directive, target-level breakpoint planner
scripts/{manualLog,syncSecrets}.ts             -> Interactive TTY daily log tee & SHA-256 .env -> GitHub Secrets one-way sync
```

### Hard Architectural Rules
1. Split-Plane Execution Boundary:
   - Meta platforms (`facebook`, `instagram`, `threads`) MUST run locally via macOS `launchd` on residential IP + headed real Chrome (`.chrome-profile/`). NEVER run Meta browser automation on cloud/CI runners (datacenter IPs trigger immediate Meta anti-bot blocks).
   - GitHub Actions runs YouTube Official API mode only (`SKIP_META=true`); local YouTube browser fallback uses an isolated `.chrome-profile-yt/` profile (and native non-CDP Chrome during Google sign-in).
2. Pure Logic Extraction & Determinism:
   - Keep state classification, GraphQL/REST response inspection, cookie expiry evaluation, log parsing, and resume math in pure functions with explicit inputs (`now`, `env`, `argv`, `logDir`) instead of hidden globals so unit tests remain 100% deterministic without launching browsers.
3. Log Contract Integrity:
   - `scripts/checkRunHealth.ts` and `scripts/resumeProgress.ts` regex-parse structured CLI log banners (`🚀 [`, `📋 目標總覽:`, `➡️ [FB|IG|Threads] 目前目標 (i/N):`, `✅ <Platform> 任務結束 (本次執行共成功按讚 N 則)`, `🚫`, `🛑`, `⚠️`). NEVER modify or translate these log formats without updating both parsers and their unit tests in lockstep.
4. Single-Window Event-Driven Meta Control:
   - Share one `BrowserSession` sequentially across `Facebook -> Instagram -> Threads` (always detaching per-platform `page.off('response', ...)` listeners in `finally`); verify like mutations via event-driven GraphQL/REST waiters (`createOneShotWaiter`) rather than fixed blind sleeps.

## 4. Product Soul & UX Standards
- Zero Focus Interruption: Open Chrome at most once per Meta run; block execution during macOS DarkWake (`pmset -g systemstate` must report `Graphics`); if the user manually closes the browser window (`page.isClosed()`), skip remaining Meta platforms immediately without reopening Chrome or triggering auto-heal.
- Single-File Configuration: `.env` is the sole user config surface across all 4 platforms; `syncSecrets.ts` automatically syncs `YT_TARGET_URLS` changes to GitHub Actions Secrets via SHA-256 hash comparison.
- Account Safety Over Throughput: Protecting real social accounts always outranks like count — enforce 0-second pre-flight cookie validation, randomized `humanDelayMs()` / `jitter()`, per-target and per-session safety caps, early stop on consecutive already-liked posts, 20-hour inter-run cooldowns, and immediate abort (zero auto-rerun) on rate limits (`5004002`, `feedback_required`, HTTP `429`) or security checkpoints.
- Bounded Self-Healing: Autonomous recovery (`pnpm prepare:rerun`) enforces a hard 1-per-day circuit breaker (`logs/last-auto-heal-date.txt`) paired with target-level resume (`logs/one-time-recovery.json` + `daily-progress.json`), skipping completed/capped platforms.

## 5. Quality Gates & Engineering SOP
- Mandatory Verification Gate: Run `pnpm test:coverage && pnpm typecheck` before every commit/PR. `tsc --noEmit` must pass with zero errors, and Vitest v8 coverage thresholds must pass (`Statements >= 90%`, `Branches >= 85%`, `Functions >= 90%`, `Lines >= 90%`).
- Testing & Coverage Scope:
  - Always add or update unit tests under `tests/` when changing core logic, API clients, orchestration, health/resume parsers, or setup scripts.
  - Register every new core logic module in `coverage.include` in `vitest.config.mts`.
  - For Playwright scraper and interactive login scripts (`scripts/facebook.ts`, `scripts/instagram.ts`, `scripts/threads.ts`, `scripts/youtube.ts`, `scripts/login.ts`, `scripts/youtubeAuth.ts`), do NOT write brittle full-browser DOM mocks just to chase line coverage; extract non-trivial pure logic into helpers and unit-test those.
- Launchd Plist Validation: When modifying `scripts/setupLaunchd.ts`, ensure generated plist XML stays valid (`plutil -lint`).
- Git & PR Workflow: Follow global `~/.gemini/AGENTS.md`.

## 6. Security & Stance-Privacy Hard Rules (Public Repository)
- This repository is PUBLIC. NEVER commit or hardcode in source files, comments, fixtures, or tests:
  - `.env` or real personal KOL target URLs (`FB_TARGET_URLS`, `IG_TARGET_URLS`, `THREADS_TARGET_URLS`, `YT_TARGET_URLS`) — always use neutral placeholders (e.g. `https://fb.com/kol1`) so personal issue/political stances stay private.
  - Persistent browser profiles (`.chrome-profile/`, `.chrome-profile-yt/`), cookies, or session storage.
  - YouTube OAuth secrets (`YT_OAUTH_CLIENT_ID`, `YT_OAUTH_CLIENT_SECRET`, `YT_OAUTH_REFRESH_TOKEN`).
  - Runtime `logs/` (daily logs, health reports, and progress files contain real target URLs).
