# Changelog

All notable changes to **Antigravity Live Token & Thought-Step HUD** (`antigravity-live-token-hud`) are documented in this file.

## [2.3.6] - 2026-12-13

### Added
- **Zero-Dependency Shared HUD Core (`src/shared/hudCore.ts` → `dist/hud-core.js`):** Extracted pure quota exhaustion (`<= 0.5% → 0%`), weekly bottleneck, AI credits, reset countdown, model spec inference, and sublinear context threshold rules into a standalone zero-dependency module (`npm run build:core`) shared with companion CLI/mobile gateways.
- **Marketplace & Documentation Polish:** Added high-resolution HUD showcase screenshots (`media/screenshot-overview.png`, `media/screenshot-*.png`), Open VSX / Marketplace discovery metadata (`keywords`, `galleryBanner`), excluded internal deployment scripts from VSIX packaging, and refreshed `README.md` and `ARCHITECTURE.md` to `v2.3.6`.
- **Regression Test (`Test 60`):** Verified zero-dependency `hudCore` parity with IDE quota & context threshold calculations (`60/60` tests passing).

---

## [2.3.5] - 2026-12-13

### Fixed
- **Fixed-Port `agy --hub` Restart CSRF 401/403 Recovery (`LocalAntigravityServer` — P0-2):**
  - Classified HTTP `401`/`403` as a dedicated `auth_error` (instead of sticky `http_error`), invalidating `cachedServer` and `preferredEndpoint` and retrying the RPC exactly once after re-reading `daemon/{hub_*,ls_*}.json`.
  - Added proactive daemon metadata freshness checks (`pid` liveness via `process.kill(pid, 0)` and `daemonFilePath` `(mtimeMs, size)` stat comparison) in `discoverServer()` so rotated `hub_8790.json` tokens on account switches are picked up immediately even before hitting a 401.
  - Extended `parseGetAvailableModelsResponse()` to handle the nested `response.models` shape returned by `agy --hub`.
- **2-Account Slot Switch Quota Tracking (`LocalQuotaClient` — P0-1):**
  - On Linux hub hosts (`preferHubRpc`, default `true` on Linux), queries the active hub's local `GetUserStatus` RPC first to reflect the currently active hub account's 5h quota and `userTier.availableCredits` AI credits immediately.
  - Added `areQuotaSnapshotsSameAccount()` and `mergeHubRpcAndCliQuota()` to safely enrich 7d weekly limits from `agy /usage` only when 5h reset timestamps and usage state match the active hub account; when a slot 1↔2 switch causes CLI token drift, discards the stale CLI quota and keeps the live hub RPC quota.

### Added
- **Remote Deployment Script:** Added a 1-command sync, VSIX build, remote `~/.antigravity-ide-server` install, and SHA256 verification helper script.
- **Regression Tests (`Tests 56–59`):** Added 4 unit/E2E tests verifying HTTP 401 cache invalidation + bounded single retry, proactive `hub_8790.json` mtime/size rotation detection, `userTier.availableCredits` parsing, account-mismatch CLI rejection, and `preferHubRpc: true` E2E polling.

---

## [2.3.4] - 2026-12-12

### Added
- **Remote-SSH & Linux ARM64 Support (`package.json`, `LocalAntigravityServer`, `LocalQuotaClient`, `IncrementalLogTailer`):**
  - Declared `"extensionKind": ["workspace", "ui"]` so the HUD automatically runs inside the Remote Extension Host when connected via Remote-SSH (tracking Linux `~/.gemini/antigravity*` chats, subagent trees, and remote `agy` quota) while continuing to run locally on Windows IDE windows.
  - Added `"scope": "machine-overridable"` to `antigravityHud.antigravityDataDir` and `antigravityHud.agyCliPath`, plus automatic cross-OS path mismatch guards in `extension.ts` so Windows paths synced from User Settings never break Linux remote sessions.
  - Added `~/` home-directory expansion in `resolveAntigravityDataDir` and `resolveAgyBinary`, plus Linux fallback discovery for `~/.local/bin/agy`, `~/.gemini/antigravity/bin/agy`, `/usr/local/bin/agy`, `/opt/homebrew/bin/agy`, and `/usr/bin/agy`.
  - Added `vscode-remote://` URI decoding (`decodeFileUriToPath`) across `LocalAntigravityServer`, `ProjectStatsScanner`, and `StepParserAndTokenizer`, plus Linux system noise path filters (`/.antigravity-server/`, `/.vscode-server/`, `/etc/`, `/proc/`, `/sys/`, `/var/log/`, `/dev/`, `/run/`).
  - Extended Unix backend process discovery to support `agy --hub` (`--hub-port`) and Linux `ss -tlnp` listening-port fallback when `lsof` is absent.
