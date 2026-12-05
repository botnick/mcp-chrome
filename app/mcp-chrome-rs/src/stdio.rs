//! `mcp-chrome stdio [--url URL]`: an MCP server on stdin/stdout (newline-delimited JSON-RPC)
//! for clients that only speak stdio. initialize/ping/tools/list are answered locally from
//! the embedded schemas; tools/call is forwarded to the running HTTP server (default
//! http://127.0.0.1:12306/mcp), re-initializing the upstream session when it is lost.
//! Replaces native-server/src/mcp/mcp-server-stdio.ts.

use crate::mcp::{error_result, negotiate, rpc_error, tools};
use serde_json::{json, Value};
use std::io::{self, BufRead, BufReader, Read, Write};
use std::net::TcpStream;
use std::sync::{Arc, Mutex};
use std::thread;
use std::time::Duration;

struct Upstream {
    host: String,
    port: u16,
    path: String,
    session: Mutex<Option<String>>,
}

struct HttpReply {
    status: u16,
    session: Option<String>,
    body: Vec<u8>,
    sse: bool,
}

fn parse_url(url: &str) -> Option<(String, u16, String)> {
    let rest = url.strip_prefix("http://")?;
    let (authority, path) = match rest.find('/') {
        Some(i) => (&rest[..i], &rest[i..]),
        None => (rest, "/"),
    };
    let (host, port) = match authority.rsplit_once(':') {
        Some((h, p)) => (h, p.parse().ok()?),
        None => (authority, 80),
    };
    Some((host.to_string(), port, path.to_string()))
}

impl Upstream {
    fn post(&self, body: &Value, session: Option<&str>) -> io::Result<HttpReply> {
        let mut s = TcpStream::connect((self.host.as_str(), self.port))?;
        s.set_read_timeout(Some(Duration::from_secs(150)))?;
        let body = body.to_string();
        let mut req = format!(
            "POST {} HTTP/1.1\r\nHost: {}:{}\r\nContent-Type: application/json\r\n\
             Accept: application/json, text/event-stream\r\nContent-Length: {}\r\nConnection: close\r\n",
            self.path,
            self.host,
            self.port,
            body.len()
        );
        if let Some(sid) = session {
            req.push_str(&format!("Mcp-Session-Id: {sid}\r\n"));
        }
        req.push_str("\r\n");
        req.push_str(&body);
        s.write_all(req.as_bytes())?;
        let mut r = BufReader::new(s);
        let mut line = String::new();
        r.read_line(&mut line)?;
        let status = line
            .split(' ')
            .nth(1)
            .and_then(|c| c.parse().ok())
            .ok_or_else(|| io::Error::new(io::ErrorKind::InvalidData, "bad HTTP status line"))?;
        let (mut session, mut len, mut sse, mut chunked) = (None, None, false, false);
        loop {
            line.clear();
            if r.read_line(&mut line)? == 0 {
                break;
            }
            let l = line.trim_end();
            if l.is_empty() {
                break;
            }
            if let Some((k, v)) = l.split_once(':') {
                let (k, v) = (k.trim().to_ascii_lowercase(), v.trim());
                match k.as_str() {
                    "mcp-session-id" => session = Some(v.to_string()),
                    "content-length" => len = v.parse::<usize>().ok(),
                    "content-type" => sse = v.contains("text/event-stream"),
                    "transfer-encoding" => chunked = v.contains("chunked"),
                    _ => {}
                }
            }
        }
        let mut body = Vec::new();
        if chunked {
            loop {
                line.clear();
                r.read_line(&mut line)?;
                let n = usize::from_str_radix(line.trim().split(';').next().unwrap_or(""), 16)
                    .unwrap_or(0);
                if n == 0 {
                    break;
                }
                let start = body.len();
                body.resize(start + n, 0);
                r.read_exact(&mut body[start..])?;
                r.read_line(&mut line)?;
            }
        } else if let Some(n) = len {
            body.resize(n, 0);
            r.read_exact(&mut body)?;
        } else {
            r.read_to_end(&mut body)?;
        }
        Ok(HttpReply {
            status,
            session,
            body,
            sse,
        })
    }

    fn ensure_session(&self) -> Result<String, String> {
        if let Some(s) = self.session.lock().unwrap().clone() {
            return Ok(s);
        }
        let init = json!({"jsonrpc": "2.0", "id": 0, "method": "initialize", "params": {
            "protocolVersion": crate::mcp::LATEST_PROTOCOL_VERSION,
            "capabilities": {},
            "clientInfo": {"name": "Mcp Chrome Proxy", "version": "1.0.0"}}});
        let r = self.post(&init, None).map_err(|e| e.to_string())?;
        let sid = r
            .session
            .filter(|_| r.status == 200)
            .ok_or_else(|| format!("upstream initialize failed (HTTP {})", r.status))?;
        let note = json!({"jsonrpc": "2.0", "method": "notifications/initialized"});
        let _ = self.post(&note, Some(&sid));
        *self.session.lock().unwrap() = Some(sid.clone());
        Ok(sid)
    }

