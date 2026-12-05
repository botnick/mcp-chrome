#!/usr/bin/env bash
# mcp-chrome installer for macOS and Linux (Windows: scripts/install.ps1).
#
# Builds the extension and the Rust binary, registers the Chrome native-messaging host and
# runs `mcp-chrome serve` as a per-user background service (LaunchAgent / systemd --user).
# Safe to re-run: every step overwrites its previous result.
#
#   scripts/install.sh [--extension-id ID] [--skip-build] [--dry-run]
#   scripts/install.sh --uninstall [--dry-run]
set -euo pipefail

# ---- layout (single place to change) -------------------------------------------------------
RUST_CRATE="${RUST_CRATE:-app/mcp-chrome-rs}" # cargo crate, relative to the repo root
RUST_BIN="${RUST_BIN:-mcp-chrome}"            # binary it produces

HOST_NAME="com.chromemcp.nativehost" # native-messaging host name the extension connects to
SERVICE_LABEL="com.mcp-chrome.server"
LEGACY_LABELS=("com.botnick.mcp-chrome") # older LaunchAgent labels to remove
SERVICE_UNIT="mcp-chrome.service"
MCP_URL="http://127.0.0.1:12306/mcp"

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd -P)"
BIN_PATH="$ROOT/bin/$RUST_BIN"
EXT_DIR="$ROOT/app/chrome-extension/.output/chrome-mv3"
SERVICE_CMD=("$BIN_PATH" serve)

# ---- helpers -------------------------------------------------------------------------------
EXTENSION_ID=""
UNINSTALL=0
SKIP_BUILD=0
DRY_RUN=0

info() { printf '\033[34m==>\033[0m %s\n' "$*"; }
ok() { printf '\033[32m ok\033[0m %s\n' "$*"; }
warn() { printf '\033[33mwarn\033[0m %s\n' "$*" >&2; }
die() {
  printf '\033[31merror\033[0m %s\n' "$*" >&2
  exit 1
}

usage() {
  sed -n '2,9p' "${BASH_SOURCE[0]}" | sed 's/^# \{0,1\}//'
  cat <<'EOF'
Options:
  --extension-id ID  Extension id allowed to talk to the host (default: id Chrome assigns to
                     the unpacked build at app/chrome-extension/.output/chrome-mv3)
  --skip-build       Reuse existing build output
  --dry-run          Print what would be done; change nothing
  --uninstall        Stop and remove the service, native-messaging manifest and bin/ binary
EOF
}

run() {
  if ((DRY_RUN)); then
    printf '   + %s\n' "$*"
  else
    "$@"
  fi
}

# write_file PATH < content
write_file() {
  local path="$1" content
  content="$(cat)"
  if ((DRY_RUN)); then
    printf '   + write %s:\n' "$path"
    printf '%s\n' "$content" | sed 's/^/     /'
    return
  fi
  mkdir -p "$(dirname "$path")"
  printf '%s\n' "$content" >"$path.tmp.$$"
  mv -f "$path.tmp.$$" "$path"
}

remove_file() {
  if [ -e "$1" ]; then
    run rm -f "$1"
    ok "removed $1"
  fi
}

xml_escape() {
  local s="$1"
  s="${s//&/&amp;}"
  s="${s//</&lt;}"
  s="${s//>/&gt;}"
  printf '%s' "$s"
}

join_by() {
  local sep="$1" out="$2"
  shift 2 || return 0
  for x in "$@"; do out+="$sep$x"; done
  printf '%s' "$out"
}

need() { command -v "$1" >/dev/null 2>&1 || die "$1 not found. $2"; }

# ---- args / platform -----------------------------------------------------------------------
while [ $# -gt 0 ]; do
  case "$1" in
    --extension-id)
      [ $# -ge 2 ] || die "--extension-id needs a value"
      EXTENSION_ID="$2"
      shift 2
      ;;
    --extension-id=*)
      EXTENSION_ID="${1#*=}"
      shift
      ;;
    --uninstall)
      UNINSTALL=1
      shift
      ;;
    --skip-build)
      SKIP_BUILD=1
      shift
      ;;
    --dry-run)
      DRY_RUN=1
      shift
      ;;
    -h | --help)
      usage || true
      exit 0
      ;;
    *) die "unknown option: $1 (see --help)" ;;
  esac
done

if [ -n "$EXTENSION_ID" ] && ! [[ "$EXTENSION_ID" =~ ^[a-p]{32}$ ]]; then
  die "invalid extension id '$EXTENSION_ID' (expected 32 letters a-p)"
fi

