//! MCP semantics: sessions, JSON-RPC dispatch, tools/list from the embedded schemas,
//! tools/call forwarded to the extension, image promotion and `saveFile`.

use crate::files;
use crate::frame::MAX_TO_BROWSER;
use crate::hub::{js_string, truthy, Hub, HubError};
use crate::util::{self, safe_file_name};
use serde_json::{json, Value};
use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::{Mutex, OnceLock};
use std::time::{Duration, Instant};

pub const LATEST_PROTOCOL_VERSION: &str = "2025-11-25";
pub const SUPPORTED_PROTOCOL_VERSIONS: [&str; 5] = [
    LATEST_PROTOCOL_VERSION,
    "2025-06-18",
    "2025-03-26",
    "2024-11-05",
    "2024-10-07",
];

/// JSON array generated at build time from app/chrome-extension/common/tools.ts (see build.rs).
pub const TOOLS_JSON: &str = include_str!(concat!(env!("OUT_DIR"), "/tools.json"));
pub const TOOLS_HASH: &str = env!("MCP_CHROME_TOOLS_HASH");
pub const TOOLS_COUNT: &str = env!("MCP_CHROME_TOOLS_COUNT");

pub fn tools() -> &'static Value {
    static T: OnceLock<Value> = OnceLock::new();
    T.get_or_init(|| serde_json::from_str(TOOLS_JSON).expect("embedded tools.json"))
}

/// The complete tools/list response, spliced around the build-time JSON (no per-request
/// clone or re-serialization of the ~35 KB schema list).
pub fn tools_list_response(id: &Value) -> Vec<u8> {
    format!(r#"{{"jsonrpc":"2.0","id":{id},"result":{{"tools":{TOOLS_JSON}}}}}"#).into_bytes()
}

pub fn negotiate(requested: Option<&str>) -> &'static str {
    SUPPORTED_PROTOCOL_VERSIONS
        .iter()
        .find(|v| Some(**v) == requested)
        .copied()
        .unwrap_or(LATEST_PROTOCOL_VERSION)
}

// ------------------------------------------------------------------------------- sessions

/// Live MCP sessions. A session is only an id (all state lives in the extension), so the
/// store is tiny; idle sessions expire and the count is capped, oldest-idle evicted first.
/// An evicted client gets 404 and re-initializes, as the spec intends.
pub struct Sessions {
    map: Mutex<HashMap<String, Instant>>,
    /// Ids that left the store without an explicit `remove` (expired or evicted); the server
    /// drains this list and tells the browser, which then closes the tabs they opened.
    dropped: Mutex<Vec<String>>,
    idle: Duration,
    cap: usize,
}

impl Sessions {
    pub fn new(idle: Duration, cap: usize) -> Self {
        Sessions {
            map: Mutex::new(HashMap::new()),
            dropped: Mutex::new(Vec::new()),
            idle,
            cap,
        }
    }

    pub fn create(&self) -> String {
        let id = util::uuid_v4();
        let now = Instant::now();
        let mut m = self.map.lock().unwrap();
        self.expire_locked(&mut m, now);
        while m.len() >= self.cap {
            let Some(oldest) = m.iter().min_by_key(|(_, t)| **t).map(|(k, _)| k.clone()) else {
                break;
            };
            m.remove(&oldest);
            self.dropped.lock().unwrap().push(oldest);
        }
        m.insert(id.clone(), now);
        id
    }

    fn expire_locked(&self, m: &mut HashMap<String, Instant>, now: Instant) {
        let gone: Vec<String> = m
            .iter()
            .filter(|(_, t)| now.duration_since(**t) >= self.idle)
            .map(|(k, _)| k.clone())
            .collect();
        for id in gone {
            m.remove(&id);
            self.dropped.lock().unwrap().push(id);
        }
    }

    /// Drop every expired session now (the periodic sweep).
    pub fn prune(&self) {
        let now = Instant::now();
        self.expire_locked(&mut self.map.lock().unwrap(), now);
    }

    /// Ids that expired or were evicted since the last call.
    pub fn take_dropped(&self) -> Vec<String> {
        std::mem::take(&mut *self.dropped.lock().unwrap())
    }

