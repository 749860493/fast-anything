use super::*;
use crate::testkit::{Sandbox, need_python, py_code, read_in, write_in};
use fa_core::progress::Recorded;
use fa_core::{Config, NoProgress, ProgressEvent};
use fa_sys::git::Tree;

fn is_link(path: &Path) -> bool {
    std::fs::symlink_metadata(path).is_ok_and(|m| m.file_type().is_symlink())
}

fn config(link: &[&str], copy: &[&str]) -> Config {
    let mut config = Config::default();
    config.workspace.link = link.iter().map(|s| (*s).to_string()).collect();
    config.workspace.copy = copy.iter().map(|s| (*s).to_string()).collect();
    config
}

fn warnings(progress: &Recorded) -> Vec<String> {
    progress.events().into_iter().filter_map(|e| if let ProgressEvent::Warn(w) = e { Some(w) } else { None }).collect()
}

#[test]
fn a_copy_links_copies_and_hides_what_it_added() {
    let python = need_python!();
    let sandbox = Sandbox::new(&[("src/app.py", "print(1)\n"), ("vendor/lib.py", "x = 1\n")]);
    // Untracked things the project needs: a virtual environment, a data folder, a local settings file.
    write_in(&sandbox.root, ".venv/lib/site.txt", "packages");
    write_in(&sandbox.root, "data/raw/a.csv", "1,2\n");
    write_in(&sandbox.root, ".env", "SECRET=1\n");
    let mut cfg = config(
        &[".venv", "data/raw", "vendor", "missing-folder", "../outside"],
        &[".env", "nothing.txt", "src/app.py"],
    );
    cfg.workspace.setup = vec![py_code(&python, "open('setup-ran.txt', 'w').write('yes')")];
    let project = sandbox.bare_project(cfg);
    let dest = sandbox.work.join("copy 1 é");
    let progress = Recorded::default();

    make(&project, &dest, "HEAD", "fa/test-copy", &progress).unwrap();

    assert_eq!(read_in(&dest, "src/app.py"), "print(1)\n", "a tracked file comes from the commit");
    assert!(is_link(&dest.join(".venv")) && read_in(&dest, ".venv/lib/site.txt") == "packages");
    assert!(is_link(&dest.join("data/raw")), "the parents of a link are made");
    assert_eq!(read_in(&dest, "data/raw/a.csv"), "1,2\n");
    assert!(!is_link(&dest.join("vendor")), "a folder git tracks is never linked: the copy has its own");
    assert!(!is_link(&dest.join("src/app.py")) && !dest.join("missing-folder").exists());
    assert_eq!(read_in(&dest, ".env"), "SECRET=1\n", "a local file is copied");
    assert_eq!(read_in(&dest, "setup-ran.txt"), "yes", "set-up commands run in the copy");
    assert!(warnings(&progress).iter().any(|w| w.contains("../outside")), "{:?}", warnings(&progress));

    // What was added never shows up as a change; the agent's own files and the set-up do.
    write_in(&dest, ".fast-task/brief.md", "the brief");
    write_in(&dest, "new.py", "y = 2\n");
    let changed = Tree::open(&dest).changed_paths("HEAD").unwrap();
    assert_eq!(changed, ["new.py", "setup-ran.txt"]);
}

#[test]
fn a_leftover_copy_and_branch_from_a_crashed_run_are_replaced() {
    let sandbox = Sandbox::new(&[("a.txt", "one\n")]);
    let project = sandbox.bare_project(Config::default());
    let dest = sandbox.work.join("again");
    make(&project, &dest, "HEAD", "fa/again", &NoProgress).unwrap();
    write_in(&dest, "junk.txt", "left behind");

    make(&project, &dest, "HEAD", "fa/again", &NoProgress).unwrap();
    assert!(!dest.join("junk.txt").exists() && dest.join("a.txt").is_file());

    // A copy whose folder was deleted by hand is still listed by git: that is settled too.
    fa_sys::fs::remove_dir_all(&dest).unwrap();
    make(&project, &dest, "HEAD", "fa/again", &NoProgress).unwrap();
    assert!(dest.join("a.txt").is_file());

    // A branch left over without any copy.
    remove(&project, &dest, None).unwrap();
    assert!(sandbox.git(&["branch", "--list", "fa/again"]).contains("fa/again"));
    make(&project, &dest, "HEAD", "fa/again", &NoProgress).unwrap();
    assert!(dest.join("a.txt").is_file());
}