- **Remote Host UI Badge & Remote Export Compatibility (`StatusBarHud`, `ThoughtTokenStreamProvider`, `extension.ts`):**
  - Displays a compact remote environment badge (`[host]` in the status bar, `🌐 SSH: host` in the sidebar header and tooltip with `platform/arch`) exclusively in remote windows while leaving local windows unchanged.
  - Switched `antigravityHud.exportTelemetry` to `vscode.workspace.fs.writeFile` with workspace-aware `defaultUri` so JSON/CSV export works reliably across Remote-SSH and local windows.
- **Regression Tests (`Tests 50–55`):** Added 6 unit/E2E tests covering `extensionKind`/setting scopes, `~/` & OS-mismatch guards, `vscode-remote://` URIs, Linux `~/.local/bin/agy` discovery, `agy --hub` + `ss -tlnp` parsing, remote badge rendering, and lazy watcher attachment on fresh hosts.

### Fixed
- **Linux `fs.watch` Stability (`IncrementalLogTailer`):**
  - Attached `.on('error', ...)` guards to all directory and per-session `FSWatcher` instances to prevent unhandled inotify errors from crashing the Extension Host.
  - Switched Linux `brain/` watching to non-recursive top-level watching + per-session `logsDir` watchers (preserving native recursive watching on Windows/macOS) to avoid inotify `ENOSPC` / high CPU on large Linux histories, and added lazy watcher attachment when `brain/` is created after startup on fresh servers.
- **Cross-OS Path Parsing (`ProjectStatsScanner`, `MultiSessionTracker`):** Routed Windows-style paths through `path.win32` even when running on POSIX hosts so mixed/synced transcripts resolve project names cleanly on Linux.

---

## [2.3.3] - 2026-12-11

### Fixed
- **Active Root Stability (`MultiSessionTracker`):** Prevented 90-second periodic project scans (`updateConversationMetadata`), late catch-up batches, and non-activity ticks from overwriting an active `live` Root conversation with background sessions or flickering `rootSelectionSource` from `live` to `recent`/`saved` (including live-promoted restored conversations). Subagent promotion when metadata reveals a parent and strict `lockToCurrentProject` filtering remain intact.
- **CLI Statusline `null` / Non-Object JSON Safety (`CliStatuslineFormatter`):** Guarded both `formatCliStatuslineFromStdinJson` and the generated standalone `statusline-hud.mjs` script against `null`, primitive, and array JSON stdin payloads so they exit cleanly (`0`) with `[AG HUD] Ctx: N/A | Quota: N/A` instead of throwing `TypeError`.
- **QuotaHub `v2.3.1` Exhaustion & Bottleneck Parity (`LocalQuotaClient`, `StatusBarHud`, `ThoughtTokenStreamProvider`, `CliStatuslineFormatter`):**
  - Unified integer percentage rounding (`<= 0.5% → 0%`, eliminating JavaScript `Math.round(0.5) === 1` drift) across `LocalQuotaClient`, local RPC fallback, status bar, Markdown tooltip, Webview donuts/secondary groups, and both TS/standalone `agy` CLI statusline formatters.
  - Aligned weekly bottleneck detection to `(7d <= 15% && 7d < 5h) || (7d <= 0.5% && 5h <= 0.5%)` across both `agy CLI` and `GetUserStatus` RPC fallback paths so an exhausted `5h = 0%` bucket is never masked by `7d = 15%`.

### Added
- **Exhausted & Active AI Credits UI Indicators:** Added clear `🔴 완전 소진` badges/labels for `<= 0.5%` buckets and `✨ 크레딧 사용 중` indicators when `credits.isActivelyConsuming === true` in both the status bar tooltip and the Webview quota card.
- **Marketplace & Publication Readiness:**
  - Updated `publisher` to `mintcookiesodas` and `repository.url` to `https://github.com/Mintcookiesodas/Antigravity-Token-HUD.git`.
  - Generated a 128×128 PNG Marketplace icon (`media/hud-icon.png`) faithful to `media/hud-icon.svg`.
  - Added `.gitignore`, `CHANGELOG.md`, `docs/HANDOFF.md`, and `docs/START_PROMPT.md`; refreshed `README.md` and `ARCHITECTURE.md` to `v2.3.3`.
  - Added 6 regression tests (`Tests 44–49`) covering Root stability (`live ↔ recent/saved`), `<= 0.5%` rounding boundaries, weekly bottleneck parity (CLI + RPC), exhausted/credits UI rendering, and CLI `null`/non-object JSON safety.

