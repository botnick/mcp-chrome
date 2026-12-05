//! Small helpers: randomness, ids, base64, paths, time.

use std::path::PathBuf;
use std::time::{SystemTime, UNIX_EPOCH};

#[cfg(unix)]
extern "C" {
    fn getuid() -> u32;
}

#[cfg(unix)]
pub fn uid() -> u32 {
    // SAFETY: getuid has no preconditions and cannot fail.
    unsafe { getuid() }
}

#[cfg(windows)]
#[link(name = "advapi32")]
extern "system" {
    // RtlGenRandom: the OS CSPRNG, available on every supported Windows.
    fn SystemFunction036(buf: *mut u8, len: u32) -> u8;
}

fn os_random(buf: &mut [u8]) -> bool {
    #[cfg(windows)]
    {
        // SAFETY: buf is a valid, writable slice of the given length.
        unsafe { SystemFunction036(buf.as_mut_ptr(), buf.len() as u32) != 0 }
    }
    #[cfg(not(windows))]
    {
        use std::io::Read;
        std::fs::File::open("/dev/urandom")
            .and_then(|mut f| f.read_exact(buf))
            .is_ok()
    }
}

pub fn random_bytes<const N: usize>() -> [u8; N] {
    let mut buf = [0u8; N];
    if !os_random(&mut buf) {
        // Practically unreachable; fall back to std's randomly keyed SipHash.
        use std::hash::{BuildHasher, Hasher};
        for chunk in buf.chunks_mut(8) {
            let mut h = std::collections::hash_map::RandomState::new().build_hasher();
            h.write_u128(now_nanos());
            let v = h.finish().to_le_bytes();
            chunk.copy_from_slice(&v[..chunk.len()]);
        }
    }
    buf
}

/// RFC 4122 version-4 UUID string.
pub fn uuid_v4() -> String {
    let mut b = random_bytes::<16>();
    b[6] = (b[6] & 0x0f) | 0x40;
    b[8] = (b[8] & 0x3f) | 0x80;
    let h = hex(&b);
    format!(
        "{}-{}-{}-{}-{}",
        &h[0..8],
        &h[8..12],
        &h[12..16],
        &h[16..20],
        &h[20..32]
    )
}

pub fn hex(bytes: &[u8]) -> String {
    const D: &[u8; 16] = b"0123456789abcdef";
    let mut s = String::with_capacity(bytes.len() * 2);
    for b in bytes {
        s.push(D[(b >> 4) as usize] as char);
        s.push(D[(b & 15) as usize] as char);
    }
    s
}

fn now_nanos() -> u128 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0)
}

/// Milliseconds since the epoch (JS `Date.now()`).
pub fn now_ms() -> u128 {
    now_nanos() / 1_000_000
}

pub fn home_dir() -> PathBuf {
    let var = if cfg!(windows) { "USERPROFILE" } else { "HOME" };
    std::env::var_os(var)
        .filter(|h| !h.is_empty())
        .map(PathBuf::from)
        .unwrap_or_else(std::env::temp_dir)
}

/// The user's Downloads folder without a dirs crate: `%USERPROFILE%\Downloads` on Windows;
/// on Linux `$XDG_DOWNLOAD_DIR` or the entry in `~/.config/user-dirs.dirs`; else `~/Downloads`.
pub fn downloads_dir() -> PathBuf {
    let home = home_dir();
    if cfg!(target_os = "linux") {
        if let Some(d) = std::env::var_os("XDG_DOWNLOAD_DIR").filter(|v| !v.is_empty()) {
            return PathBuf::from(d);
        }
        let cfg = std::env::var_os("XDG_CONFIG_HOME")
            .filter(|v| !v.is_empty())
            .map(PathBuf::from)
            .unwrap_or_else(|| home.join(".config"));
        if let Some(d) = std::fs::read_to_string(cfg.join("user-dirs.dirs"))
            .ok()
            .and_then(|s| parse_user_dirs(&s, &home))
        {
            return d;
        }
    }
    home.join("Downloads")
}

fn parse_user_dirs(s: &str, home: &std::path::Path) -> Option<PathBuf> {
    let line = s
        .lines()
        .find(|l| l.trim_start().starts_with("XDG_DOWNLOAD_DIR="))?;
    let v = line.split_once('=')?.1.trim().trim_matches('"');
    match v.strip_prefix("$HOME") {
        Some(rest) => Some(home.join(rest.trim_start_matches('/'))),
        None if v.starts_with('/') => Some(PathBuf::from(v)),
        None => None,
    }
}

fn is_sep(c: char) -> bool {
    c == '/' || c == '\\'
}