#[test]
fn removing_a_copy_never_deletes_what_a_link_points_at() {
    let sandbox = Sandbox::new(&[("a.txt", "one\n")]);
    write_in(&sandbox.root, ".venv/keep.txt", "precious");
    let project = sandbox.bare_project(config(&[".venv"], &[]));
    let dest = sandbox.work.join("linked");
    make(&project, &dest, "HEAD", "fa/linked", &NoProgress).unwrap();
    assert!(is_link(&dest.join(".venv")));

    remove(&project, &dest, Some("fa/linked")).unwrap();

    assert!(!dest.exists());
    assert_eq!(read_in(&sandbox.root, ".venv/keep.txt"), "precious");
    assert!(sandbox.git(&["branch", "--list", "fa/linked"]).is_empty(), "the branch is gone too");
    remove(&project, &dest, Some("fa/linked")).unwrap();
}

#[test]
fn only_a_copy_can_be_removed() {
    let sandbox = Sandbox::new(&[("a.txt", "one\n")]);
    let project = sandbox.bare_project(Config::default());
    let err = remove(&project, &sandbox.root, None).unwrap_err();
    assert_eq!(Fault::of(&err).unwrap().code, "not-a-worktree");
    assert!(sandbox.root.join("a.txt").is_file(), "nothing was deleted");
    let folder = sandbox.work.join("plain folder");
    write_in(&folder, "x.txt", "mine");
    let err = remove(&project, &folder, None).unwrap_err();
    assert_eq!(Fault::of(&err).unwrap().code, "not-a-worktree");
    assert!(folder.join("x.txt").is_file());
}

#[test]
fn a_failing_setup_command_is_a_fault_and_leaves_nothing_behind() {
    let python = need_python!();
    let sandbox = Sandbox::new(&[("a.txt", "one\n")]);
    let mut cfg = Config::default();
    cfg.workspace.setup = vec![
        py_code(&python, "print('fine')"),
        py_code(&python, "import sys; sys.stderr.write('npm exploded\\nreally\\n'); sys.exit(7)"),
    ];
    let project = sandbox.bare_project(cfg);
    let dest = sandbox.work.join("broken");

    let err = make(&project, &dest, "HEAD", "fa/broken", &NoProgress).unwrap_err();

    let fault = Fault::of(&err).expect("a fault");
    assert_eq!(fault.code, "copy-setup-failed");
    assert!(fault.message.contains("really"), "the end of its output: {}", fault.message);
    assert!(fault.hint.as_deref().unwrap().contains("[workspace] setup"));
    assert!(!dest.exists(), "the half-made copy is removed");
    assert!(sandbox.git(&["branch", "--list", "fa/broken"]).is_empty());
}

#[test]
fn the_environment_is_the_hermetic_defaults_then_what_the_languages_ask_for() {
    let sandbox = Sandbox::new(&[]);
    let project = sandbox.project(Config::default(), serde_json::json!({}));
    let tree = sandbox.work.join("t");
    let env = env(&project, &tree);
    let keys: Vec<&str> = env.iter().map(|(k, _)| k.as_str()).collect();
    assert_eq!(
        keys,
        ["PYTHONDONTWRITEBYTECODE", "PYTHONUNBUFFERED", "NO_COLOR", "FORCE_COLOR", "TERM", "FAST_ANYTHING_TEST_TREE"]
    );
    assert!(env.contains(&("NO_COLOR".to_string(), "1".to_string())));
    assert!(env.contains(&("TERM".to_string(), "dumb".to_string())));
    assert_eq!(env.last().unwrap().1, tree.display().to_string());
    assert!(!keys.contains(&"CI"), "CI is never set for a workload");
}