### Changed
- **PC Resource Minimization:** Raised default `antigravityHud.quotaPollIntervalSeconds` from `60` to `300` seconds (5 minutes) across `package.json`, `extension.ts`, and `LocalQuotaClient.ts`.

---

## [2.3.2] - 2026-12-03

### Fixed
- **Idle CPU & Disk Spike Elimination:**
  - Single-attempt RPC timeout handling with preserved `preferredEndpoint`, HTTP 404 caching, and connection-failure-only fallback in `LocalAntigravityServer`.
  - Deduplicated concurrent `fetchConversationMetadata(true)` calls with cooldown enforcement, parentless-session memory, and read-only `node:sqlite` summary lookup.
  - Ignored `atime`-only transcript updates in `IncrementalLogTailer` and added focus-aware scan backoff (`800ms` active → `10s` idle focused / `20s` unfocused).
  - Introduced `ProjectScanScheduler` so 90s periodic scans pause completely while the window is unfocused and debounce refocus refreshes with cooldown.
  - Added non-blocking chunked `ingestBatchAsync` tokenization yielding via `setImmediate`.
  - Prevented parent-child cycle demotion when a Root conversation receives replies from its own spawned subagent (`sender=<childUuid>`).
  - Added rapid window refocus debouncing and minimum refocus cooldown in `LocalQuotaClient`.

---

## [2.3.1] - 2026-12-02

### Fixed
- Improved window conversation restoration across `Reload Window`, anti-ping-pong protection during parallel sessions, pin lock (`📌 고정`), and brand-new post-startup session auto-following.
- Hardened `CHECKPOINT` auto-compaction token accounting and suppressed false `cache_drop` alerts on `>= 4m` cache TTL expiry or model switches.

---

## [2.2.0] - 2026-12-01

### Added
- **Turn Story Cards & Active Conversation Switcher:** Grouped raw steps into human-readable Turn Story Cards with 4-color composition bars (Read / Edit / Command / Thought) and added 1-click active conversation switching in the Context Health card.
- **Token Audit Hardening:** Prevented cross-product UUID double-counting in `ProjectStatsScanner` and excluded transient hidden CoT from `activeContextTokens` while preserving full billed `effectiveTokens`.

---

## [2.1.0] - 2026-12-01

### Added
- **UX & Project Attribution Upgrades:** Filtered `.gemini`/`.agents` noise paths from project stats, mapped `ReadProjects`, named subagents via `invoke_subagent`, formatted Korean activity summaries and Top 3 consumers, and streamlined the header with a compact `⋯` menu.

---

## [2.0.0] - 2026-12-01

### Added
- **3-Tab Sidebar UI:** Activity Summary, Multi-Session Agent Tree (`/boost` 1:4 Main:Subagent rollup), and Project Statistics with persistent `mtime:size` caching.
- **4-Layer Self-Adapting Context Sweet-Spot Engine (`ContextSaturationGuard`):** Model catalog `maxTokens` + effort tier + observed compaction ceiling learning + live Context Rot detection.
- **QuotaHub 1:1 Port (`LocalQuotaClient`):** `agy CLI` (`/usage`, `/credits`, `models`) integration, dynamic `ag-3p` (`Claude/GPT` → `Claude`) normalization, weekly bottleneck awareness, transient DNS/network error classification before auth markers, early auth-prompt process termination, and stale grace retention.
- **Upgraded `agy` CLI Statusline:** Model badge, 1M/200k dynamic thresholds, and reset countdown (`사용 전` for untouched 100%).

---

## [1.0.0] - 2026-11-03

### Added
- Initial release of **Antigravity Live Token & Thought-Step HUD**:
  - Byte-offset streaming `IncrementalLogTailer` with multi-byte UTF-8 safety.
  - 5-category `StepParserAndTokenizer` (`js-tiktoken` + `PLANNER_RESPONSE` server sync + `.pb` UTF-8 cross-check).
  - Basic `ContextSaturationGuard`, `LocalQuotaClient` (`GetUserStatus`), bottom `StatusBarHud`, offline strict-CSP Webview stream sidebar, and opt-in `agy` CLI statusline / safe `Stop` hook generator with `.bak` backups.
