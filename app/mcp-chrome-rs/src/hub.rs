//! The bridge hub: accepts the authenticated loopback connection that `mcp-chrome host`
//! (spawned by Chrome) pipes into, owns request/response correlation with the extension, and answers the
//! extension's own directives (start/stop/ping/file_operation).
//!
//! One browser connection is active at a time; the latest one wins, and requests still
//! waiting on a replaced connection fail immediately.

use crate::{endpoint, frame};
use serde_json::{json, Map, Value};
use std::collections::HashMap;
use std::fmt;
use std::io::Write;
use std::net::{Shutdown, TcpListener, TcpStream};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::mpsc::{sync_channel, RecvTimeoutError, SyncSender};
use std::sync::{Arc, Mutex};
use std::thread;
use std::time::Duration;

/// First frame `mcp-chrome host` sends: the endpoint secret plus the extension origin Chrome
/// passed it. Connections that do not present the secret within 5 s are dropped unseen.
pub const HELLO_TYPE: &str = "mcp_chrome_bridge_hello";

#[derive(Debug, Clone, PartialEq)]
pub enum HubError {
    NotConnected,
    TooLarge(usize),
    Timeout(u64),
    Failed(String),
}

impl fmt::Display for HubError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            HubError::NotConnected => f.write_str("No active browser bridge connected"),
            HubError::TooLarge(n) => write!(
                f,
                "message is {n} bytes; Chrome's native messaging limit is 1 MB \
                 (1048576 bytes) per message from the host"
            ),
            HubError::Timeout(ms) => write!(f, "Request timed out after {ms}ms"),
            HubError::Failed(m) => f.write_str(m),
        }
    }
}

struct Bridge {
    gen: u64,
    stream: TcpStream,
}

struct Pending {
    gen: u64,
    tx: SyncSender<Result<Value, String>>,
}

pub struct Hub {
    port: u16,
    endpoint: PathBuf,
    secret: String,
    next_gen: AtomicU64,
    active: Mutex<Option<Bridge>>,
    pending: Mutex<HashMap<String, Pending>>,
    origins: Mutex<Vec<String>>,
}

/// `chrome-extension://<32 a-p>` (optionally with the trailing `/` Chrome puts in argv).
pub fn normalize_extension_origin(s: &str) -> Option<String> {
    let s = s.trim_end_matches('/');
    let id = s.strip_prefix("chrome-extension://")?;
    (id.len() == 32 && id.bytes().all(|b| (b'a'..=b'p').contains(&b))).then(|| s.to_string())
}

pub fn truthy(v: &Value) -> bool {
    match v {
        Value::Null => false,
        Value::Bool(b) => *b,
        Value::Number(n) => n.as_f64().is_some_and(|f| f != 0.0 && !f.is_nan()),
        Value::String(s) => !s.is_empty(),
        _ => true,
    }
}

/// JS `String(x)` for the values the extension sends as errors.
pub fn js_string(v: &Value) -> String {
    match v {
        Value::String(s) => s.clone(),
        Value::Null => "null".into(),
        other => other.to_string(),
    }
}

impl Hub {
    /// `port` is the HTTP port reported to the extension; `endpoint` is the endpoint file.
    pub fn new(port: u16, endpoint: PathBuf) -> Arc<Hub> {
        let mut origins = Vec::new();
        if let Ok(list) = std::env::var("MCP_CHROME_ALLOWED_ORIGINS") {
            origins.extend(list.split(',').filter_map(normalize_extension_origin));
        }
        Arc::new(Hub {
            port,
            endpoint,
            secret: crate::util::hex(&crate::util::random_bytes::<32>()),
            next_gen: AtomicU64::new(1),
            active: Mutex::new(None),
            pending: Mutex::new(HashMap::new()),
            origins: Mutex::new(origins),
        })
    }

    pub fn endpoint_path(&self) -> &Path {
        &self.endpoint
    }

    pub fn secret(&self) -> &str {
        &self.secret
    }

