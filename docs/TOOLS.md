# Tools

The 27 tools the server exposes. The source of truth is `TOOL_SCHEMAS` in
[app/chrome-extension/common/tools.ts](../app/chrome-extension/common/tools.ts); MCP clients
receive the full descriptions and JSON schemas through `tools/list`.

Tools that act on a tab take an optional `tabId`. Without one they use the calling MCP session's own
current tab, or the tab you are looking at while the session has none (see [Several agents, one browser](../README.md#several-agents-one-browser)).
`chrome_navigate` returns `tabId` and `windowId`; pass `tabId` to every later call.

| Tool                               | Summary                                                                                                                 |
| ---------------------------------- | ----------------------------------------------------------------------------------------------------------------------- |
| `get_windows_and_tabs`             | Get all currently open browser windows and tabs                                                                         |
| `performance_start_trace`          | Starts a performance trace recording on the selected page.                                                              |
| `performance_stop_trace`           | Stops the active performance trace recording on the selected page.                                                      |
| `performance_analyze_insight`      | Provides a lightweight summary of the last recorded trace.                                                              |
| `chrome_read_page`                 | Get a compact accessibility tree (plain text, one element per line with [ref=...]) of elements visible in the viewport. |
| `chrome_computer`                  | Use a mouse and keyboard to interact with a web browser, and take screenshots.                                          |
| `chrome_navigate`                  | Navigate to a URL, refresh the current tab, or navigate browser history (back/forward)                                  |
| `chrome_screenshot`                | Take a screenshot and return it as an image (no download, no dialog).                                                   |
| `chrome_close_tabs`                | Close one or more browser tabs                                                                                          |
| `chrome_switch_tab`                | Make a tab the active tab of its window; reports `tabActive` and `windowFocused` as Chrome sees them.                   |
| `chrome_get_web_content`           | Fetch content from a web page                                                                                           |
| `chrome_network_request`           | Send a network request from the browser with cookies and other browser context                                          |
| `chrome_network_capture`           | Unified network capture tool.                                                                                           |
| `chrome_handle_download`           | Wait for a download, or return one that finished in the last `sinceMs` (default 60 s), with its details.                |
| `chrome_history`                   | Retrieve and search browsing history from Chrome                                                                        |
| `chrome_bookmark_search`           | Search Chrome bookmarks by title and URL                                                                                |
| `chrome_bookmark_add`              | Add a new bookmark to Chrome                                                                                            |
| `chrome_bookmark_delete`           | Delete a bookmark from Chrome                                                                                           |
| `chrome_javascript`                | Execute JavaScript code in a browser tab and return the result.                                                         |
| `chrome_click_element`             | Click on an element in a web page.                                                                                      |
| `chrome_fill_or_select`            | Fill or select a form element on a web page.                                                                            |
| `chrome_request_element_selection` | Request the user to manually select one or more elements on the current page.                                           |
| `chrome_keyboard`                  | Simulate keyboard input on a web page.                                                                                  |
| `chrome_console`                   | Capture console output from a browser tab.                                                                              |
| `chrome_upload_file`               | Upload a file (`filePath`, `fileUrl` or `base64Data`) to a file input; works without file URL access.                   |
| `chrome_handle_dialog`             | Handle JavaScript dialogs (alert/confirm/prompt) via CDP.                                                               |
| `chrome_gif_recorder`              | Record browser tab activity as an animated GIF.                                                                         |
