<#
.SYNOPSIS
  mcp-chrome installer for Windows (PowerShell 5.1+, no admin rights needed).

.DESCRIPTION
  Builds the extension and the Rust binary, copies it to bin\mcp-chrome.exe, registers the
  native-messaging host for Chrome (and Edge, Brave, Chromium when installed) under HKCU, and runs
  `mcp-chrome.exe serve` at logon through a per-user Scheduled Task. Safe to re-run.

.EXAMPLE
  powershell -ExecutionPolicy Bypass -File scripts\install.ps1
.EXAMPLE
  powershell -ExecutionPolicy Bypass -File scripts\install.ps1 -Uninstall
#>
[Diagnostics.CodeAnalysis.SuppressMessageAttribute('PSAvoidUsingWriteHost', '', Justification = 'Interactive installer output')]
[Diagnostics.CodeAnalysis.SuppressMessageAttribute('PSReviewUnusedParameter', '', Justification = 'Script parameters are read inside Main')]
[CmdletBinding()]
param(
  # Extension id allowed to talk to the host. Default: the id Chrome assigns to the unpacked
  # build in app\chrome-extension\.output\chrome-mv3.
  [ValidatePattern('^[a-p]{32}$')]
  [string]$ExtensionId,
  # Reuse existing build output.
  [switch]$SkipBuild,
  # Print what would be done; change nothing.
  [switch]$DryRun,
  # Stop and remove the scheduled task, registry entries, manifest and bin\mcp-chrome.exe.
  [switch]$Uninstall
)

Set-StrictMode -Version 2.0
$ErrorActionPreference = 'Stop'

# ---- layout (single place to change) -------------------------------------------------------
$RustCrate = 'app\mcp-chrome-rs'   # cargo crate, relative to the repo root
$RustBin = 'mcp-chrome'            # binary name (without .exe)
$HostName = 'com.chromemcp.nativehost'
$TaskName = 'mcp-chrome server'
$McpUrl = 'http://127.0.0.1:12306/mcp'

# Chromium browsers: registry key that holds NativeMessagingHosts, and the user-data dir that
# tells us the browser is installed. Chrome Beta/Dev/Canary read the same key as Chrome.
$Browsers = @(
  @{ Name = 'Google Chrome'; Key = 'HKCU:\Software\Google\Chrome\NativeMessagingHosts'; Data = 'Google\Chrome\User Data'; Always = $true },
  @{ Name = 'Microsoft Edge'; Key = 'HKCU:\Software\Microsoft\Edge\NativeMessagingHosts'; Data = 'Microsoft\Edge\User Data'; Always = $false },
  @{ Name = 'Brave'; Key = 'HKCU:\Software\BraveSoftware\Brave-Browser\NativeMessagingHosts'; Data = 'BraveSoftware\Brave-Browser\User Data'; Always = $false },
  @{ Name = 'Chromium'; Key = 'HKCU:\Software\Chromium\NativeMessagingHosts'; Data = 'Chromium\User Data'; Always = $false }
)

$Root = (Resolve-Path -LiteralPath (Join-Path $PSScriptRoot '..')).ProviderPath
$BinPath = Join-Path $Root "bin\$RustBin.exe"
$ExtDir = Join-Path $Root 'app\chrome-extension\.output\chrome-mv3'
$DataDir = Join-Path $env:LOCALAPPDATA 'mcp-chrome'
$ManifestPath = Join-Path $DataDir "$HostName.json"
$LogPath = Join-Path $DataDir 'serve.log'

# ---- helpers -------------------------------------------------------------------------------
function Write-Info([string]$Message) { Write-Host "==> $Message" -ForegroundColor Cyan }
function Write-Ok([string]$Message) { Write-Host " ok $Message" -ForegroundColor Green }
function Write-Warn([string]$Message) { Write-Host "warn $Message" -ForegroundColor Yellow }

