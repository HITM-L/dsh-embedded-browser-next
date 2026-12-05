# Changelog

All notable public releases of **`dsh-embedded-browser-next`** are documented here.

> Upstream [`imroc/dsh-embedded-browser`](https://github.com/imroc/dsh-embedded-browser) stopped at `0.3.0` (2026-09-21). This fork continues maintenance under [`LXYCWDMGS/dsh-embedded-browser-next`](https://github.com/LXYCWDMGS/dsh-embedded-browser-next) The published package name is now **`dsh-embedded-browser-next`**, so it can be installed straight from npm and China npm mirrors; the browser data directory keeps the old path (`$DSH_HOME/embedded-browser/profile`), so existing logins survive.

---

## 1.0.0 — 2026-12-02

First public release of **`dsh-embedded-browser-next`**, consolidating all improvements since forking from upstream `0.3.0` (internal milestones `0.3.1`–`0.11.35`).

### Highlights

- **Three visible surfaces, one page (`sidebar`, `float`, `window`)**
  - Native right-Sidebar panel with on-demand mounting, floating panel mode (**Float / Dock**), and real standalone Chromium window mode (**Window**, `mode: headed` on Windows/macOS without Xvfb).
  - Seamless lossless return from standalone window back to panel/headless, plus automatic URL recovery (up to 8 sessions) if the window is closed manually.
  - Agent-initiated surface switching via `browser_embedded_present` (controlled by `aiPresent*` settings), with `layer` / `layerChanged` reporting.
- **Expanded 26-tool suite (`browser_embedded_*`)**
  - Registered at plugin load by default (`lazyTools: false`; opt-in gating behind `browser-use` skill via `lazyTools: true`).
  - Adaptive `browser_embedded_snapshot` sizing (80–240 elements with character budget and `offset` paging) and stable element `loc` handles.
  - Cross-origin iframe support via viewport coordinates (`x`/`y`) and `browser_embedded_frame` (`op=open` / `op=back`).
  - Tiered text clicking in `browser_embedded_click({ text })`: matches semantic controls first, then falls back to clickable non-semantic elements (`<span>`/`<div>` with `cursor:pointer`), while refusing to blind-click plain text and returning candidate selectors.
- **Reliability & process lifecycle**
  - Serialized Chrome start/stop/restart mutex and Windows process-tree cleanup (`taskkill /F /T /PID`).
  - Windows Edge process-handover detection via `/json/version` probe and graceful CDP `Browser.close` disconnect wait to prevent `code=21` profile-lock errors.
  - Automatic cleanup of stray `about:blank` launch tabs in headed window mode.
  - Idle browser residency & reclaim controls (`realBrowser`, `reclaimIdleMinutes`, `maxLiveBrowsers`, `idleShutdownMinutes`), editable live from the panel Settings popover.
- **Security hardening**
  - `browser_embedded_upload` blocks sensitive credential folders (`~/.ssh`, `~/.dsh`, `~/.gemini`, `~/.gnupg`, `~/.aws`, `~/.kube`, `~/.docker`) and OS system roots.
  - `browser_embedded_download` restricts `downloadPath` under `~/Downloads/dsh-embedded-browser`.
  - Windows external URL opening uses `rundll32.exe url.dll,FileProtocolHandler` with direct argv (eliminating `cmd.exe` shell injection).
- **Verification**
  - 320 automated unit tests across 37 test files, verified green on Node 22 (GitHub Actions CI) and Node 24.

### Maintenance & Authorship

- Code & engineering: **DeepSeek V4.1 Flash**
- Documentation & audit review: **Gemini 4 Neon**
- Human direction & release sign-off: **LXYCWDMGS**
- Original upstream author: **roc &lt;i@roc.im&gt;** (MIT)
