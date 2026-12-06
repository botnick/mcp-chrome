//! File operations the extension asks the host to do (`file_operation` messages), ported
//! from native-server/src/file-handler.ts: prepareFile (URL / base64 / existing path),
//! readBase64File, cleanupFile.

use crate::hub::truthy;
use crate::util::{self, b64_decode, b64_encode, safe_file_name};
use serde_json::{json, Value};
use std::fs;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::time::{Duration, SystemTime};

/// `<tmp>/chrome-mcp-uploads`, as before.
pub fn uploads_dir() -> PathBuf {
    std::env::temp_dir().join("chrome-mcp-uploads")
}

fn ok_file(path: &Path, size: u64) -> Value {
    json!({
        "success": true,
        "filePath": path.to_string_lossy(),
        "fileName": path.file_name().map(|n| n.to_string_lossy()).unwrap_or_default(),
        "size": size,
    })
}

fn err(e: impl std::fmt::Display) -> Value {
    json!({"success": false, "error": e.to_string()})
}

fn str_field<'a>(p: &'a Value, k: &str) -> Option<&'a str> {
    p.get(k).filter(|v| truthy(v)).and_then(Value::as_str)
}

/// `None` mirrors the Node handler returning `undefined` (prepareFile with nothing to do).
pub fn handle(p: &Value) -> Option<Value> {
    let action = p.get("action").and_then(Value::as_str).unwrap_or("");
    Some(match action {
        "prepareFile" => {
            let name = str_field(p, "fileName");
            if let Some(url) = str_field(p, "fileUrl") {
                download(url, name)
                    .unwrap_or_else(|e| err(format!("Failed to download file from URL: {e}")))
            } else if let Some(b64) = str_field(p, "base64Data") {
                save_base64(b64, name)
                    .unwrap_or_else(|e| err(format!("Failed to save base64 file: {e}")))
            } else {
                // Nothing to prepare: no payload, like the Node handler returning undefined.
                let path = str_field(p, "filePath")?;
                verify(Path::new(path))
                    .unwrap_or_else(|e| err(format!("Failed to verify file: {e}")))
            }
        }
        "readBase64File" => match str_field(p, "filePath") {
            None => err("filePath is required"),
            Some(path) => {
                // optional chunk: offset (default 0) and length (bytes); without length the whole file
                let slice = p
                    .get("length")
                    .and_then(Value::as_u64)
                    .map(|len| (p.get("offset").and_then(Value::as_u64).unwrap_or(0), len));
                read_base64(Path::new(path), slice)
                    .unwrap_or_else(|e| err(format!("Failed to read file: {e}")))
            }
        },
        "cleanupFile" => match str_field(p, "filePath") {
            None => err("filePath is required"),
            Some(path) => cleanup(Path::new(path)),
        },
        other => err(format!("Unknown file action: {other}")),
    })
}

fn write_new(dir: &Path, name: &str, data: &[u8]) -> std::io::Result<PathBuf> {
    fs::create_dir_all(dir)?;
    let path = dir.join(name);
    fs::write(&path, data)?;
    Ok(path)
}

fn save_base64(b64: &str, name: Option<&str>) -> Result<Value, String> {
    sweep_old_uploads();
    let data = b64_decode(util::strip_data_url(b64));
    let name = name
        .and_then(safe_file_name)
        .map(str::to_string)
        .unwrap_or_else(|| format!("upload-{}.bin", util::now_ms()));
    let path = write_new(&uploads_dir(), &name, &data).map_err(|e| e.to_string())?;
    Ok(ok_file(&path, data.len() as u64))
}

fn file_name_from_url(url: &str) -> String {
    let rest = url.split_once("://").map(|(_, r)| r).unwrap_or("");
    let path = rest.find('/').map(|i| &rest[i..]).unwrap_or("/");
    let path = path.split(['?', '#']).next().unwrap_or("");
    let base = util::basename(path);
    let rnd4 = util::hex(&util::random_bytes::<4>());
    if !base.is_empty() && base != "." && base != ".." {
        return match base.rfind('.').filter(|&i| i > 0) {
            Some(i) => format!("{}-{rnd4}{}", &base[..i], &base[i..]),
            None => format!("{base}-{rnd4}"),
        };
    }
    format!("upload-{}.bin", util::hex(&util::random_bytes::<8>()))
}

