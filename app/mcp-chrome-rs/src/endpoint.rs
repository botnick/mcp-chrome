//! Where `mcp-chrome host` finds the hub, on every OS.
//!
//! Transport: loopback TCP on an ephemeral port. `serve` writes `{port, secret, pid}` to an
//! owner-only *endpoint file* in the per-user runtime dir; `host` reads it, connects, and
//! must present the secret in its first frame before the hub treats the connection as a
//! browser. A different local user can reach the port but cannot read the secret, so cannot
//! attach. The same std-only code runs on macOS, Linux and Windows (no named-pipe or
//! unix-socket special cases).
//!
//! Runtime dir (owner-only):
//! - Unix: `$XDG_RUNTIME_DIR/mcp-chrome`, else `$TMPDIR/mcp-chrome-<uid>` — created/forced
//!   to 0700; the endpoint file is 0600.
//! - Windows: `%LOCALAPPDATA%\mcp-chrome` (inside the user profile, whose ACL already
//!   restricts it to the user, SYSTEM and Administrators).
//!
//! `MCP_CHROME_BRIDGE_FILE` overrides the endpoint file path (tests, side-by-side instances).

use serde_json::{json, Value};
use std::fs;
use std::io::{self, Write};
use std::path::{Path, PathBuf};

pub fn runtime_dir() -> PathBuf {
    #[cfg(windows)]
    {
        let base = std::env::var_os("LOCALAPPDATA")
            .filter(|v| !v.is_empty())
            .map(PathBuf::from)
            .unwrap_or_else(std::env::temp_dir);
        base.join("mcp-chrome")
    }
    #[cfg(not(windows))]
    {
        if let Some(rt) = std::env::var_os("XDG_RUNTIME_DIR").filter(|v| !v.is_empty()) {
            return PathBuf::from(rt).join("mcp-chrome");
        }
        std::env::temp_dir().join(format!("mcp-chrome-{}", crate::util::uid()))
    }
}

pub fn endpoint_file() -> PathBuf {
    match std::env::var_os("MCP_CHROME_BRIDGE_FILE").filter(|v| !v.is_empty()) {
        Some(p) => PathBuf::from(p),
        None => runtime_dir().join("bridge.json"),
    }
}

/// Create the file's directory. A directory we create, and the default runtime dir, are
/// forced owner-only on Unix; an existing parent of an overridden path is left alone.
pub fn ensure_private_dir(file: &Path) -> io::Result<()> {
    let Some(dir) = file.parent() else {
        return Ok(());
    };
    let existed = dir.exists();
    let mut b = fs::DirBuilder::new();
    b.recursive(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::DirBuilderExt;
        b.mode(0o700);
    }
    b.create(dir)?;
    #[cfg(unix)]
    if !existed || dir == runtime_dir() {
        use std::os::unix::fs::PermissionsExt;
        fs::set_permissions(dir, fs::Permissions::from_mode(0o700))?;
    }
    #[cfg(not(unix))]
    let _ = existed;
    Ok(())
}

/// Atomically publish the endpoint (write a private temp file, then rename over).
pub fn write(file: &Path, port: u16, secret: &str) -> io::Result<()> {
    ensure_private_dir(file)?;
    let tmp = file.with_extension(format!("tmp-{}", std::process::id()));
    let mut o = fs::OpenOptions::new();
    o.write(true).create(true).truncate(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        o.mode(0o600);
    }
    let body = json!({"port": port, "secret": secret, "pid": std::process::id()}).to_string();
    let mut f = o.open(&tmp)?;
    f.write_all(body.as_bytes())?;
    f.sync_all()?;
    drop(f);
    fs::rename(&tmp, file)
}

pub fn read(file: &Path) -> Option<(u16, String)> {
    let v: Value = serde_json::from_slice(&fs::read(file).ok()?).ok()?;
    let port = u16::try_from(v.get("port")?.as_u64()?).ok()?;
    let secret = v.get("secret")?.as_str()?.to_string();
    Some((port, secret))
}

/// Remove the endpoint file if it still belongs to this server (a newer server may have
/// replaced it).
pub fn remove_if_ours(file: &Path, secret: &str) {
    if read(file).is_some_and(|(_, s)| s == secret) {
        let _ = fs::remove_file(file);
    }
}

/// Constant-time comparison for the handshake secret.
pub fn secret_eq(a: &str, b: &str) -> bool {
    a.len() == b.len()
        && a.bytes()
            .zip(b.bytes())
            .fold(0u8, |acc, (x, y)| acc | (x ^ y))
            == 0
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn endpoint_roundtrip_and_permissions() {
        let dir = std::env::temp_dir().join(format!("mcp-chrome-ep-test-{}", std::process::id()));
        let file = dir.join("sub").join("bridge.json");
        write(&file, 4242, "s3cret").unwrap();
        assert_eq!(read(&file), Some((4242, "s3cret".to_string())));
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let fm = fs::metadata(&file).unwrap().permissions().mode() & 0o777;
            let dm = fs::metadata(file.parent().unwrap())
                .unwrap()
                .permissions()
                .mode()
                & 0o777;
            assert_eq!((fm, dm), (0o600, 0o700));
        }
        remove_if_ours(&file, "other");
        assert!(file.exists());
        remove_if_ours(&file, "s3cret");
        assert!(!file.exists());
        fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn secret_comparison() {
        assert!(secret_eq("abc", "abc"));
        assert!(!secret_eq("abc", "abd"));
        assert!(!secret_eq("abc", "abcd"));
    }
}