# Chromium browsers as "Name|profile dir". The host manifest goes in <profile dir>/NativeMessagingHosts.
# Google Chrome is always registered; the others only when their profile dir exists.
case "$(uname -s)" in
  Darwin)
    OS=macos
    base="$HOME/Library/Application Support"
    BROWSERS=(
      "Google Chrome|$base/Google/Chrome"
      "Google Chrome Beta|$base/Google/Chrome Beta"
      "Google Chrome Canary|$base/Google/Chrome Canary"
      "Microsoft Edge|$base/Microsoft Edge"
      "Brave|$base/BraveSoftware/Brave-Browser"
      "Chromium|$base/Chromium"
    )
    PLIST="$HOME/Library/LaunchAgents/$SERVICE_LABEL.plist"
    LOG_FILE="$HOME/Library/Logs/mcp-chrome/serve.log"
    ;;
  Linux)
    OS=linux
    base="${XDG_CONFIG_HOME:-$HOME/.config}"
    BROWSERS=(
      "Google Chrome|$base/google-chrome"
      "Google Chrome Beta|$base/google-chrome-beta"
      "Google Chrome Dev|$base/google-chrome-unstable"
      "Microsoft Edge|$base/microsoft-edge"
      "Brave|$base/BraveSoftware/Brave-Browser"
      "Chromium|$base/chromium"
    )
    UNIT_FILE="$base/systemd/user/$SERVICE_UNIT"
    ;;
  *) die "unsupported OS $(uname -s): use scripts/install.ps1 on Windows" ;;
esac

# ---- service management --------------------------------------------------------------------
launchd_loaded() { launchctl print "gui/$(id -u)/$1" >/dev/null 2>&1; }
launchd_stop() { launchctl bootout "gui/$(id -u)/$1" >/dev/null 2>&1 || true; }

# Stop and delete LaunchAgents with the given labels.
launchd_remove() {
  local label plist
  for label in "$@"; do
    plist="$HOME/Library/LaunchAgents/$label.plist"
    if [ -e "$plist" ] || launchd_loaded "$label"; then
      info "Removing LaunchAgent $label"
      run launchd_stop "$label"
      remove_file "$plist"
    fi
  done
}

service_uninstall() {
  if [ "$OS" = macos ]; then
    launchd_remove "$SERVICE_LABEL" "${LEGACY_LABELS[@]}"
  elif [ -e "$UNIT_FILE" ]; then
    run systemctl --user disable --now "$SERVICE_UNIT" || true
    remove_file "$UNIT_FILE"
    run systemctl --user daemon-reload
  fi
}

service_install() {
  local a
  if [ "$OS" = macos ]; then
    launchd_remove "${LEGACY_LABELS[@]}"

    local args=""
    for a in "${SERVICE_CMD[@]}"; do
      [ -n "$args" ] && args+=$'\n'
      args+="		<string>$(xml_escape "$a")</string>"
    done
    run mkdir -p "$(dirname "$LOG_FILE")"
    write_file "$PLIST" <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
	<key>KeepAlive</key>
	<true/>
	<key>Label</key>
	<string>$SERVICE_LABEL</string>
	<key>LowPriorityIO</key>
	<true/>
	<key>ProcessType</key>
	<string>Background</string>
	<key>ProgramArguments</key>
	<array>
$args
	</array>
	<key>RunAtLoad</key>
	<true/>
	<key>StandardErrorPath</key>
	<string>$(xml_escape "$LOG_FILE")</string>
	<key>StandardOutPath</key>
	<string>$(xml_escape "$LOG_FILE")</string>
</dict>
</plist>
EOF
    run launchd_stop "$SERVICE_LABEL"
    run launchctl bootstrap "gui/$(id -u)" "$PLIST"
    ok "LaunchAgent $SERVICE_LABEL running (log: $LOG_FILE)"
  else
    need systemctl "A systemd user session is required to run the background service."
    local exec_start=""
    for a in "${SERVICE_CMD[@]}"; do
      exec_start+="${exec_start:+ }\"${a//\"/\\\"}\""
    done
    write_file "$UNIT_FILE" <<EOF
[Unit]
Description=mcp-chrome MCP server

[Service]
ExecStart=$exec_start
Restart=always
RestartSec=2
Nice=10
IOSchedulingClass=idle

[Install]
WantedBy=default.target
EOF
    run systemctl --user daemon-reload
    run systemctl --user enable "$SERVICE_UNIT"
    run systemctl --user restart "$SERVICE_UNIT"
    ok "systemd user unit $SERVICE_UNIT running (logs: journalctl --user -u $SERVICE_UNIT)"
    if command -v loginctl >/dev/null 2>&1 &&
      [ "$(loginctl show-user "$(id -un)" -p Linger --value 2>/dev/null)" != yes ]; then
      warn "the service stops when you log out; to keep it running: loginctl enable-linger $(id -un)"
    fi
  fi
}

# ---- uninstall -----------------------------------------------------------------------------
if ((UNINSTALL)); then
  info "Uninstalling mcp-chrome"
  service_uninstall
  for entry in "${BROWSERS[@]}"; do remove_file "${entry#*|}/NativeMessagingHosts/$HOST_NAME.json"; done
  remove_file "$BIN_PATH"
  ok "Uninstalled. Remove the extension from chrome://extensions yourself."
  exit 0
fi

