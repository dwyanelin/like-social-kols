# like-social-kols

Human-like, account-safe daily social engagement automation for **Facebook, Instagram, Threads, and YouTube** (`v2.0.0`) — supporting your chosen KOLs consistently at near-zero daily time cost and zero focus interruption.

## Highlights (`v2.0.0`)

- **Four-Platform Coverage** — Automatically likes recent unliked posts, Reels, threads, videos, and Shorts across Facebook, Instagram, Threads, and YouTube.
- **Split-Plane Hybrid Execution** — Runs Meta platforms locally on macOS `launchd` (residential IP + single shared Google Chrome window + DarkWake display guard) while running YouTube headlessly on GitHub Actions via the official **YouTube Data API v3** (`videos.rate` with non-expiring OAuth2 refresh token, plus an isolated local browser fallback).
- **Event-Driven Verification & Account Safety** — Verifies GraphQL/REST like mutations in real time, paces clicks with randomized delays (`2–4s` + jitter), stops early after 3 consecutive zero-like scans, enforces per-account (`120`) and per-session (`500`) Meta safety caps, and aborts immediately on rate limits or security checkpoints.
- **Target-Level Resume & Bounded Self-Healing** — Tracks daily per-platform target progress (`pnpm resume:meta`), classifies post-run health with 0 LLM tokens (`pnpm check:health`), notifies on unavailable target profiles, and enforces a strict 1-per-day recovery circuit breaker (`pnpm prepare:rerun`).
- **Single-File `.env` Configuration** — Local edits to `YT_TARGET_URLS` in `.env` automatically sync one-way to GitHub Actions Secrets via SHA-256 hash comparison (`gh secret set`).

## Architecture Summary & Documentation Index

`like-social-kols` separates cloud-friendly official API execution from anti-bot-sensitive browser sessions, keeping state classification, API inspection, log analysis, and resume math in deterministic pure TypeScript modules tested under Vitest.

- [`AGENTS.md`](AGENTS.md) — Engineering guidelines, module dependency boundaries, conditional doc-sync rules, quality gates, and security hard rules.
- [`ROADMAP.md`](ROADMAP.md) — High-level version milestone index and release status.
- [`docs/v2.0-spec.md`](docs/v2.0-spec.md) — Active `v2.0` system specification, platform rules, CLI/env contracts, and acceptance criteria.
- [`docs/v1.0-spec.md`](docs/v1.0-spec.md) — Historical `v1.0` baseline specification (superseded by `v2.0`).
- [`.agents/skills/self-heal-like-run/SKILL.md`](.agents/skills/self-heal-like-run/SKILL.md) — Autonomous post-run diagnosis and bounded single-rerun SOP.

## Local Development Setup

### Prerequisites

- **Node.js** `26+`
- **pnpm** `12+` (`pnpm@12.18.0` pinned via `packageManager`)
- **Google Chrome** installed locally (used via `channel: 'chrome'` with isolated persistent profiles because Chrome 136+ blocks automation on default user profiles)
- **macOS** (optional, required only for `pnpm setup:launchd` scheduling and `osascript` notifications) & **GitHub CLI (`gh`)** (optional, authenticated via `gh auth login` for automatic `.env` → GitHub Secrets sync)

### Installation

```bash
git clone https://github.com/dwyanelin/like-social-kols.git
cd like-social-kols
pnpm install
```

### Environment Configuration (`.env`)

Copy `.env.example` to `.env` (gitignored) and populate neutral comma-separated target URLs and optional YouTube OAuth2 credentials:

```bash
cp .env.example .env
```

| Variable | Default / Behavior |
|---|---|
| `FB_TARGET_URLS` | Comma-separated Facebook page/profile URLs (`30` scrolls max, `120` likes/target, `500` likes/run) |
| `IG_TARGET_URLS` | Comma-separated Instagram profile URLs (`30` scrolls max, `120` likes/target, `500` likes/run) |
| `THREADS_TARGET_URLS` | Comma-separated Threads profile URLs (`30` scrolls max, `120` likes/target, `500` likes/run) |
| `YT_TARGET_URLS` | Comma-separated YouTube `@handle` or `/channel/UC...` URLs (`100` videos/channel max, Shorts fallback) |
| `YT_OAUTH_CLIENT_ID` | Google Cloud Desktop OAuth2 Client ID (enables Official YouTube API mode when all 3 OAuth vars are set) |
| `YT_OAUTH_CLIENT_SECRET` | Google Cloud Desktop OAuth2 Client Secret |
| `YT_OAUTH_REFRESH_TOKEN` | OAuth2 Refresh Token generated via `pnpm auth:yt` |
| `HEADLESS` | `false` (headed mode recommended for Meta account safety; `true` runs headless) |
| `DELAY_MIN_MS` / `DELAY_MAX_MS` | `2000` / `4000` — randomized human delay range (ms) between confirmed likes |
| `BROWSER_CHANNEL` | `chrome` — uses system Google Chrome by default |

