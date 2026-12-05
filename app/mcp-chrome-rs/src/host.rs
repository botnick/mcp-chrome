//! `mcp-chrome host`: what Chrome spawns on `connectNative`. Reads the hub endpoint file,
//! connects over loopback, sends one handshake frame (the endpoint secret + the calling
//! extension's origin), then is a dumb byte pipe: stdin -> hub, hub -> stdout (both sides
//! use the same framing; std's stdin/stdout are raw bytes on every OS, no CRLF translation).
//!
//! It never runs a server itself. If the hub is unreachable after the retry window it exits
//! non-zero, Chrome reports the port as disconnected, and the extension's reconnect logic
//! tries again later, so a rival server can never be started by construction.

use crate::{endpoint, frame, hub};
use serde_json::json;
use std::io::{self, Read, Write};
use std::net::TcpStream;
use std::path::Path;
use std::process::exit;
use std::thread;
use std::time::{Duration, Instant};

fn try_connect(file: &Path) -> Option<(TcpStream, String)> {
    let (port, secret) = endpoint::read(file)?;
    let addr = std::net::SocketAddr::from(([127, 0, 0, 1], port));
    let s = TcpStream::connect_timeout(&addr, Duration::from_millis(500)).ok()?;
    Some((s, secret))
}

fn connect(file: &Path, window: Duration) -> Option<(TcpStream, String)> {
    // The hub may be mid-restart (launchd/systemd bring `serve` back quickly): retry briefly.
    let start = Instant::now();
    loop {
        if let Some(c) = try_connect(file) {
            return Some(c);
        }
        if start.elapsed() >= window {
            return None;
        }
        thread::sleep(Duration::from_millis(100));
    }
}

fn pump(mut from: impl Read, mut to: impl Write) {
    let mut buf = vec![0u8; 64 * 1024];
    loop {
        match from.read(&mut buf) {
            Ok(0) => break,
            Ok(n) => {
                if to.write_all(&buf[..n]).and_then(|_| to.flush()).is_err() {
                    break;
                }
            }
            Err(e) if e.kind() == io::ErrorKind::Interrupted => {}
            Err(_) => break,
        }
    }
}

/// `origin` is Chrome's `chrome-extension://<id>/` argument, if any.
pub fn run(origin: Option<&str>) -> ! {
    let file = endpoint::endpoint_file();
    let window = std::env::var("MCP_CHROME_CONNECT_TIMEOUT_MS")
        .ok()
        .and_then(|v| v.parse().ok())
        .map(Duration::from_millis)
        .unwrap_or(Duration::from_secs(10));
    let Some((mut sock, secret)) = connect(&file, window) else {
        eprintln!(
            "mcp-chrome host: hub not reachable via {} (is `mcp-chrome serve` running?)",
            file.display()
        );
        exit(1);
    };
    let _ = sock.set_nodelay(true);
    let origin = origin.and_then(hub::normalize_extension_origin);
    let hello = json!({"type": hub::HELLO_TYPE, "secret": secret, "origin": origin}).to_string();
    if sock.write_all(&frame::encode(hello.as_bytes())).is_err() {
        exit(1);
    }
    let Ok(sock_out) = sock.try_clone() else {
        exit(1)
    };
    // hub -> extension. Hub went away => exit so the extension sees the port drop and reconnects.
    thread::spawn(move || {
        pump(sock_out, io::stdout().lock());
        exit(0);
    });
    // extension -> hub. Extension closed the port => done.
    pump(io::stdin().lock(), &sock);
    exit(0);
}
