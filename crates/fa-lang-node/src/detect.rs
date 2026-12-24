//! Looking at a project folder and saying what it is: no code is run, except `node --version`.

use crate::runtime;
use anyhow::Result;
use fa_core::{Cmd, Language, Workload, config::WorkloadKind, traits::Detection};
use serde_json::Value;
use std::path::{Path, PathBuf};

/// Folders that are never the project's own code.
const IGNORED_DIRS: &[&str] = &[
    "node_modules",
    "dist",
    "build",
    "coverage",
    "target",
    "vendor",
    "out",
    "venv",
    "__pycache__",
    "bower_components",
];

const JS_EXTENSIONS: &[&str] = &["js", "mjs", "cjs", "jsx"];
const TS_EXTENSIONS: &[&str] = &["ts", "mts", "cts", "tsx"];

/// How many directory entries one scan looks at before it stops.
const SCAN_LIMIT: usize = 30_000;

/// What a walk over the source files found.
#[derive(Debug, Default)]
pub(crate) struct Scan {
    pub js: bool,
    pub ts: bool,
    pub jsx: bool,
    pub vue: bool,
    pub svelte: bool,
    /// TypeScript files (not `.d.ts`), at most a few hundred.
    pub ts_files: Vec<PathBuf>,
    /// Files whose names follow the `node:test` conventions.
    pub test_files: Vec<PathBuf>,
}

fn is_ignored_dir(name: &str) -> bool {
    name.starts_with('.') || IGNORED_DIRS.contains(&name)
}

fn extension(name: &str) -> Option<&str> {
    name.rsplit_once('.').map(|(_, e)| e)
}

/// The conventions `node --test` uses to find test files.
pub(crate) fn looks_like_test_file(rel_dir: &str, name: &str) -> bool {
    let Some((stem, ext)) = name.rsplit_once('.') else { return false };
    if !JS_EXTENSIONS.contains(&ext) && !TS_EXTENSIONS.contains(&ext) || ext == "jsx" || ext == "tsx" {
        return false;
    }
    let in_test_dir = rel_dir.split('/').any(|part| part == "test");
    stem.ends_with(".test")
        || stem.ends_with("-test")
        || stem.ends_with("_test")
        || stem.starts_with("test-")
        || stem == "test"
        || in_test_dir
}

/// Walks the project's own folders (depth at most 8) collecting what the detection needs.
pub(crate) fn scan(root: &Path) -> Scan {
    let mut out = Scan::default();
    let mut budget = SCAN_LIMIT;
    let mut stack: Vec<(PathBuf, String, usize)> = vec![(root.to_path_buf(), String::new(), 0)];
    while let Some((dir, rel, depth)) = stack.pop() {
        let Ok(entries) = std::fs::read_dir(&dir) else { continue };
        let mut entries: Vec<_> = entries.flatten().collect();
        entries.sort_by_key(|e| e.file_name());
        for entry in entries {
            if budget == 0 {
                return out;
            }
            budget -= 1;
            let name = entry.file_name().to_string_lossy().into_owned();
            let Ok(kind) = entry.file_type() else { continue };
            if kind.is_dir() {
                if depth < 8 && !is_ignored_dir(&name) {
                    let child_rel = if rel.is_empty() { name.clone() } else { format!("{rel}/{name}") };
                    stack.push((entry.path(), child_rel, depth + 1));
                }
                continue;
            }
            let Some(ext) = extension(&name) else { continue };
            if name.ends_with(".d.ts") || name.ends_with(".d.mts") || name.ends_with(".d.cts") {
                continue;
            }
            if JS_EXTENSIONS.contains(&ext) {
                out.js = true;
                out.jsx |= ext == "jsx";
            } else if TS_EXTENSIONS.contains(&ext) {
                out.ts = true;
                out.jsx |= ext == "tsx";
                if out.ts_files.len() < 300 {
                    out.ts_files.push(entry.path());
                }
            } else {
                // Component files are indexed, never taken for tests.
                out.vue |= ext == "vue";
                out.svelte |= ext == "svelte";
                continue;
            }
            if out.test_files.len() < 200 && looks_like_test_file(&rel, &name) {
                out.test_files.push(entry.path());
            }
        }
    }
    out
}

