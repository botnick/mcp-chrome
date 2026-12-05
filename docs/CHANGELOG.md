# Changelog

All notable changes to this fork are documented here. The format is based on
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/). Earlier history belongs to the upstream
project, [hangwin/mcp-chrome](https://github.com/hangwin/mcp-chrome).

## [Unreleased]

### Changed

- One agent tab per MCP session. The server sends the session id with every tool call and the
  extension keeps a tab for each session, so several clients can work at once without driving
  each other's tab. A call without `tabId` acts on the caller's own tab only; a session with no
  tab yet gets an error that says to call `chrome_navigate` first (which opens one). An explicit
  `tabId` still works for any tab. `chrome_close_tabs` with no arguments closes only the caller's
  own tab, and `chrome_network_capture` `stop` ends only the caller's capture. Tabs of a session
  that has gone away are left open and are not handed to new sessions.

## [0.2.0] - 2026-12-06

### Added

- One Rust binary, `mcp-chrome`: the MCP server (`serve`, run as a background service), the
  native-messaging host and a `stdio` bridge. It replaces the Node server and uses about 2 MB of
  memory when idle.
- The agent works in its own background tabs, in a tab group titled "MCP", and never takes focus
  from the user's tabs. An explicit `tabId` that is closed or unknown is an error.
- Screenshots are returned as MCP image content, sized for vision models, with no save dialog.
- Click, fill, keyboard and mouse tools wait for the page to settle; `chrome_read_page` returns
  compact plain text and can search with `find`.
- Installers for macOS, Linux and Windows (`scripts/install.sh`, `scripts/install.ps1`) that
  register the host for every Chromium browser found.
- CI on Linux x86_64/arm64, macOS and Windows, and a tag-driven release workflow.

### Fixed

- Fixes ported from community forks: background-tab capture over CDP, fast failure on restricted
  URLs, per-script injection checks, bounded messaging with per-call deadlines, trusted CDP
  keyboard input, console level/since filters and a request cap for network capture.
- Stale MCP sessions get a 404; the server checks Host and Origin and guards message sizes.

### Removed

- The Node server and bridge, the agent, record and replay, the semantic engine, the web editor
  and quick panel, and the unused WebAssembly build.
- Tools that were never exposed over MCP (`chrome_inject_script`,
  `chrome_send_command_to_inject_script`, `search_tabs_content`,
  `chrome_get_interactive_elements`), and Node-based deep trace analysis:
  `performance_analyze_insight` returns its lightweight summary.
- The pnpm workspace and shared package (tool schemas now live in the extension), git hooks and
  root-level lint and format configs.