/// Downloads with the system `curl` (present on macOS, Linux distros and Windows 10+), which
/// brings TLS, redirects and proxies without linking a TLS stack into the server.
fn download(url: &str, name: Option<&str>) -> Result<Value, String> {
    if !(url.starts_with("http://") || url.starts_with("https://")) {
        return Err("Only absolute http(s) URLs are supported".into());
    }
    let name = name
        .and_then(safe_file_name)
        .map(str::to_string)
        .unwrap_or_else(|| file_name_from_url(url));
    sweep_old_uploads();
    let dir = uploads_dir();
    fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    let path = dir.join(name);
    let out = Command::new("curl")
        .args(["-fsSL", "--proto", "=http,https", "--max-time", "120", "-o"])
        .arg(&path)
        .arg(url)
        .stdin(Stdio::null())
        .output()
        .map_err(|e| format!("could not run curl: {e}"))?;
    if !out.status.success() {
        let _ = fs::remove_file(&path);
        return Err(format!(
            "Failed to download file: {}",
            String::from_utf8_lossy(&out.stderr).trim()
        ));
    }
    let size = fs::metadata(&path).map_err(|e| e.to_string())?.len();
    Ok(ok_file(&path, size))
}

fn verify(path: &Path) -> Result<Value, String> {
    let meta =
        fs::metadata(path).map_err(|_| format!("File does not exist: {}", path.display()))?;
    if !meta.is_file() {
        return Err(format!("Path is not a file: {}", path.display()));
    }
    fs::File::open(path).map_err(|e| e.to_string())?;
    Ok(ok_file(path, meta.len()))
}

/// Whole file, or the slice `[offset, offset + length)` when the caller asks for one: a
/// host-to-browser native message is limited to 1 MB, so a big file is read in chunks.
fn read_base64(path: &Path, slice: Option<(u64, u64)>) -> Result<Value, String> {
    use std::io::{Read, Seek, SeekFrom};
    let meta =
        fs::metadata(path).map_err(|_| format!("File does not exist: {}", path.display()))?;
    if !meta.is_file() {
        return Err(format!("Path is not a file: {}", path.display()));
    }
    let data = match slice {
        None => fs::read(path).map_err(|e| e.to_string())?,
        Some((offset, length)) => {
            let mut f = fs::File::open(path).map_err(|e| e.to_string())?;
            f.seek(SeekFrom::Start(offset)).map_err(|e| e.to_string())?;
            let mut buf = Vec::new();
            f.take(length)
                .read_to_end(&mut buf)
                .map_err(|e| e.to_string())?;
            buf
        }
    };
    let mut v = ok_file(path, meta.len());
    v["base64Data"] = json!(b64_encode(&data));
    if let Some((offset, _)) = slice {
        v["offset"] = json!(offset);
        v["length"] = json!(data.len());
        v["eof"] = json!(offset + data.len() as u64 >= meta.len());
    }
    Ok(v)
}

/// Only files directly inside the uploads dir may be removed (checked on the resolved
/// path, so `..` and prefix tricks like `chrome-mcp-uploads-evil/` are refused).
fn cleanup(path: &Path) -> Value {
    let dir = fs::canonicalize(uploads_dir()).unwrap_or_else(|_| uploads_dir());
    let inside = path
        .parent()
        .and_then(|p| fs::canonicalize(p).ok())
        .is_some_and(|p| p.starts_with(&dir))
        && path.file_name().is_some_and(|n| n != "..");
    if !inside {
        return err("Can only cleanup files in temp directory");
    }
    match fs::remove_file(path) {
        Ok(()) => {}
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
        Err(e) => return err(format!("Failed to cleanup file: {e}")),
    }
    // a spilled upload lives in its own `spill-*` directory: remove it with its file
    if let Some(parent) = path.parent() {
        if parent
            .file_name()
            .is_some_and(|n| n.to_string_lossy().starts_with("spill-"))
        {
            let _ = fs::remove_dir(parent);
        }
    }
    json!({"success": true, "message": "File cleaned up successfully"})
}

