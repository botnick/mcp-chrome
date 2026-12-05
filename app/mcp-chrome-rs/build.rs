//! Embeds the MCP tool schemas from their single source of truth,
//! `app/chrome-extension/common/tools.ts` (the extension imports the same file).
//!
//! Node evaluates the TypeScript directly (built-in type stripping, Node >= 22.18 / 23.6)
//! and prints `JSON.stringify(TOOL_SCHEMAS)`. The result is validated and written to
//! `$OUT_DIR/tools.json`, which `src/tools.rs` embeds with `include_str!`. Cargo re-runs this
//! script whenever tools.ts changes, so a stale embedded copy is impossible: there is no
//! generated file in the repo to forget to regenerate.
//!
//! Escape hatch for builds without Node (e.g. cross-compiling): set
//! `MCP_CHROME_TOOLS_JSON=/path/to/tools.json` (the same JSON array). Its content is
//! validated the same way.

use std::env;
use std::fs;
use std::path::{Path, PathBuf};
use std::process::Command;

const GEN: &str = r#"
import { pathToFileURL } from 'node:url';
const m = await import(pathToFileURL(process.argv[1]).href);
if (!Array.isArray(m.TOOL_SCHEMAS)) throw new Error('tools.ts does not export TOOL_SCHEMAS');
process.stdout.write(JSON.stringify(m.TOOL_SCHEMAS));
"#;

fn main() {
    let manifest = PathBuf::from(env::var("CARGO_MANIFEST_DIR").unwrap());
    let tools_ts = manifest.join("../chrome-extension/common/tools.ts");
    println!("cargo:rerun-if-changed=build.rs");
    println!("cargo:rerun-if-changed={}", tools_ts.display());
    println!("cargo:rerun-if-env-changed=MCP_CHROME_TOOLS_JSON");
    println!("cargo:rerun-if-env-changed=NODE");

    let json = match env::var_os("MCP_CHROME_TOOLS_JSON").filter(|v| !v.is_empty()) {
        Some(p) => {
            println!("cargo:rerun-if-changed={}", Path::new(&p).display());
            fs::read_to_string(&p)
                .unwrap_or_else(|e| fail(&format!("cannot read MCP_CHROME_TOOLS_JSON: {e}")))
        }
        None => generate(&tools_ts),
    };

    let value: serde_json::Value = serde_json::from_str(&json)
        .unwrap_or_else(|e| fail(&format!("tool schema JSON does not parse: {e}")));
    let tools = value
        .as_array()
        .filter(|a| !a.is_empty())
        .unwrap_or_else(|| fail("TOOL_SCHEMAS must be a non-empty array"));
    let mut names = std::collections::HashSet::new();
    for t in tools {
        let name = t
            .get("name")
            .and_then(|n| n.as_str())
            .unwrap_or_else(|| fail(&format!("tool without a string name: {t}")));
        if !t.get("inputSchema").is_some_and(|s| s.is_object()) {
            fail(&format!("tool {name} has no inputSchema object"));
        }
        if !names.insert(name.to_string()) {
            fail(&format!("duplicate tool name {name}"));
        }
    }

    // FNV-1a fingerprint of the schemas, shown by `mcp-chrome --version` and at startup, so a
    // binary/extension schema mismatch can be spotted at a glance.
    let mut h: u64 = 0xcbf29ce484222325;
    for b in json.as_bytes() {
        h ^= u64::from(*b);
        h = h.wrapping_mul(0x100000001b3);
    }
    let out = PathBuf::from(env::var("OUT_DIR").unwrap());
    fs::write(out.join("tools.json"), &json).unwrap();
    println!("cargo:rustc-env=MCP_CHROME_TOOLS_HASH={:016x}", h);
    println!("cargo:rustc-env=MCP_CHROME_TOOLS_COUNT={}", tools.len());
}

fn generate(tools_ts: &Path) -> String {
    if !tools_ts.exists() {
        fail(&format!(
            "{} not found (build from the mcp-chrome repo, or set MCP_CHROME_TOOLS_JSON)",
            tools_ts.display()
        ));
    }
    let node = env::var("NODE").unwrap_or_else(|_| "node".into());
    let out = Command::new(&node)
        .args(["--input-type=module", "-e", GEN])
        .arg(tools_ts)
        .output()
        .unwrap_or_else(|e| {
            fail(&format!(
                "could not run `{node}` ({e}). Node >= 22.18 is needed at build time to read \
                 the tool schemas from app/chrome-extension/common/tools.ts (or set MCP_CHROME_TOOLS_JSON)"
            ))
        });
    if !out.status.success() {
        fail(&format!(
            "`{node}` failed to evaluate {} (Node >= 22.18 with built-in TypeScript type \
             stripping is required; tools.ts may only use `import type` for its imports):\n{}",
            tools_ts.display(),
            String::from_utf8_lossy(&out.stderr)
        ));
    }
    String::from_utf8(out.stdout).unwrap_or_else(|_| fail("node printed non-UTF-8 output"))
}

fn fail(msg: &str) -> ! {
    eprintln!("error: mcp-chrome build: {msg}");
    panic!("mcp-chrome build: {msg}");
}
