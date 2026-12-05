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
| `packages/shared`      | Tool names and JSON schemas (`TOOL_SCHEMAS`) and message types shared by the extension and the server.                                                                                                                                                      |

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

## Adding a tool

1. Add the name and schema in `packages/shared/src/tools.ts`.
2. Implement it under `app/chrome-extension/entrypoints/background/tools/browser/` and register it
   in `tools/index.ts`.
3. Rebuild `packages/shared`, the extension and the server.