    fn call(&self, params: &Value) -> Result<Value, String> {
        let req = json!({"jsonrpc": "2.0", "id": 1, "method": "tools/call", "params": params});
        for attempt in 0..2 {
            let sid = self.ensure_session()?;
            let r = self.post(&req, Some(&sid)).map_err(|e| e.to_string())?;
            if r.status == 404 && attempt == 0 {
                *self.session.lock().unwrap() = None; // server restarted: re-initialize once
                continue;
            }
            if r.status != 200 {
                return Err(format!(
                    "HTTP {}: {}",
                    r.status,
                    String::from_utf8_lossy(&r.body)
                ));
            }
            let msg = if r.sse {
                String::from_utf8_lossy(&r.body)
                    .lines()
                    .filter_map(|l| l.strip_prefix("data:"))
                    .filter_map(|d| serde_json::from_str::<Value>(d.trim()).ok())
                    .find(|v| v.get("id") == Some(&json!(1)))
                    .ok_or("no response in event stream")?
            } else {
                serde_json::from_slice(&r.body).map_err(|e| e.to_string())?
            };
            if let Some(res) = msg.get("result") {
                return Ok(res.clone());
            }
            return Err(msg
                .pointer("/error/message")
                .and_then(Value::as_str)
                .unwrap_or("unknown error")
                .to_string());
        }
        Err("session lost".into())
    }
}

fn handle(up: &Upstream, msg: &Value) -> Option<Value> {
    let id = msg.get("id").cloned()?;
    msg.get("method")?;
    let params = msg.get("params").cloned().unwrap_or(Value::Null);
    let result = match msg["method"].as_str().unwrap_or("") {
        "initialize" => json!({
            "protocolVersion": negotiate(params.get("protocolVersion").and_then(Value::as_str)),
            "capabilities": {"tools": {}, "resources": {}, "prompts": {}},
            "serverInfo": {"name": "StdioChromeMcpServer", "version": "1.0.0"},
        }),
        "ping" => json!({}),
        "tools/list" => json!({"tools": tools()}),
        "resources/list" => json!({"resources": []}),
        "prompts/list" => json!({"prompts": []}),
        "tools/call" => {
            if !params.get("name").is_some_and(Value::is_string) {
                return Some(rpc_error(
                    id,
                    -32602,
                    "Invalid params: params.name must be a string",
                ));
            }
            up.call(&params)
                .unwrap_or_else(|e| error_result(&format!("Error calling tool: {e}")))
        }
        _ => return Some(rpc_error(id, -32601, "Method not found")),
    };
    Some(json!({"jsonrpc": "2.0", "id": id, "result": result}))
}

pub fn run(url: &str) -> ! {
    let Some((host, port, path)) = parse_url(url) else {
        eprintln!("mcp-chrome stdio: unsupported URL {url} (expected http://host:port/path)");
        std::process::exit(2);
    };
    let up = Arc::new(Upstream {
        host,
        port,
        path,
        session: Mutex::new(None),
    });
    let out = Arc::new(Mutex::new(io::stdout()));
    let send = |out: &Mutex<io::Stdout>, v: &Value| {
        let mut o = out.lock().unwrap();
        let _ = writeln!(o, "{v}");
        let _ = o.flush();
    };
    let mut inflight = Vec::new();
    for line in io::stdin().lock().lines() {
        let Ok(line) = line else { break };
        if line.trim().is_empty() {
            continue;
        }
        let Ok(msg) = serde_json::from_str::<Value>(&line) else {
            send(&out, &rpc_error(Value::Null, -32700, "Parse error"));
            continue;
        };
        // Each request on its own thread: a tools/call can block for minutes.
        let (up, out) = (Arc::clone(&up), Arc::clone(&out));
        inflight.retain(|h: &thread::JoinHandle<()>| !h.is_finished());
        inflight.push(thread::spawn(move || {
            if let Some(resp) = handle(&up, &msg) {
                send(&out, &resp);
            }
        }));
    }
    // stdin closed: answer what is still in flight, then exit.
    for h in inflight {
        let _ = h.join();
    }
    std::process::exit(0);
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn urls() {
        assert_eq!(
            parse_url("http://127.0.0.1:12306/mcp"),
            Some(("127.0.0.1".into(), 12306, "/mcp".into()))
        );
        assert_eq!(
            parse_url("http://localhost"),
            Some(("localhost".into(), 80, "/".into()))
        );
        assert_eq!(parse_url("https://x"), None);
    }
}