/// A text file's start, for cheap pattern checks (never more than 256 KB).
fn head(path: &Path) -> String {
    use std::io::Read;
    let mut text = Vec::new();
    if let Ok(file) = std::fs::File::open(path) {
        let _ = file.take(256 * 1024).read_to_end(&mut text);
    }
    String::from_utf8_lossy(&text).into_owned()
}

/// JSON with comments and trailing commas (tsconfig.json), as a value. `Null` when it cannot be read.
pub(crate) fn parse_jsonc(text: &str) -> Value {
    let mut out = String::with_capacity(text.len());
    let chars: Vec<char> = text.trim_start_matches('\u{feff}').chars().collect();
    let mut i = 0;
    let mut in_string = false;
    while i < chars.len() {
        let c = chars[i];
        if in_string {
            out.push(c);
            if c == '\\' && i + 1 < chars.len() {
                out.push(chars[i + 1]);
                i += 1;
            } else if c == '"' {
                in_string = false;
            }
        } else if c == '"' {
            in_string = true;
            out.push(c);
        } else if c == '/' && chars.get(i + 1) == Some(&'/') {
            while i < chars.len() && chars[i] != '\n' {
                i += 1;
            }
            continue;
        } else if c == '/' && chars.get(i + 1) == Some(&'*') {
            i += 2;
            while i + 1 < chars.len() && !(chars[i] == '*' && chars[i + 1] == '/') {
                i += 1;
            }
            i += 2;
            continue;
        } else {
            out.push(c);
        }
        i += 1;
    }
    // trailing commas before } or ]
    let mut cleaned = String::with_capacity(out.len());
    let bytes: Vec<char> = out.chars().collect();
    let mut in_str = false;
    let mut escaped = false;
    for (idx, &c) in bytes.iter().enumerate() {
        if in_str {
            cleaned.push(c);
            if escaped {
                escaped = false;
            } else if c == '\\' {
                escaped = true;
            } else if c == '"' {
                in_str = false;
            }
            continue;
        }
        if c == '"' {
            in_str = true;
        }
        if c == ',' {
            let next = bytes[idx + 1..].iter().find(|ch| !ch.is_whitespace());
            if matches!(next, Some('}') | Some(']')) {
                continue;
            }
        }
        cleaned.push(c);
    }
    serde_json::from_str(&cleaned).unwrap_or(Value::Null)
}

fn dependency_names(package: &Value) -> Vec<String> {
    let mut names = Vec::new();
    for key in ["dependencies", "devDependencies", "peerDependencies", "optionalDependencies"] {
        if let Some(map) = package.get(key).and_then(Value::as_object) {
            names.extend(map.keys().cloned());
        }
    }
    names
}

fn frameworks(deps: &[String]) -> Vec<String> {
    const KNOWN: &[(&str, &str)] = &[
        ("next", "next"),
        ("react", "react"),
        ("express", "express"),
        ("fastify", "fastify"),
        ("koa", "koa"),
        ("@nestjs/core", "nestjs"),
        ("vite", "vite"),
        ("vitest", "vitest"),
        ("jest", "jest"),
    ];
    KNOWN.iter().filter(|(dep, _)| deps.iter().any(|d| d == dep)).map(|(_, name)| (*name).to_string()).collect()
}

fn package_manager(root: &Path, package: &Value) -> Option<String> {
    let has = |name: &str| root.join(name).is_file();
    if has("pnpm-lock.yaml") {
        return Some("pnpm".into());
    }
    if has("yarn.lock") {
        return Some("yarn".into());
    }
    if has("bun.lock") || has("bun.lockb") {
        return Some("bun".into());
    }
    if has("package-lock.json") || has("npm-shrinkwrap.json") {
        return Some("npm".into());
    }
    let declared = package.get("packageManager").and_then(Value::as_str)?;
    let name = declared.split('@').next().unwrap_or("");
    ["npm", "pnpm", "yarn", "bun"].contains(&name).then(|| name.to_string())
}

