# Changelog

All notable changes to this fork are documented here. The format is based on
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/). Earlier history belongs to the upstream
project, [hangwin/mcp-chrome](https://github.com/hangwin/mcp-chrome).

## [Unreleased]

## [0.3.3] - 2027-01-01

The fix is in the extension: update it. The server binary only changes its version number, so a 0.3.2
server keeps working with this extension.

### Fixed

- A session that comes and goes no longer leaves a saved tab group titled `MCP` behind. Chrome saves every tab
  group by itself and keeps a closed one (it syncs to the Google account), so every session window added one.
  The four places that close a session's tabs (`chrome_close_tabs` by `tabIds`, by `url`, with no argument, and
  the session sweeper) now take a tab out of its `MCP` group before closing it (`closeAgentTabs`), which leaves
  no group to save. Which tabs may be closed is unchanged, and groups with any other title are never touched.
  Not covered: a window the person closes, and Chrome quitting with session tabs open, still save the group
  (Chrome does it, not the extension), and groups saved by earlier versions stay until deleted by hand.
  If closing fails part way, the tabs that stay open go back into their `MCP` group, so the sweeper can still
  close them.

## [0.3.2] - 2026-12-07

The fixes are in the extension: update it. The server binary only changes its version number, so a 0.3.1
server keeps working with this extension.

### Fixed

- `chrome_click_element` with a `ref` answered "clicked successfully" when the page had re-rendered the
  element after `chrome_read_page` (a framework replaces the node; the ref still pointed at the old,
  detached one, so the click did nothing). A ref whose element is no longer in the page is now an
  error that says to call `chrome_read_page` again, and the dead ref is dropped; the same check
  applies to `chrome_fill_or_select`, hover and focus by ref, and `chrome_computer` click / hover by ref
  report it instead of a generic "failed to resolve". After scrolling, an element with no size,
  `display: none` or `visibility: hidden` is reported as not rendered, and `isVisible` in the answer is
  measured. `opacity: 0` and `pointer-events: none` are still clicked.
- A session that named, by `tabId`, a tab another live session had just opened could take that tab over:
  the sweeper treated the other session as dead when it was missing from the last `sessions_alive` list
  (sent every 30 s), although it had started after that list. The tab then closed with the first session,
  and the other session's calls without `tabId` fell back to the user's tab. A session counts as dead
  only if it was already active when the list was made.
- `chrome_navigate {url}` without `tabId` loaded the url into the session's current tab even when that tab
  was one another live session had opened (the session had named it by `tabId` earlier), replacing that
  session's page. It opens a tab of its own instead; an explicit `tabId` still works for any tab.
- `chrome_handle_download` remembered the downloads it had already reported for the whole extension, so a
  second session asking for a file the first session had been given waited until the timeout. The list is
  now kept per session (a call without a session keeps the shared list), with the same limit per list,
  and a session's list is dropped when the session ends.
- `chrome_gif_recorder` has one recorder (and one cached GIF) for the whole extension, and any session could
  stop, clear or export the recording another session had started. The session that starts a recording now
  owns it: another session gets an error for `stop`, `clear`, `export` and `capture` while it is in use, and
  `status` answers with `ownedByAnotherSession: true`. Starting while another recording runs was already refused.
  The recorder is released when its session ends (closed, or missing from the live list), and a cached GIF
  that has expired no longer holds it.

## [0.3.1] - 2026-12-06

Upgrade the server binary and the extension together. With a 0.3.0 server, the in-page upload of
`chrome_upload_file` (used when the extension has no access to file URLs) reads a file from disk
(`filePath`, or a `fileUrl` the host downloaded) in one message, so it only works for files under
about 700 KB.

### Fixed

- `chrome_upload_file` failed on pages where Chrome refuses `DOM.setFileInputFiles` ("Not allowed", the
  extension has no access to file URLs), and `base64Data` / `fileUrl` always answered "Failed to
  prepare file for upload": the extension waited for the host's answer with `chrome.runtime.onMessage`,
  which a service worker never receives from itself. The host's answer is now delivered directly and
  its error text reaches the caller. When the debugger upload is refused, the bytes (read from the host
  in chunks) are put into the input from inside the page (File, DataTransfer, `input` and `change`
  events); up to 50 MB. The answer reports `method: "cdp" | "datatransfer"`. Temp files the host made
  are removed once their bytes are in the page; after a debugger upload the page still needs the file
  on disk, so the host removes files in its upload folder after an hour instead.

- `chrome_navigate` with `refresh: true`, or `url: "back"` / `"forward"`, and no `tabId` / `windowId`,
  from a session whose own tabs had all been closed, reloaded or moved back in the tab the user was
  looking at. It now fails with an error and leaves that tab alone. A session that has not had a tab
  yet still acts on the tab the user is looking at ("refresh this page"), as before; with `tabId` or
  `windowId`, or while the session has a tab, nothing changes.