    /// Listen on an ephemeral loopback port and publish `{port, secret}` in the endpoint
    /// file. Single-instance is guaranteed by the HTTP port, which `serve` binds first.
    pub fn bind(&self) -> std::io::Result<TcpListener> {
        let l = TcpListener::bind(("127.0.0.1", 0))?;
        endpoint::write(&self.endpoint, l.local_addr()?.port(), &self.secret)?;
        Ok(l)
    }

    pub fn serve(self: &Arc<Self>, listener: TcpListener) {
        for conn in listener.incoming() {
            match conn {
                Ok(s) => {
                    let hub = Arc::clone(self);
                    let _ = thread::Builder::new()
                        .name("bridge".into())
                        .stack_size(256 * 1024)
                        .spawn(move || hub.connection(s));
                }
                Err(e) => {
                    eprintln!("mcp-chrome: bridge accept failed: {e}");
                    thread::sleep(Duration::from_millis(100));
                }
            }
        }
    }

    /// Authenticate (first frame = hello with the secret, small and within 5 s), then make
    /// this the active browser connection and read from it until it closes.
    fn connection(self: Arc<Self>, mut stream: TcpStream) {
        let _ = stream.set_nodelay(true);
        let _ = stream.set_read_timeout(Some(Duration::from_secs(5)));
        let hello = frame::read_frame(&mut stream, 4096)
            .ok()
            .flatten()
            .and_then(|b| serde_json::from_slice::<Value>(&b).ok());
        let Some(hello) = hello.filter(|h| {
            h.get("type") == Some(&json!(HELLO_TYPE))
                && h.get("secret")
                    .and_then(Value::as_str)
                    .is_some_and(|s| endpoint::secret_eq(s, &self.secret))
        }) else {
            let _ = stream.shutdown(Shutdown::Both);
            return;
        };
        let _ = stream.set_read_timeout(None);
        if let Some(o) = hello
            .get("origin")
            .and_then(Value::as_str)
            .and_then(normalize_extension_origin)
        {
            let mut origins = self.origins.lock().unwrap();
            if !origins.contains(&o) {
                origins.push(o);
            }
        }
        if let Some(gen) = self.attach(&stream) {
            self.read_loop(gen, stream);
        }
    }

    fn attach(&self, stream: &TcpStream) -> Option<u64> {
        let writer = stream.try_clone().ok()?;
        let _ = writer.set_write_timeout(Some(Duration::from_secs(30)));
        let gen = self.next_gen.fetch_add(1, Ordering::Relaxed);
        let old = self.active.lock().unwrap().replace(Bridge {
            gen,
            stream: writer,
        });
        if let Some(old) = old {
            let _ = old.stream.shutdown(Shutdown::Both);
            self.reject_gen(old.gen, "bridge replaced by a newer browser connection");
        }
        eprintln!("mcp-chrome: browser bridge #{gen} attached");
        Some(gen)
    }

    fn read_loop(self: &Arc<Self>, gen: u64, mut stream: TcpStream) {
        loop {
            let body = match frame::read_frame(&mut stream, frame::MAX_INBOUND) {
                Ok(Some(b)) => b,
                Ok(None) => break,
                Err(e) => {
                    if e.kind() == std::io::ErrorKind::InvalidData {
                        eprintln!("mcp-chrome: bridge #{gen}: {e}; dropping connection");
                    }
                    break;
                }
            };
            // An unparseable frame is skipped, as before.
            if let Ok(msg) = serde_json::from_slice::<Value>(&body) {
                self.dispatch(msg);
            }
        }
        self.detach(gen);
    }

    fn detach(&self, gen: u64) {
        let mut active = self.active.lock().unwrap();
        if active.as_ref().is_some_and(|b| b.gen == gen) {
            *active = None;
            drop(active);
            eprintln!("mcp-chrome: browser bridge #{gen} detached");
            self.reject_gen(gen, "bridge disconnected");
        }
    }

