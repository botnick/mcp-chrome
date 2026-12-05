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

**Port 12306 already in use**: another server instance is running, often an old one.
`scripts/install.sh` removes the legacy `com.botnick.mcp-chrome` LaunchAgent. Find the process with
`lsof -iTCP:12306 -sTCP:LISTEN` (macOS/Linux) or
`Get-NetTCPConnection -LocalPort 12306 -State Listen` (Windows).