/// `npm run build`, `pnpm run build`, `yarn run build`, `bun run build`: a shell string, so `.cmd` shims work.
pub(crate) fn run_script(pm: &str, script: &str) -> Cmd {
    Cmd::Shell(format!("{pm} run {script}"))
}

fn exec_tsc(pm: &str) -> Cmd {
    Cmd::Shell(match pm {
        "pnpm" => "pnpm exec tsc --noEmit".to_string(),
        "yarn" => "yarn tsc --noEmit".to_string(),
        "bun" => "bunx tsc --noEmit".to_string(),
        _ => "npx tsc --noEmit".to_string(),
    })
}

fn script<'a>(package: &'a Value, name: &str) -> Option<&'a str> {
    package.get("scripts")?.get(name)?.as_str().map(str::trim).filter(|s| !s.is_empty())
}

/// npm's placeholder: `echo "Error: no test specified" && exit 1`.
fn is_default_test_script(text: &str) -> bool {
    text.contains("no test specified")
}

fn uses_node_test(files: &[PathBuf]) -> bool {
    files.iter().take(20).any(|f| {
        let text = head(f);
        text.contains("node:test") || text.contains("require(\"test\")") || text.contains("require('test')")
    })
}

/// A one-shot script that plainly runs one file with node: `node scripts/report.js`.
fn plain_node_script(root: &Path, text: &str) -> bool {
    let mut parts = text.split_whitespace();
    if parts.next() != Some("node") {
        return false;
    }
    let args: Vec<&str> = parts.collect();
    let [file] = args.as_slice() else { return false };
    if file.starts_with('-') || file.contains(['&', '|', ';', '$', '<', '>']) {
        return false;
    }
    let source = head(&root.join(file));
    if source.is_empty() {
        return false;
    }
    const SERVER_SIGNS: &[&str] = &[
        ".listen(",
        "createServer",
        "express()",
        "fastify(",
        "new Koa",
        "setInterval",
        "WebSocketServer",
        "http.Server",
        "watch(",
    ];
    !SERVER_SIGNS.iter().any(|s| source.contains(s))
}

fn workloads(root: &Path, package: &Value, pm: &str, notes: &mut Vec<String>) -> Vec<Workload> {
    let mut out = Vec::new();
    let mk = |name: &str, run: Cmd, kind: WorkloadKind| Workload { kind, ..Workload::new(name, run) };
    for name in ["bench", "benchmark"] {
        if let Some(text) = script(package, name) {
            // a plain `node file` runs as written, so the probe's NODE_OPTIONS reach it; the rest goes through the manager
            let run = if text.starts_with("node ") && !text.contains(['&', '|', ';']) {
                Cmd::Shell(text.to_string())
            } else {
                run_script(pm, name)
            };
            out.push(mk(name, run, WorkloadKind::Bench));
            break;
        }
    }
    if let Some(text) = script(package, "start")
        && plain_node_script(root, text)
    {
        out.push(mk("start", Cmd::Shell(text.to_string()), WorkloadKind::Run));
    }
    if out.is_empty() {
        notes.push(
            "No workload was added. A start script usually runs a server, which is not a one-shot command. \
             Add a [[workload]] to fast.toml with a command that does typical work and exits, \
             for example: run = \"node scripts/import.js data/sample.csv\""
                .to_string(),
        );
    }
    out
}

fn mentions(source: &str, line_starts: &[&str]) -> bool {
    source.lines().any(|line| {
        let t = line.trim_start();
        line_starts.iter().any(|s| t.starts_with(s))
    })
}

