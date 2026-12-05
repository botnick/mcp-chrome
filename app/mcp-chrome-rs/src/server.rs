//! HTTP routes: /ping, /bridge-health, /mcp (streamable HTTP: POST/GET/DELETE), the
//! Host/Origin guard and CORS. One thread per connection; a tools/call blocks only its own
//! connection's thread while it waits for the browser.

use crate::http::{self, ReadError, Request, Response};
use crate::hub::Hub;
use crate::mcp::{
    self, is_initialize_request, is_jsonrpc_message, is_request, rpc_error, Mcp, Sessions,
};
use serde_json::{json, Value};
use std::io::BufReader;
use std::net::{TcpListener, TcpStream};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::Arc;
use std::thread;
use std::time::Duration;

const MAX_CONNECTIONS: usize = 256;
const KEEP_ALIVE: Duration = Duration::from_secs(72);
const HEALTH_TIMEOUT_MS: u64 = 15_000;
pub const SESSION_IDLE: Duration = Duration::from_secs(6 * 3600);
pub const SESSION_CAP: usize = 128;

pub struct Server {
    pub mcp: Mcp,
    pub sessions: Sessions,
    connections: AtomicUsize,
}

impl Server {
    pub fn new(hub: Arc<Hub>, tool_timeout_ms: u64) -> Arc<Server> {
        Arc::new(Server {
            mcp: Mcp {
                hub,
                tool_timeout_ms,
                server_name: "ChromeMcpServer",
            },
            sessions: Sessions::new(SESSION_IDLE, SESSION_CAP),
            connections: AtomicUsize::new(0),
        })
    }

    fn hub(&self) -> &Hub {
        &self.mcp.hub
    }

    pub fn serve(self: &Arc<Self>, listener: TcpListener) {
        for conn in listener.incoming() {
            let Ok(stream) = conn else {
                thread::sleep(Duration::from_millis(20));
                continue;
            };
            if self.connections.fetch_add(1, Ordering::AcqRel) >= MAX_CONNECTIONS {
                self.connections.fetch_sub(1, Ordering::AcqRel);
                let mut s = stream;
                let r = Response::json(503, &json!({"error": "Too many connections"}));
                let _ = http::write_response(&mut s, &r, false, false);
                continue;
            }
            let srv = Arc::clone(self);
            let spawned = thread::Builder::new()
                .name("http".into())
                .stack_size(512 * 1024)
                .spawn(move || {
                    srv.connection(stream);
                    srv.connections.fetch_sub(1, Ordering::AcqRel);
                });
            if spawned.is_err() {
                self.connections.fetch_sub(1, Ordering::AcqRel);
            }
        }
    }

    fn connection(&self, stream: TcpStream) {
        let _ = stream.set_nodelay(true);
        let _ = stream.set_read_timeout(Some(KEEP_ALIVE));
        let Ok(mut writer) = stream.try_clone() else {
            return;
        };
        let mut reader = BufReader::new(stream);
        loop {
            let req = match http::read_request(&mut reader) {
                Ok(r) => r,
                Err(ReadError::Closed) => return,
                Err(ReadError::Bad(status)) => {
                    let r = Response::json(status, &json!({"error": http::reason(status)}));
                    let _ = http::write_response(&mut writer, &r, false, false);
                    return;
                }
            };
            let resp = self.route(&req);
            let head = req.method == "HEAD";
            if http::write_response(&mut writer, &resp, head, req.keep_alive).is_err()
                || !req.keep_alive
            {
                return;
            }
        }
    }

    pub fn route(&self, req: &Request) -> Response {
        let origin = req.header("origin").filter(|o| !o.is_empty());
        if let Some(r) = guard(req.header("host"), origin, |o| self.hub().origin_allowed(o)) {
            return r;
        }
        if req.method == "OPTIONS" {
            return preflight(req, origin);
        }
        let method = if req.method == "HEAD" {
            "GET"
        } else {
            req.method.as_str()
        };
        let resp = match (method, req.path.as_str()) {
            ("GET", "/ping") => Response::json(200, &json!({"status": "ok", "message": "pong"})),
            ("GET", "/bridge-health") => self.bridge_health(),
            ("POST", "/mcp") => self.mcp_post(req),
            ("GET", "/mcp") => self.mcp_get(req),
            ("DELETE", "/mcp") => self.mcp_delete(req),
            _ => Response::json(
                404,
                &json!({
                    "message": format!("Route {}:{} not found", req.method, req.target),
                    "error": "Not Found",
                    "statusCode": 404,
                }),
            ),
        };
        with_cors(resp, origin)
    }

