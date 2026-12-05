//! File operations the extension asks the host to do (`file_operation` messages), ported
//! from native-server/src/file-handler.ts: prepareFile (URL / base64 / existing path),
//! readBase64File, cleanupFile, analyzeTrace.

use crate::hub::truthy;
use crate::util::{self, b64_decode, b64_encode, safe_file_name};
use serde_json::{json, Map, Value};
use std::fs;
use std::io::Read;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::time::{Duration, Instant, SystemTime};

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
            Some(path) => read_base64(Path::new(path))
                .unwrap_or_else(|e| err(format!("Failed to read file: {e}"))),
        },
        "cleanupFile" => match str_field(p, "filePath") {
            None => err("filePath is required"),
            Some(path) => cleanup(Path::new(path)),
        },
        "analyzeTrace" => {
            match str_field(p, "traceFilePath").or_else(|| str_field(p, "filePath")) {
                None => err("traceFilePath is required"),
                Some(path) => match analyze_trace(path, str_field(p, "insightName")) {
                    Ok(Value::Object(mut m)) => {
                        let mut out = Map::new();
                        out.insert("success".into(), json!(true));
                        out.append(&mut m);
                        Value::Object(out)
                    }
                    Ok(_) => err("trace analyzer returned no object"),
                    Err(e) => err(e),
                },
            }
        }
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

fn read_base64(path: &Path) -> Result<Value, String> {
    let meta =
        fs::metadata(path).map_err(|_| format!("File does not exist: {}", path.display()))?;
    if !meta.is_file() {
        return Err(format!("Path is not a file: {}", path.display()));
    }
    let data = fs::read(path).map_err(|e| e.to_string())?;
    let mut v = ok_file(path, meta.len());
    v["base64Data"] = json!(b64_encode(&data));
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

/// Remove spill directories older than an hour.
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
        if old && e.file_name().to_string_lossy().starts_with("spill-") {
            let _ = fs::remove_dir_all(e.path());
        }
    }
}

// ---------------------------------------------------------------------------------------
// Performance trace analysis: the only piece that still needs Node. The DevTools trace
// engine (chrome-devtools-frontend) is a large JS library; it runs in a short-lived Node
// process spawned on demand, so there is no idle cost.
// ---------------------------------------------------------------------------------------

const TRACE_TIMEOUT: Duration = Duration::from_secs(300);

fn find_node() -> Option<PathBuf> {
    if let Some(p) = std::env::var_os("MCP_CHROME_NODE").filter(|v| !v.is_empty()) {
        return Some(PathBuf::from(p));
    }
    if let Some(p) = util::which("node") {
        return Some(p);
    }
    // launchd/Chrome give a minimal PATH; look where Node is usually installed.
    let nvm = util::home_dir().join(".nvm/versions/node");
    let mut nvm_nodes: Vec<PathBuf> = fs::read_dir(nvm)
        .into_iter()
        .flatten()
        .flatten()
        .map(|e| e.path().join("bin/node"))
        .filter(|p| p.is_file())
        .collect();
    nvm_nodes.sort_by_key(|p| version_key(p));
    nvm_nodes.pop().or_else(|| {
        [
            "/opt/homebrew/bin/node",
            "/usr/local/bin/node",
            "/usr/bin/node",
        ]
        .iter()
        .map(PathBuf::from)
        .find(|p| p.is_file())
    })
}

fn version_key(p: &Path) -> Vec<u64> {
    p.components()
        .filter_map(|c| c.as_os_str().to_str()?.strip_prefix('v'))
        .flat_map(|v| {
            v.split('.')
                .map(|n| n.parse().unwrap_or(0))
                .collect::<Vec<_>>()
        })
        .collect()
}