    /// The live session ids.
    pub fn ids(&self) -> Vec<String> {
        self.map.lock().unwrap().keys().cloned().collect()
    }

    /// Whether the session exists (and is not expired); refreshes its idle timer.
    pub fn touch(&self, id: &str) -> bool {
        let now = Instant::now();
        let mut m = self.map.lock().unwrap();
        match m.get_mut(id) {
            Some(t) if now.duration_since(*t) < self.idle => {
                *t = now;
                true
            }
            Some(_) => {
                m.remove(id);
                self.dropped.lock().unwrap().push(id.to_string());
                false
            }
            None => false,
        }
    }

    pub fn remove(&self, id: &str) -> bool {
        self.map.lock().unwrap().remove(id).is_some()
    }

    #[cfg(test)]
    pub fn len(&self) -> usize {
        self.map.lock().unwrap().len()
    }
}

// ------------------------------------------------------------------------------- JSON-RPC

pub fn rpc_error(id: Value, code: i64, message: &str) -> Value {
    json!({"jsonrpc": "2.0", "id": id, "error": {"code": code, "message": message}})
}

/// A request has a method and an id; a notification has a method and no id; a response
/// has an id and a result or error. Anything else is not a JSON-RPC 2.0 message.
pub fn is_jsonrpc_message(m: &Value) -> bool {
    let Some(o) = m.as_object() else {
        return false;
    };
    if o.get("jsonrpc") != Some(&json!("2.0")) {
        return false;
    }
    let id_ok = |v: &Value| v.is_string() || v.is_number();
    match o.get("method") {
        Some(Value::String(_)) => o.get("id").is_none_or(id_ok),
        Some(_) => false,
        None => o.get("id").is_some() && (o.contains_key("result") || o.contains_key("error")),
    }
}

pub fn is_request(m: &Value) -> bool {
    m.get("method").is_some() && m.get("id").is_some()
}

/// Mirrors the SDK's `isInitializeRequest`.
pub fn is_initialize_request(m: &Value) -> bool {
    let p = m.get("params");
    is_jsonrpc_message(m)
        && is_request(m)
        && m.get("method") == Some(&json!("initialize"))
        && p.and_then(|p| p.get("protocolVersion"))
            .is_some_and(Value::is_string)
        && p.and_then(|p| p.get("capabilities"))
            .is_some_and(Value::is_object)
        && p.and_then(|p| p.get("clientInfo"))
            .is_some_and(|c| c.get("name").is_some_and(Value::is_string))
}

pub struct Mcp {
    pub hub: std::sync::Arc<Hub>,
    pub tool_timeout_ms: u64,
    pub server_name: &'static str,
}

impl Mcp {
    /// Handle one request (`Some(response)`) or notification/response (`None`).
    /// `session` is the MCP session id of an HTTP client (`None` for stdio): it travels with
    /// every tool call so the extension can keep one agent tab per session.
    pub fn handle(&self, msg: &Value, session: Option<&str>) -> Option<Value> {
        if !is_request(msg) {
            return None; // notifications/initialized, notifications/cancelled, ...
        }
        let id = msg["id"].clone();
        let params = msg.get("params").unwrap_or(&Value::Null);
        let result = match msg["method"].as_str().unwrap_or("") {
            "initialize" => json!({
                "protocolVersion": negotiate(params.get("protocolVersion").and_then(Value::as_str)),
                "capabilities": {"tools": {}},
                "serverInfo": {"name": self.server_name, "version": "1.0.0"},
            }),
            "ping" => json!({}),
            "tools/list" => json!({"tools": tools()}),
            "tools/call" => {
                let Some(name) = params.get("name").and_then(Value::as_str) else {
                    return Some(rpc_error(
                        id,
                        -32602,
                        "Invalid params: params.name must be a string",
                    ));
                };
                let args = params
                    .get("arguments")
                    .filter(|a| truthy(a))
                    .cloned()
                    .unwrap_or_else(|| json!({}));
                self.call_tool(name, args, session)
            }
            _ => return Some(rpc_error(id, -32601, "Method not found")),
        };
        Some(json!({"jsonrpc": "2.0", "id": id, "result": result}))
    }