    fn reject_gen(&self, gen: u64, reason: &str) {
        let mut pending = self.pending.lock().unwrap();
        let ids: Vec<String> = pending
            .iter()
            .filter(|(_, p)| p.gen == gen)
            .map(|(k, _)| k.clone())
            .collect();
        for id in ids {
            if let Some(p) = pending.remove(&id) {
                let _ = p.tx.try_send(Err(reason.to_string()));
            }
        }
    }

    /// Generation number of the attached browser bridge (0 = none); changes on every reconnect.
    pub fn bridge_gen(&self) -> u64 {
        self.active.lock().unwrap().as_ref().map_or(0, |b| b.gen)
    }

    pub fn is_connected(&self) -> bool {
        self.active.lock().unwrap().is_some()
    }

    /// Whether `origin` is this install's extension (as announced by `mcp-chrome host`, or
    /// configured via `MCP_CHROME_ALLOWED_ORIGINS`).
    pub fn origin_allowed(&self, origin: &str) -> bool {
        self.origins.lock().unwrap().iter().any(|o| o == origin)
    }

    fn write_frame(&self, body: &[u8]) -> Result<u64, HubError> {
        let mut active = self.active.lock().unwrap();
        let b = active.as_mut().ok_or(HubError::NotConnected)?;
        let gen = b.gen;
        b.stream
            .write_all(&frame::encode(body))
            .map_err(|_| HubError::Failed("bridge disconnected".into()))?;
        Ok(gen)
    }

    /// Send `{type, payload, requestId}` to the extension and wait for its response payload.
    pub fn request(&self, payload: Value, kind: &str, timeout_ms: u64) -> Result<Value, HubError> {
        if !self.is_connected() {
            return Err(HubError::NotConnected);
        }
        let id = crate::util::uuid_v4();
        let body = serde_json::to_vec(&json!({"type": kind, "payload": payload, "requestId": id}))
            .map_err(|e| HubError::Failed(e.to_string()))?;
        // Chrome kills the whole native port (and every in-flight call) on an oversized
        // message; fail just this request instead.
        if body.len() > frame::MAX_TO_BROWSER {
            return Err(HubError::TooLarge(body.len()));
        }
        let (tx, rx) = sync_channel(1);
        // Register before writing so a fast response cannot race past us. The generation is
        // fixed up after the write (the active bridge could change in between).
        self.pending
            .lock()
            .unwrap()
            .insert(id.clone(), Pending { gen: 0, tx });
        match self.write_frame(&body) {
            Ok(gen) => {
                if let Some(p) = self.pending.lock().unwrap().get_mut(&id) {
                    p.gen = gen;
                }
                // The bridge may have gone between the write and the fix-up.
                if !self
                    .active
                    .lock()
                    .unwrap()
                    .as_ref()
                    .is_some_and(|b| b.gen == gen)
                {
                    self.reject_gen(gen, "bridge disconnected");
                }
            }
            Err(e) => {
                self.pending.lock().unwrap().remove(&id);
                return Err(e);
            }
        }
        match rx.recv_timeout(Duration::from_millis(timeout_ms)) {
            Ok(r) => r.map_err(HubError::Failed),
            Err(RecvTimeoutError::Timeout) | Err(RecvTimeoutError::Disconnected) => {
                self.pending.lock().unwrap().remove(&id);
                Err(HubError::Timeout(timeout_ms))
            }
        }
    }

    /// Fire-and-forget message to the extension.
    pub fn send(&self, msg: &Value) {
        let Ok(mut body) = serde_json::to_vec(msg) else {
            return;
        };
        if body.len() > frame::MAX_TO_BROWSER {
            let n = body.len();
            let Some(id) = msg.get("responseToRequestId") else {
                eprintln!("mcp-chrome: dropped {n}-byte message (over Chrome's 1 MB limit)");
                return;
            };
            let err = json!({
                "type": msg.get("type"),
                "responseToRequestId": id,
                "error": HubError::TooLarge(n).to_string(),
            });
            body = serde_json::to_vec(&err).unwrap_or_default();
        }
        let _ = self.write_frame(&body);
    }

    fn send_error(&self, message: &str) {
        self.send(&json!({"type": "error_from_native_host", "payload": {"message": message}}));
    }