# ---- prerequisites -------------------------------------------------------------------------
if [ -x "$HOME/.cargo/bin/cargo" ]; then PATH="$HOME/.cargo/bin:$PATH"; fi
need node "Install Node.js >= 22.18."
need pnpm "Install pnpm: npm install -g pnpm (or corepack enable)."
need cargo "Install Rust: https://rustup.rs"
# 22.18: built-in TypeScript type stripping, used by the Rust build script.
node -e 'const [a, b] = process.versions.node.split(".").map(Number); process.exit(a > 22 || (a === 22 && b >= 18) ? 0 : 1)' ||
  die "Node.js >= 22.18 required (found $(node --version))"
[ -f "$ROOT/$RUST_CRATE/Cargo.toml" ] || die "Rust crate not found: $ROOT/$RUST_CRATE"

if [ "$OS" = macos ]; then
  case "$ROOT/" in
    "$HOME/Desktop/"* | "$HOME/Documents/"* | "$HOME/Downloads/"*)
      warn "repo is under a macOS privacy-protected folder; Chrome and launchd may be denied access. Move it elsewhere (e.g. ~/mcp-chrome) if the extension cannot connect."
      ;;
  esac
fi

# ---- build ---------------------------------------------------------------------------------
if ((SKIP_BUILD)); then
  info "Skipping build (--skip-build)"
else
  cd "$ROOT"
  info "Installing workspace dependencies"
  run pnpm install --ignore-scripts
  info "Building packages/shared"
  run pnpm --filter chrome-mcp-shared build
  info "Building extension"
  run pnpm --filter chrome-mcp-server build
  # build.rs runs node to embed TOOL_SCHEMAS from packages/shared/src/tools.ts.
  info "Building $RUST_BIN ($RUST_CRATE)"
  run cargo build --release --manifest-path "$ROOT/$RUST_CRATE/Cargo.toml"
fi

BUILT="$ROOT/$RUST_CRATE/target/release/$RUST_BIN"
if ((!DRY_RUN)); then
  [ -x "$BUILT" ] || die "binary not found: $BUILT (run without --skip-build)"
  [ -f "$EXT_DIR/manifest.json" ] || die "extension build not found: $EXT_DIR"
fi

# Replace via rename: a running service keeps its old inode, and macOS does not kill it for a
# signed executable modified in place.
info "Installing $BIN_PATH"
run mkdir -p "$ROOT/bin"
run cp "$BUILT" "$BIN_PATH.new"
run chmod 755 "$BIN_PATH.new"
run mv -f "$BIN_PATH.new" "$BIN_PATH"

# ---- native-messaging manifest -------------------------------------------------------------
if [ -z "$EXTENSION_ID" ]; then
  # Chrome derives an unpacked extension's id from manifest.json "key" if present, otherwise
  # from its absolute path: first 32 hex chars of sha256, mapped 0-9a-f -> a-p.
  EXTENSION_ID="$(node -e '
    const fs = require("fs"), crypto = require("crypto");
    const dir = process.argv[1];
    let key;
    try { key = JSON.parse(fs.readFileSync(dir + "/manifest.json", "utf8")).key; } catch {}
    const input = key ? Buffer.from(key, "base64") : Buffer.from(dir);
    const hex = crypto.createHash("sha256").update(input).digest("hex").slice(0, 32);
    process.stdout.write(hex.replace(/./g, (c) => "abcdefghijklmnop"[parseInt(c, 16)]));
  ' "$EXT_DIR")"
fi

MANIFEST_JSON="$(node -e '
  const [name, path, id] = process.argv.slice(1);
  const manifest = {
    name,
    description: "mcp-chrome native messaging host",
    path,
    type: "stdio",
    allowed_origins: ["chrome-extension://" + id + "/"],
  };
  console.log(JSON.stringify(manifest, null, 2));
' "$HOST_NAME" "$BIN_PATH" "$EXTENSION_ID")"

REGISTERED=()
for entry in "${BROWSERS[@]}"; do
  name="${entry%%|*}" dir="${entry#*|}"
  if [ "$name" = "Google Chrome" ] || [ -d "$dir" ]; then
    write_file "$dir/NativeMessagingHosts/$HOST_NAME.json" <<<"$MANIFEST_JSON"
    REGISTERED+=("$name")
  fi
done
ok "native host registered for: $(join_by ", " "${REGISTERED[@]}") (extension $EXTENSION_ID)"

# ---- service -------------------------------------------------------------------------------
info "Installing background service: ${SERVICE_CMD[*]}"
service_install

cat <<EOF

Done.

1. In each browser above open chrome://extensions (edge://extensions, brave://extensions),
   enable Developer mode, click "Load unpacked" and pick:
     $EXT_DIR
   The extension must be loaded in every browser you want to use, separately.
   Its id must be $EXTENSION_ID; if the browser shows another id, re-run with --extension-id <id>.
2. Restart the browser if it was already running, then click Connect in the extension popup.
3. Add the server to your MCP client:
     {"mcpServers":{"chrome-mcp":{"type":"http","url":"$MCP_URL"}}}
   Claude Code: claude mcp add --scope user --transport http chrome-mcp $MCP_URL
EOF