/// Node's `path.basename`: last component after stripping trailing separators. Both `/` and
/// `\` separate, on every OS, so a name can never smuggle in a directory.
pub fn basename(p: &str) -> &str {
    let t = p.trim_end_matches(is_sep);
    match t.rfind(is_sep) {
        Some(i) => &t[i + 1..],
        None => t,
    }
}

/// A file name that cannot escape its directory (`basename`, never `.`/`..`/empty/drive).
pub fn safe_file_name(p: &str) -> Option<&str> {
    match basename(p) {
        "" | "." | ".." => None,
        n if n.contains(':') && cfg!(windows) => None,
        n => Some(n),
    }
}

const B64: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

pub fn b64_encode(data: &[u8]) -> String {
    let mut out = String::with_capacity(data.len().div_ceil(3) * 4);
    for c in data.chunks(3) {
        let n = (u32::from(c[0]) << 16)
            | (u32::from(*c.get(1).unwrap_or(&0)) << 8)
            | u32::from(*c.get(2).unwrap_or(&0));
        out.push(B64[(n >> 18) as usize & 63] as char);
        out.push(B64[(n >> 12) as usize & 63] as char);
        out.push(if c.len() > 1 {
            B64[(n >> 6) as usize & 63] as char
        } else {
            '='
        });
        out.push(if c.len() > 2 {
            B64[n as usize & 63] as char
        } else {
            '='
        });
    }
    out
}

/// Lenient decoder with Node `Buffer.from(s, 'base64')` semantics: accepts the standard and
/// URL-safe alphabets, ignores whitespace/unknown characters, stops at the first `=`.
pub fn b64_decode(s: &str) -> Vec<u8> {
    let mut out = Vec::with_capacity(s.len() / 4 * 3);
    let (mut acc, mut bits) = (0u32, 0u32);
    for &c in s.as_bytes() {
        let v = match c {
            b'A'..=b'Z' => c - b'A',
            b'a'..=b'z' => c - b'a' + 26,
            b'0'..=b'9' => c - b'0' + 52,
            b'+' | b'-' => 62,
            b'/' | b'_' => 63,
            b'=' => break,
            _ => continue,
        };
        acc = (acc << 6) | u32::from(v);
        bits += 6;
        if bits >= 8 {
            bits -= 8;
            out.push((acc >> bits) as u8);
            acc &= (1 << bits) - 1;
        }
    }
    out
}

/// Strip a `data:<mime>;base64,` prefix (Node: `/^data:.*?;base64,/`).
pub fn strip_data_url(s: &str) -> &str {
    if let Some(rest) = s.strip_prefix("data:") {
        if let Some(i) = rest.find(";base64,") {
            return &rest[i + 8..];
        }
    }
    s
}

/// Locate an executable on PATH.
pub fn which(name: &str) -> Option<PathBuf> {
    let path = std::env::var_os("PATH")?;
    let exe = format!("{name}{}", std::env::consts::EXE_SUFFIX);
    std::env::split_paths(&path)
        .map(|d| d.join(&exe))
        .find(|p| p.is_file())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn base64_roundtrip_and_lenient() {
        for data in [&b""[..], b"f", b"fo", b"foo", b"foob", b"fooba", b"foobar"] {
            assert_eq!(b64_decode(&b64_encode(data)), data);
        }
        assert_eq!(b64_encode(b"foobar"), "Zm9vYmFy");
        assert_eq!(b64_decode("Zm9v\nYmE"), b"fooba");
        assert_eq!(b64_decode("_-8"), vec![0xff, 0xef]);
        assert_eq!(b64_decode("Zg==garbage"), b"f");
        assert_eq!(strip_data_url("data:image/png;base64,QUJD"), "QUJD");
        assert_eq!(strip_data_url("QUJD"), "QUJD");
    }

    #[test]
    fn basename_like_node() {
        assert_eq!(basename("/a/b/c.png"), "c.png");
        assert_eq!(basename("a/b/"), "b");
        assert_eq!(basename("x"), "x");
        assert_eq!(safe_file_name("../.."), None);
        assert_eq!(safe_file_name("../../etc/passwd"), Some("passwd"));
        assert_eq!(safe_file_name(""), None);
        assert_eq!(basename("a\\b\\c.txt"), "c.txt");
        let home = std::path::Path::new("/h");
        assert_eq!(
            parse_user_dirs("# x\nXDG_DOWNLOAD_DIR=\"$HOME/Dl\"\n", home),
            Some(PathBuf::from("/h/Dl"))
        );
    }

    #[test]
    fn uuid_shape() {
        let u = uuid_v4();
        assert_eq!(u.len(), 36);
        assert_eq!(&u[14..15], "4");
        assert_ne!(uuid_v4(), u);
    }
}