#[test]
fn a_link_that_is_unsafe_or_already_there_is_left_alone() {
    let sandbox = Sandbox::new(&[("data/tracked.txt", "in the commit\n")]);
    write_in(&sandbox.root, "data/untracked.txt", "only here");
    let project = sandbox.bare_project(config(&["data", "/abs", "a/../b"], &[]));
    let dest = sandbox.work.join("tracked-data");
    let progress = Recorded::default();
    make(&project, &dest, "HEAD", "fa/tracked-data", &progress).unwrap();
    assert!(!is_link(&dest.join("data")), "the copy has its own data folder");
    assert!(!dest.join("data/untracked.txt").exists());
    assert_eq!(warnings(&progress).len(), 2, "{:?}", warnings(&progress));
}

#[test]
fn a_folder_git_does_not_know_is_only_cleared_inside_our_own_work_folder() {
    let sandbox = Sandbox::new(&[("a.txt", "one\n")]);
    let project = sandbox.bare_project(Config::default());
    let inside = sandbox.work.join("ours").join("t1-a1");
    write_in(&inside, "stale.txt", "from a crash that never registered a copy");
    make_in(&project, &inside, "HEAD", "fa/t1-a1", &sandbox.work.join("ours"), &NoProgress).unwrap();
    assert!(inside.join("a.txt").is_file() && !inside.join("stale.txt").exists());

    let elsewhere = sandbox.work.join("not-ours");
    write_in(&elsewhere, "mine.txt", "somebody's file");
    let err = make_in(&project, &elsewhere, "HEAD", "fa/other", &sandbox.work.join("ours"), &NoProgress).unwrap_err();
    assert_eq!(Fault::of(&err).unwrap().code, "not-a-worktree");
    assert_eq!(read_in(&elsewhere, "mine.txt"), "somebody's file");

    // The work folder itself is never cleared.
    let err =
        make_in(&project, &sandbox.work.join("ours"), "HEAD", "fa/third", &sandbox.work.join("ours"), &NoProgress)
            .unwrap_err();
    assert!(Fault::of(&err).is_some(), "{err:#}");
    assert!(inside.join("a.txt").is_file());
}

#[test]
fn a_project_in_a_folder_of_a_bigger_repository_gets_its_links_copies_and_setup_there() {
    let python = need_python!();
    let sandbox = Sandbox::new(&[
        ("shop/fast.toml", "[project]\n"),
        ("shop/app.py", "print(1)\n"),
        ("shop/vendor/lib.py", "x = 1\n"),
        ("other/readme.txt", "not the project"),
    ]);
    write_in(&sandbox.root, "shop/.venv/lib/site.txt", "packages");
    write_in(&sandbox.root, "shop/.env", "SECRET=1\n");
    write_in(&sandbox.root, ".venv/wrong.txt", "the top folder's own, never linked");
    let mut cfg = config(&[".venv", "vendor"], &[".env"]);
    cfg.workspace.setup = vec![py_code(&python, "open('setup-ran.txt', 'w').write('yes')")];
    let project = fa_core::Project::new(sandbox.root.join("shop"), cfg, Vec::new());
    let dest = sandbox.work.join("mono é");

    make(&project, &dest, "HEAD", "fa/mono", &NoProgress).unwrap();

    let root = project_root_in(&project, &dest).unwrap();
    assert_eq!(root, dest.join("shop"));
    assert!(is_link(&root.join(".venv")) && read_in(&root, ".venv/lib/site.txt") == "packages");
    assert_eq!(read_in(&root, ".env"), "SECRET=1\n");
    assert_eq!(read_in(&root, "setup-ran.txt"), "yes", "set-up runs in the project's own folder");
    assert!(!is_link(&root.join("vendor")), "tracked there: the copy has its own");
    assert!(!dest.join(".venv").exists() && !dest.join(".env").exists() && !dest.join("setup-ran.txt").exists());
    write_in(&root, ".fast-task/brief.md", "the brief");
    write_in(&root, "new.py", "y = 2\n");
    assert_eq!(Tree::open(&dest).changed_paths("HEAD").unwrap(), ["shop/new.py", "shop/setup-ran.txt"]);

    remove(&project, &dest, Some("fa/mono")).unwrap();
    assert!(!dest.exists());
    assert_eq!(read_in(&sandbox.root, "shop/.venv/lib/site.txt"), "packages");

    // A project that is the whole repository: the copy's root is the copy itself.
    let whole = sandbox.bare_project(Config::default());
    assert_eq!(project_root_in(&whole, &dest).unwrap(), dest);
}
