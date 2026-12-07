//! MCP server on stdio (JSON-RPC 2.0, one message per line). Lets any agent drive fast-anything.

use crate::{pipeline, state, ui};
use anyhow::Result;
use serde_json::{Value, json};
use std::io::{BufRead, Write};
use std::path::PathBuf;

const PROTOCOL: &str = "2025-06-18";

const INSTRUCTIONS: &str = "fast-anything speeds up apps including Swift and CUDA host code by porting their hottest pure functions to Rust (PyO3 / napi-rs / a C ABI bridge) \
and proving the port gives the same results on real recorded calls. fast_languages lists them. Loop: fast_scan -> fast_port -> write the editable file TASK.md names \
following the returned task -> fast_verify (repeat until it passes) -> fast_enable -> fast_bench -> fast_report.";

fn tools() -> Value {
    let path = json!({ "type": "string", "description": "Project folder (default: the server's working folder)" });
    let id = json!({ "type": "string", "description": "Function id from the scan, e.g. fuzzy.levenshtein" });
    let tool = |name: &str, description: &str, properties: Value, required: Value| {
        json!({ "name": name, "description": description,
                "inputSchema": { "type": "object", "properties": properties, "required": required } })
    };
    json!([
        tool(
            "fast_scan",
            "Run the app under a profiler and rank functions by time share and portability to Rust.",
            json!({ "command": { "type": "array", "items": { "type": "string" }, "description": "How the app runs, e.g. [\"python\", \"app.py\"] or [\"go\", \"run\", \".\"]" }, "duration": { "type": "number", "description": "Python, Node, Go, Java, Kotlin, Ruby, PHP, C, C++, R and C#: stop the app after this many seconds (GUIs, servers)" }, "calibrate": { "type": "boolean", "description": "Also time the app 3 times without the profiler and return the profiler's overhead (not with duration)" }, "android": { "type": "string", "description": "Instead of command: an installed Android app's package, ranked on a device with adb + simpleperf (duration defaults to 10)" }, "device": { "type": "string", "description": "With android: the device's adb serial" }, "path": path }),
            json!([])
        ),
        tool(
            "fast_port",
            "Record real calls to a hot function and create its Rust crate. Returns the task, which can include real argument and return values from the workload: write the editable file TASK.md names, then call fast_verify.",
            json!({ "id": id, "samples": { "type": "integer", "default": 500 }, "path": path }),
            json!([])
        ),
        tool(
            "fast_verify",
            "Release-build the Rust port and replay every recorded call against it. Returns compile errors or mismatches to fix.",
            json!({ "id": id, "path": path }),
            json!([])
        ),
        tool(
            "fast_enable",
            "Switch the app over to a verified Rust port (reversible).",
            json!({ "id": id, "path": path, "force": { "type": "boolean" } }),
            json!([])
        ),
        tool(
            "fast_disable",
            "Switch a function back to the original code.",
            json!({ "id": id, "path": path }),
            json!([])
        ),
        tool(
            "fast_bench",
            "Time the whole app, original code vs Rust ports, in rounds that run the original twice (an A/A control for noise) and Rust once; wall and CPU time.",
            json!({ "runs": { "type": "integer", "default": 5, "description": "rounds" }, "path": path }),
            json!([])
        ),
        tool(
            "fast_cuda_device",
            "Link a CUDA GPU module from a no_std Rust device source and an explicit CUDA kernel wrapper.",
            json!({ "rust": { "type": "string" }, "wrapper": { "type": "string" }, "arch": { "type": "string" }, "path": path }),
            json!(["rust", "wrapper", "arch"])
        ),
        tool(
            "fast_cuda_trace",
            "Capture CUDA kernels, copies, and CUDA API activity with Nsight Systems after scanning with nvcc.",
            json!({ "original": { "type": "boolean", "description": "Run with Rust ports disabled" }, "path": path }),
            json!([])
        ),
        tool(
            "fast_report",
            "Write .fast/report.md and, when a bench was saved, a shareable .fast/report.svg card.",
            json!({ "path": path }),
            json!([])
        ),
        tool("fast_status", "Show the last scan and every port.", json!({ "path": path }), json!([])),
        tool(
            "fast_languages",
            "List the languages fast-anything speaks (with how each app is run and whether its runtime is installed here) and the roadmap.",
            json!({}),
            json!([])
        ),
        tool(
            "fast_doctor",
            "Check which runtimes, Rust toolchain and agents are installed, with what's missing and where to get it.",
            json!({}),
            json!([])
        ),
    ])
}

