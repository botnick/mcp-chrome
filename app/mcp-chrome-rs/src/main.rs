//! mcp-chrome: one small binary for the whole local side of mcp-chrome.
//!
//! - `mcp-chrome serve [--port N]`: the long-lived process. MCP over streamable HTTP on
//!   127.0.0.1:N (default 12306) plus the bridge hub the browser connects to.
//! - `mcp-chrome host`, or any invocation whose first argument is `chrome-extension://…`
//!   (how Chrome launches a native-messaging host): pipe stdin/stdout to the hub.
//! - `mcp-chrome stdio [--url URL]`: MCP over stdio, proxying tool calls to `serve`.

mod endpoint;
mod files;
mod frame;
mod host;
mod http;
mod hub;
mod mcp;
mod server;
mod stdio;
mod util;

use std::net::TcpListener;
use std::process::exit;
use std::sync::OnceLock;
use std::thread;

const DEFAULT_PORT: u16 = 12306;
const DEFAULT_TOOL_TIMEOUT_MS: u64 = 120_000;

fn usage() -> ! {
    eprintln!(
        "mcp-chrome {} (tool schemas: {} tools, {})\n\n\
         Usage:\n  \
         mcp-chrome serve [--port N] [--session-idle-secs N]  MCP HTTP server + browser bridge (default port {DEFAULT_PORT})\n  \
         mcp-chrome host                 native-messaging host (Chrome runs it with chrome-extension://…)\n  \
         mcp-chrome stdio [--url URL]    MCP over stdio, forwarding to the HTTP server\n  \
         mcp-chrome --version",
        env!("CARGO_PKG_VERSION"),
        mcp::TOOLS_COUNT,
        mcp::TOOLS_HASH
    );
    exit(2)
}

fn flag_value(args: &[String], long: &str, short: &str) -> Option<String> {
    let mut it = args.iter();
    while let Some(a) = it.next() {
        if a == long || a == short {
            return it.next().cloned();
        }
        if let Some(v) = a.strip_prefix(&format!("{long}=")) {
            return Some(v.to_string());
        }
    }
    None
}

fn main() {
    let args: Vec<String> = std::env::args().skip(1).collect();
    // Chrome: `<binary> chrome-extension://<id>/ [--parent-window=<n>]` (the manifest cannot
    // pass a subcommand); Firefox would pass the manifest path and extension id.
    if let Some(origin) = args
        .first()
        .filter(|a| a.starts_with("chrome-extension://"))
    {
        host::run(Some(origin));
    }
    match args.first().map(String::as_str) {
        Some("serve") => serve(&args[1..]),
        Some("host") => host::run(args.get(1).map(String::as_str)),
        Some("stdio") => {
            let url = flag_value(&args[1..], "--url", "-u")
                .or_else(|| std::env::var("MCP_CHROME_URL").ok())
                .unwrap_or_else(|| format!("http://127.0.0.1:{DEFAULT_PORT}/mcp"));
            stdio::run(&url)
        }
        Some("--version" | "-V" | "version") => {
            println!(
                "mcp-chrome {} (tool schemas: {} tools, {})",
                env!("CARGO_PKG_VERSION"),
                mcp::TOOLS_COUNT,
                mcp::TOOLS_HASH
            );
        }
        _ => usage(),
    }
}