    /// Deep health: a real server -> browser round trip, not just "HTTP is listening".
    fn bridge_health(&self) -> Response {
        if !self.hub().is_connected() {
            return Response::json(
                503,
                &json!({"status": "error", "bridge": false,
                        "message": "Native host connection not established."}),
            );
        }
        match self
            .hub()
            .request(json!({"health": true}), "process_data", HEALTH_TIMEOUT_MS)
        {
            Ok(_) => Response::json(200, &json!({"status": "ok", "bridge": true})),
            Err(e) => Response::json(
                503,
                &json!({"status": "error", "bridge": false, "message": e.to_string()}),
            ),
        }
    }

    fn mcp_post(&self, req: &Request) -> Response {
        let sid = req.header("mcp-session-id");
        if !req
            .header("content-type")
            .is_some_and(|c| c.to_ascii_lowercase().contains("application/json"))
        {
            return rpc_http_error(
                415,
                -32000,
                "Unsupported Media Type: Content-Type must be application/json",
            );
        }
        let Ok(body) = serde_json::from_slice::<Value>(&req.body) else {
            return rpc_http_error(400, -32700, "Parse error: Invalid JSON");
        };
        let mut new_session = None;
        match sid {
            Some(id) => {
                if !self.sessions.touch(id) {
                    return Response::json(404, &json!({"error": "Session not found"}));
                }
            }
            None => {
                if !is_initialize_request(&body) {
                    return Response::json(
                        400,
                        &json!({"error": "Invalid MCP request or session."}),
                    );
                }
            }
        }
        let messages: Vec<&Value> = match &body {
            Value::Array(a) if !a.is_empty() => a.iter().collect(),
            Value::Array(_) => {
                return rpc_http_error(400, -32700, "Parse error: Invalid JSON-RPC message")
            }
            one => vec![one],
        };
        if !messages.iter().all(|m| is_jsonrpc_message(m)) {
            return rpc_http_error(400, -32700, "Parse error: Invalid JSON-RPC message");
        }
        let has_init = messages
            .iter()
            .any(|m| m.get("method") == Some(&json!("initialize")) && is_request(m));
        if sid.is_some() {
            if has_init {
                return rpc_http_error(400, -32600, "Invalid Request: Server already initialized");
            }
            if let Some(v) = req.header("mcp-protocol-version") {
                if !mcp::SUPPORTED_PROTOCOL_VERSIONS.contains(&v) {
                    return rpc_http_error(
                        400,
                        -32000,
                        &format!(
                            "Bad Request: Unsupported protocol version: {v} (supported versions: {})",
                            mcp::SUPPORTED_PROTOCOL_VERSIONS.join(", ")
                        ),
                    );
                }
            }
        } else {
            new_session = Some(self.sessions.create());
        }
        let session = new_session.as_deref().or(sid).unwrap_or_default();

        let requests: Vec<&Value> = messages.into_iter().filter(|m| is_request(m)).collect();
        if requests.is_empty() {
            return Response::new(202);
        }
        let ok = |body: Vec<u8>| {
            Response::new(200)
                .header("content-type", "application/json")
                .header("mcp-session-id", session)
                .body(body)
        };
        // Hot path: tools/list is answered from the pre-serialized schema JSON.
        if let [m] = requests[..] {
            if !body.is_array() && m.get("method") == Some(&json!("tools/list")) {
                return ok(mcp::tools_list_response(&m["id"]));
            }
        }
        let mut responses: Vec<Value> = if requests.len() == 1 {
            requests
                .iter()
                .filter_map(|m| self.mcp.handle(m, Some(session)))
                .collect()
        } else {
            // Batches run concurrently, like the SDK did.
            thread::scope(|s| {
                let handles: Vec<_> = requests
                    .iter()
                    .map(|m| s.spawn(move || self.mcp.handle(m, Some(session))))
                    .collect();
                handles
                    .into_iter()
                    .filter_map(|h| h.join().ok().flatten())
                    .collect()
            })
        };
        let out = if responses.len() == 1 && !body.is_array() {
            responses.pop().unwrap_or(Value::Null)
        } else {
            Value::Array(responses)
        };
        ok(serde_json::to_vec(&out).unwrap_or_default())
    }

    /// No server-initiated messages exist, so no standalone SSE stream is offered: 405, which
    /// the spec allows and MCP clients (incl. Claude Code) treat as "no stream". Unknown or
    /// missing sessions still get 404/400 so stale clients re-initialize.
    fn mcp_get(&self, req: &Request) -> Response {
        let msg = json!({"error": "Invalid or missing MCP session ID for SSE."});
        match req.header("mcp-session-id") {
            None => Response::json(400, &msg),
            Some(id) if !self.sessions.touch(id) => Response::json(404, &msg),
            Some(_) => {
                rpc_http_error(405, -32000, "Method not allowed.").header("allow", "POST, DELETE")
            }
        }
    }