    pub fn call_tool(&self, name: &str, mut args: Value, session: Option<&str>) -> Value {
        if name == "chrome_upload_file" {
            if let Err(e) = spill_large_upload(&mut args) {
                return error_result(&format!("Error calling tool: {e}"));
            }
        }
        let payload = tool_payload(name, args, session);
        match self.hub.request(payload, "call_tool", self.tool_timeout_ms) {
            Err(HubError::TooLarge(n)) => error_result(&format!(
                "Error calling tool: arguments are {n} bytes; Chrome's native messaging limit \
                 is 1 MB — pass a file path or URL instead"
            )),
            Err(e) => error_result(&format!("Error calling tool: {e}")),
            Ok(resp) => {
                if resp.get("status") == Some(&json!("success")) {
                    match resp.get("data") {
                        Some(d @ Value::Object(_)) => promote_images(d.clone()),
                        _ => error_result("Error calling tool: extension returned no result"),
                    }
                } else {
                    let e = resp.get("error").map(js_string);
                    error_result(&format!(
                        "Error calling tool: {}",
                        e.as_deref().unwrap_or("undefined")
                    ))
                }
            }
        }
    }
}

/// What the extension receives for one tool call. `sessionId` is present only for a caller
/// that has an MCP session; without it the extension keeps its shared-workspace behaviour.
fn tool_payload(name: &str, args: Value, session: Option<&str>) -> Value {
    let mut payload = json!({"name": name, "args": args});
    if let Some(id) = session.filter(|s| !s.is_empty()) {
        payload["sessionId"] = json!(id);
    }
    payload
}

pub fn error_result(text: &str) -> Value {
    json!({"content": [{"type": "text", "text": text}], "isError": true})
}

/// Large `base64Data` uploads would exceed Chrome's 1 MB native-messaging limit. The
/// extension already accepts `filePath` for chrome_upload_file, so write the bytes to a
/// private temp file and send the path instead. Small payloads are left untouched.
pub fn spill_large_upload(args: &mut Value) -> std::io::Result<()> {
    let Some(b64) = args.get("base64Data").and_then(Value::as_str) else {
        return Ok(());
    };
    // Leave headroom for the envelope (`type`, `requestId`, other args).
    if b64.len() < MAX_TO_BROWSER - 16 * 1024 {
        return Ok(());
    }
    let name = args.get("fileName").and_then(Value::as_str);
    let path = files::spill_base64(b64, name)?;
    let o = args
        .as_object_mut()
        .expect("args with base64Data is an object");
    o.remove("base64Data");
    o.insert("filePath".into(), json!(path.to_string_lossy()));
    Ok(())
}

/// Where `saveFile` payloads land: `$CHROME_MCP_SCREENSHOT_DIR` or `~/Downloads/chrome-mcp`.
pub fn screenshot_dir() -> PathBuf {
    std::env::var_os("CHROME_MCP_SCREENSHOT_DIR")
        .filter(|v| !v.is_empty())
        .map(PathBuf::from)
        .unwrap_or_else(|| util::downloads_dir().join("chrome-mcp"))
}

fn save_file(file: &Value) -> Result<String, String> {
    let dir = screenshot_dir();
    std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    let name = match file.get("filename").filter(|v| truthy(v)) {
        Some(f) => {
            let f = js_string(f);
            safe_file_name(&f)
                .ok_or_else(|| format!("invalid filename: {f}"))?
                .to_string()
        }
        None => format!("screenshot_{}.png", util::now_ms()),
    };
    let path = dir.join(name);
    let b64 = file.get("base64").map(js_string).unwrap_or_default();
    std::fs::write(&path, util::b64_decode(&b64)).map_err(|e| e.to_string())?;
    Ok(path.to_string_lossy().into_owned())
}