fn serve(args: &[String]) {
    // Like the Node server: an invalid --port falls back to the default.
    let port = flag_value(args, "--port", "-p")
        .and_then(|p| p.parse::<u16>().ok())
        .filter(|p| *p > 0)
        .unwrap_or(DEFAULT_PORT);
    let tool_timeout_ms = std::env::var("MCP_CHROME_TOOL_TIMEOUT_MS")
        .ok()
        .and_then(|v| v.parse().ok())
        .unwrap_or(DEFAULT_TOOL_TIMEOUT_MS);

    let session_idle = flag_value(args, "--session-idle-secs", "")
        .or_else(|| std::env::var("MCP_CHROME_SESSION_IDLE_SECS").ok())
        .and_then(|v| v.parse::<u64>().ok())
        .filter(|s| *s > 0)
        .map(std::time::Duration::from_secs)
        .unwrap_or(server::SESSION_IDLE);

    // The HTTP port is the single-instance lock: bind it before publishing the hub endpoint.
    let http = TcpListener::bind(("127.0.0.1", port)).unwrap_or_else(|e| {
        eprintln!("mcp-chrome: failed to listen on 127.0.0.1:{port}: {e}");
        exit(1)
    });
    let hub = hub::Hub::new(port, endpoint::endpoint_file());
    let bridge = hub.bind().unwrap_or_else(|e| {
        eprintln!(
            "mcp-chrome: failed to start bridge ({}): {e}",
            hub.endpoint_path().display()
        );
        exit(1)
    });
    install_shutdown(hub.endpoint_path().to_path_buf(), hub.secret().to_string());

    eprintln!("mcp-chrome: MCP server listening on http://127.0.0.1:{port}/mcp");
    eprintln!(
        "mcp-chrome: bridge endpoint {} ({} tools, schemas {})",
        hub.endpoint_path().display(),
        mcp::TOOLS_COUNT,
        mcp::TOOLS_HASH
    );

    let h = hub.clone();
    thread::Builder::new()
        .name("hub".into())
        .stack_size(128 * 1024)
        .spawn(move || h.serve(bridge))
        .expect("spawn hub thread");
    server::Server::new(hub, tool_timeout_ms, session_idle).serve(http);
}

// ------------------------------------------------------------------ graceful shutdown

/// (endpoint file, secret): the endpoint file is removed on shutdown if still ours, so a
/// restarting host does not dial a dead port for its whole retry window.
static SHUTDOWN: OnceLock<(std::path::PathBuf, String)> = OnceLock::new();

#[cfg_attr(unix, allow(dead_code))]
fn shutdown_cleanup() {
    if let Some((file, secret)) = SHUTDOWN.get() {
        endpoint::remove_if_ours(file, secret);
    }
}

#[cfg(unix)]
fn install_shutdown(file: std::path::PathBuf, secret: String) {
    use std::os::unix::ffi::OsStrExt;
    use std::sync::atomic::{AtomicPtr, Ordering};
    extern "C" {
        fn signal(sig: i32, handler: extern "C" fn(i32)) -> usize;
        fn unlink(path: *const std::ffi::c_char) -> i32;
        fn _exit(code: i32) -> !;
    }
    // Only async-signal-safe work in the handler: unlink a pre-built C path, then _exit.
    // Unconditional unlink is safe: no other server can own the file while we hold the
    // HTTP port.
    static PATH: AtomicPtr<std::ffi::c_char> = AtomicPtr::new(std::ptr::null_mut());
    extern "C" fn on_signal(_: i32) {
        let p = PATH.load(Ordering::Acquire);
        // SAFETY: p is null or a leaked, NUL-terminated CString; unlink/_exit are
        // async-signal-safe.
        unsafe {
            if !p.is_null() {
                unlink(p);
            }
            _exit(0)
        }
    }
    if let Ok(c) = std::ffi::CString::new(file.as_os_str().as_bytes()) {
        PATH.store(c.into_raw(), Ordering::Release);
    }
    let _ = SHUTDOWN.set((file, secret));
    // SAFETY: installing a handler for SIGINT(2)/SIGTERM(15) (same numbers on Linux and macOS).
    unsafe {
        signal(2, on_signal);
        signal(15, on_signal);
    }
}

#[cfg(windows)]
fn install_shutdown(file: std::path::PathBuf, secret: String) {
    #[link(name = "kernel32")]
    extern "system" {
        fn SetConsoleCtrlHandler(handler: Option<extern "system" fn(u32) -> i32>, add: i32) -> i32;
    }
    // Ctrl-C, Ctrl-Break, console close, logoff, shutdown: clean up and exit. Windows runs
    // the handler on its own thread, so ordinary code is fine here.
    extern "system" fn on_ctrl(_: u32) -> i32 {
        shutdown_cleanup();
        std::process::exit(0)
    }
    let _ = SHUTDOWN.set((file, secret));
    // SAFETY: registers a valid handler function.
    unsafe {
        SetConsoleCtrlHandler(Some(on_ctrl), 1);
    }
}