fn call(params: &Value) -> Result<Value> {
    let args = &params["arguments"];
    let root = args["path"].as_str().map(PathBuf::from).unwrap_or_else(|| PathBuf::from("."));
    let id = args["id"].as_str();
    Ok(match params["name"].as_str().unwrap_or_default() {
        "fast_cuda_device" => serde_json::to_value(crate::cuda::build_device(
            &root,
            std::path::Path::new(args["rust"].as_str().unwrap_or_default()),
            std::path::Path::new(args["wrapper"].as_str().unwrap_or_default()),
            args["arch"].as_str().unwrap_or_default(),
        )?)?,
        "fast_cuda_trace" => {
            serde_json::to_value(crate::cuda::capture(&root, args["original"].as_bool().unwrap_or(false))?)?
        }
        "fast_scan" if args["android"].is_string() => {
            let opts = crate::device::Options {
                package: args["android"].as_str().unwrap_or_default().into(),
                device: args["device"].as_str().map(String::from),
                seconds: args["duration"].as_f64().unwrap_or(crate::device::DEFAULT_SECONDS),
            };
            serde_json::to_value(crate::device::scan(&root, &opts)?)?
        }
        "fast_scan" => {
            let command: Vec<String> = args["command"]
                .as_array()
                .map(|a| a.iter().filter_map(|v| v.as_str().map(String::from)).collect())
                .unwrap_or_default();
            let scan = pipeline::scan_with(
                &root,
                command,
                args["duration"].as_f64(),
                args["calibrate"].as_bool() == Some(true),
                false,
            )?;
            let top: Vec<Value> = scan
                .hotspots
                .iter()
                .take(10)
                .map(|h| {
                    json!({ "id": h.id, "share": h.share, "self_share": h.effective_self_share(scan.wall), "calls": h.ncalls, "worth_porting": h.worth_it(), "why_not": h.why_not(),
                                  "blockers": h.blockers, "warnings": h.warnings, "file": h.file, "line": h.line })
                })
                .collect();
            json!({ "wall_seconds": scan.wall, "unprofiled_seconds": scan.unprofiled, "profiler_overhead": scan.overhead(), "hotspots": top, "notes": scan.notes })
        }
        "fast_port" => {
            let samples = args["samples"].as_u64().unwrap_or(500) as usize;
            serde_json::to_value(pipeline::port(&root, id, samples)?)?
        }
        "fast_verify" => {
            let (id, v) = pipeline::verify(&root, id)?;
            let mut out = serde_json::to_value(&v)?;
            out["id"] = json!(id);
            out["ok"] = json!(v.ok());
            if !v.ok() {
                out["fix"] = json!(pipeline::feedback(&v));
            }
            out
        }
        "fast_enable" => json!({ "enabled": pipeline::enable(&root, id, args["force"].as_bool().unwrap_or(false))? }),
        "fast_disable" => json!({ "disabled": pipeline::disable(&root, id)? }),
        "fast_bench" => serde_json::to_value(pipeline::bench(&root, args["runs"].as_u64().unwrap_or(5) as usize)?)?,
        "fast_report" => serde_json::to_value(pipeline::report(&root, false)?)?,
        "fast_status" => {
            let ctx = state::Ctx::open(&root)?;
            crate::show::status_json(&ctx)
        }
        "fast_languages" => serde_json::to_value(crate::languages::report())?,
        "fast_doctor" => serde_json::to_value(crate::doctor::check())?,
        other => anyhow::bail!("unknown tool {other}"),
    })
}

/// Sends each step of a long tool call (profiling, recording, building...) as a progress
/// notification, for clients that asked with a progressToken.
fn progress_notifier(token: Value) -> Box<dyn FnMut(&str) + Send> {
    let mut progress = 0u64;
    Box::new(move |message: &str| {
        progress += 1;
        let note = progress_note(&token, progress, message);
        let mut stdout = std::io::stdout().lock();
        let _ = writeln!(stdout, "{note}");
        let _ = stdout.flush();
    })
}

fn progress_note(token: &Value, progress: u64, message: &str) -> Value {
    json!({ "jsonrpc": "2.0", "method": "notifications/progress",
            "params": { "progressToken": token, "progress": progress, "message": message } })
}

