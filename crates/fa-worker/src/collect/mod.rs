//! Function profilers built into the worker, for runtimes no other profiler covers. Each runs the
//! workload once under the runtime's own means of watching it and answers like a custom collector.

mod jvm;

use anyhow::{Context, Result, ensure};
use serde_json::{Value, json};
use std::collections::{BTreeMap, HashSet};
use std::path::Path;
use std::time::Duration;

const DART: &str = include_str!("dart.dart");
const LUA: &str = include_str!("lua.lua");
const SHELL: &str = include_str!("shell.sh");

/// Whether this module profiles `tool`, the program name of a workload without path or extension.
pub fn covers(tool: &str, root: &Path) -> bool {
    matches!(tool, "dart" | "bash" | "sh" | "scala" | "scala-cli" | "sbt")
        || lua(tool)
        // A compiled Scala program runs on `java`.
        || (tool == "java" && !jvm::sources(root).is_empty())
}

fn lua(tool: &str) -> bool {
    tool.strip_prefix("lua").is_some_and(|v| v.chars().all(|c| c.is_ascii_digit() || c == '.'))
}

pub fn profile(
    tool: &str,
    argv: &[String],
    root: &Path,
    envs: Vec<(String, String)>,
    limit: Duration,
) -> Result<Value> {
    if matches!(tool, "java" | "scala" | "scala-cli" | "sbt") {
        return jvm::profile(argv, root, envs, limit);
    }
    let dir = tempfile::tempdir().context("a folder for the profile")?;
    let out = dir.path().join("profile.json");
    let (program, rest) = argv.split_first().context("the workload is empty")?;
    let out_arg = out.to_string_lossy().into_owned();
    let mut envs = envs;
    let args: Vec<String> = if tool == "dart" {
        let script = dir.path().join("fa_profile.dart");
        std::fs::write(&script, DART)?;
        [script.to_string_lossy().into_owned(), out_arg].into_iter().chain(rest.iter().cloned()).collect()
    } else if lua(tool) {
        ensure!(rest.first().is_some_and(|a| !a.starts_with('-')), "profile Lua with: lua script.lua [args]");
        let script = dir.path().join("fa_profile.lua");
        std::fs::write(&script, LUA)?;
        [script.to_string_lossy().into_owned(), out_arg].into_iter().chain(rest.iter().cloned()).collect()
    } else {
        let start = dir.path().join("fa_trace.sh");
        std::fs::write(&start, SHELL)?;
        envs.push(("BASH_ENV".into(), slashes(&start)));
        envs.push(("FA_TRACE".into(), slashes(&dir.path().join("trace"))));
        rest.to_vec()
    };
    let run = fa_sys::proc::Command::new(program, root)
        .args(args)
        .envs(envs)
        .timeout(limit)
        .keep_tail(64 * 1024)
        .run()?;
    ensure!(run.success(), "the {tool} profiling run failed. {}", run.failure_summary(6));
    if matches!(tool, "bash" | "sh") {
        let trace = std::fs::read(dir.path().join("trace")).context(
            "bash wrote no trace. Start the script with `bash script.sh`, using Bash 5 or newer",
        )?;
        return Ok(shell_rows(&String::from_utf8_lossy(&trace), root));
    }
    let text = std::fs::read_to_string(&out).context("the profiler wrote no result")?;
    serde_json::from_str(&text).context("the profiler wrote an incomplete result")
}

fn slashes(path: &Path) -> String {
    path.to_string_lossy().replace('\\', "/")
}

#[derive(Default)]
struct Function {
    file: String,
    line: u64,
    own: f64,
    total: f64,
}

/// The file Bash named, as a path from `root`. Bash keeps a path as the script wrote it, and Git
/// Bash writes `C:\work` as `/c/work` or `/tmp/work`, so an absolute one is matched from the
/// project's own folder name on.
fn within(file: &str, root: &Path) -> String {
    let file = file.replace('\\', "/");
    let mut parts: Vec<&str> = Vec::new();
    for part in file.split('/') {
        match part {
            "." => {}
            ".." if parts.last().is_some_and(|p| *p != "..") => {
                parts.pop();
            }
            part => parts.push(part),
        }
    }
    let plain = parts.join("/");
    if !plain.starts_with('/') && plain.as_bytes().get(1) != Some(&b':') {
        return plain;
    }
    let name = root.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default();
    (0..parts.len())
        .rev()
        .filter(|&at| parts[at].eq_ignore_ascii_case(&name))
        .map(|at| parts[at + 1..].join("/"))
        .find(|rest| !rest.is_empty() && root.join(rest).is_file())
        .unwrap_or(plain)
}

