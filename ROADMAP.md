# Roadmap

High-level milestone index for `like-social-kols`. Detailed behavioral requirements, operational contracts, and acceptance criteria live in each version's specification under `docs/`.

## Version Overview

| Version | Status | Summary | Specification |
|---|---|---|---|
| `v2.0` (`2.0.0`) | `Completed` | Four-platform split-plane hybrid automation, YouTube Data API v3, shared single-window event-driven Meta runner, target-level resume, and bounded 1/day self-healing (Current Release) | [`docs/v2.0-spec.md`](docs/v2.0-spec.md) |
| `v1.0` (`1.0.0`) | `Completed` | Initial dual-platform (Facebook & YouTube) Playwright browser automation and daily GitHub Actions workflow (Superseded by `v2.0`) | [`docs/v1.0-spec.md`](docs/v1.0-spec.md) |

## Completed

### `v2.0` — Four-Platform Split-Plane Hybrid Automation & Self-Healing (`Status: Completed`)
- **Spec**: [`docs/v2.0-spec.md`](docs/v2.0-spec.md)
- Migrated runtime and tooling from JavaScript/`npm` to strict **TypeScript 5.9** (`tsx`) + **`pnpm` 12**, adding **Vitest 5** unit tests and v8 coverage gates (`90/85/90/90`).
- Expanded platform support from Facebook & YouTube to **Instagram** and **Threads** across a single shared persistent Chrome session (`.chrome-profile/`) to eliminate window focus-stealing.
- Adopted **Split-Plane Hybrid Execution**: local macOS `launchd` scheduler (DarkWake `Graphics` guard, 1/day + 20h cooldown, `caffeinate -i`, 14-day rotated logs) for Meta platforms, paired with cloud GitHub Actions running **YouTube Data API v3** (`videos.rate` via OAuth2 refresh token, `UULF` → `UUSH` Shorts → `UU` playlist fallback, and graceful `403 quotaExceeded` circuit breaker).
- Isolated local YouTube browser fallback into `.chrome-profile-yt/` with pure non-CDP native Chrome Google sign-in, tab recycling, and whiffed-click retry.
- Replaced blind post-click sleeps with **event-driven GraphQL/REST mutation waiters** (`createOneShotWaiter`), 4-state auth verification with homepage double-check, unavailable-profile notifications, and instant rate-limit circuit breakers.
- Added **target-level breakpoint resume** (`pnpm resume:meta`, `daily-progress.json` + daily log parser, 1-based `[startIndex]` CLI args), interactive TTY daily log teeing (`manual-YYYY-MM-DD.log`), SHA-256 `.env` → GitHub Secrets sync, and **0-token run health analysis** with a 1-per-day bounded auto-heal rerun (`pnpm prepare:rerun`).

### `v1.0` — Initial Facebook & YouTube Browser Automation (`Status: Completed`)
- **Spec**: [`docs/v1.0-spec.md`](docs/v1.0-spec.md)
- Delivered initial JavaScript + Playwright browser automation for Facebook pages/profiles and YouTube channels with 3-consecutive-zero-like early stopping and daily GitHub Actions cron execution (`0 4 * * *` UTC).

## In Progress

- None currently active.

## Planned

- No upcoming milestones currently scheduled. New milestones must introduce a `docs/vX.Y-spec.md` specification (`Status: Planned` → `In Progress` → `Completed`) per [`AGENTS.md`](AGENTS.md#2-documentation-rules-single-source-of-truth).