fn handle(msg: &Value) -> Option<Value> {
    let id = msg.get("id")?.clone();
    let params = &msg["params"];
    let result = match msg["method"].as_str().unwrap_or_default() {
        "initialize" => json!({
            "protocolVersion": params["protocolVersion"].as_str().unwrap_or(PROTOCOL),
            "capabilities": { "tools": {} },
            "serverInfo": { "name": "fast-anything", "version": env!("CARGO_PKG_VERSION") },
            "instructions": INSTRUCTIONS,
        }),
        "ping" => json!({}),
        "tools/list" => json!({ "tools": tools() }),
        "tools/call" => {
            let token = &params["_meta"]["progressToken"];
            if token.is_string() || token.is_number() {
                ui::set_progress(Some(progress_notifier(token.clone())));
            }
            let result = call(params);
            ui::set_progress(None);
            match result {
                Ok(v) => {
                    json!({ "content": [{ "type": "text", "text": serde_json::to_string_pretty(&v).unwrap_or_default() }] })
                }
                Err(e) => json!({ "content": [{ "type": "text", "text": format!("{e:#}") }], "isError": true }),
            }
        }
        method => {
            return Some(
                json!({ "jsonrpc": "2.0", "id": id, "error": { "code": -32601, "message": format!("unknown method {method}") } }),
            );
        }
    };
    Some(json!({ "jsonrpc": "2.0", "id": id, "result": result }))
}

pub fn serve() -> Result<()> {
    ui::set_quiet(true);
    let stdin = std::io::stdin();
    let mut stdout = std::io::stdout().lock();
    for line in stdin.lock().lines() {
        let line = line?;
        if line.trim().is_empty() {
            continue;
        }
        let reply = match serde_json::from_str::<Value>(&line) {
            Ok(msg) => handle(&msg),
            Err(e) => {
                Some(json!({ "jsonrpc": "2.0", "id": null, "error": { "code": -32700, "message": e.to_string() } }))
            }
        };
        if let Some(reply) = reply {
            writeln!(stdout, "{reply}")?;
            stdout.flush()?;
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn handshake_and_listing() {
        let init = handle(&json!({ "jsonrpc": "2.0", "id": 1, "method": "initialize", "params": { "protocolVersion": "2025-11-25" } })).unwrap();
        assert_eq!(init["result"]["protocolVersion"], "2025-11-25");
        let list = handle(&json!({ "jsonrpc": "2.0", "id": 2, "method": "tools/list" })).unwrap();
        assert_eq!(list["result"]["tools"].as_array().unwrap().len(), 12);
        assert!(handle(&json!({ "jsonrpc": "2.0", "method": "notifications/initialized" })).is_none());
        let bad = handle(&json!({ "jsonrpc": "2.0", "id": 3, "method": "nope" })).unwrap();
        assert_eq!(bad["error"]["code"], -32601);

        let dir = std::env::temp_dir().join(format!("fa-mcp-status-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(dir.join(".fast")).unwrap();
        std::fs::write(
            dir.join(".fast/state.json"),
            r#"{"version": 1, "command": ["python", "app.py"], "lang": "python", "wall": 4.0, "unprofiled": 1.0}"#,
        )
        .unwrap();
        let status = call(&json!({ "name": "fast_status", "arguments": { "path": dir } })).unwrap();
        let _ = std::fs::remove_dir_all(&dir);
        assert_eq!(
            (&status["lang"], &status["wall_seconds"], &status["unprofiled_seconds"]),
            (&json!("python"), &json!(4.0), &json!(1.0))
        );
    }

    #[test]
    fn steps_become_progress_notifications() {
        let note = progress_note(&json!("tok-1"), 2, "building fa_fuzzy (release)");
        assert_eq!(note["method"], "notifications/progress");
        assert_eq!(
            note["params"],
            json!({ "progressToken": "tok-1", "progress": 2, "message": "building fa_fuzzy (release)" })
        );
        assert!(note.get("id").is_none(), "a notification has no id");

        let seen = std::sync::Arc::new(std::sync::Mutex::new(Vec::new()));
        let sink = seen.clone();
        ui::set_quiet(true);
        ui::set_progress(Some(Box::new(move |m: &str| sink.lock().unwrap().push(m.to_string()))));
        ui::step("profiling python app.py");
        ui::set_progress(None);
        ui::step("not reported");
        let seen = seen.lock().unwrap();
        assert!(seen.iter().any(|m| m == "profiling python app.py") && !seen.iter().any(|m| m == "not reported"));
    }
}