fn find_trace_script() -> Option<PathBuf> {
    if let Some(p) = std::env::var_os("MCP_CHROME_TRACE_SCRIPT").filter(|v| !v.is_empty()) {
        return Some(PathBuf::from(p));
    }
    const REL: &str = "trace/analyze-trace.mjs";
    let mut candidates = Vec::new();
    if let Some(dir) = std::env::current_exe()
        .ok()
        .and_then(|e| e.parent().map(Path::to_path_buf))
    {
        candidates.push(dir.join("analyze-trace.mjs"));
        // <repo>/bin/mcp-chrome and <crate>/target/<profile>/mcp-chrome
        candidates.push(dir.join("../app/mcp-chrome-rs").join(REL));
        candidates.push(dir.join("../..").join(REL));
    }
    candidates.push(Path::new(env!("CARGO_MANIFEST_DIR")).join(REL));
    candidates.into_iter().find(|p| p.is_file())
}

fn analyze_trace(path: &str, insight: Option<&str>) -> Result<Value, String> {
    let node = find_node()
        .ok_or("Node.js not found (set MCP_CHROME_NODE); it is needed only for trace analysis")?;
    let script =
        find_trace_script().ok_or("analyze-trace.mjs not found (set MCP_CHROME_TRACE_SCRIPT)")?;
    let mut cmd = Command::new(node);
    cmd.arg(script).arg(path);
    if let Some(i) = insight {
        cmd.arg(i);
    }
    let mut child = cmd
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .map_err(|e| format!("could not start node: {e}"))?;
    let mut out = child.stdout.take().unwrap();
    let mut errp = child.stderr.take().unwrap();
    let out_t = std::thread::spawn(move || {
        let mut s = Vec::new();
        let _ = out.read_to_end(&mut s);
        s
    });
    let err_t = std::thread::spawn(move || {
        let mut s = Vec::new();
        let _ = errp.read_to_end(&mut s);
        s
    });
    let start = Instant::now();
    let status = loop {
        match child.try_wait() {
            Ok(Some(s)) => break s,
            Ok(None) if start.elapsed() > TRACE_TIMEOUT => {
                let _ = child.kill();
                let _ = child.wait();
                return Err("trace analysis timed out".into());
            }
            Ok(None) => std::thread::sleep(Duration::from_millis(50)),
            Err(e) => return Err(e.to_string()),
        }
    };
    let stdout = out_t.join().unwrap_or_default();
    let stderr = err_t.join().unwrap_or_default();
    if !status.success() {
        let msg = String::from_utf8_lossy(&stderr);
        let line = msg
            .lines()
            .rev()
            .find(|l| !l.trim().is_empty())
            .unwrap_or("trace analysis failed");
        return Err(line.trim().to_string());
    }
    serde_json::from_slice(&stdout).map_err(|e| format!("bad trace analyzer output: {e}"))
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

#[cfg(test)]
mod trace_tests {
    use super::*;

    /// The spawn plumbing (node discovery, argv, stdout JSON, stderr errors) with a stub
    /// script standing in for the DevTools engine. Skipped when Node is not installed.
    #[test]
    fn analyze_trace_spawns_node_on_demand() {
        if find_node().is_none() {
            return;
        }
        let dir =
            std::env::temp_dir().join(format!("mcp-chrome-trace-test-{}", std::process::id()));
        fs::create_dir_all(&dir).unwrap();
        let stub = dir.join("stub.mjs");
        fs::write(
            &stub,
            "const [f, i] = process.argv.slice(2);\n\
             if (f.endsWith('bad.json')) { console.error('boom: ' + f); process.exit(1); }\n\
             process.stdout.write(JSON.stringify({summary: 'S:' + f, insight: i}));\n",
        )
        .unwrap();
        std::env::set_var("MCP_CHROME_TRACE_SCRIPT", &stub);
        let ok = handle(
            &json!({"action":"analyzeTrace","traceFilePath":"/t/x.json","insightName":"LCP"}),
        )
        .unwrap();
        assert_eq!(
            ok,
            json!({"success": true, "summary": "S:/t/x.json", "insight": "LCP"})
        );
        let bad = handle(&json!({"action":"analyzeTrace","filePath":"/t/bad.json"})).unwrap();
        assert_eq!(bad, json!({"success": false, "error": "boom: /t/bad.json"}));
        let missing = handle(&json!({"action":"analyzeTrace"})).unwrap();
        assert_eq!(missing["error"], json!("traceFilePath is required"));
        std::env::remove_var("MCP_CHROME_TRACE_SCRIPT");
        fs::remove_dir_all(dir).unwrap();
    }
}
