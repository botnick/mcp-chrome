//! End-to-end: a real `mcp-chrome serve` on a free port with a private endpoint file, a real
//! `mcp-chrome chrome-extension://…/ --parent-window=0` host process (exactly how Chrome
//! launches it), and a fake extension speaking native-messaging frames on the host's
//! stdin/stdout. MCP requests go over real HTTP.

use serde_json::{json, Value};
use std::collections::HashMap;
use std::io::{Read, Write};
use std::net::{TcpListener, TcpStream};
use std::path::{Path, PathBuf};
use std::process::{Child, ChildStdin, Command, Stdio};
use std::sync::mpsc::{channel, Receiver, Sender};
use std::sync::{Arc, Mutex};
use std::thread;
use std::time::{Duration, Instant};

const BIN: &str = env!("CARGO_BIN_EXE_mcp-chrome");
const EXT_ID: &str = "mdbdjdjoecdodhkcjpldbhhgedlahike";
const TOOL_TIMEOUT_MS: u64 = 1500;

fn ext_origin() -> String {
    format!("chrome-extension://{EXT_ID}")
}

fn free_port() -> u16 {
    TcpListener::bind("127.0.0.1:0")
        .unwrap()
        .local_addr()
        .unwrap()
        .port()
}

struct Server {
    child: Child,
    port: u16,
    dir: PathBuf,
}

impl Server {
    fn start(tag: &str) -> Server {
        Server::start_env(tag, &[])
    }

