//! Chrome native-messaging host for mcp-chrome.
//!
//! Chrome spawns this process on `connectNative`. If the standalone server (`cli.js serve`)
//! is listening on its bridge socket, we become a dumb byte pipe: stdin -> socket and
//! socket -> stdout. Both sides use the same native-messaging framing, so no parsing is
//! needed. If the socket is unreachable we exec the legacy Node host (`run_host.sh`) with
//! CHROME_MCP_NO_BRIDGE=1 so the in-process server takes over, exactly like `index.js` did.

use std::io::{self, Read, Write};
use std::os::unix::net::UnixStream;
use std::os::unix::process::CommandExt;
use std::path::PathBuf;
use std::process::{exit, Command};
use std::thread;
use std::time::Duration;

fn socket_path() -> PathBuf {
    // Mirrors resolveBridgeSocketPath() in native-server/src/bridge/framing.ts
    if let Some(rt) = std::env::var_os("XDG_RUNTIME_DIR").filter(|v| !v.is_empty()) {
        return PathBuf::from(rt).join("mcp-chrome").join("bridge.sock");
    }
    let uid = unsafe { getuid() };
    std::env::temp_dir().join(format!("mcp-chrome-{uid}")).join("bridge.sock")
}

extern "C" {
    fn getuid() -> u32;
}

fn connect(path: &PathBuf) -> Option<UnixStream> {
    // The hub may be mid-restart; retry briefly (~10s: launchd restarts serve quickly; falling back early would start a rival server on the same port).
    for _ in 0..100 {
        if let Ok(s) = UnixStream::connect(path) {
            return Some(s);
        }
        thread::sleep(Duration::from_millis(100));
    }
    None
}

fn fallback_legacy() -> ! {
    let exe = std::env::current_exe().unwrap_or_default();
    let dir = exe.parent().map(PathBuf::from).unwrap_or_default();
    let candidates = [
        dir.join("run_host.sh"),
        dir.join("../app/native-server/dist/run_host.sh"),
    ];
    for c in candidates.iter().filter(|c| c.exists()) {
        let err = Command::new(c).args(std::env::args_os().skip(1)).env("CHROME_MCP_NO_BRIDGE", "1").exec();
        eprintln!("mcp-chrome-host: exec {} failed: {err}", c.display());
    }
    exit(1);
}

fn pump(mut from: impl Read, mut to: impl Write) {
    let mut buf = [0u8; 64 * 1024];
    loop {
        match from.read(&mut buf) {
            Ok(0) | Err(_) => break,
            Ok(n) => {
                if to.write_all(&buf[..n]).and_then(|_| to.flush()).is_err() {
                    break;
                }
            }
        }
    }
}

fn main() {
    let Some(sock) = connect(&socket_path()) else { fallback_legacy() };
    let sock_out = sock.try_clone().unwrap_or_else(|_| exit(1));

    // hub -> extension. Hub went away => exit so the extension sees the port drop and reconnects.
    thread::spawn(move || {
        pump(sock_out, io::stdout().lock());
        exit(0);
    });
    // extension -> hub. Extension closed the port => we're done.
    pump(io::stdin().lock(), &sock);
    exit(0);
}
