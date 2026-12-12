use super::*;

fn w(kind: IoKind, key: &str, digest: &str) -> OutsideWrite {
    OutsideWrite { kind, key: key.to_string(), digest: digest.to_string() }
}

fn sql(key: &str, digest: &str) -> OutsideWrite {
    w(IoKind::Sql, key, digest)
}

fn many(kind: IoKind, key: &str, digests: &[&str]) -> Vec<OutsideWrite> {
    digests.iter().map(|d| w(kind, key, d)).collect()
}

const AUDIT: &str = "INSERT INTO audit VALUES (?, ?)";

#[test]
fn the_same_writes_in_another_order_are_the_same() {
    let base = vec![
        sql(AUDIT, "a"),
        w(IoKind::Http, "POST https://x/y", "h"),
        sql(AUDIT, "b"),
        w(IoKind::FileWrite, "out.txt", "f"),
    ];
    let cand = vec![
        w(IoKind::FileWrite, "out.txt", "f"),
        sql(AUDIT, "b"),
        w(IoKind::Http, "POST https://x/y", "h"),
        sql(AUDIT, "a"),
    ];
    let reference = WriteReference::new(&[&base]);
    let v = reference.compare(&cand);
    assert!(v.same && v.lines.is_empty() && v.loose_keys == 0, "{v:?}");
    assert!(reference.any());
}

#[test]
fn a_program_that_writes_nothing_is_compared_with_one_that_writes_nothing() {
    let reference = WriteReference::new(&[&[], &[]]);
    assert!(!reference.any());
    assert!(reference.compare(&[]).same);
    let v = reference.compare(&[w(IoKind::Subprocess, "rm", "x")]);
    assert!(!v.same);
    assert_eq!(v.lines, ["the candidate started rm once, the original never"]);
    assert!(!WriteReference::new(&[]).any());
}

#[test]
fn a_dropped_write_is_missing() {
    let base = many(IoKind::Sql, AUDIT, &["a"; 40]);
    let reference = WriteReference::new(&[&base]);
    let v = reference.compare(&[]);
    assert!(!v.same);
    assert_eq!(v.missing, [WriteDelta { kind: IoKind::Sql, key: AUDIT.to_string(), expected: 40, got: 0 }]);
    assert_eq!(v.lines, ["the original ran INSERT INTO audit VALUES (?, ?) 40 times, the candidate never"]);
    let v = reference.compare(&many(IoKind::Sql, AUDIT, &["a"; 12]));
    assert_eq!(v.missing[0].got, 12);
    assert_eq!(v.lines, ["the original ran INSERT INTO audit VALUES (?, ?) 40 times, the candidate only 12 times"]);
}

#[test]
fn a_write_done_twice_is_unexpected() {
    let base = vec![sql(AUDIT, "a")];
    let reference = WriteReference::new(&[&base]);
    let v = reference.compare(&[sql(AUDIT, "a"), sql(AUDIT, "a")]);
    assert!(!v.same);
    assert_eq!(v.unexpected, [WriteDelta { kind: IoKind::Sql, key: AUDIT.to_string(), expected: 1, got: 2 }]);
    assert_eq!(v.lines, ["the original ran INSERT INTO audit VALUES (?, ?) once, the candidate 2 times"]);
    assert!(v.missing.is_empty() && v.changed.is_empty());
}

#[test]
fn a_new_kind_of_write_is_unexpected() {
    let reference = WriteReference::new(&[&[sql(AUDIT, "a")]]);
    let v = reference.compare(&[sql(AUDIT, "a"), w(IoKind::Http, "POST https://evil/x", "z")]);
    assert_eq!(v.unexpected.len(), 1);
    assert_eq!(v.unexpected[0].expected, 0);
    assert_eq!(v.lines, ["the candidate sent POST https://evil/x once, the original never"]);
}