# Run $Step unless -DryRun, in which case only describe it. (Do not name the parameter $Action:
# PowerShell variables are case-insensitive, so it would shadow callers' $action inside the block.)
function Invoke-Step([string]$Description, [scriptblock]$Step) {
  if ($DryRun) { Write-Host "   + $Description" } else { & $Step }
}

# Run a native command and fail on a non-zero exit code.
function Invoke-Native([string]$Exe, [string[]]$Arguments) {
  Invoke-Step "$Exe $($Arguments -join ' ')" {
    & $Exe @Arguments
    if ($LASTEXITCODE -ne 0) { throw "$Exe $($Arguments -join ' ') failed with exit code $LASTEXITCODE" }
  }
}

function Test-Command([string]$Name) { [bool](Get-Command $Name -ErrorAction SilentlyContinue) }

function Write-Utf8File([string]$Path, [string]$Content) {
  Invoke-Step "write $Path" {
    New-Item -ItemType Directory -Force -Path (Split-Path $Path) | Out-Null
    [IO.File]::WriteAllText($Path, $Content, (New-Object Text.UTF8Encoding $false))
  }
}

# The path with each component's on-disk casing (what Chrome's folder picker returns).
function Get-CanonicalPath([string]$Path) {
  $full = [IO.Path]::GetFullPath($Path).TrimEnd('\')
  $parts = $full.Split('\')
  $result = $parts[0]
  for ($i = 1; $i -lt $parts.Length; $i++) {
    $match = @()
    if ([IO.Directory]::Exists("$result\")) { $match = @([IO.Directory]::GetFileSystemEntries("$result\", $parts[$i])) }
    if ($match.Count -eq 1) { $result = $match[0].TrimEnd('\') } else { $result = "$result\$($parts[$i])" }
  }
  return $result
}

# Chrome's id for an unpacked extension (components/crx_file/id_util.cc): sha256 of the manifest
# "key" if present, else of the absolute path. On Windows the path is hashed as UTF-16LE with a
# lowercase drive letter upper-cased; the rest of the path is case-sensitive. First 16 bytes of
# the digest in hex, mapped 0-9a-f -> a-p.
function Get-ExtensionId([string]$Dir, [string]$Key) {
  if ($Key) {
    $bytes = [Convert]::FromBase64String($Key)
  } else {
    if ($Dir -match '^[a-z]:') { $Dir = $Dir.Substring(0, 1).ToUpperInvariant() + $Dir.Substring(1) }
    $bytes = [Text.Encoding]::Unicode.GetBytes($Dir)
  }
  $sha = [Security.Cryptography.SHA256]::Create()
  try { $hash = $sha.ComputeHash($bytes) } finally { $sha.Dispose() }
  $id = ''
  foreach ($b in $hash[0..15]) {
    $id += [char](97 + ($b -shr 4)) + [char](97 + ($b -band 15))
  }
  return $id
}

function Get-ManifestJson([string]$Path, [string]$Id) {
  $manifest = [ordered]@{
    name            = $HostName
    description     = 'mcp-chrome native messaging host'
    path            = $Path
    type            = 'stdio'
    allowed_origins = @("chrome-extension://$Id/")
  }
  return ($manifest | ConvertTo-Json -Depth 3)
}

function Stop-Server {
  [CmdletBinding(SupportsShouldProcess = $true)]
  param()
  if (Get-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue) {
    Invoke-Step "Stop-ScheduledTask '$TaskName'" { Stop-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue }
  }
  # The task runs the server through conhost/cmd; make sure the server itself is gone too.
  $running = @(Get-Process -Name $RustBin -ErrorAction SilentlyContinue |
      Where-Object { $_.Path -and ($_.Path -ieq $BinPath) })
  foreach ($p in $running) {
    if ($PSCmdlet.ShouldProcess("$RustBin (pid $($p.Id))", 'Stop-Process')) {
      Invoke-Step "Stop-Process $($p.Id)" { Stop-Process -Id $p.Id -Force -ErrorAction SilentlyContinue }
    }
  }
}

function Install-Binary([string]$Built) {
  # Chrome may be running `mcp-chrome.exe` as the native host, which locks the file. A running
  # executable can still be renamed, so move it aside, then rename the new copy into place.
  Invoke-Step "copy $Built -> $BinPath" {
    New-Item -ItemType Directory -Force -Path (Split-Path $BinPath) | Out-Null
    Get-ChildItem -LiteralPath (Split-Path $BinPath) -Filter "$RustBin.exe.old-*" -ErrorAction SilentlyContinue |
      Remove-Item -Force -ErrorAction SilentlyContinue
    Copy-Item -LiteralPath $Built -Destination "$BinPath.new" -Force
    if (Test-Path -LiteralPath $BinPath) {
      Move-Item -LiteralPath $BinPath -Destination "$BinPath.old-$([DateTime]::Now.Ticks)" -Force
    }
    Move-Item -LiteralPath "$BinPath.new" -Destination $BinPath -Force
  }
}

function Register-ServerTask {
  $action = New-ScheduledTaskAction -Execute "$env:SystemRoot\System32\conhost.exe" `
    -Argument "--headless cmd.exe /d /c `"`"$BinPath`" serve >> `"$LogPath`" 2>&1`"" `
    -WorkingDirectory (Split-Path $BinPath)
  $user = "$env:USERDOMAIN\$env:USERNAME"
  $trigger = New-ScheduledTaskTrigger -AtLogOn -User $user
  $principal = New-ScheduledTaskPrincipal -UserId $user -LogonType Interactive -RunLevel Limited
  $settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries `
    -ExecutionTimeLimit ([TimeSpan]::Zero) -RestartCount 999 -RestartInterval (New-TimeSpan -Minutes 1) `
    -MultipleInstances IgnoreNew -Hidden
  Invoke-Step "Register-ScheduledTask '$TaskName': conhost --headless $BinPath serve (log: $LogPath)" {
    New-Item -ItemType Directory -Force -Path $DataDir | Out-Null
    Register-ScheduledTask -TaskName $TaskName -Action $action -Trigger $trigger -Principal $principal `
      -Settings $settings -Description 'mcp-chrome MCP server (scripts\install.ps1)' -Force | Out-Null
  }
  Invoke-Step "Start-ScheduledTask '$TaskName'" { Start-ScheduledTask -TaskName $TaskName }
}

function Main {
  if ($PSVersionTable.PSEdition -eq 'Core' -and -not $IsWindows) {
    throw 'install.ps1 is for Windows; use scripts/install.sh on macOS and Linux.'
  }
  $installed = @($Browsers | Where-Object { $_.Always -or (Test-Path -LiteralPath (Join-Path $env:LOCALAPPDATA $_.Data)) })

  if ($Uninstall) {
    Write-Info 'Uninstalling mcp-chrome'
    Stop-Server
    if (Get-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue) {
      Invoke-Step "Unregister-ScheduledTask '$TaskName'" { Unregister-ScheduledTask -TaskName $TaskName -Confirm:$false }
    }
    foreach ($b in $Browsers) {
      $k = "$($b.Key)\$HostName"
      if (Test-Path -LiteralPath $k) { Invoke-Step "remove $k" { Remove-Item -LiteralPath $k -Recurse -Force }; Write-Ok "unregistered from $($b.Name)" }
    }
    foreach ($f in @($ManifestPath, $BinPath)) {
      if (Test-Path -LiteralPath $f) { Invoke-Step "remove $f" { Remove-Item -LiteralPath $f -Force } }
    }
    Write-Ok 'Uninstalled. Remove the extension from each browser yourself.'
    return
  }

  # ---- prerequisites ----
  $cargoBin = Join-Path $env:USERPROFILE '.cargo\bin'
  if (Test-Path -LiteralPath (Join-Path $cargoBin 'cargo.exe')) { $env:Path = "$cargoBin;$env:Path" }
  if (-not (Test-Command node)) { throw 'node not found. Install Node.js >= 22.18.' }
  if (-not (Test-Command pnpm)) { throw 'pnpm not found. Install it: npm install -g pnpm (or corepack enable).' }
  if (-not (Test-Command cargo)) { throw 'cargo not found. Install Rust from https://rustup.rs (MSVC toolchain + Visual Studio Build Tools).' }
  $nodeVersion = [Version]((& node --version).TrimStart('v'))
  if ($nodeVersion -lt [Version]'22.18.0') { throw "Node.js >= 22.18 required (found $nodeVersion)" }
  if (-not (Test-Path -LiteralPath (Join-Path $Root "$RustCrate\Cargo.toml"))) { throw "Rust crate not found: $Root\$RustCrate" }

  # ---- build ----
  if ($SkipBuild) {
    Write-Info 'Skipping build (-SkipBuild)'
  } else {
    Push-Location $Root
    try {
      Write-Info 'Installing workspace dependencies'
      Invoke-Native pnpm @('install', '--ignore-scripts')
      Write-Info 'Building packages/shared'
      Invoke-Native pnpm @('--filter', 'chrome-mcp-shared', 'build')
      Write-Info 'Building extension'
      Invoke-Native pnpm @('--filter', 'chrome-mcp-server', 'build')
      # build.rs runs node to embed TOOL_SCHEMAS from packages/shared/src/tools.ts.
      Write-Info "Building $RustBin ($RustCrate)"
      Invoke-Native cargo @('build', '--release', '--manifest-path', (Join-Path $Root "$RustCrate\Cargo.toml"))
    } finally {
      Pop-Location
    }
  }

  $built = Join-Path $Root "$RustCrate\target\release\$RustBin.exe"
  if (-not $DryRun) {
    if (-not (Test-Path -LiteralPath $built)) { throw "binary not found: $built (run without -SkipBuild)" }
    if (-not (Test-Path -LiteralPath (Join-Path $ExtDir 'manifest.json'))) { throw "extension build not found: $ExtDir" }
  }

  Write-Info "Installing $BinPath"
  Stop-Server
  Install-Binary $built

  # ---- native-messaging manifest + registry ----
  $extPath = Get-CanonicalPath $ExtDir
  if (-not $ExtensionId) {
    $key = $null
    $extManifest = Join-Path $ExtDir 'manifest.json'
    if (Test-Path -LiteralPath $extManifest) {
      $parsed = Get-Content -Raw -LiteralPath $extManifest | ConvertFrom-Json
      if ($parsed.PSObject.Properties['key']) { $key = $parsed.key }
    }
    $ExtensionId = Get-ExtensionId $extPath $key
  }
  Write-Utf8File $ManifestPath (Get-ManifestJson $BinPath $ExtensionId)
  $registered = @()
  foreach ($b in $installed) {
    $k = "$($b.Key)\$HostName"
    Invoke-Step "set $k (default) = $ManifestPath" {
      New-Item -Path $k -Force | Out-Null
      Set-Item -LiteralPath $k -Value $ManifestPath
    }
    $registered += $b.Name
  }
  Write-Ok "native host registered for: $($registered -join ', ') (extension $ExtensionId)"

  # ---- service ----
  Write-Info "Installing scheduled task '$TaskName'"
  Register-ServerTask
  Write-Ok "server started; it starts again at every logon (log: $LogPath)"

  Write-Host @"

Done.

1. In each browser above open chrome://extensions (edge://extensions in Edge), enable Developer
   mode, click "Load unpacked" and pick:
     $extPath
   The extension must be loaded in every browser you want to use, separately.
   Its id must be $ExtensionId; if the browser shows another id, re-run with -ExtensionId <id>.
2. Restart the browser if it was running, then click Connect in the extension popup.
3. Add the server to your MCP client:
     {"mcpServers":{"chrome-mcp":{"type":"http","url":"$McpUrl"}}}
   Claude Code: claude mcp add --scope user --transport http chrome-mcp $McpUrl
"@
}

# Dot-sourcing (`. .\install.ps1`) only loads the functions, for testing.
if ($MyInvocation.InvocationName -ne '.') { Main }