Additional optional overrides (`SKIP_META`, `SKIP_YOUTUBE`, `SKIP_FACEBOOK`, `SKIP_INSTAGRAM`, `SKIP_THREADS`, `FB_MAX_LIKES_PER_RUN`, `IG_MAX_LIKES_PER_RUN`, `THREADS_MAX_LIKES_PER_RUN`, `CHROME_EXECUTABLE_PATH`, `DISABLE_MANUAL_LOG`, `FORCE_MANUAL_LOG`) are documented in [`docs/v2.0-spec.md`](docs/v2.0-spec.md#2-configuration-and-environment-contract).

### Account Sign-In & YouTube OAuth2

1. **Browser Profile Sign-In** (creates gitignored `.chrome-profile/` for Meta and `.chrome-profile-yt/` for YouTube fallback):
   ```bash
   pnpm login-social     # Verify/sign in across all platforms (or pass: meta, yt, fb, ig, threads)
   pnpm login:meta       # Verify/sign in to Facebook, Instagram, and Threads (.chrome-profile/)
   pnpm login:yt         # Verify/sign in to YouTube via pure native Chrome (.chrome-profile-yt/)
   ```
2. **YouTube Official API Setup (Recommended)**:
   - Create a Desktop OAuth2 Client in [Google Cloud Console](https://console.cloud.google.com/apis/credentials) with **YouTube Data API v3** enabled (External testing mode with your Google account added as a test user).
   - Set `YT_OAUTH_CLIENT_ID` and `YT_OAUTH_CLIENT_SECRET` in `.env`, run `pnpm auth:yt`, and save the printed `YT_OAUTH_REFRESH_TOKEN` to `.env` and GitHub Actions Secrets.

### Git Hooks

No local Git pre-commit hooks (such as Husky or lint-staged) are configured in this repository. Always run `pnpm test:coverage && pnpm typecheck` locally before committing or opening a pull request.

## Commands Reference

### Execution & Operations

```bash
pnpm start                    # Run all configured platforms (FB -> IG -> Threads -> YT)
pnpm start:meta               # Run Meta platforms only (FB -> IG -> Threads; used by macOS launchd)
pnpm resume:meta              # Resume Meta platforms from today's furthest target breakpoint
pnpm resume:meta -- --dry-run # Preview today's Meta resume plan without launching Chrome
pnpm like:fb [startIndex]     # Run Facebook only (optional 1-based target start index)
pnpm like:ig [startIndex]     # Run Instagram only (optional 1-based target start index)
pnpm like:threads [startIndex]# Run Threads only (optional 1-based target start index)
pnpm like:yt:api [startIndex] # Run YouTube Official Data API v3 runner only
pnpm like:yt [startIndex]     # Run YouTube browser fallback runner only
pnpm setup:launchd            # Install & bootstrap macOS LaunchAgent daily Meta schedule
pnpm sync-secrets             # Force-sync local .env YT_TARGET_URLS to GitHub Actions Secrets
pnpm check:health             # Analyze a run log and emit health classification JSON
pnpm prepare:rerun            # Arm a bounded 1-per-day smart recovery rerun via launchd
```

Interactive terminal runs automatically tee output to `logs/manual-YYYY-MM-DD.log` (`logs/manual-latest.log`, 14-day retention).

### Testing & Static Analysis

```bash
pnpm test                     # Run Vitest unit test suite once
pnpm test:coverage            # Run Vitest with v8 coverage thresholds (90/85/90/90)
pnpm typecheck                # Run strict TypeScript type-checking (tsc --noEmit)
```

## Privacy & Deployment Summary

- **Local Meta Deployment (`macOS launchd`)**: `pnpm setup:launchd` installs `~/Library/LaunchAgents/com.dwyanelin.like-social-kols.plist`, polling every 60s and executing `pnpm start:meta` under `caffeinate -i` at most once per calendar day (with a 20-hour minimum inter-run cooldown) only when the Mac is awake with `Graphics` display capability and online.
- **Cloud YouTube Deployment (`GitHub Actions`)**: [`.github/workflows/auto-like.yml`](.github/workflows/auto-like.yml) runs daily at `04:00 UTC` (`12:00 Asia/Taipei`) and on manual `workflow_dispatch` with `SKIP_META=true`. Configure `YT_TARGET_URLS`, `YT_OAUTH_CLIENT_ID`, `YT_OAUTH_CLIENT_SECRET`, and `YT_OAUTH_REFRESH_TOKEN` under **Settings → Secrets and variables → Actions**.
- **Privacy & Safety**: Intended strictly for personal account-safe use. `.env`, `.chrome-profile/`, `.chrome-profile-yt/`, `logs/`, and `coverage/` are gitignored so session cookies, OAuth secrets, and personal KOL lists are never committed to Git.