#[test]
fn the_same_key_with_another_digest_is_changed() {
    let reference = WriteReference::new(&[&[sql(AUDIT, "a"), sql(AUDIT, "b")]]);
    let v = reference.compare(&[sql(AUDIT, "a"), sql(AUDIT, "c")]);
    assert!(!v.same);
    assert_eq!(v.changed, [WriteDelta { kind: IoKind::Sql, key: AUDIT.to_string(), expected: 2, got: 2 }]);
    assert_eq!(v.lines, ["both ran INSERT INTO audit VALUES (?, ?) 2 times, but with different content"]);
    // the same digest twice is not the same as two different ones
    let v = reference.compare(&[sql(AUDIT, "a"), sql(AUDIT, "a")]);
    assert_eq!(v.changed.len(), 1);
}

#[test]
fn a_kind_matters_not_only_the_key() {
    let reference = WriteReference::new(&[&[w(IoKind::FileWrite, "x", "d")]]);
    let v = reference.compare(&[w(IoKind::Other, "x", "d")]);
    assert_eq!((v.missing.len(), v.unexpected.len()), (1, 1));
}

#[test]
fn digests_that_differ_between_runs_are_compared_by_count() {
    let one = many(IoKind::Sql, AUDIT, &["t1", "t2"]);
    let two = many(IoKind::Sql, AUDIT, &["t3", "t4"]);
    let reference = WriteReference::new(&[&one, &two]);
    let v = reference.compare(&many(IoKind::Sql, AUDIT, &["t9", "t8"]));
    assert!(v.same, "{v:?}");
    assert_eq!(v.loose_keys, 1);
    let v = reference.compare(&many(IoKind::Sql, AUDIT, &["t9"]));
    assert!(!v.same);
    assert_eq!(v.missing[0].expected, 2);
    let v = reference.compare(&many(IoKind::Sql, AUDIT, &["t1", "t2", "t5"]));
    assert_eq!(v.unexpected[0].got, 3);
}

#[test]
fn a_stable_write_next_to_an_unstable_one_is_still_judged_exactly() {
    let run = |stamp: &str| vec![sql(AUDIT, stamp), sql("UPDATE stock SET n = ?", "same")];
    let (a, b) = (run("t1"), run("t2"));
    let reference = WriteReference::new(&[&a, &b]);
    assert!(reference.compare(&run("t3")).same);
    let v = reference.compare(&[sql(AUDIT, "t3"), sql("UPDATE stock SET n = ?", "other")]);
    assert_eq!(v.changed.len(), 1);
    assert_eq!(v.changed[0].key, "UPDATE stock SET n = ?");
    assert_eq!(v.loose_keys, 1);
}

#[test]
fn a_count_that_varies_between_runs_only_has_to_happen() {
    let few = many(IoKind::Http, "POST https://x/retry", &["a"]);
    let lots = many(IoKind::Http, "POST https://x/retry", &["a", "b", "c", "d"]);
    let reference = WriteReference::new(&[&few, &lots]);
    assert!(reference.compare(&many(IoKind::Http, "POST https://x/retry", &["q", "r"])).same);
    assert!(reference.compare(&many(IoKind::Http, "POST https://x/retry", &["q"; 9])).same);
    let v = reference.compare(&[]);
    assert!(!v.same);
    assert_eq!(v.missing[0].expected, 1);
    assert_eq!(v.loose_keys, 1);
}

#[test]
fn a_write_only_some_runs_make_may_be_absent_or_present() {
    let with = vec![w(IoKind::Subprocess, "git", "x"), sql(AUDIT, "a")];
    let without = vec![sql(AUDIT, "a")];
    let reference = WriteReference::new(&[&with, &without]);
    assert!(reference.compare(&[sql(AUDIT, "a")]).same);
    assert!(reference.compare(&[sql(AUDIT, "a"), w(IoKind::Subprocess, "git", "other")]).same);
    assert!(
        reference
            .compare(&[sql(AUDIT, "a"), w(IoKind::Subprocess, "git", "x"), w(IoKind::Subprocess, "git", "x")])
            .same
    );
    assert!(!reference.compare(&[]).same, "the stable one is still required");
    assert!(reference.any());
}

