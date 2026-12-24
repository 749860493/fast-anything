//! fast-anything: the Node.js / TypeScript adapter (probe, harness, detection, native recipe).
//!
//! [`NodeAdapter`] implements [`fa_core::traits::LanguageAdapter`] for JavaScript and TypeScript. It
//! ships the files that run inside Node (`rt/`: the probe, the harness and their helpers, embedded
//! in the binary and written by [`LanguageAdapter::install_runtime`]), looks at a project folder
//! without running it, and knows how a Rust port is added to a Node.js project.
//!
//! Node 20 and newer is supported. TypeScript runs through Node's own type stripping (22.18 and
//! newer). The runtime files need no npm packages.

mod detect;
mod notes;
mod recipe;
mod runtime;

#[cfg(test)]
mod closed_tests;
#[cfg(test)]
mod fix_tests;
#[cfg(test)]
mod node_tests;
#[cfg(test)]
mod pin_tests;
#[cfg(test)]
mod probe_tests;

use anyhow::{Context, Result};
use fa_core::traits::{Detection, LanguageAdapter, Launch, NativeRecipe};
use fa_core::{Fault, Language, PlayKind};
use std::path::Path;

pub use runtime::merge_node_options;

/// The Node.js adapter. It holds no state.
#[derive(Debug, Clone, Copy, Default)]
pub struct NodeAdapter;

/// The adapter for JavaScript and TypeScript projects.
pub fn adapter() -> NodeAdapter {
    NodeAdapter
}

impl NodeAdapter {
    /// The `node` to run: the one the detection found, else the first on `PATH`. Faults when there is
    /// none or when it is older than Node 20.
    fn node_for(&self, detection: &Detection) -> Result<(String, String)> {
        let (path, version) = if detection.runtime.is_empty() {
            let found = runtime::find_node()?;
            let version = runtime::node_version(&found)?;
            (runtime::node_path(&found), version)
        } else {
            (detection.runtime.clone(), detection.runtime_version.clone())
        };
        if !version.is_empty() && !runtime::at_least(&version, runtime::MIN_NODE_MAJOR, 0) {
            return Err(Fault::new(
                "node-too-old",
                format!("Node {version} is too old: fast-anything needs Node 20 or newer"),
            )
            .hint("Install a newer Node.js from https://nodejs.org, or select one with nvm or fnm")
            .into());
        }
        Ok((path, version))
    }
}

impl LanguageAdapter for NodeAdapter {
    fn name(&self) -> &'static str {
        "node"
    }

    fn languages(&self) -> &'static [Language] {
        &[Language::JavaScript, Language::TypeScript, Language::Vue, Language::Svelte]
    }

    fn detect(&self, root: &Path) -> Result<Option<Detection>> {
        detect::detect(root).with_context(|| format!("looking at {}", root.display()))
    }

    fn install_runtime(&self, rt_dir: &Path) -> Result<()> {
        runtime::install(rt_dir)
    }

    fn probe_env(&self, rt_dir: &Path, spec_file: &Path) -> Result<Vec<(String, String)>> {
        let existing = std::env::var("NODE_OPTIONS").ok();
        Ok(vec![
            ("NODE_OPTIONS".to_string(), runtime::merge_node_options(existing.as_deref(), rt_dir)),
            (fa_core::protocol::ENV_PROBE_SPEC.to_string(), runtime::node_path(spec_file)),
        ])
    }

    fn tree_env(&self, _tree: &Path, _detection: &Detection) -> Vec<(String, String)> {
        // Relative imports follow the tree they live in, and `node_modules` is linked into it, so
        // nothing needs to point Node at another copy of the project.
        Vec::new()
    }

    fn harness(&self, rt_dir: &Path, tree: &Path, detection: &Detection) -> Result<Launch> {
        let (program, _version) = self.node_for(detection)?;
        Ok(Launch {
            program,
            args: vec![runtime::node_path(&rt_dir.join("harness.mjs"))],
            env: Vec::new(),
            cwd: tree.to_path_buf(),
        })
    }

    fn brief_notes(&self, play: PlayKind) -> Vec<String> {
        notes::brief_notes(play)
    }

    fn native_recipe(&self, root: &Path, _detection: &Detection) -> Option<NativeRecipe> {
        Some(recipe::native_recipe(root))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_adapter_says_who_it_is() {
        let a = adapter();
        assert_eq!(a.name(), "node");
        assert_eq!(a.languages(), &[Language::JavaScript, Language::TypeScript, Language::Vue, Language::Svelte]);
        assert_eq!(Language::JavaScript.adapter(), a.name());
    }

    #[test]
    fn probe_env_keeps_the_users_options_and_names_the_spec() {
        let dir = tempfile::tempdir().unwrap();
        let rt = dir.path().join("rt");
        let spec = dir.path().join("spec.json");
        let env = adapter().probe_env(&rt, &spec).unwrap();
        let get = |k: &str| env.iter().find(|(n, _)| n == k).map(|(_, v)| v.clone());
        assert!(get("NODE_OPTIONS").unwrap().contains("--require \""));
        assert!(get("NODE_OPTIONS").unwrap().contains("probe.cjs"));
        assert!(get("FAST_PROBE_SPEC").unwrap().ends_with("spec.json"));
    }

    #[test]
    fn the_harness_starts_node_in_the_tree_with_the_harness_script() {
        let dir = tempfile::tempdir().unwrap();
        let rt = dir.path().join("rt dir");
        let tree = dir.path().join("tree");
        let detection =
            Detection { runtime: "/usr/bin/node".into(), runtime_version: "22.11.0".into(), ..Detection::default() };
        let launch = adapter().harness(&rt, &tree, &detection).unwrap();
        assert_eq!(launch.program, "/usr/bin/node");
        assert_eq!(launch.cwd, tree);
        assert_eq!(launch.args.len(), 1);
        assert!(launch.args[0].ends_with("rt dir/harness.mjs"), "{}", launch.args[0]);
    }

    #[test]
    fn an_old_node_is_refused_with_a_next_step() {
        let detection = Detection { runtime: "node".into(), runtime_version: "18.20.0".into(), ..Detection::default() };
        let err = adapter().harness(Path::new("rt"), Path::new("t"), &detection).unwrap_err();
        let fault = Fault::of(&err).expect("a fault");
        assert_eq!(fault.code, "node-too-old");
        assert!(fault.hint.as_deref().unwrap_or("").contains("Install"));
    }

    #[test]
    fn the_tree_needs_no_extra_environment() {
        assert!(adapter().tree_env(Path::new("t"), &Detection::default()).is_empty());
    }
}