/// The trace is one line a command: the time it started and the functions it runs in. The time to
/// the next line is the command's, its own for the innermost function and part of all the others.
fn shell_rows(trace: &str, root: &Path) -> Value {
    let events: Vec<(f64, &str, u64, Vec<&str>)> = trace
        .lines()
        .filter_map(|line| {
            // Bash repeats the first mark for each level of subshell.
            let mut parts = line.trim_start_matches('+').split('\t').skip(1);
            (parts.next()? == "fa").then_some(())?;
            let at = parts.next()?.replace(',', ".").parse().ok()?;
            let file = parts.next()?;
            let number = parts.next()?.parse().ok()?;
            let mut stack: Vec<&str> = parts.next()?.split(' ').filter(|s| !s.is_empty()).collect();
            // The outermost frame is the script itself.
            if stack.last() == Some(&"main") {
                stack.pop();
            }
            Some((at, file, number, stack))
        })
        .collect();
    let mut functions: BTreeMap<String, Function> = BTreeMap::new();
    let wall = match (events.first(), events.last()) {
        (Some(a), Some(b)) => (b.0 - a.0).max(1e-9),
        _ => 1.0,
    };
    for pair in events.windows(2) {
        let (at, file, line, stack) = &pair[0];
        let spent = (pair[1].0 - at).max(0.0);
        let mut seen = HashSet::new();
        for (depth, name) in stack.iter().enumerate() {
            if !seen.insert(*name) {
                continue;
            }
            let row = functions.entry((*name).to_string()).or_default();
            row.total += spent;
            if depth == 0 {
                row.own += spent;
                row.file = within(file, root);
                if row.line == 0 || *line < row.line {
                    row.line = *line;
                }
            }
        }
    }
    let rows: Vec<Value> = functions
        .into_iter()
        .filter(|(_, f)| !f.file.is_empty() && f.line > 0)
        .map(|(name, f)| {
            json!({"file":f.file,"name":name,"line":f.line,"self":f.own,"total":f.total,"calls":0,
                "share":(f.own / wall).min(1.0)})
        })
        .collect();
    json!({ "functions": rows })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_shell_trace_becomes_time_per_function() {
        let trace = "+\tfa\t10.0\trun.sh\t9\t\t\n+\tfa\t10.1\trun.sh\t3\tcommon main\t\n++\tfa\t10.9\trun.sh\t4\tcommon main\t\n+\tfa\t11.0\trun.sh\t10\tmain\t\n";
        let out = shell_rows(trace, Path::new("/w"));
        let rows = out["functions"].as_array().unwrap();
        assert_eq!(rows.len(), 1);
        assert_eq!((rows[0]["name"].as_str(), rows[0]["line"].as_u64()), (Some("common"), Some(3)));
        assert!((rows[0]["self"].as_f64().unwrap() - 0.9).abs() < 1e-6);
    }

    #[test]
    fn a_file_is_found_however_bash_wrote_its_path() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().join("project");
        std::fs::create_dir_all(root.join("lib")).unwrap();
        std::fs::write(root.join("lib/a.sh"), "").unwrap();
        for written in [
            "lib/a.sh",
            "./lib/a.sh",
            "lib/x/../a.sh",
            "/c/Users/me/project/lib/a.sh",
            "/tmp/abc/project/./lib/a.sh",
            "C:\\w\\project\\lib\\a.sh",
        ] {
            assert_eq!(within(written, &root), "lib/a.sh", "{written}");
        }
        assert_eq!(within("/usr/share/a.sh", &root), "/usr/share/a.sh");
    }

    #[test]
    fn which_programs_it_covers() {
        let none = Path::new("/nowhere");
        assert!(covers("lua", none) && covers("lua5.4", none) && covers("dart", none) && covers("bash", none));
        assert!(!covers("luau", none) && !covers("node", none) && !covers("java", none));
    }
}