    fn mcp_delete(&self, req: &Request) -> Response {
        let msg = json!({"error": "Invalid or missing MCP session ID."});
        match req.header("mcp-session-id") {
            None => Response::json(400, &msg),
            Some(id) if !self.sessions.remove(id) => Response::json(404, &msg),
            Some(_) => Response::new(200),
        }
    }
}

fn rpc_http_error(status: u16, code: i64, message: &str) -> Response {
    Response::new(status)
        .header("content-type", "application/json")
        .body(serde_json::to_vec(&rpc_error(Value::Null, code, message)).unwrap_or_default())
}

/// DNS-rebinding guard + origin allow-list. MCP clients send no Origin; a request that has
/// one must come from this install's extension (`chrome-extension://<id>`, learned from the
/// host handshake). Any web page or other extension gets 403.
pub fn guard(
    host: Option<&str>,
    origin: Option<&str>,
    allowed: impl Fn(&str) -> bool,
) -> Option<Response> {
    let host = host.unwrap_or("");
    let bare = match host.rsplit_once(':') {
        Some((h, p)) if !p.is_empty() && p.bytes().all(|b| b.is_ascii_digit()) => h,
        _ => host,
    };
    if !bare.is_empty() && !matches!(bare, "127.0.0.1" | "localhost" | "[::1]") {
        return Some(Response::json(403, &json!({"error": "Forbidden host"})));
    }
    if let Some(o) = origin {
        if !allowed(o) {
            return Some(Response::json(403, &json!({"error": "Forbidden origin"})));
        }
    }
    None
}

/// CORS as @fastify/cors did it (credentials, reflected allowed origin, `Vary: Origin`).
fn with_cors(mut r: Response, origin: Option<&str>) -> Response {
    r.headers.push(("vary".into(), "Origin".into()));
    if let Some(o) = origin {
        r.headers
            .push(("access-control-allow-origin".into(), o.into()));
    }
    r.headers
        .push(("access-control-allow-credentials".into(), "true".into()));
    r
}

fn preflight(req: &Request, origin: Option<&str>) -> Response {
    let (Some(o), true) = (
        origin,
        req.header("access-control-request-method").is_some(),
    ) else {
        return Response::new(400)
            .header("content-type", "text/plain; charset=utf-8")
            .body(b"Invalid Preflight Request".to_vec());
    };
    let mut r = Response::new(204)
        .header("vary", "Origin, Access-Control-Request-Headers")
        .header("access-control-allow-origin", o)
        .header("access-control-allow-credentials", "true")
        .header("access-control-allow-methods", "GET, POST, DELETE, OPTIONS");
    if let Some(h) = req.header("access-control-request-headers") {
        r = r.header("access-control-allow-headers", h);
    }
    r.header("content-length", "0")
}

#[cfg(test)]
mod tests {
    use super::*;

    const EXT: &str = "chrome-extension://mdbdjdjoecdodhkcjpldbhhgedlahike";

    fn status(r: Option<Response>) -> u16 {
        r.map(|r| r.status).unwrap_or(0)
    }

    #[test]
    fn host_guard() {
        let any = |_: &str| true;
        for ok in [
            None,
            Some(""),
            Some("127.0.0.1"),
            Some("127.0.0.1:12306"),
            Some("localhost:1"),
            Some("[::1]:12306"),
            Some("[::1]"),
        ] {
            assert_eq!(status(guard(ok, None, any)), 0, "{ok:?}");
        }
        for bad in [
            "evil.com",
            "evil.com:12306",
            "127.0.0.1.evil.com",
            "LOCALHOST",
            "0.0.0.0:12306",
        ] {
            assert_eq!(status(guard(Some(bad), None, any)), 403, "{bad}");
        }
    }

    #[test]
    fn origin_guard_is_exact() {
        let allowed = |o: &str| o == EXT;
        assert_eq!(status(guard(Some("127.0.0.1"), Some(EXT), allowed)), 0);
        for bad in [
            "http://localhost:5173",
            "http://127.0.0.1",
            "chrome-extension://aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
            "moz-extension://00000000-0000-0000-0000-000000000000",
            "null",
            "https://example.com",
        ] {
            assert_eq!(
                status(guard(Some("127.0.0.1"), Some(bad), allowed)),
                403,
                "{bad}"
            );
        }
    }
}