/// What in a TypeScript project Node's own type stripping cannot run.
pub(crate) fn typescript_notes(root: &Path, scan: &Scan, version: &str) -> Vec<String> {
    let mut notes = Vec::new();
    let tsconfig_path = root.join("tsconfig.json");
    let tsconfig = std::fs::read_to_string(&tsconfig_path).map(|t| parse_jsonc(&t)).unwrap_or(Value::Null);
    let options = tsconfig.get("compilerOptions");
    let flag = |name: &str| options.and_then(|o| o.get(name)).and_then(Value::as_bool).unwrap_or(false);
    let mut reasons: Vec<&str> = Vec::new();
    if options.and_then(|o| o.get("paths")).and_then(Value::as_object).is_some_and(|p| !p.is_empty()) {
        reasons.push("path aliases (\"paths\" in tsconfig.json)");
    }
    if flag("experimentalDecorators") || flag("emitDecoratorMetadata") {
        reasons.push("decorators");
    }
    let (mut enums, mut namespaces, mut decorators, mut param_props) = (false, false, false, false);
    for file in scan.ts_files.iter().filter(|f| !f.to_string_lossy().ends_with("x")) {
        let text = head(file);
        enums |= mentions(&text, &["enum ", "export enum ", "const enum ", "export const enum "]);
        namespaces |= mentions(&text, &["namespace ", "export namespace "]);
        decorators |= text.lines().any(|l| {
            let t = l.trim_start();
            t.starts_with('@') && t[1..].chars().next().is_some_and(|c| c.is_ascii_alphabetic())
        });
        param_props |= text.lines().any(|l| {
            l.contains("constructor(")
                && [
                    " private ",
                    "(private ",
                    " public ",
                    "(public ",
                    " protected ",
                    "(protected ",
                    " readonly ",
                    "(readonly ",
                ]
                .iter()
                .any(|m| l.contains(m))
        });
    }
    if enums {
        reasons.push("enums");
    }
    if namespaces {
        reasons.push("namespaces");
    }
    if decorators && !reasons.contains(&"decorators") {
        reasons.push("decorators");
    }
    if param_props {
        reasons.push("constructor parameter properties (private x: T)");
    }
    if scan.jsx {
        reasons.push("JSX");
    }
    if !reasons.is_empty() {
        notes.push(format!(
            "This TypeScript code uses {}. Node runs TypeScript by removing the types, so it cannot run these \
             without a build step. Measure the built output instead (set the build command in [checks] and run the \
             workload on the build), or change the code to plain syntax.",
            reasons.join(", ")
        ));
    }
    if !runtime::strips_types(version) {
        notes.push(format!(
            "TypeScript files need Node 22.18 or newer to run directly. This Node is {version}: build the project first, or install a newer Node."
        ));
    }
    notes
}

fn runtime_notes(root: &Path, package: &Value, notes: &mut Vec<String>) {
    let has = |name: &str| root.join(name).is_file();
    let script_uses = |tool: &str| {
        package.get("scripts").and_then(Value::as_object).is_some_and(|s| {
            s.values().filter_map(Value::as_str).any(|t| t.trim_start().starts_with(&format!("{tool} ")))
        })
    };
    let declared = package.get("packageManager").and_then(Value::as_str).unwrap_or("");
    if has("bun.lock") || has("bun.lockb") || has("bunfig.toml") || declared.starts_with("bun@") || script_uses("bun") {
        notes.push(
            "This project looks like it runs under Bun. fast-anything v2 measures with Node, so times can differ \
             and anything that needs Bun's own APIs will not run."
                .to_string(),
        );
    }
    if has("deno.json") || has("deno.jsonc") || has("deno.lock") || script_uses("deno") {
        notes.push(
            "This project looks like it runs under Deno. fast-anything v2 measures with Node, so times can differ \
             and anything that needs Deno's own APIs or URL imports will not run."
                .to_string(),
        );
    }
}

fn source_roots(root: &Path) -> Vec<String> {
    let found: Vec<String> =
        ["src", "lib", "app", "server"].iter().filter(|d| root.join(d).is_dir()).map(|d| (*d).to_string()).collect();
    if found.is_empty() { vec![".".to_string()] } else { found }
}

