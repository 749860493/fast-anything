//! How a Rust port is added to a Node.js project: one napi-rs crate in `native/`, built into
//! `native/index.node`, loaded behind the original function with a fallback.

use fa_core::{Cmd, traits::NativeRecipe};
use std::path::Path;

const CARGO_TOML: &str = include_str!("../templates/native/Cargo.toml.tmpl");
const BUILD_RS: &str = include_str!("../templates/native/build.rs.tmpl");
const LIB_RS: &str = include_str!("../templates/native/lib.rs.tmpl");
const BUILD_MJS: &str = include_str!("../templates/native/build.mjs.tmpl");

/// The folder of the native crate, relative to the project root.
pub(crate) const CRATE_DIR: &str = "native";

/// The files of a new native crate, as `(path relative to the root, content)`.
pub(crate) fn scaffold_files() -> Vec<(String, String)> {
    vec![
        (format!("{CRATE_DIR}/Cargo.toml"), CARGO_TOML.to_string()),
        (format!("{CRATE_DIR}/build.rs"), BUILD_RS.to_string()),
        (format!("{CRATE_DIR}/src/lib.rs"), LIB_RS.to_string()),
        (format!("{CRATE_DIR}/build.mjs"), BUILD_MJS.to_string()),
        (format!("{CRATE_DIR}/.gitignore"), "target/\nindex.node\n".to_string()),
    ]
}

fn rules() -> Vec<String> {
    [
        "Keep the public JavaScript function: same name, same arguments, same return value. Change only what happens inside it. Other code and the tests must not have to change.",
        "Keep the JavaScript original in the file as the reference (rename it, for example `slowSum_js`, and keep it exported for tests). The referee replays recorded calls against the function and compares with what the original answered.",
        "Load the addon behind a guard: use require inside a try block (createRequire in an ES module), and fall back to the original when loading fails or when FAST_ANYTHING_DISABLE=1 is set. CommonJS: `let native = null; if (process.env.FAST_ANYTHING_DISABLE !== \"1\") { try { native = require(\"./native/index.node\"); } catch { native = null; } }`. ES module: `import { createRequire } from \"node:module\"; const require = createRequire(import.meta.url);` first, then the same.",
        "The function then reads `return native ? native.fastName(args) : slowName_js(args);`. Never let a failure to load stop the program.",
        "Pass typed arrays and Buffers across the boundary (Float64Array, Int32Array, Uint8Array), not arrays of numbers and not one element per call. One call that does the whole loop is the point.",
        "Mind UTF-16 and UTF-8. JavaScript strings are UTF-16 units; Rust strings are UTF-8. If the original uses length, charCodeAt or indexes into a string, work on u16 units (or pass the text as a Uint16Array) so the answers match, including emoji and unpaired surrogates.",
        "Numbers are f64 in JavaScript. A whole number beyond 2^53 has already been rounded when it reaches Rust. If the original uses BigInt, use BigInt on the Rust side too. Return the same kind of number the original returned.",
        "Errors thrown from Rust must have the same class and message as the original's. A native function is synchronous: keep any async wrapper in JavaScript.",
        "Build with `node native/build.mjs` (it runs cargo build --release and copies the result to native/index.node). Do not commit index.node or the target folder. Add the build to the project's own build or install step.",
    ]
    .iter()
    .map(|r| (*r).to_string())
    .collect()
}

/// The recipe for the project at `root`. The scaffold is empty when a native crate is already there.
pub(crate) fn native_recipe(root: &Path) -> NativeRecipe {
    let present = root.join(CRATE_DIR).join("Cargo.toml").is_file();
    NativeRecipe {
        crate_dir: CRATE_DIR.to_string(),
        binding: "napi-rs (a Node.js addon, N-API), loaded with require".to_string(),
        build: vec![Cmd::Argv(vec!["node".to_string(), format!("{CRATE_DIR}/build.mjs")])],
        scaffold: if present { Vec::new() } else { scaffold_files() },
        rules: rules(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_scaffold_names_the_current_napi_crates() {
        assert!(
            CARGO_TOML.contains("napi = {")
                && CARGO_TOML.contains("napi-derive = ")
                && CARGO_TOML.contains("napi-build = ")
        );
        assert!(CARGO_TOML.contains("cdylib") && CARGO_TOML.contains("[workspace]"));
        assert!(BUILD_RS.contains("napi_build::setup()"));
        assert!(LIB_RS.contains("#[napi]"));
    }

    #[test]
    fn the_scaffold_has_the_four_files_and_is_skipped_when_a_crate_exists() {
        let dir = tempfile::tempdir().unwrap();
        let recipe = native_recipe(dir.path());
        let paths: Vec<&str> = recipe.scaffold.iter().map(|(p, _)| p.as_str()).collect();
        for want in ["native/Cargo.toml", "native/build.rs", "native/src/lib.rs", "native/build.mjs"] {
            assert!(paths.contains(&want), "{want} missing from {paths:?}");
        }
        assert_eq!(recipe.crate_dir, "native");
        assert_eq!(recipe.build, vec![Cmd::Argv(vec!["node".into(), "native/build.mjs".into()])]);
        std::fs::create_dir_all(dir.path().join("native")).unwrap();
        std::fs::write(dir.path().join("native").join("Cargo.toml"), "[package]").unwrap();
        assert!(native_recipe(dir.path()).scaffold.is_empty());
    }

    #[test]
    fn the_rules_cover_the_fallback_the_original_and_the_boundary() {
        let rules = rules().join("\n");
        for must in
            ["same name", "reference", "FAST_ANYTHING_DISABLE", "createRequire", "typed arrays", "UTF-16", "2^53"]
        {
            assert!(rules.contains(must), "rules lack {must}");
        }
    }
}

#[cfg(test)]
mod build_tests {
    use super::*;
    use std::process::Command;

    /// Writes the scaffold into a temporary project, builds it the way the recipe says, and loads the
    /// result from Node. Needs a network (first build) and a few minutes: run it by hand with
    /// `cargo test -p fa-lang-node -- --ignored the_scaffold_really_builds`.
    #[test]
    #[ignore = "downloads and builds the napi crates: slow, needs a network"]
    fn the_scaffold_really_builds_and_loads_in_node() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().join("mon projet \u{e9}t\u{e9}");
        let recipe = native_recipe(&root);
        for (path, text) in &recipe.scaffold {
            let full = root.join(path);
            std::fs::create_dir_all(full.parent().unwrap()).unwrap();
            std::fs::write(full, text).unwrap();
        }
        let Cmd::Argv(argv) = &recipe.build[0] else { panic!("the build command is an argv") };
        let build = Command::new(&argv[0]).args(&argv[1..]).current_dir(&root).output().unwrap();
        assert!(
            build.status.success(),
            "{}\n{}",
            String::from_utf8_lossy(&build.stdout),
            String::from_utf8_lossy(&build.stderr)
        );
        let addon = root.join("native").join("index.node");
        assert!(addon.is_file(), "native/index.node was not made");
        let script = "const m = require('./native/index.node'); console.log(JSON.stringify([typeof m.fastAnythingReady, m.fastAnythingReady()]));";
        let run = Command::new("node").arg("-e").arg(script).current_dir(&root).output().unwrap();
        assert!(run.status.success(), "{}", String::from_utf8_lossy(&run.stderr));
        assert_eq!(String::from_utf8_lossy(&run.stdout).trim(), r#"["function",true]"#);
    }
}
