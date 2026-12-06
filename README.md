# Chrome MCP Server

An MCP server that lets an AI client drive your real Chrome: your tabs, logins and extensions,
no separate browser. Everything runs locally.

This is a lean fork of [hangwin/mcp-chrome](https://github.com/hangwin/mcp-chrome): the server is a
single Rust binary, the extension keeps only the browser tools, and the agent works in its own
background tabs so you can keep using the browser while it does.

## Why this fork

|                           | upstream                      | this fork                                    |
| ------------------------- | ----------------------------- | -------------------------------------------- |
| Server + native host      | Node, ~200 MB RSS (two procs) | one Rust binary, **~3.7 MB RSS** (two procs) |
| Extension on disk         | 46 MB                         | **0.8 MB**                                   |
| Scripts injected per page | content scripts on every page | none until a tool needs one                  |

What changes for the agent:

- **Own workspace.** Without a `tabId`, tools work in a background tab inside a cyan **MCP** tab
  group. The window is never focused and your active tab is never touched. Drag a tab into the
  group to hand it over.
- **Screenshots are images.** Returned as MCP image content (WebP), never saved through a
  download dialog. Viewport shots are sized so the model sees them 1:1, and pixel coordinates are
  mapped back to the page, so clicks land on large and retina screens.
- **No silent wrong tab.** A closed or unknown `tabId` is an error. Background tabs are captured
  via CDP instead of returning the focused tab's pixels.
- **Trusted input.** Keys and text go through CDP, so they work on React/SPA pages.
- **Bounded waits.** Per-tool deadlines, bounded script injection, a short settle wait after each
  action (navigation plus a quiet DOM), and a 1 MB guard on browser messages.
- **Fewer tokens.** `chrome_read_page` returns compact plain text and supports `find=`;
  console and network capture take level/time/count filters.
- **Locked down.** The server binds 127.0.0.1, rejects foreign `Host` headers and any `Origin`
  other than this extension, and the native host must present a per-user secret.

Several fixes were ported from other forks; see [Credits](#credits).

<p align="center"><img src="docs/images/popup.png" width="320" alt="Extension popup: connected, latency and ping heartbeat, copy MCP config"></p>

## How it works

```
MCP client ──HTTP──▶ mcp-chrome serve (127.0.0.1:12306/mcp, background service)
                            │ loopback TCP, per-user secret
                     mcp-chrome (native-messaging host, spawned by the browser)
                            │ stdio
                     extension (MV3) ──▶ tabs, DOM, CDP
```

See [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md).

## Several agents, one browser

Every MCP session (one per connected client) works in windows of its own, so any number of agents can
share one Chrome without driving each other's tabs:

- The first `chrome_navigate` of a session opens an unfocused normal window with the page in a tab
  group titled "MCP". A tool call without `tabId` acts on that session's current tab. Until the session
  has one it acts on the tab you are looking at, as before ("summarize this page" still works), but
  never on another session's tab, and `chrome_navigate` opens the session's own window instead of
  navigating yours.
- `chrome_navigate` takes `newWindow` (another window of the same session), `newTab` (an extra tab in
  the session's own window, other tabs untouched) and `width`/`height`.
- A session never loads a URL in a tab it did not open, and never touches another session's tab, unless
  it names that tab by `tabId`. `refresh` and `back`/`forward` without `tabId` follow the rule above
  (before the session's first tab: the tab you are looking at); once the session's own tabs are all
  closed they fail instead of falling back to yours.
  `chrome_close_tabs` with `url` closes only the session's own tabs.
- When a session ends (DELETE, idle expiry, eviction) the server tells the extension and the tabs it
  opened are closed. After a server restart, tabs of sessions that no longer exist are closed after
  a grace period (30 minutes by default); a client that comes back can name its old tab by `tabId`
  and keep working in it. The user's own tabs, and the last normal window, are never closed.
- Screenshots from several sessions go through one queue, because Chrome allows two
  `captureVisibleTab` calls per second in the whole browser. The answer carries a `timing` field.
- The extension can update itself without restarting Chrome (`POST /internal/check-update`).

Server options: `--session-idle-secs N` (`MCP_CHROME_SESSION_IDLE_SECS`, default 21600),
`MCP_CHROME_ORPHAN_GRACE_SECS` (default 1800).

## Supported platforms

| OS                  | Architectures                    | Browsers                                      | Background service      |
| ------------------- | -------------------------------- | --------------------------------------------- | ----------------------- |
| macOS               | arm64, x86_64 (universal binary) | Chrome (+Beta, Canary), Edge, Brave, Chromium | LaunchAgent             |
| Linux               | x86_64, arm64 (static musl)      | Chrome (+Beta, Dev), Edge, Brave, Chromium    | `systemd --user` unit   |
| Windows 10 1809+/11 | x86_64, arm64                    | Chrome (all channels), Edge, Brave, Chromium  | per-user Scheduled Task |

The installers register the native host for every supported browser they find. The extension has
to be loaded in each browser separately.

## Install

Building from source needs Node.js >= 22.18, pnpm and Rust (cargo). All installers are
idempotent: re-run them after `git pull`. They never need admin/root.

### macOS

```bash
git clone https://github.com/botnick/mcp-chrome.git ~/mcp-chrome
cd ~/mcp-chrome
scripts/install.sh
```

Installs a LaunchAgent `com.mcp-chrome.server` (log: `~/Library/Logs/mcp-chrome/serve.log`).
Keep the repo out of `~/Desktop`, `~/Documents` and `~/Downloads`: privacy protection can stop
the browser and launchd from reading it.

### Linux

```bash
git clone https://github.com/botnick/mcp-chrome.git ~/mcp-chrome
cd ~/mcp-chrome
scripts/install.sh
```

Installs `~/.config/systemd/user/mcp-chrome.service` (logs: `journalctl --user -u mcp-chrome`).
To keep it running while logged out: `loginctl enable-linger $USER`.

### Windows

Needs the Rust MSVC toolchain (rustup + Visual Studio Build Tools with the C++ workload).

```powershell
git clone https://github.com/botnick/mcp-chrome.git $HOME\mcp-chrome
cd $HOME\mcp-chrome
powershell -ExecutionPolicy Bypass -File scripts\install.ps1
```

Writes the host manifest to `%LOCALAPPDATA%\mcp-chrome\`, registers it under
`HKCU\Software\<browser>\NativeMessagingHosts`, and adds a Scheduled Task `mcp-chrome server` that
starts the server at logon (log: `%LOCALAPPDATA%\mcp-chrome\serve.log`).

### Then, on every OS

1. Open `chrome://extensions` (`edge://extensions`, `brave://extensions`), enable
   **Developer mode**, click **Load unpacked** and pick `app/chrome-extension/.output/chrome-mv3`.
2. Restart the browser if it was running, then click **Connect** in the extension popup.
3. Add the server to your MCP client:

   ```json
   { "mcpServers": { "chrome-mcp": { "type": "http", "url": "http://127.0.0.1:12306/mcp" } } }
   ```

   Claude Code: `claude mcp add --scope user --transport http chrome-mcp http://127.0.0.1:12306/mcp`

The extension id is derived from the folder you load it from, and the installer allows exactly
that id. If you load it from somewhere else, re-run with `--extension-id <id>` (Windows:
`-ExtensionId <id>`). Uninstall with `scripts/install.sh --uninstall` or
`scripts\install.ps1 -Uninstall`. Both installers accept `--dry-run` / `-DryRun`.

## Tools

27 tools: tabs and navigation, screenshots, accessibility-tree page reading, clicks/typing/mouse,
form filling and file upload, JavaScript, console, network capture and requests, dialogs and
downloads, history and bookmarks, performance traces and GIF recording.
Full list: [docs/TOOLS.md](docs/TOOLS.md).

## Development

```bash
cd app/chrome-extension
pnpm install
pnpm run build                      # extension -> app/chrome-extension/.output/chrome-mv3
pnpm run compile && pnpm run lint   # typecheck + lint
cd ../mcp-chrome-rs
cargo build --release && cargo test # Rust binary + tests
```

CI (`.github/workflows/ci.yml`) runs these checks, plus `cargo fmt`, `clippy -D warnings`,
`cargo test` and a release build on Linux x86_64/arm64, macOS and Windows. It also runs the
installers end to end on macOS and Windows. Pushing a `v*` tag publishes a GitHub Release with
the extension zip and binaries for macOS (universal), Linux x86_64/arm64 and Windows
x86_64/arm64, plus `SHA256SUMS`.

More: [docs/CONTRIBUTING.md](docs/CONTRIBUTING.md), [docs/TROUBLESHOOTING.md](docs/TROUBLESHOOTING.md).

## Credits

Built on [hangwin/mcp-chrome](https://github.com/hangwin/mcp-chrome). Fixes and ideas ported from
forks and related projects:
[afgventura](https://github.com/afgventura/mcp-chrome) (explicit tab ids, background-tab capture,
restricted URLs), [genguzzz](https://github.com/genguzzz/mcp-chrome) (per-script injection checks,
IP/localhost navigation, CDP with DevTools open, 1 MB message guard),
[CJ-tpub](https://github.com/CJ-tpub/mcp-chrome) (bounded injection, per-call deadlines, trusted keys),
[bilal-arikan](https://github.com/bilal-arikan/mcp-chrome-2) (image results, 404 for stale sessions,
console and capture filters, tab pinning idea),
[phoenixlucky](https://github.com/phoenixlucky/mcp-chrome-2026) (WebP screenshots),
[jcleng](https://github.com/jcleng/mcp-chrome) (compact `read_page`), and from
[Playwright MCP](https://github.com/microsoft/playwright-mcp),
[chrome-devtools-mcp](https://github.com/ChromeDevTools/chrome-devtools-mcp) and
[BrowserMCP](https://github.com/BrowserMCP/mcp) (tab groups, settle-after-action, origin checks).

## License

MIT, see [LICENSE](LICENSE).