- `chrome_read_page` (and so `find`) left out interactive elements whose own `opacity` is 0, which is
  how pages hide controls until hover (the remove button of an attachment, for example). They are
  laid out and clickable, so interactive ones are now listed, marked `opacity=0`. Non-interactive
  elements with opacity 0 are still skipped.
- `chrome_switch_tab` always answered "Successfully switched" even when the window did not get focus
  (a window manager can refuse focus to an app that does not hold it). The answer now carries
  `tabActive` and `windowFocused` as Chrome reports them, and the message says what happened: focus
  granted, refused, or not requested (no `windowId`). The call still succeeds when the tab is active.
- `chrome_handle_download` timed out when the file had already finished downloading before the call
  (a download usually completes within a second of the click). It now also looks at downloads that
  started within `sinceMs` (default 60000, 0 = only ones still running or started later), newest
  match first: a finished one is returned at once with `alreadyFinished: true`, a running one is
  waited for, an interrupted one is an error that says so. A finished download the tool already
  reported is not returned again, so calling it before the next click still waits for the new file.

## [0.3.0] - 2026-12-06

Upgrade the server binary and the extension together. Mixed versions keep working, with the 0.2.0
behaviour (one shared agent tab): an older extension ignores the session id, an older server sends
none.

### Added

- Tabs of MCP sessions that are gone are closed. The server sends `session_closed` when a session is
  deleted, expires or is evicted, and `sessions_alive` on connect and every 30 seconds; the extension
  closes the tabs the session opened, and closes the tabs of unknown sessions (server restarted) or
  restored "MCP"-group tabs (browser restarted) after a grace period, unless a session claims one by
  `tabId`. Session idle time is `--session-idle-secs` / `MCP_CHROME_SESSION_IDLE_SECS`, the grace
  period `MCP_CHROME_ORPHAN_GRACE_SECS`. Tabs of the user, tabs outside an "MCP" group and the last
  normal window are never closed.
- `chrome_navigate` `newTab`: open an extra tab in the session's own window without touching its
  other tabs; `windowId` of one of the session's own windows does the same.
- The extension reloads itself when Chrome has an update waiting and no tool call is running; the
  server endpoint `POST /internal/check-update` (header `x-bridge-secret`) asks the browser to check
  now. Session state survives the reload (mirrored in `chrome.storage.local`).
- `chrome_screenshot` answers with a `timing` field (queue wait, capture path, capture and encode
  time).

### Fixed

- `chrome_navigate` (navigate with `tabId`, `back`, `forward`, refresh, new tab/window) answered with the
  URL the tab had before the navigation, and "Activated existing tab" after navigating a given tab.
  It now waits until the navigation has committed (bounded) and returns the tab's real URL, with a
  message that says what was done. `chrome_get_web_content` reads the tab again after opening a page.
- `chrome_navigate` with `back` / `forward` failed with "Cannot find a next page in history" on tabs
  that do have history; it now falls back to `history.go` when `chrome.tabs.goBack`/`goForward`
  refuse, and says plainly when there is no such page.
- Tool descriptions and schemas match the per-session behaviour (tab and window defaults,
  `chrome_close_tabs` forms, screenshot paths).
- Screenshots from several sessions: the capture limiter is a sliding window (two per second) instead
  of a fixed gap, and a window that does not answer is given 2.5 s instead of 8 s and then captured
  through the debugger.

### Changed

- MCP sessions get windows of their own. The server sends the session id with every tool call;
  a session's first `chrome_navigate` opens an unfocused normal window with the page in its "MCP"
  tab group. A call without `tabId` acts on the session's current tab; a session with none yet
  acts on the tab the user is looking at, as before, but never on another session's tab. `chrome_navigate` with `newWindow`,
  `width` or `height` opens another window of the same session at that size (unfocused unless
  `background:false`) and never reuses a tab; a session may own several windows and tabs, and
  works in any of them by `tabId`. An explicit `tabId` works for any tab and becomes the
  session's current tab. When the current tab closes (`chrome_close_tabs` with no arguments, or
  by hand) the current tab falls back to the latest tab the session opened that is still open.
  `chrome_switch_tab` refuses a tab in another session's window. A minimized session window is
  restored (unfocused) before a call, and the requested window size is applied after creation.
- `chrome_close_tabs` never closes the last normal window (that quits Chrome and disconnects every
  agent): every form refuses. With `tabIds` any tab may be closed (as upstream). With `url` a
  session closes only its own tabs; without a session the match is as before. With no arguments it
  closes the session's current tab.
- `chrome_get_web_content`, `chrome_console` and network capture with a `url` reuse a tab the
  session itself has open at that URL (so polling does not open a tab each time), else open it in
  the session's window; a tab the user has open is never reused.
- `chrome_network_capture`: one capture per tab instead of one per browser; `stop` ends only the
  caller's capture and says when another session's capture is running.
- `chrome_screenshot`: captures of the visible tab are queued so that several sessions shooting at
  once stay within Chrome's capture quota, and a capture that never returns falls back to CDP.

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