    fn start_env(tag: &str, env: &[(&str, &str)]) -> Server {
        let dir = std::env::temp_dir().join(format!("mcp-chrome-it-{tag}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        // free_port() releases the port before the server binds it, so another test's server or
        // an outgoing connection can take it meanwhile. The server then exits at once (the HTTP
        // port is its single-instance lock), and /ping may even answer from the other server:
        // start again on a new port instead of waiting out the timeout.
        let bridge = dir.join("run/bridge.json");
        for _ in 0..5 {
            let port = free_port();
            let mut child = Command::new(BIN)
                .args(["serve", "--port", &port.to_string()])
                .env("MCP_CHROME_BRIDGE_FILE", &bridge)
                .env("MCP_CHROME_TOOL_TIMEOUT_MS", TOOL_TIMEOUT_MS.to_string())
                .env("CHROME_MCP_SCREENSHOT_DIR", dir.join("shots"))
                .envs(env.iter().copied())
                .stdout(Stdio::null())
                .stderr(Stdio::null())
                .spawn()
                .unwrap();
            let start = Instant::now();
            // Exited: lost the port race, so try the next port.
            while child.try_wait().unwrap().is_none() {
                if http(port, "GET", "/ping", &[], "").0 == 200 && bridge.exists() {
                    return Server { child, port, dir };
                }
                if start.elapsed() > Duration::from_secs(30) {
                    let _ = child.kill();
                    panic!("timed out waiting for server up");
                }
                thread::sleep(Duration::from_millis(20));
            }
        }
        panic!("server did not start after 5 ports");
    }

    fn bridge_file(&self) -> PathBuf {
        self.dir.join("run/bridge.json")
    }

    fn get(&self, path: &str) -> (u16, HashMap<String, String>, String) {
        http(self.port, "GET", path, &[], "")
    }

    fn host_cmd(&self) -> Command {
        let mut c = Command::new(BIN);
        c.arg(format!("chrome-extension://{EXT_ID}/"))
            .arg("--parent-window=0")
            .env("MCP_CHROME_BRIDGE_FILE", self.bridge_file())
            .env("MCP_CHROME_CONNECT_TIMEOUT_MS", "3000");
        c
    }
}

impl Drop for Server {
    fn drop(&mut self) {
        let _ = self.child.kill();
        let _ = self.child.wait();
        let _ = std::fs::remove_dir_all(&self.dir);
    }
}

fn wait_for(mut f: impl FnMut() -> bool, what: &str) {
    let start = Instant::now();
    while !f() {
        assert!(
            start.elapsed() < Duration::from_secs(30),
            "timed out waiting for {what}"
        );
        thread::sleep(Duration::from_millis(20));
    }
}

/// Minimal HTTP/1.1 client: one request per connection.
fn http(
    port: u16,
    method: &str,
    path: &str,
    headers: &[(&str, &str)],
    body: &str,
) -> (u16, HashMap<String, String>, String) {
    let Ok(mut s) = TcpStream::connect(("127.0.0.1", port)) else {
        return (0, HashMap::new(), String::new());
    };
    s.set_read_timeout(Some(Duration::from_secs(30))).unwrap();
    let mut req = format!(
        "{method} {path} HTTP/1.1\r\nConnection: close\r\nContent-Length: {}\r\n",
        body.len()
    );
    if !headers.iter().any(|(k, _)| k.eq_ignore_ascii_case("host")) {
        req.push_str(&format!("Host: 127.0.0.1:{port}\r\n"));
    }
    for (k, v) in headers {
        req.push_str(&format!("{k}: {v}\r\n"));
    }
    req.push_str("\r\n");
    req.push_str(body);
    s.write_all(req.as_bytes()).unwrap();
    let mut raw = Vec::new();
    let _ = s.read_to_end(&mut raw);
    let raw = String::from_utf8_lossy(&raw).into_owned();
    let (head, body) = raw.split_once("\r\n\r\n").unwrap_or((&raw, ""));
    let mut lines = head.lines();
    let status = lines
        .next()
        .and_then(|l| l.split(' ').nth(1))
        .and_then(|c| c.parse().ok())
        .unwrap_or(0);
    let hdrs = lines
        .filter_map(|l| l.split_once(':'))
        .map(|(k, v)| (k.trim().to_ascii_lowercase(), v.trim().to_string()))
        .collect();
    (status, hdrs, body.to_string())
}

const JSON_HDRS: [(&str, &str); 2] = [
    ("Content-Type", "application/json"),
    ("Accept", "application/json, text/event-stream"),
];

struct Mcp {
    port: u16,
    sid: String,
}

impl Mcp {
    fn init(port: u16) -> Mcp {
        let (st, h, body) = http(port, "POST", "/mcp", &JSON_HDRS, &init_body("2025-06-18"));
        assert_eq!(st, 200, "{body}");
        let v: Value = serde_json::from_str(&body).unwrap();
        assert_eq!(v["result"]["protocolVersion"], "2025-06-18");
        assert_eq!(v["result"]["serverInfo"]["name"], "ChromeMcpServer");
        let sid = h["mcp-session-id"].clone();
        let m = Mcp { port, sid };
        let (st, _, _) = m.post(&json!({"jsonrpc":"2.0","method":"notifications/initialized"}));
        assert_eq!(st, 202);
        m
    }

    fn post(&self, msg: &Value) -> (u16, HashMap<String, String>, String) {
        let mut h = JSON_HDRS.to_vec();
        h.push(("Mcp-Session-Id", &self.sid));
        http(self.port, "POST", "/mcp", &h, &msg.to_string())
    }

    fn rpc(&self, method: &str, params: Value) -> Value {
        let (st, _, body) =
            self.post(&json!({"jsonrpc":"2.0","id":7,"method":method,"params":params}));
        assert_eq!(st, 200, "{body}");
        let v: Value = serde_json::from_str(&body).unwrap();
        assert_eq!(v["id"], 7);
        v
    }

    fn call(&self, name: &str, args: Value) -> Value {
        self.rpc("tools/call", json!({"name": name, "arguments": args}))["result"].clone()
    }
}

fn init_body(version: &str) -> String {
    json!({"jsonrpc":"2.0","id":1,"method":"initialize","params":{
        "protocolVersion": version, "capabilities": {}, "clientInfo": {"name":"it","version":"1"}}})
    .to_string()
}

fn frame(v: &Value) -> Vec<u8> {
    let b = v.to_string().into_bytes();
    let mut out = (b.len() as u32).to_le_bytes().to_vec();
    out.extend(b);
    out
}

/// The fake extension, connected through a real host process.
struct FakeExt {
    host: Child,
    stdin: Arc<Mutex<ChildStdin>>,
    events: Receiver<Value>,
}

impl FakeExt {
    fn connect(server: &Server) -> FakeExt {
        let mut host = server
            .host_cmd()
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .spawn()
            .unwrap();
        let stdin = Arc::new(Mutex::new(host.stdin.take().unwrap()));
        let mut stdout = host.stdout.take().unwrap();
        let (tx, events) = channel();
        let w = Arc::clone(&stdin);
        thread::spawn(move || loop {
            let mut hdr = [0u8; 4];
            if stdout.read_exact(&mut hdr).is_err() {
                return;
            }
            let mut body = vec![0u8; u32::from_le_bytes(hdr) as usize];
            if stdout.read_exact(&mut body).is_err() {
                return;
            }
            let msg: Value = serde_json::from_slice(&body).unwrap();
            let (w, tx) = (Arc::clone(&w), tx.clone());
            thread::spawn(move || respond(msg, &w, &tx));
        });
        let ext = FakeExt {
            host,
            stdin,
            events,
        };
        ext.send(&json!({"type": "start", "payload": {"port": 1}}));
        let started = ext.next_event("server_started");
        assert_eq!(started["payload"]["port"], server.port);
        ext
    }

    fn send(&self, v: &Value) {
        let mut w = self.stdin.lock().unwrap();
        w.write_all(&frame(v)).unwrap();
        w.flush().unwrap();
    }

    fn next_event(&self, kind: &str) -> Value {
        loop {
            let e = self
                .events
                .recv_timeout(Duration::from_secs(10))
                .expect(kind);
            if e["type"] == kind {
                return e;
            }
        }
    }

    fn kill(mut self) {
        let _ = self.host.kill();
        let _ = self.host.wait();
    }
}

fn respond(msg: Value, w: &Mutex<ChildStdin>, events: &Sender<Value>) {
    let reply = |payload: Value| {
        let f = frame(&json!({"responseToRequestId": msg["requestId"], "payload": payload}));
        let mut w = w.lock().unwrap();
        let _ = w.write_all(&f).and_then(|_| w.flush());
    };
    let text = |t: String| json!({"status":"success","data":{"content":[{"type":"text","text":t}],"isError":false}});
    match msg["type"].as_str().unwrap_or("") {
        "process_data" => reply(json!({"status":"success","data": msg["payload"]})),
        "call_tool" => {
            let args = &msg["payload"]["args"];
            match msg["payload"]["name"].as_str().unwrap_or("") {
                "echo" => reply(text(args["msg"].as_str().unwrap_or("").to_string())),
                "args" => reply(text(args.to_string())),
                "session" => reply(text(msg["payload"]["sessionId"].to_string())),
                "image" => reply(text(
                    json!({"base64Data":"iVBORw0KGgo=","mimeType":"image/png","width":10})
                        .to_string(),
                )),
                "save" => reply(text(
                    json!({"saveFile":{"filename":"../shot.png","base64":"aGVsbG8="},"tabId":3})
                        .to_string(),
                )),
                "sleep" => {
                    thread::sleep(Duration::from_millis(args["ms"].as_u64().unwrap_or(0)));
                    reply(text(format!("slept {}", args["n"])));
                }
                "fail" => reply(json!({"status":"error","error":"boom"})),
                "slow" => {} // never answers
                other => reply(json!({"status":"error","error": format!("unknown tool {other}")})),
            }
        }
        _ => {
            let _ = events.send(msg);
        }
    }
}

// ------------------------------------------------------------------------------- tests

#[test]
fn health_guard_cors_and_routes() {
    let s = Server::start("health");
    let (st, h, body) = s.get("/ping");
    assert_eq!(
        (st, body.as_str()),
        (200, r#"{"status":"ok","message":"pong"}"#)
    );
    assert_eq!(h["access-control-allow-credentials"], "true");

    let (st, _, body) = s.get("/bridge-health");
    assert_eq!(st, 503, "{body}");
    assert!(body.contains("Native host connection not established."));

    let (st, _, body) = s.get("/nope?x=1");
    assert_eq!(st, 404);
    assert_eq!(
        body,
        r#"{"message":"Route GET:/nope?x=1 not found","error":"Not Found","statusCode":404}"#
    );
    for gone in ["/sse", "/messages", "/ask-extension"] {
        assert_eq!(s.get(gone).0, 404, "{gone}");
    }

    // DNS rebinding.
    let (st, _, body) = http(
        s.port,
        "GET",
        "/ping",
        &[("Host", "evil.example:12306")],
        "",
    );
    assert_eq!((st, body.as_str()), (403, r#"{"error":"Forbidden host"}"#));
    // Web pages (any localhost port included) and unknown extensions are refused...
    for o in [
        "http://localhost:5173",
        "http://127.0.0.1",
        "https://example.com",
        "chrome-extension://aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
    ] {
        let (st, _, body) = http(s.port, "GET", "/ping", &[("Origin", o)], "");
        assert_eq!(
            (st, body.as_str()),
            (403, r#"{"error":"Forbidden origin"}"#),
            "{o}"
        );
        let (st, _, _) = http(
            s.port,
            "POST",
            "/mcp",
            &[("Origin", o), JSON_HDRS[0], JSON_HDRS[1]],
            &init_body("2025-06-18"),
        );
        assert_eq!(st, 403, "{o}");
    }
    // ...and so is our own extension until a host has announced it.
    assert_eq!(
        http(
            s.port,
            "GET",
            "/bridge-health",
            &[("Origin", &ext_origin())],
            ""
        )
        .0,
        403
    );

    let ext = FakeExt::connect(&s);
    let (st, h, body) = http(
        s.port,
        "GET",
        "/bridge-health",
        &[("Origin", &ext_origin())],
        "",
    );
    assert_eq!(
        (st, body.as_str()),
        (200, r#"{"status":"ok","bridge":true}"#)
    );
    assert_eq!(h["access-control-allow-origin"], ext_origin());
    assert_eq!(h["vary"], "Origin");

    let (st, h, _) = http(
        s.port,
        "OPTIONS",
        "/mcp",
        &[
            ("Origin", &ext_origin()),
            ("Access-Control-Request-Method", "POST"),
            (
                "Access-Control-Request-Headers",
                "content-type,mcp-session-id",
            ),
        ],
        "",
    );
    assert_eq!(st, 204);
    assert_eq!(
        h["access-control-allow-methods"],
        "GET, POST, DELETE, OPTIONS"
    );
    assert_eq!(
        h["access-control-allow-headers"],
        "content-type,mcp-session-id"
    );

    // Directives from the extension.
    ext.send(&json!({"type": "ping_from_extension"}));
    ext.next_event("pong_to_extension");
    ext.send(&json!({"type": "stop"}));
    ext.next_event("server_stopped");
    ext.send(&json!({"type": "bogus"}));
    let e = ext.next_event("error_from_native_host");
    assert_eq!(
        e["payload"]["message"],
        "Unknown message type or non-response message: bogus"
    );
    assert_eq!(
        s.get("/ping").0,
        200,
        "STOP must not stop the shared server"
    );
    ext.kill();
}

#[test]
fn mcp_session_lifecycle_and_errors() {
    let s = Server::start("session");
    // Unsupported version -> latest; supported versions are echoed (checked in Mcp::init).
    let (st, _, body) = http(s.port, "POST", "/mcp", &JSON_HDRS, &init_body("1999-01-01"));
    assert_eq!(st, 200);
    assert_eq!(
        serde_json::from_str::<Value>(&body).unwrap()["result"]["protocolVersion"],
        "2025-11-25"
    );

    let m = Mcp::init(s.port);
    assert_eq!(m.rpc("ping", json!({}))["result"], json!({}));
    let tools = m.rpc("tools/list", json!({}));
    let tools = tools["result"]["tools"].as_array().unwrap();
    assert!(tools.len() > 10);
    assert!(tools
        .iter()
        .any(|t| t["name"] == "chrome_navigate" && t["inputSchema"].is_object()));
    assert_eq!(m.rpc("resources/list", json!({}))["error"]["code"], -32601);
    assert_eq!(m.rpc("tools/call", json!({}))["error"]["code"], -32602);

    // Batch.
    let (st, _, body) = m.post(
        &json!([{"jsonrpc":"2.0","id":8,"method":"ping"},{"jsonrpc":"2.0","id":9,"method":"ping"}]),
    );
    assert_eq!(st, 200);
    let ids: Vec<Value> = serde_json::from_str::<Value>(&body)
        .unwrap()
        .as_array()
        .unwrap()
        .iter()
        .map(|r| r["id"].clone())
        .collect();
    assert_eq!(ids, vec![json!(8), json!(9)]);

    // Transport-level errors are complete JSON responses.
    let (st, _, body) = m.post(&json!({"foo": 1}));
    assert_eq!(st, 400);
    assert!(body.contains("-32700"));
    let mut h = JSON_HDRS.to_vec();
    h.push(("Mcp-Session-Id", &m.sid));
    assert_eq!(http(s.port, "POST", "/mcp", &h, "not json").0, 400);
    let (st, _, body) = http(
        s.port,
        "POST",
        "/mcp",
        &[("Content-Type", "text/plain"), ("Mcp-Session-Id", &m.sid)],
        "{}",
    );
    assert_eq!(st, 415, "{body}");
    let mut hv = h.clone();
    hv.push(("Mcp-Protocol-Version", "1999"));
    assert_eq!(
        http(
            s.port,
            "POST",
            "/mcp",
            &hv,
            r#"{"jsonrpc":"2.0","id":1,"method":"ping"}"#
        )
        .0,
        400
    );
    assert_eq!(
        http(s.port, "POST", "/mcp", &h, &init_body("2025-06-18")).0,
        400,
        "re-initialize"
    );
    let (st, _, body) = http(
        s.port,
        "POST",
        "/mcp",
        &JSON_HDRS,
        r#"{"jsonrpc":"2.0","id":1,"method":"ping"}"#,
    );
    assert_eq!(
        (st, body.as_str()),
        (400, r#"{"error":"Invalid MCP request or session."}"#)
    );

    // GET: no standalone SSE stream (405), but stale/missing sessions still 404/400.
    let (st, h, _) = http(
        s.port,
        "GET",
        "/mcp",
        &[("Accept", "text/event-stream"), ("Mcp-Session-Id", &m.sid)],
        "",
    );
    assert_eq!(st, 405);
    assert_eq!(h["allow"], "POST, DELETE");
    assert_eq!(
        http(s.port, "GET", "/mcp", &[("Mcp-Session-Id", "stale")], "").0,
        404
    );
    assert_eq!(http(s.port, "GET", "/mcp", &[], "").0, 400);

    // Stale session -> 404 (client re-initializes); DELETE ends a session.
    let stale = Mcp {
        port: s.port,
        sid: "00000000-0000-4000-8000-000000000000".into(),
    };
    let (st, _, body) = stale.post(&json!({"jsonrpc":"2.0","id":1,"method":"ping"}));
    assert_eq!(
        (st, body.as_str()),
        (404, r#"{"error":"Session not found"}"#)
    );
    assert_eq!(
        http(s.port, "DELETE", "/mcp", &[("Mcp-Session-Id", &m.sid)], "").0,
        200
    );
    assert_eq!(
        m.post(&json!({"jsonrpc":"2.0","id":1,"method":"ping"})).0,
        404
    );
    assert_eq!(
        http(s.port, "DELETE", "/mcp", &[("Mcp-Session-Id", &m.sid)], "").0,
        404
    );
}

#[test]
fn tool_calls_through_the_bridge() {
    let s = Server::start("tools");
    let m = Mcp::init(s.port);

    // Extension not connected.
    let r = m.call("echo", json!({"msg": "hi"}));
    assert_eq!(r["isError"], true);
    assert_eq!(
        r["content"][0]["text"],
        "Error calling tool: No active browser bridge connected"
    );

    let ext = FakeExt::connect(&s);

    let r = m.call("echo", json!({"msg": "hello"}));
    assert_eq!(
        r,
        json!({"content":[{"type":"text","text":"hello"}],"isError":false})
    );

    let r = m.call("image", json!({}));
    assert_eq!(
        r["content"][0],
        json!({"type":"image","data":"iVBORw0KGgo=","mimeType":"image/png"})
    );
    assert_eq!(
        r["content"][1],
        json!({"type":"text","text":"{\"width\":10}"})
    );

    let r = m.call("save", json!({}));
    let info: Value = serde_json::from_str(r["content"][0]["text"].as_str().unwrap()).unwrap();
    let saved = PathBuf::from(info["savedTo"].as_str().unwrap());
    assert_eq!(
        saved,
        s.dir.join("shots/shot.png"),
        "saved inside the dir, traversal stripped"
    );
    assert_eq!(std::fs::read(&saved).unwrap(), b"hello");
    assert_eq!(info["tabId"], 3);

    let r = m.call("fail", json!({}));
    assert_eq!(r["content"][0]["text"], "Error calling tool: boom");
    assert_eq!(r["isError"], true);

    // Timeout (shortened for the test via MCP_CHROME_TOOL_TIMEOUT_MS).
    let t = Instant::now();
    let r = m.call("slow", json!({}));
    assert_eq!(
        r["content"][0]["text"],
        format!("Error calling tool: Request timed out after {TOOL_TIMEOUT_MS}ms")
    );
    assert!(t.elapsed() < Duration::from_millis(TOOL_TIMEOUT_MS + 1000));

    // Chrome's 1 MB host->browser limit: refused per call, the connection survives.
    let big = "x".repeat(1024 * 1024);
    let r = m.call("args", json!({"blob": big}));
    let text = r["content"][0]["text"].as_str().unwrap();
    assert!(
        text.contains("Chrome's native messaging limit is 1 MB"),
        "{text}"
    );
    assert_eq!(r["isError"], true);
    assert_eq!(
        m.call("echo", json!({"msg": "still here"}))["content"][0]["text"],
        "still here"
    );
    ext.kill();
}

#[test]
fn each_mcp_session_reaches_the_extension_under_its_own_id() {
    let s = Server::start("sessions");
    let a = Mcp::init(s.port);
    let b = Mcp::init(s.port);
    assert_ne!(a.sid, b.sid);
    let ext = FakeExt::connect(&s);
    let sent = |m: &Mcp| -> Value {
        let r = m.call("session", json!({}));
        serde_json::from_str(r["content"][0]["text"].as_str().unwrap()).unwrap()
    };
    for _ in 0..3 {
        assert_eq!(sent(&a), json!(a.sid));
        assert_eq!(sent(&b), json!(b.sid));
    }
    // A batch carries the id on every call in it.
    let (st, _, body) = a.post(&json!([
        {"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"session","arguments":{}}},
        {"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"session","arguments":{}}},
    ]));
    assert_eq!(st, 200, "{body}");
    let v: Value = serde_json::from_str(&body).unwrap();
    for r in v.as_array().unwrap() {
        assert_eq!(r["result"]["content"][0]["text"], json!(a.sid).to_string());
    }
    ext.kill();
}

#[test]
fn upload_spill_reaches_extension_as_file_path() {
    // Drive the host directly to inspect exactly what reaches the extension.
    let s = Server::start("spill");
    let m = Mcp::init(s.port);
    let mut host = s
        .host_cmd()
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .spawn()
        .unwrap();
    let mut stdin = host.stdin.take().unwrap();
    let mut stdout = host.stdout.take().unwrap();
    stdin.write_all(&frame(&json!({"type":"start"}))).unwrap();
    let port = s.port;
    let caller = thread::spawn(move || {
        let m = Mcp { port, sid: m.sid };
        m.call(
            "chrome_upload_file",
            json!({"selector": "#f", "base64Data": "QUJD".repeat(300_000), "fileName": "big.txt"}),
        )
    });
    let read = |r: &mut dyn Read| -> Value {
        let mut hdr = [0u8; 4];
        r.read_exact(&mut hdr).unwrap();
        let mut b = vec![0u8; u32::from_le_bytes(hdr) as usize];
        r.read_exact(&mut b).unwrap();
        serde_json::from_slice(&b).unwrap()
    };
    let mut msg = read(&mut stdout);
    while msg["type"] != "call_tool" {
        msg = read(&mut stdout);
    }
    let args = &msg["payload"]["args"];
    assert!(args.get("base64Data").is_none());
    let path = PathBuf::from(args["filePath"].as_str().unwrap());
    assert_eq!(path.file_name().unwrap(), "big.txt");
    assert_eq!(std::fs::read(&path).unwrap().len(), 900_000);
    std::fs::remove_dir_all(path.parent().unwrap()).unwrap();
    stdin
        .write_all(&frame(&json!({"responseToRequestId": msg["requestId"], "payload": {"status":"success","data":{"content":[{"type":"text","text":"ok"}]}}})))
        .unwrap();
    assert_eq!(caller.join().unwrap()["content"][0]["text"], "ok");
    let _ = host.kill();
    let _ = host.wait();
}

#[test]
fn concurrent_calls_run_in_parallel() {
    let s = Server::start("concurrent");
    let ext = FakeExt::connect(&s);
    let port = s.port;
    let sid = Mcp::init(port).sid;
    let t = Instant::now();
    let handles: Vec<_> = (0..8)
        .map(|n| {
            let sid = sid.clone();
            thread::spawn(move || Mcp { port, sid }.call("sleep", json!({"ms": 600, "n": n})))
        })
        .collect();
    for (n, h) in handles.into_iter().enumerate() {
        assert_eq!(
            h.join().unwrap()["content"][0]["text"],
            format!("slept {n}")
        );
    }
    assert!(
        t.elapsed() < Duration::from_millis(2000),
        "8 x 600ms calls took {:?}",
        t.elapsed()
    );
    ext.kill();
}

#[test]
fn disconnect_and_replacement_fail_inflight_calls_fast() {
    let s = Server::start("disconnect");
    let m = Mcp::init(s.port);
    let port = s.port;

    // Browser goes away mid-call.
    let ext = FakeExt::connect(&s);
    let sid = m.sid.clone();
    let call = thread::spawn(move || Mcp { port, sid }.call("slow", json!({})));
    thread::sleep(Duration::from_millis(200));
    ext.kill();
    let r = call.join().unwrap();
    assert_eq!(
        r["content"][0]["text"],
        "Error calling tool: bridge disconnected"
    );
    wait_for(|| s.get("/bridge-health").0 == 503, "bridge marked down");

    // A newer browser connection replaces the old one: the old one's calls fail at once
    // (not after the timeout) and the old host process exits.
    let mut old = FakeExt::connect(&s);
    let sid = m.sid.clone();
    let t = Instant::now();
    let call = thread::spawn(move || Mcp { port, sid }.call("slow", json!({})));
    thread::sleep(Duration::from_millis(200));
    let new = FakeExt::connect(&s);
    let r = call.join().unwrap();
    assert_eq!(
        r["content"][0]["text"],
        "Error calling tool: bridge replaced by a newer browser connection"
    );
    assert!(t.elapsed() < Duration::from_millis(TOOL_TIMEOUT_MS));
    wait_for(|| old.host.try_wait().unwrap().is_some(), "old host exits");
    assert_eq!(
        m.call("echo", json!({"msg": "new"}))["content"][0]["text"],
        "new"
    );
    new.kill();
}

#[test]
fn file_operations_from_the_extension() {
    let s = Server::start("files");
    let ext = FakeExt::connect(&s);
    ext.send(&json!({"type":"file_operation","requestId":"r1","payload":{"action":"prepareFile","base64Data":"data:text/plain;base64,aGk=","fileName":"it-files.txt"}}));
    let e = ext.next_event("file_operation_response");
    assert_eq!(e["responseToRequestId"], "r1");
    assert_eq!(e["payload"]["success"], true);
    assert_eq!(e["payload"]["size"], 2);
    let p = e["payload"]["filePath"].as_str().unwrap().to_string();
    assert!(Path::new(&p).exists());
    ext.send(&json!({"type":"file_operation","requestId":"r2","payload":{"action":"cleanupFile","filePath":p}}));
    assert_eq!(
        ext.next_event("file_operation_response")["payload"]["success"],
        true
    );
    assert!(!Path::new(&p).exists());
    ext.send(&json!({"type":"file_operation","requestId":"r3","payload":{"action":"cleanupFile","filePath":"/etc/hosts"}}));
    assert_eq!(
        ext.next_event("file_operation_response")["payload"]["success"],
        false
    );
    ext.kill();
}

#[test]
fn host_exits_nonzero_without_hub_and_hub_rejects_bad_secret() {
    let dir = std::env::temp_dir().join(format!("mcp-chrome-it-nohub-{}", std::process::id()));
    let t = Instant::now();
    let st = Command::new(BIN)
        .arg(format!("chrome-extension://{EXT_ID}/"))
        .env("MCP_CHROME_BRIDGE_FILE", dir.join("missing.json"))
        .env("MCP_CHROME_CONNECT_TIMEOUT_MS", "300")
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .status()
        .unwrap();
    assert_eq!(st.code(), Some(1));
    assert!(t.elapsed() < Duration::from_secs(3));

    // A peer that cannot read the endpoint file (wrong secret) never becomes the bridge.
    let s = Server::start("secret");
    let body = std::fs::read_to_string(s.bridge_file()).unwrap();
    let ep: Value = serde_json::from_str(&body).unwrap();
    let mut c = TcpStream::connect(("127.0.0.1", ep["port"].as_u64().unwrap() as u16)).unwrap();
    c.write_all(&frame(
        &json!({"type":"mcp_chrome_bridge_hello","secret":"wrong","origin":ext_origin()}),
    ))
    .unwrap();
    c.write_all(&frame(&json!({"type":"start"}))).unwrap();
    c.set_read_timeout(Some(Duration::from_secs(5))).unwrap();
    let mut buf = [0u8; 1];
    assert_eq!(
        c.read(&mut buf).unwrap_or(0),
        0,
        "connection closed without a reply"
    );
    assert_eq!(s.get("/bridge-health").0, 503);
    assert_eq!(
        http(s.port, "GET", "/ping", &[("Origin", &ext_origin())], "").0,
        403,
        "origin not learned"
    );
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        assert_eq!(
            std::fs::metadata(s.bridge_file())
                .unwrap()
                .permissions()
                .mode()
                & 0o777,
            0o600
        );
    }
}

#[test]
fn the_browser_hears_when_sessions_end_and_who_is_alive() {
    // Idle 2 s so expiry shows up in the test.
    let s = Server::start_env("closed", &[("MCP_CHROME_SESSION_IDLE_SECS", "2")]);
    let a = Mcp::init(s.port);
    let b = Mcp::init(s.port);
    let ext = FakeExt::connect(&s);
    // On connect the extension gets the list of live sessions.
    let alive = ext.next_event("sessions_alive");
    let mut ids: Vec<String> = serde_json::from_value(alive["sessionIds"].clone()).unwrap();
    ids.sort();
    let mut want = vec![a.sid.clone(), b.sid.clone()];
    want.sort();
    assert_eq!(ids, want);
    // DELETE tells it right away.
    let (st, _, _) = http(s.port, "DELETE", "/mcp", &[("mcp-session-id", &a.sid)], "");
    assert_eq!(st, 200);
    let closed = ext.next_event("session_closed");
    assert_eq!(closed["sessionId"], json!(a.sid));
    // An idle session is reported by the periodic sweep (idle 2 s, sweep every 30 s -> use the
    // 404 path: a call with the expired id makes the server notice it at once).
    thread::sleep(Duration::from_millis(2200));
    let (st, _, _) = b.post(&json!({"jsonrpc":"2.0","id":9,"method":"tools/list"}));
    assert_eq!(st, 404);
    let closed = ext.next_event("session_closed");
    assert_eq!(closed["sessionId"], json!(b.sid));
    ext.kill();
}

#[test]
fn check_update_endpoint_needs_the_bridge_secret() {
    let s = Server::start("checkupdate");
    // No browser yet: even with the secret there is nothing to ask.
    let secret: String = {
        let v: Value =
            serde_json::from_str(&std::fs::read_to_string(s.bridge_file()).unwrap()).unwrap();
        v["secret"].as_str().unwrap().to_string()
    };
    let (st, _, _) = http(s.port, "POST", "/internal/check-update", &[], "");
    assert_eq!(st, 401, "no secret");
    let (st, _, _) = http(
        s.port,
        "POST",
        "/internal/check-update",
        &[("x-bridge-secret", "wrong")],
        "",
    );
    assert_eq!(st, 401, "wrong secret");
    let (st, _, _) = http(
        s.port,
        "POST",
        "/internal/check-update",
        &[("x-bridge-secret", &secret)],
        "",
    );
    assert_eq!(st, 503, "no bridge");
    let ext = FakeExt::connect(&s);
    let (st, _, _) = http(
        s.port,
        "POST",
        "/internal/check-update",
        &[("x-bridge-secret", &secret)],
        "",
    );
    assert_eq!(st, 202);
    ext.next_event("check_update");
    ext.kill();
}