/// Looks at `root`. `None` when there is no JavaScript or TypeScript there.
pub(crate) fn detect(root: &Path) -> Result<Option<Detection>> {
    let package_path = root.join("package.json");
    let mut notes = Vec::new();
    let package = match std::fs::read_to_string(&package_path) {
        Ok(text) => match serde_json::from_str::<Value>(text.trim_start_matches('\u{feff}')) {
            Ok(v) => Some(v),
            Err(e) => {
                notes.push(format!(
                    "package.json is not valid JSON ({e}), so its scripts and dependencies were not read."
                ));
                Some(Value::Null)
            }
        },
        Err(_) => None,
    };
    let found = scan(root);
    let has_tsconfig = root.join("tsconfig.json").is_file();
    if package.is_none() && !found.js && !found.ts && !has_tsconfig {
        return Ok(None);
    }
    let package_json = package.clone().unwrap_or(Value::Null);
    let deps = dependency_names(&package_json);

    let mut languages = Vec::new();
    let is_ts = found.ts || has_tsconfig;
    if found.js || !is_ts {
        languages.push(Language::JavaScript);
    }
    if is_ts {
        languages.push(Language::TypeScript);
    }
    if found.vue {
        languages.push(Language::Vue);
    }
    if found.svelte {
        languages.push(Language::Svelte);
    }

    let (runtime_path, runtime_version) = match runtime::find_node() {
        Ok(path) => {
            let version = runtime::node_version(&path).unwrap_or_default();
            (path.to_string_lossy().into_owned(), version)
        }
        Err(_) => {
            notes.push(
                "Node.js was not found on this machine. Install Node.js 20 or newer from https://nodejs.org."
                    .to_string(),
            );
            (String::new(), String::new())
        }
    };
    if !runtime_version.is_empty() && !runtime::at_least(&runtime_version, runtime::MIN_NODE_MAJOR, 0) {
        notes.push(format!("This Node is {runtime_version}. fast-anything v2 needs Node 20 or newer."));
    }

    let pm =
        if package.is_some() { package_manager(root, &package_json).or_else(|| Some("npm".to_string())) } else { None };
    let pm_name = pm.clone().unwrap_or_else(|| "npm".to_string());

    // tests: the project's own script, else node --test when node:test files exist
    let mut test = None;
    if script(&package_json, "test").is_some_and(|t| !is_default_test_script(t)) {
        test = Some(run_script(&pm_name, "test"));
    } else if !found.test_files.is_empty() && uses_node_test(&found.test_files) {
        test = Some(Cmd::Argv(vec!["node".into(), "--test".into()]));
    }
    let lint = script(&package_json, "lint").map(|_| run_script(&pm_name, "lint"));
    let typescript_dep = deps.iter().any(|d| d == "typescript");
    let typecheck = if let Some(name) =
        ["typecheck", "type-check", "check-types"].iter().find(|n| script(&package_json, n).is_some())
    {
        Some(run_script(&pm_name, name))
    } else if typescript_dep && has_tsconfig {
        Some(exec_tsc(&pm_name))
    } else {
        None
    };
    let build = script(&package_json, "build").map(|_| run_script(&pm_name, "build"));

    runtime_notes(root, &package_json, &mut notes);
    if is_ts {
        notes.extend(typescript_notes(root, &found, &runtime_version));
    }
    let workloads = workloads(root, &package_json, &pm_name, &mut notes);

    let mut links = Vec::new();
    if root.join("node_modules").is_dir() {
        links.push("node_modules".to_string());
    }

    Ok(Some(Detection {
        languages,
        runtime: runtime_path,
        runtime_version,
        package_manager: pm,
        frameworks: frameworks(&deps),
        source_roots: source_roots(root),
        workloads,
        test,
        lint,
        typecheck,
        build,
        links,
        exclude: ["dist/**", "build/**", ".next/**", "coverage/**", "**/*.min.js", "**/*.d.ts"]
            .iter()
            .map(|s| (*s).to_string())
            .collect(),
        notes,
    }))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn project(files: &[(&str, &str)]) -> tempfile::TempDir {
        let dir = tempfile::tempdir().unwrap();
        for (path, text) in files {
            let full = dir.path().join(path);
            std::fs::create_dir_all(full.parent().unwrap()).unwrap();
            std::fs::write(full, text).unwrap();
        }
        dir
    }

    fn detected(files: &[(&str, &str)]) -> Detection {
        let dir = project(files);
        detect(dir.path()).unwrap().expect("a node project")
    }

    #[test]
    fn a_folder_without_javascript_is_not_a_node_project() {
        let dir = project(&[
            ("main.py", "print(1)"),
            ("README.md", "hi"),
            ("node_modules/x/index.js", "1"),
            ("dist/a.js", "1"),
        ]);
        assert!(detect(dir.path()).unwrap().is_none());
    }

    #[test]
    fn source_files_alone_are_enough() {
        let d = detected(&[("src/index.js", "console.log(1)")]);
        assert_eq!(d.languages, vec![Language::JavaScript]);
        assert_eq!(d.package_manager, None);
        assert_eq!(d.source_roots, vec!["src"]);
        let t = detected(&[("a.ts", "export const a: number = 1")]);
        assert_eq!(t.languages, vec![Language::TypeScript]);
    }

    #[test]
    fn package_json_alone_is_enough_and_defaults_to_npm() {
        let d = detected(&[("package.json", r#"{"name":"x"}"#)]);
        assert_eq!(d.package_manager.as_deref(), Some("npm"));
        assert_eq!(d.languages, vec![Language::JavaScript]);
        assert!(d.exclude.contains(&"dist/**".to_string()) && d.exclude.contains(&"**/*.d.ts".to_string()));
        assert_eq!(d.source_roots, vec!["."]);
    }

    #[test]
    fn the_lock_file_names_the_package_manager() {
        for (lock, expected) in [
            ("pnpm-lock.yaml", "pnpm"),
            ("yarn.lock", "yarn"),
            ("bun.lock", "bun"),
            ("bun.lockb", "bun"),
            ("package-lock.json", "npm"),
        ] {
            let d = detected(&[("package.json", "{}"), (lock, "")]);
            assert_eq!(d.package_manager.as_deref(), Some(expected), "{lock}");
        }
        let d = detected(&[("package.json", r#"{"packageManager":"pnpm@9.1.0"}"#)]);
        assert_eq!(d.package_manager.as_deref(), Some("pnpm"));
        let d = detected(&[("package.json", r#"{"packageManager":"yarn@4.0.0"}"#), ("package-lock.json", "{}")]);
        assert_eq!(d.package_manager.as_deref(), Some("npm"), "a lock file wins over the field");
    }

    #[test]
    fn typescript_comes_from_tsconfig_or_files() {
        let d = detected(&[("package.json", "{}"), ("tsconfig.json", "{}")]);
        assert_eq!(d.languages, vec![Language::TypeScript]);
        let d = detected(&[("package.json", "{}"), ("a.js", "1"), ("b.mts", "export {}")]);
        assert_eq!(d.languages, vec![Language::JavaScript, Language::TypeScript]);
        let d = detected(&[("package.json", "{}"), ("types.d.ts", "export {}")]);
        assert_eq!(d.languages, vec![Language::JavaScript], "a declaration file is not TypeScript code");
    }

    #[test]
    fn frameworks_come_from_dependencies() {
        let d = detected(&[(
            "package.json",
            r#"{"dependencies":{"express":"4","react":"18","@nestjs/core":"10"},"devDependencies":{"vitest":"1","jest":"29","left-pad":"1"}}"#,
        )]);
        assert_eq!(d.frameworks, vec!["react", "express", "nestjs", "vitest", "jest"]);
    }

    #[test]
    fn scripts_become_commands_in_the_package_managers_words() {
        let d = detected(&[
            (
                "package.json",
                r#"{"scripts":{"test":"vitest run","lint":"eslint .","build":"tsc -p .","typecheck":"tsc --noEmit"}}"#,
            ),
            ("pnpm-lock.yaml", ""),
        ]);
        assert_eq!(d.test, Some(Cmd::Shell("pnpm run test".into())));
        assert_eq!(d.lint, Some(Cmd::Shell("pnpm run lint".into())));
        assert_eq!(d.build, Some(Cmd::Shell("pnpm run build".into())));
        assert_eq!(d.typecheck, Some(Cmd::Shell("pnpm run typecheck".into())));
    }

    #[test]
    fn typescript_projects_get_a_typecheck_command() {
        let d = detected(&[
            ("package.json", r#"{"devDependencies":{"typescript":"5"}}"#),
            ("tsconfig.json", "{}"),
            ("a.ts", "export {}"),
        ]);
        assert_eq!(d.typecheck, Some(Cmd::Shell("npx tsc --noEmit".into())));
        let d = detected(&[
            ("package.json", r#"{"devDependencies":{"typescript":"5"}}"#),
            ("tsconfig.json", "{}"),
            ("yarn.lock", ""),
        ]);
        assert_eq!(d.typecheck, Some(Cmd::Shell("yarn tsc --noEmit".into())));
    }

    #[test]
    fn npms_placeholder_test_script_is_not_a_test_command() {
        let d = detected(&[("package.json", r#"{"scripts":{"test":"echo \"Error: no test specified\" && exit 1"}}"#)]);
        assert_eq!(d.test, None);
    }

    #[test]
    fn node_test_is_used_when_files_follow_its_conventions_and_use_it() {
        let d = detected(&[
            ("package.json", r#"{"scripts":{}}"#),
            ("test/add.test.js", "const test = require('node:test');\ntest('a', () => {});"),
        ]);
        assert_eq!(d.test, Some(Cmd::Argv(vec!["node".into(), "--test".into()])));
        // a test file for another runner is not run with node --test
        let d = detected(&[("package.json", "{}"), ("a.test.js", "describe('x', () => { it('y', () => {}) })")]);
        assert_eq!(d.test, None);
        // and a real script wins
        let d = detected(&[("package.json", r#"{"scripts":{"test":"jest"}}"#), ("a.test.js", "require('node:test')")]);
        assert_eq!(d.test, Some(Cmd::Shell("npm run test".into())));
    }

    #[test]
    fn test_file_names_follow_the_node_conventions() {
        assert!(
            looks_like_test_file("", "a.test.js")
                && looks_like_test_file("src", "a-test.mjs")
                && looks_like_test_file("", "a_test.cjs")
        );
        assert!(
            looks_like_test_file("", "test-a.js")
                && looks_like_test_file("test", "helper.js")
                && looks_like_test_file("", "a.test.ts")
        );
        assert!(
            !looks_like_test_file("src", "a.js")
                && !looks_like_test_file("", "a.test.jsx")
                && !looks_like_test_file("", "README.md")
        );
    }

    #[test]
    fn a_server_start_script_is_not_a_workload_but_a_plain_one_is() {
        let d = detected(&[
            ("package.json", r#"{"scripts":{"start":"node server.js"}}"#),
            ("server.js", "require('http').createServer(() => {}).listen(3000)"),
        ]);
        assert!(d.workloads.is_empty());
        assert!(
            d.notes.iter().any(|n| n.contains("No workload was added") && n.contains("[[workload]]")),
            "{:?}",
            d.notes
        );
        let d = detected(&[
            ("package.json", r#"{"scripts":{"start":"node report.js"}}"#),
            ("report.js", "console.log(1 + 1)"),
        ]);
        assert_eq!(d.workloads.len(), 1);
        assert_eq!(d.workloads[0].name, "start");
        assert_eq!(d.workloads[0].run, Cmd::Shell("node report.js".into()));
        assert!(d.notes.iter().all(|n| !n.contains("No workload")));
    }

    #[test]
    fn a_bench_script_is_a_bench_workload() {
        let d = detected(&[("package.json", r#"{"scripts":{"bench":"vitest bench","start":"next dev"}}"#)]);
        assert_eq!(d.workloads.len(), 1);
        assert_eq!((d.workloads[0].name.as_str(), d.workloads[0].kind), ("bench", WorkloadKind::Bench));
        assert_eq!(d.workloads[0].run, Cmd::Shell("npm run bench".into()));
    }

    #[test]
    fn node_modules_is_linked_only_when_it_exists() {
        let d = detected(&[("package.json", "{}")]);
        assert!(d.links.is_empty());
        let d = detected(&[("package.json", "{}"), ("node_modules/x/index.js", "1")]);
        assert_eq!(d.links, vec!["node_modules"]);
    }

    #[test]
    fn bun_and_deno_projects_are_told_that_node_measures_them() {
        let d = detected(&[("package.json", "{}"), ("bun.lockb", "")]);
        assert!(d.notes.iter().any(|n| n.contains("Bun") && n.contains("Node")), "{:?}", d.notes);
        let d = detected(&[("deno.json", "{}"), ("main.ts", "console.log(1)")]);
        assert!(d.notes.iter().any(|n| n.contains("Deno")), "{:?}", d.notes);
        let d = detected(&[("package.json", r#"{"scripts":{"dev":"bun run src/index.ts"}}"#)]);
        assert!(d.notes.iter().any(|n| n.contains("Bun")));
        let plain = detected(&[("package.json", "{}")]);
        assert!(plain.notes.iter().all(|n| !n.contains("Bun") && !n.contains("Deno")));
    }

    #[test]
    fn typescript_that_needs_a_build_is_explained() {
        let d = detected(&[
            ("package.json", "{}"),
            (
                "tsconfig.json",
                "// comment\n{ \"compilerOptions\": { \"paths\": { \"@/*\": [\"src/*\"] }, /* x */ \"strict\": true, }, }",
            ),
            ("src/a.ts", "export enum Color { Red }\n@Injectable()\nclass A { constructor(private x: number) {} }"),
        ]);
        let note = d.notes.iter().find(|n| n.contains("build step")).expect("a note about the build");
        for what in ["path aliases", "enums", "decorators", "parameter properties"] {
            assert!(note.contains(what), "{what} missing from: {note}");
        }
        let plain = detected(&[
            ("package.json", "{}"),
            ("src/a.ts", "export const x: number = 1;\n// enum is only a word here"),
        ]);
        assert!(plain.notes.iter().all(|n| !n.contains("build step")), "{:?}", plain.notes);
    }

    #[test]
    fn tsconfig_comments_and_trailing_commas_are_read() {
        let v = parse_jsonc("{\n // c\n \"a\": [1, 2,], /* b */ \"url\": \"http://x/*y*/\",\n}");
        assert_eq!(v["a"], serde_json::json!([1, 2]));
        assert_eq!(v["url"], "http://x/*y*/");
        assert_eq!(parse_jsonc("not json"), Value::Null);
    }

    #[test]
    fn a_string_ending_in_an_escaped_backslash_does_not_hide_the_trailing_commas_after_it() {
        let v = parse_jsonc(r#"{"dir": "C:\\", "paths": {"@/*": ["src/*",],}, "a": [1, 2,],}"#);
        assert_eq!(v["dir"], "C:\\");
        assert_eq!(v["paths"]["@/*"], serde_json::json!(["src/*"]));
        assert_eq!(v["a"], serde_json::json!([1, 2]));
    }

    #[test]
    fn a_broken_package_json_is_reported_not_fatal() {
        let d = detected(&[("package.json", "{ nope"), ("a.js", "1")]);
        assert!(d.notes.iter().any(|n| n.contains("not valid JSON")));
    }

    #[test]
    fn folders_that_are_not_the_projects_own_are_skipped() {
        let dir = project(&[("node_modules/x/a.ts", "1"), (".next/a.ts", "1"), ("dist/a.ts", "1"), ("src/a.js", "1")]);
        let found = scan(dir.path());
        assert!(found.js && !found.ts);
    }

    #[test]
    fn paths_with_spaces_and_non_ascii_names_work() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().join("mon projet \u{e9}t\u{e9}");
        std::fs::create_dir_all(root.join("src")).unwrap();
        std::fs::write(root.join("src").join("caf\u{e9}.ts"), "export const a = 1").unwrap();
        std::fs::write(root.join("package.json"), "{}\r\n").unwrap();
        let d = detect(&root).unwrap().unwrap();
        assert_eq!(d.languages, vec![Language::TypeScript]);
    }

    #[test]
    fn the_runtime_is_the_node_on_the_path() {
        let d = detected(&[("a.js", "1")]);
        // this machine has node: the path is absolute and the version looks like 22.11.0
        assert!(!d.runtime.is_empty() && Path::new(&d.runtime).is_absolute(), "{}", d.runtime);
        assert!(
            d.runtime_version.split('.').count() >= 2 && !d.runtime_version.starts_with('v'),
            "{}",
            d.runtime_version
        );
    }
}