    fn dispatch(self: &Arc<Self>, msg: Value) {
        let Value::Object(msg) = msg else {
            self.send_error("Invalid message format");
            return;
        };
        if let Some(id) = msg.get("responseToRequestId").filter(|v| truthy(v)) {
            let key = js_string(id);
            if let Some(p) = self.pending.lock().unwrap().remove(&key) {
                let r = match msg.get("error").filter(|e| truthy(e)) {
                    Some(e) => Err(js_string(e)),
                    None => Ok(msg.get("payload").cloned().unwrap_or(Value::Null)),
                };
                let _ = p.tx.try_send(r);
            }
            return;
        }
        match msg.get("type").and_then(Value::as_str) {
            // The server is standalone and always running: confirm, so the extension resets
            // its reconnect loop. STOP never tears the shared server down.
            Some("start") => {
                self.send(&json!({"type": "server_started", "payload": {"port": self.port}}))
            }
            Some("stop") => self.send(&json!({"type": "server_stopped"})),
            Some("ping_from_extension") => self.send(&json!({"type": "pong_to_extension"})),
            Some("file_operation") => {
                let hub = Arc::clone(self);
                thread::spawn(move || hub.file_operation(msg));
            }
            other => self.send_error(&format!(
                "Unknown message type or non-response message: {}",
                other.unwrap_or("no type")
            )),
        }
    }

    fn file_operation(&self, msg: Map<String, Value>) {
        let payload = msg.get("payload").cloned().unwrap_or(Value::Null);
        let result = crate::files::handle(&payload);
        let mut reply = Map::new();
        match msg.get("requestId").filter(|v| truthy(v)) {
            Some(id) => {
                reply.insert("type".into(), json!("file_operation_response"));
                reply.insert("responseToRequestId".into(), id.clone());
            }
            None => {
                reply.insert("type".into(), json!("file_operation_result"));
            }
        }
        if let Some(r) = result {
            reply.insert("payload".into(), r);
        }
        self.send(&Value::Object(reply));
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn origin_normalization() {
        let id = "chrome-extension://mdbdjdjoecdodhkcjpldbhhgedlahike";
        assert_eq!(
            normalize_extension_origin(&format!("{id}/")).as_deref(),
            Some(id)
        );
        assert_eq!(normalize_extension_origin(id).as_deref(), Some(id));
        assert!(normalize_extension_origin("chrome-extension://short/").is_none());
        assert!(
            normalize_extension_origin("chrome-extension://zzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzz")
                .is_none()
        );
        assert!(normalize_extension_origin("http://localhost:5173").is_none());
    }

    #[test]
    fn truthiness_like_js() {
        for v in [json!(null), json!(false), json!(0), json!(""), json!(0.0)] {
            assert!(!truthy(&v), "{v}");
        }
        for v in [json!(true), json!(1), json!("x"), json!({}), json!([])] {
            assert!(truthy(&v), "{v}");
        }
    }

    #[test]
    fn request_without_bridge_fails_fast() {
        let hub = Hub::new(1, PathBuf::from("/nonexistent/bridge.json"));
        assert_eq!(
            hub.request(json!({}), "call_tool", 10_000),
            Err(HubError::NotConnected)
        );
    }

    #[test]
    fn oversized_request_is_refused_without_touching_the_connection() {
        let hub = Hub::new(1, PathBuf::from("/nonexistent/bridge.json"));
        let l = TcpListener::bind("127.0.0.1:0").unwrap();
        let b = TcpStream::connect(l.local_addr().unwrap()).unwrap();
        let (a, _) = l.accept().unwrap();
        hub.attach(&a);
        let big = "x".repeat(frame::MAX_TO_BROWSER);
        match hub.request(json!({ "data": big }), "call_tool", 1000) {
            Err(HubError::TooLarge(n)) => assert!(n > frame::MAX_TO_BROWSER),
            other => panic!("{other:?}"),
        }
        assert!(hub.is_connected());
        drop(b);
    }
}