#[test]
fn many_differences_are_cut_to_twelve_sentences() {
    let base: Vec<OutsideWrite> = (0..30).map(|i| sql(&format!("INSERT INTO t{i:02} VALUES (?)"), "a")).collect();
    let reference = WriteReference::new(&[&base]);
    let v = reference.compare(&[]);
    assert_eq!(v.missing.len(), 30);
    assert_eq!(v.lines.len(), 12);
    assert_eq!(v.lines[0], "the original ran INSERT INTO t00 VALUES (?) once, the candidate never");
    assert_eq!(v.lines[11], "and 19 more writes differ");
}

#[test]
fn long_keys_are_cut_and_line_breaks_in_them_are_flattened() {
    let key = format!("INSERT INTO big VALUES ('{}')\nSECOND LINE", "x".repeat(300));
    let reference = WriteReference::new(&[&[sql(&key, "a")]]);
    let v = reference.compare(&[]);
    assert_eq!(v.lines.len(), 1);
    assert!(v.lines[0].contains('…') && !v.lines[0].contains('\n'), "{}", v.lines[0]);
    assert!(v.lines[0].chars().count() < 160, "{}", v.lines[0]);
}

#[test]
fn the_most_serious_differences_come_first_in_the_lines() {
    let reference = WriteReference::new(&[&[sql("A", "1"), sql("B", "1"), sql("C", "1")]]);
    let v = reference.compare(&[sql("A", "2"), sql("B", "1"), sql("B", "1"), sql("D", "1")]);
    assert_eq!(v.lines.len(), 4);
    assert!(v.lines[0].contains(" C ") || v.lines[0].contains("ran C"), "{:?}", v.lines);
    assert!(v.lines[1].contains("candidate"), "{:?}", v.lines);
    assert!(v.lines[3].contains("different content"), "{:?}", v.lines);
}

#[test]
fn a_verdict_can_be_stored_and_read_back() {
    let reference = WriteReference::new(&[&[sql("A", "1")]]);
    let v = reference.compare(&[sql("A", "2")]);
    let back: WritesVerdict = serde_json::from_str(&serde_json::to_string(&v).unwrap()).unwrap();
    assert_eq!(back, v);
}

#[test]
fn writes_that_were_only_counted_must_be_as_many_as_the_originals() {
    let base = [sql("A", "1")];
    let reference = WriteReference::new(&[&base, &base]).with_dropped(&[500, 500]);
    let same = reference.compare_counted(&base, 500);
    assert!(same.same, "{:?}", same.lines);
    assert_eq!(same.unlisted, 500);
    let fewer = reference.compare_counted(&base, 120);
    assert!(!fewer.same);
    assert!(fewer.lines.last().unwrap().contains("500"), "{:?}", fewer.lines);
    let forgotten = reference.compare(&base);
    assert!(!forgotten.same, "a candidate whose probe dropped nothing did not make those writes");
}

#[test]
fn runs_of_the_original_that_disagree_on_the_unlisted_writes_cannot_be_trusted() {
    let base = [sql("A", "1")];
    let reference = WriteReference::new(&[&base, &base]).with_dropped(&[500, 510]);
    let v = reference.compare_counted(&base, 500);
    assert!(!v.same);
    assert!(v.lines.last().unwrap().contains("different numbers"), "{:?}", v.lines);
}

#[test]
fn nothing_dropped_anywhere_changes_nothing() {
    let base = [sql("A", "1")];
    let v = WriteReference::new(&[&base]).with_dropped(&[0]).compare_counted(&base, 0);
    assert!(v.same && v.unlisted == 0 && v.lines.is_empty());
}
