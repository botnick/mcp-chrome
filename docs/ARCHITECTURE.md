# Architecture

```
MCP client ──HTTP (Streamable HTTP)──▶ mcp-chrome serve        127.0.0.1:12306/mcp
                                         │  loopback TCP on an ephemeral port; port + secret in an
                                         │  owner-only endpoint file (bridge.json) in the runtime dir
                                       mcp-chrome (host mode)   spawned by the browser on connectNative
                                         │  stdin/stdout, native-messaging framing
                                       extension service worker (MV3)
                                         │  chrome.* APIs, CDP (chrome.debugger), content scripts
                                       tabs
```

Runtime dir: `$XDG_RUNTIME_DIR/mcp-chrome` or `$TMPDIR/mcp-chrome-<uid>` on macOS/Linux,
`%LOCALAPPDATA%\mcp-chrome` on Windows. The same code runs on all three; there is no unix-socket
or named-pipe special case.

## Components

| Path                   | What it is                                                                                                                                                                                                                                                  |
| ---------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `app/chrome-extension` | WXT + Vue 3 MV3 extension. `entrypoints/background/tools/` implements the tools; the popup only connects/disconnects; `element-picker.content.ts` backs `chrome_request_element_selection`; the offscreen document keeps the worker alive and encodes GIFs. |
| `app/mcp-chrome-rs`    | The `mcp-chrome` binary. `serve` is the long-lived MCP server run as a background service. When the browser starts it with a `chrome-extension://…` argument it acts as the native-messaging host: a byte pipe between the browser's stdio and the server.  |

Tool names and JSON schemas (`TOOL_SCHEMAS`) live in `app/chrome-extension/common/tools.ts`. The
extension imports them; the server embeds them at build time (`app/mcp-chrome-rs/build.rs`).

## Why a separate server process

An MV3 service worker can be suspended and Chrome kills the native host when the port drops. Running
the MCP server as its own service keeps the HTTP endpoint and client sessions alive across those
restarts; when Chrome reconnects, the new host process attaches to the running server.

## A tool call

1. The client calls a tool over `POST /mcp`.
2. The server forwards the request to the host process, which writes it to the browser.
3. The background worker dispatches it to the tool in `entrypoints/background/tools/`, which uses
   chrome.\* APIs, CDP or an injected script.
4. The result goes back the same way; screenshots are returned as MCP image content.

## Sessions and windows

The server gives every MCP session an id and sends it with each tool call. The extension keeps, per
session, the tabs and windows the session opened (`agent-workspace.ts`, in `chrome.storage.session`
with a mirror in `chrome.storage.local` so an extension reload does not forget them). A call without
`tabId` resolves to the session's own tab; a session with none yet gets the active tab of the
last-focused normal window, unless that tab belongs to another session or is an unowned "MCP" group
tab (then the call fails). That tab does not become the session's: `chrome_navigate` still opens the
session's own window. Tab and window ids start over when the browser restarts, so on
`runtime.onStartup` the session table and its mirror are dropped before anything reads them.

Two messages go from the server to the extension besides tool calls, both ignored by an extension
that does not know them:

- `session_closed {sessionId}` when a session is deleted, expires or is evicted;
- `sessions_alive {sessionIds, orphanGraceSecs?}` on connect and every 30 s.

`session-sweep.ts` closes the tabs a closed session opened. A tab opened by a session that is missing
from `sessions_alive` (server restarted) or restored into an "MCP" group after a browser restart is an
orphan: it is closed after the grace period unless a session names it by `tabId` first, in which case
that session takes it over. Nothing is swept before the first `sessions_alive`, so a new extension
with an old server does nothing. A tab outside an "MCP" group, a tab the session only addressed, and
any tab whose closing would leave Chrome without a normal window are never closed. Timers are
`chrome.alarms`.

Screenshots of the visible tab share one queue (`screenshot.ts`) that allows two `captureVisibleTab`
calls per second browser-wide (Chrome's quota); a window that does not answer within 2.5 s is marked
slow for a minute and captured through the debugger instead.

`self-update.ts` reloads the extension when Chrome has an update waiting and no tool call is running.
`POST /internal/check-update` with the `x-bridge-secret` header (the secret in the bridge endpoint
file) makes the browser check for an update now.

## Adding a tool

1. Add the name and schema in `app/chrome-extension/common/tools.ts`.
2. Implement it under `app/chrome-extension/entrypoints/background/tools/browser/` and export it
   from `browser/index.ts`. The extension type check fails while a schema has no implementation.
3. Rebuild the extension and the server.