/// Image tools return `{ base64Data, mimeType, ...info, saveFile? }` as one JSON text block.
/// Re-emit that as native MCP image content followed by a one-line text block with the
/// remaining info (plus `savedTo`/`saveError` when a `saveFile` was written to disk).
pub fn promote_images(mut result: Value) -> Value {
    let Some(content) = result.get_mut("content").and_then(Value::as_array_mut) else {
        return result;
    };
    let mut out = Vec::with_capacity(content.len() + 1);
    for block in content.drain(..) {
        let text = (block.get("type") == Some(&json!("text")))
            .then(|| block.get("text").and_then(Value::as_str))
            .flatten();
        let parsed = text
            .filter(|t| t.contains("\"base64Data\"") || t.contains("\"saveFile\""))
            .and_then(|t| serde_json::from_str::<Value>(t).ok());
        let Some(Value::Object(mut info)) = parsed else {
            out.push(block);
            continue;
        };
        let data = info.shift_remove("base64Data");
        let mime = info.shift_remove("mimeType");
        let file = info.shift_remove("saveFile");
        if let Some(Value::String(d)) = data.filter(truthy) {
            let mime = mime.filter(truthy).unwrap_or(json!("image/png"));
            out.push(json!({"type": "image", "data": d, "mimeType": mime}));
        }
        if let Some(f) = file.filter(|f| f.get("base64").is_some_and(truthy)) {
            match save_file(&f) {
                Ok(p) => info.insert("savedTo".into(), json!(p)),
                Err(e) => info.insert("saveError".into(), json!(e)),
            };
        }
        if !info.is_empty() {
            let text = Value::Object(info).to_string();
            out.push(json!({"type": "text", "text": text}));
        }
    }
    *content = out;
    result
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn tool_payload_carries_the_session_only_when_there_is_one() {
        let args = json!({"url": "https://example.com"});
        assert_eq!(
            tool_payload("chrome_navigate", args.clone(), Some("s-1")),
            json!({"name": "chrome_navigate", "args": args, "sessionId": "s-1"})
        );
        assert_eq!(
            tool_payload("chrome_navigate", args.clone(), None),
            json!({"name": "chrome_navigate", "args": args})
        );
        assert_eq!(
            tool_payload("chrome_navigate", args.clone(), Some("")),
            json!({"name": "chrome_navigate", "args": args}),
            "an empty id is no session"
        );
    }

    #[test]
    fn embedded_tools_are_valid() {
        let t = tools().as_array().unwrap();
        assert_eq!(t.len().to_string(), TOOLS_COUNT);
        assert!(t.iter().any(|t| t["name"] == "chrome_screenshot"));
    }

    #[test]
    fn fast_tools_list_matches_generic_path() {
        let fast: Value = serde_json::from_slice(&tools_list_response(&json!("a\"b"))).unwrap();
        assert_eq!(fast["id"], json!("a\"b"));
        assert_eq!(fast["result"]["tools"], *tools());
    }

    #[test]
    fn protocol_negotiation() {
        assert_eq!(negotiate(Some("2025-06-18")), "2025-06-18");
        assert_eq!(negotiate(Some("2024-11-05")), "2024-11-05");
        assert_eq!(negotiate(Some("1999-01-01")), LATEST_PROTOCOL_VERSION);
        assert_eq!(negotiate(None), LATEST_PROTOCOL_VERSION);
    }

    #[test]
    fn sessions_expire_and_are_capped() {
        let s = Sessions::new(Duration::from_secs(3600), 3);
        let ids: Vec<String> = (0..4).map(|_| s.create()).collect();
        assert_eq!(s.len(), 3);
        assert!(!s.touch(&ids[0]), "oldest evicted at the cap");
        assert!(s.touch(&ids[3]));
        assert!(s.remove(&ids[3]));
        assert!(!s.touch(&ids[3]));
        assert!(!s.touch("unknown"));

        let short = Sessions::new(Duration::from_millis(20), 10);
        let id = short.create();
        std::thread::sleep(Duration::from_millis(40));
        assert!(!short.touch(&id));
    }

    #[test]
    fn sessions_report_who_was_dropped() {
        // evicted at the cap
        let s = Sessions::new(Duration::from_secs(3600), 2);
        let a = s.create();
        let _b = s.create();
        let _c = s.create();
        assert_eq!(s.take_dropped(), vec![a]);
        assert!(s.take_dropped().is_empty(), "drained once");
        // expired: found by the periodic prune, once
        let short = Sessions::new(Duration::from_millis(20), 10);
        let id = short.create();
        let live = short.create();
        std::thread::sleep(Duration::from_millis(40));
        let _ = short.touch(&live); // expired too (idle is shorter than the sleep)
        short.prune();
        let mut dropped = short.take_dropped();
        dropped.sort();
        let mut want = vec![id, live];
        want.sort();
        assert_eq!(dropped, want);
        assert!(short.ids().is_empty());
        // an explicit remove is not reported: the caller already knows
        let r = Sessions::new(Duration::from_secs(3600), 5);
        let x = r.create();
        assert!(r.remove(&x));
        assert!(r.take_dropped().is_empty());
        assert_eq!(r.ids().len(), 0);
    }

    #[test]
    fn jsonrpc_validation() {
        assert!(is_jsonrpc_message(
            &json!({"jsonrpc":"2.0","id":1,"method":"ping"})
        ));
        assert!(is_jsonrpc_message(
            &json!({"jsonrpc":"2.0","method":"notifications/initialized"})
        ));
        assert!(is_jsonrpc_message(
            &json!({"jsonrpc":"2.0","id":"a","result":{}})
        ));
        assert!(!is_jsonrpc_message(&json!({"foo":1})));
        assert!(!is_jsonrpc_message(
            &json!({"jsonrpc":"2.0","id":{},"method":"x"})
        ));
        assert!(!is_jsonrpc_message(&json!([1])));
        assert!(is_initialize_request(
            &json!({"jsonrpc":"2.0","id":1,"method":"initialize",
            "params":{"protocolVersion":"x","capabilities":{},"clientInfo":{"name":"c","version":"1"}}})
        ));
        assert!(!is_initialize_request(
            &json!({"jsonrpc":"2.0","id":1,"method":"initialize"})
        ));
    }

    #[test]
    fn promotes_images_and_keeps_other_blocks() {
        let text =
            json!({"base64Data":"iVBO","mimeType":"image/jpeg","width":3,"note":"x"}).to_string();
        let r = promote_images(
            json!({"content":[{"type":"text","text":text},{"type":"text","text":"plain"}],"isError":false}),
        );
        assert_eq!(
            r["content"][0],
            json!({"type":"image","data":"iVBO","mimeType":"image/jpeg"})
        );
        assert_eq!(r["content"][1]["text"], json!(r#"{"width":3,"note":"x"}"#));
        assert_eq!(r["content"][2]["text"], json!("plain"));
        assert_eq!(r["isError"], json!(false));

        // Default mime type; nothing left over -> no info block.
        let text = json!({"base64Data":"AA==","mimeType":""}).to_string();
        let r = promote_images(json!({"content":[{"type":"text","text":text}]}));
        assert_eq!(r["content"].as_array().unwrap().len(), 1);
        assert_eq!(r["content"][0]["mimeType"], json!("image/png"));

        // Mentions the key but is not JSON: left alone.
        let r = promote_images(json!({"content":[{"type":"text","text":"\"base64Data\" oops"}]}));
        assert_eq!(r["content"][0]["text"], json!("\"base64Data\" oops"));
    }

    #[test]
    fn small_uploads_are_not_spilled() {
        let mut a = json!({"selector":"#f","base64Data":"aGk=","fileName":"a.txt"});
        spill_large_upload(&mut a).unwrap();
        assert_eq!(a["base64Data"], json!("aGk="));
    }

    #[test]
    fn large_uploads_are_spilled_to_a_file() {
        let big = util::b64_encode(&vec![7u8; MAX_TO_BROWSER]);
        let mut a = json!({"selector":"#f","base64Data":big,"fileName":"../big.bin"});
        spill_large_upload(&mut a).unwrap();
        assert!(a.get("base64Data").is_none());
        let p = PathBuf::from(a["filePath"].as_str().unwrap());
        assert_eq!(p.file_name().unwrap(), "big.bin");
        assert_eq!(std::fs::read(&p).unwrap().len(), MAX_TO_BROWSER);
        std::fs::remove_dir_all(p.parent().unwrap()).unwrap();
    }
}
