use super::*;
use std::sync::Arc;
use std::time::Instant;

fn temp() -> tempfile::TempDir {
    tempfile::Builder::new().prefix("fa fs é 日本 ").tempdir().unwrap()
}

fn names(dir: &Path) -> Vec<String> {
    let mut found: Vec<String> =
        std::fs::read_dir(dir).unwrap().map(|e| e.unwrap().file_name().to_string_lossy().into_owned()).collect();
    found.sort();
    found
}

#[test]
fn write_atomic_creates_folders_and_replaces_the_file() {
    let dir = temp();
    let file = dir.path().join("a").join("b é").join("state.json");
    write_atomic(&file, b"first").unwrap();
    assert_eq!(std::fs::read(&file).unwrap(), b"first");
    write_atomic(&file, "second\r\nline é".as_bytes()).unwrap();
    assert_eq!(std::fs::read(&file).unwrap(), "second\r\nline é".as_bytes());
    assert_eq!(names(file.parent().unwrap()), ["state.json"], "no temporary file is left behind");
}

#[test]
fn write_atomic_into_the_current_folder_needs_no_parent() {
    let dir = temp();
    let file = dir.path().join("plain.txt");
    write_atomic(&file, b"").unwrap();
    assert_eq!(std::fs::read(&file).unwrap(), b"");
}

#[test]
fn write_atomic_never_shows_a_half_written_file() {
    let dir = temp();
    let file = Arc::new(dir.path().join("shared.bin"));
    let a = vec![b'a'; 2 << 20];
    let b = vec![b'b'; 3 << 20];
    write_atomic(&file, &a).unwrap();
    let writer = {
        let (file, a, b) = (Arc::clone(&file), a.clone(), b.clone());
        std::thread::spawn(move || {
            for i in 0..20 {
                write_atomic(&file, if i % 2 == 0 { &b } else { &a }).unwrap();
            }
        })
    };
    let mut seen = 0;
    while !writer.is_finished() {
        // On Windows a read can lose the race with a replace; what it does see must be whole.
        if let Ok(bytes) = std::fs::read(&*file) {
            assert!(bytes == a || bytes == b, "saw {} bytes of a half-written file", bytes.len());
            seen += 1;
        }
    }
    writer.join().unwrap();
    assert!(seen > 0);
}

#[test]
fn write_atomic_fails_with_a_message_when_the_target_is_a_folder() {
    let dir = temp();
    let target = dir.path().join("folder");
    std::fs::create_dir(&target).unwrap();
    let err = write_atomic(&target, b"x").unwrap_err();
    assert!(format!("{err:#}").contains("folder"), "{err:#}");
    assert_eq!(names(dir.path()), ["folder"], "the temporary file is cleaned up");
}

#[test]
fn hashes_are_sixteen_hex_characters_and_stable() {
    assert_eq!(hash_bytes(b""), "af1349b9f5f9a1a6");
    assert_eq!(hash_bytes(b"abc").len(), 16);
    assert_ne!(hash_bytes(b"abc"), hash_bytes(b"abd"));
    assert!(hash_bytes(b"abc").chars().all(|c| c.is_ascii_hexdigit() && !c.is_ascii_uppercase()));
}

#[test]
fn a_file_hashes_like_its_bytes() {
    let dir = temp();
    let file = dir.path().join("big é.bin");
    let bytes: Vec<u8> = (0..5_000_000_u32).map(|i| (i % 251) as u8).collect();
    std::fs::write(&file, &bytes).unwrap();
    assert_eq!(hash_file(&file).unwrap(), hash_bytes(&bytes));
    let err = hash_file(&dir.path().join("missing")).unwrap_err();
    assert!(format!("{err:#}").contains("missing"));
}

#[test]
fn a_linked_folder_shows_the_target_and_removing_the_link_keeps_the_target() {
    let dir = temp();
    let target = dir.path().join("target é");
    std::fs::create_dir_all(target.join("sub")).unwrap();
    std::fs::write(target.join("one.txt"), "1").unwrap();
    std::fs::write(target.join("sub").join("two.txt"), "2").unwrap();
    let link = dir.path().join("work").join("node modules");

    let how = link_dir(&target, &link).unwrap();
    assert_eq!(how, Linked::Link);
    assert_eq!(std::fs::read_to_string(link.join("sub").join("two.txt")).unwrap(), "2");
    assert!(std::fs::symlink_metadata(&link).unwrap().file_type().is_symlink());

    remove_dir_all(&link).unwrap();
    assert!(std::fs::symlink_metadata(&link).is_err(), "the link is gone");
    assert_eq!(std::fs::read_to_string(target.join("one.txt")).unwrap(), "1");
    assert_eq!(std::fs::read_to_string(target.join("sub").join("two.txt")).unwrap(), "2");
}

#[test]
fn removing_a_tree_that_holds_a_link_never_touches_what_the_link_points_to() {
    let dir = temp();
    let outside = dir.path().join("outside");
    std::fs::create_dir(&outside).unwrap();
    std::fs::write(outside.join("precious.txt"), "keep me").unwrap();
    let tree = dir.path().join("tree");
    std::fs::create_dir_all(tree.join("deep")).unwrap();
    std::fs::write(tree.join("deep").join("file.txt"), "x").unwrap();
    link_dir(&outside, &tree.join("deep").join("linked")).unwrap();

    remove_dir_all(&tree).unwrap();
    assert!(!tree.exists());
    assert_eq!(std::fs::read_to_string(outside.join("precious.txt")).unwrap(), "keep me");
}