/// Write an oversized base64 upload to a private temp file so the tool call can carry a
/// path instead (see `mcp::spill_large_upload`). The file keeps the caller's `fileName`
/// because the page sees the uploaded file's base name.
pub fn spill_base64(b64: &str, name: Option<&str>) -> std::io::Result<PathBuf> {
    sweep_old_uploads();
    let name = name.and_then(safe_file_name).unwrap_or("uploaded-file");
    let dir = uploads_dir().join(format!("spill-{}", util::hex(&util::random_bytes::<8>())));
    write_new(&dir, name, &b64_decode(util::strip_data_url(b64)))
}

/// Remove uploads older than an hour: spill directories and files prepared from a URL or base64.
/// A debugger upload leaves its file in place, because the page reads it only when it submits.
fn sweep_old_uploads() {
    let Ok(entries) = fs::read_dir(uploads_dir()) else {
        return;
    };
    let hour = Duration::from_secs(3600);
    for e in entries.flatten() {
        let old = e
            .metadata()
            .and_then(|m| m.modified())
            .ok()
            .and_then(|t| SystemTime::now().duration_since(t).ok())
            .is_some_and(|age| age > hour);
        if !old {
            continue;
        }
        if e.file_name().to_string_lossy().starts_with("spill-") {
            let _ = fs::remove_dir_all(e.path());
        } else if e.file_type().is_ok_and(|t| t.is_file()) {
            let _ = fs::remove_file(e.path());
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn url_file_names() {
        let n = file_name_from_url("https://x.test/a/photo.png?x=1");
        assert!(n.starts_with("photo-") && n.ends_with(".png"), "{n}");
        assert!(file_name_from_url("https://x.test/").starts_with("upload-"));
        assert!(file_name_from_url("https://x.test").starts_with("upload-"));
    }

    #[test]
    fn cleanup_refuses_outside_paths() {
        assert_eq!(cleanup(Path::new("/etc/hosts"))["success"], json!(false));
        let sneaky = uploads_dir().join("../chrome-mcp-uploads-evil/x");
        assert_eq!(cleanup(&sneaky)["success"], json!(false));
    }

    #[test]
    fn base64_prepare_and_cleanup() {
        let r = handle(&json!({"action":"prepareFile","base64Data":"data:text/plain;base64,aGk=","fileName":"../t-mcp-unit.txt"})).unwrap();
        assert_eq!(r["success"], json!(true), "{r}");
        assert_eq!(r["size"], json!(2));
        let p = r["filePath"].as_str().unwrap().to_string();
        let expected = Path::new("chrome-mcp-uploads").join("t-mcp-unit.txt");
        assert!(Path::new(&p).ends_with(&expected), "{p}");
        let chunk =
            handle(&json!({"action":"readBase64File","filePath":p,"offset":1,"length":1})).unwrap();
        assert_eq!(chunk["offset"], json!(1));
        assert_eq!(chunk["length"], json!(1));
        let rb = handle(&json!({"action":"readBase64File","filePath":p})).unwrap();
        assert_eq!(rb["base64Data"], json!("aGk="));
        assert_eq!(
            handle(&json!({"action":"cleanupFile","filePath":p})).unwrap()["success"],
            json!(true)
        );
        assert!(!Path::new(&p).exists());
        assert!(handle(&json!({"action":"prepareFile"})).is_none());
        assert_eq!(
            handle(&json!({"action":"nope"})).unwrap()["error"],
            json!("Unknown file action: nope")
        );
    }

    #[test]
    fn verify_reports_missing() {
        let r = handle(&json!({"action":"prepareFile","filePath":"/definitely/not/here"})).unwrap();
        assert_eq!(r["success"], json!(false));
    }
}
