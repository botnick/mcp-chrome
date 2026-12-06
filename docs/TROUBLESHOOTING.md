# Troubleshooting

**Is the server up?** `curl -s http://127.0.0.1:12306/ping` should print `{"status":"ok",...}`.

| OS      | Service status                                                   | Log                                   |
| ------- | ---------------------------------------------------------------- | ------------------------------------- |
| macOS   | `launchctl print gui/$(id -u)/com.mcp-chrome.server`             | `~/Library/Logs/mcp-chrome/serve.log` |
| Linux   | `systemctl --user status mcp-chrome`                             | `journalctl --user -u mcp-chrome`     |
| Windows | `Get-ScheduledTask 'mcp-chrome server' \| Get-ScheduledTaskInfo` | `%LOCALAPPDATA%\mcp-chrome\serve.log` |

Re-running the installer (`--skip-build` / `-SkipBuild` to skip compiling) rewrites the service and
manifests and restarts the server.

**"Native host has exited" / "Specified native messaging host not found"**

- The manifest `com.chromemcp.nativehost.json` must exist:
  - macOS: `~/Library/Application Support/<browser>/NativeMessagingHosts/`
    (`Google/Chrome`, `Microsoft Edge`, `BraveSoftware/Brave-Browser`, `Chromium`)
  - Linux: `~/.config/<browser>/NativeMessagingHosts/`
    (`google-chrome`, `microsoft-edge`, `BraveSoftware/Brave-Browser`, `chromium`)
  - Windows: `%LOCALAPPDATA%\mcp-chrome\`, referenced by the default value of
    `HKCU\Software\<browser>\NativeMessagingHosts\com.chromemcp.nativehost`
    (`Google\Chrome`, `Microsoft\Edge`, `BraveSoftware\Brave-Browser`, `Chromium`)
- Its `path` must point at the installed `bin/mcp-chrome` (`bin\mcp-chrome.exe`) in the repo.
- Its `allowed_origins` must contain the id shown on the extensions page. The id is computed from
  the folder you loaded; if you loaded another folder, re-run the installer with
  `--extension-id <id>` / `-ExtensionId <id>`.
- A browser installed after you ran the installer is not registered yet: re-run it.
- Quit the browser completely and reopen it after changing the manifest.

**Connected, but tools time out**: click Disconnect, then Connect in the popup, or reload the
extension on the extensions page.

**macOS, repo under ~/Desktop, ~/Documents or ~/Downloads**: privacy protection (TCC) can block
the browser and launchd from reading it. Move the repo (e.g. to `~/mcp-chrome`) and re-run the
installer.

**Windows: `install.ps1` cannot be loaded because running scripts is disabled**: run it as
`powershell -ExecutionPolicy Bypass -File scripts\install.ps1`.

**Windows: `cargo build` fails with `link.exe not found`**: install Visual Studio Build Tools with
the "Desktop development with C++" workload, then re-run.

**`chrome_upload_file` answers `method: "datatransfer"`, or fails for a file over 50 MB**: Chrome
refuses the debugger upload (`DOM.setFileInputFiles`, "Not allowed") when the extension has no access
to file URLs (off by default; an extension installed by policy often cannot turn it on). The tool then reads the file
through the native host and puts it into the input from inside the page, up to 50 MB. For larger
files turn on "Allow access to file URLs" for the extension on the extensions page. With a 0.3.0
server the in-page upload only takes files under about 700 KB: update the server too.

**`chrome_handle_download` returns an older file**: a download that finished within `sinceMs`
(default 60000) and that the tool has not reported yet is returned at once. When calling it before
the click, pass `sinceMs: 0` or a `filenameContains` that only the new file matches.

**`chrome_switch_tab` answers `windowFocused: false`**: the tab is active, but the window manager did
not give the browser window keyboard focus (GNOME/Wayland refuse focus to an app that does not hold
it). Keystrokes sent by OS tools (`ydotool`, `xdotool`) go to another window. `chrome_keyboard`,
`chrome_fill_or_select` and `chrome_click_element` act on the tab directly and do not need focus.

**Port 12306 already in use**: another server instance is running, often an old one.
`scripts/install.sh` removes the legacy `com.botnick.mcp-chrome` LaunchAgent. Find the process with
`lsof -iTCP:12306 -sTCP:LISTEN` (macOS/Linux) or
`Get-NetTCPConnection -LocalPort 12306 -State Listen` (Windows).