#[test]
fn read_only_files_and_folders_are_removed_too() {
    let dir = temp();
    let tree = dir.path().join("tree");
    std::fs::create_dir_all(tree.join("pack")).unwrap();
    let file = tree.join("pack").join("object.idx");
    std::fs::write(&file, "x").unwrap();
    let mut permissions = std::fs::metadata(&file).unwrap().permissions();
    permissions.set_readonly(true);
    std::fs::set_permissions(&file, permissions).unwrap();
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(tree.join("pack"), std::fs::Permissions::from_mode(0o500)).unwrap();
    }
    remove_dir_all(&tree).unwrap();
    assert!(!tree.exists());
}

#[test]
fn removing_something_that_is_not_there_is_fine() {
    let dir = temp();
    remove_dir_all(&dir.path().join("never existed")).unwrap();
    let file = dir.path().join("file.txt");
    std::fs::write(&file, "x").unwrap();
    remove_dir_all(&file).unwrap();
    assert!(!file.exists());
    remove_dir_all(&file).unwrap();
}

#[test]
fn linking_refuses_a_missing_source_and_an_existing_destination() {
    let dir = temp();
    let target = dir.path().join("t");
    std::fs::create_dir(&target).unwrap();
    assert!(link_dir(&dir.path().join("missing"), &dir.path().join("l")).is_err());
    let taken = dir.path().join("taken");
    std::fs::create_dir(&taken).unwrap();
    let err = link_dir(&target, &taken).unwrap_err();
    assert!(format!("{err:#}").contains("already"), "{err:#}");
}

#[cfg(windows)]
#[test]
fn a_junction_needs_no_special_rights_and_points_at_the_right_folder() {
    let dir = temp();
    let target = dir.path().join("real");
    std::fs::create_dir(&target).unwrap();
    std::fs::write(target.join("f.txt"), "via junction").unwrap();
    let link = dir.path().join("link");
    assert_eq!(link_dir(&target, &link).unwrap(), Linked::Link);
    assert_eq!(std::fs::read_to_string(link.join("f.txt")).unwrap(), "via junction");
    // A write through the junction lands in the target.
    std::fs::write(link.join("g.txt"), "written").unwrap();
    assert_eq!(std::fs::read_to_string(target.join("g.txt")).unwrap(), "written");
    assert!(std::fs::symlink_metadata(&link).unwrap().file_type().is_symlink());
}

#[test]
fn copy_file_creates_parents_and_replaces() {
    let dir = temp();
    let src = dir.path().join("src é.txt");
    std::fs::write(&src, "one").unwrap();
    let dst = dir.path().join("x").join("y z").join("copy.txt");
    copy_file(&src, &dst).unwrap();
    assert_eq!(std::fs::read_to_string(&dst).unwrap(), "one");
    std::fs::write(&src, "two").unwrap();
    copy_file(&src, &dst).unwrap();
    assert_eq!(std::fs::read_to_string(&dst).unwrap(), "two");
    assert!(copy_file(&dir.path().join("missing"), &dst).is_err());
}

#[test]
fn a_held_lock_blocks_try_lock_until_it_is_dropped() {
    let dir = temp();
    let file = dir.path().join("locks").join("project é.lock");
    let held = lock(&file).unwrap();
    assert_eq!(held.path(), file);
    assert!(try_lock(&file).unwrap().is_none());
    drop(held);
    let again = try_lock(&file).unwrap();
    assert!(again.is_some());
    assert!(try_lock(&file).unwrap().is_none());
}

#[test]
fn lock_waits_for_the_holder() {
    let dir = temp();
    let file = Arc::new(dir.path().join("wait.lock"));
    let held = lock(&file).unwrap();
    let waiter = {
        let file = Arc::clone(&file);
        std::thread::spawn(move || {
            let started = Instant::now();
            let _lock = lock(&file).unwrap();
            started.elapsed()
        })
    };
    std::thread::sleep(Duration::from_millis(400));
    drop(held);
    let waited = waiter.join().unwrap();
    assert!(waited >= Duration::from_millis(300), "waited only {waited:?}");
}

#[test]
fn glob_match_is_available_from_this_module() {
    assert!(glob_match("**/*.py", "a/b.py"));
}

#[test]
fn write_atomic_over_a_read_only_file_replaces_it_at_once_and_keeps_it_read_only() {
    let dir = temp();
    let file = dir.path().join("locked é.txt");
    std::fs::write(&file, "old").unwrap();
    let mut permissions = std::fs::metadata(&file).unwrap().permissions();
    permissions.set_readonly(true);
    std::fs::set_permissions(&file, permissions).unwrap();

    let started = Instant::now();
    write_atomic(&file, b"new").unwrap();
    assert!(started.elapsed() < Duration::from_millis(500), "a permission error is not worth waiting for");
    assert_eq!(std::fs::read(&file).unwrap(), b"new");
    assert!(std::fs::metadata(&file).unwrap().permissions().readonly(), "the read-only mark is kept");
    assert_eq!(names(dir.path()), ["locked é.txt"], "no temporary file is left");

    // Tidy up so the temp folder can be removed.
    let mut permissions = std::fs::metadata(&file).unwrap().permissions();
    #[allow(clippy::permissions_set_readonly_false)]
    permissions.set_readonly(false);
    std::fs::set_permissions(&file, permissions).unwrap();
}

#[cfg(unix)]
#[test]
fn write_atomic_keeps_the_mode_of_the_file_it_replaces() {
    use std::os::unix::fs::PermissionsExt;
    let dir = temp();
    let file = dir.path().join("run.sh");
    std::fs::write(&file, "old").unwrap();
    std::fs::set_permissions(&file, std::fs::Permissions::from_mode(0o750)).unwrap();
    write_atomic(&file, b"new").unwrap();
    assert_eq!(std::fs::metadata(&file).unwrap().permissions().mode() & 0o777, 0o750);
}
