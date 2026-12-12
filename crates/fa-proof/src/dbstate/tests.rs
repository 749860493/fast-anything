use super::*;
use tempfile::TempDir;

fn make(dir: &TempDir, name: &str, sql: &str) -> PathBuf {
    let path = dir.path().join(name);
    let conn = Connection::open(&path).unwrap();
    conn.execute_batch(sql).unwrap();
    drop(conn);
    path
}

fn content(dir: &TempDir, name: &str, sql: &str) -> DbContent {
    read(&make(dir, name, sql)).unwrap()
}

fn table<'a>(db: &'a DbContent, name: &str) -> &'a TableContent {
    db.tables.iter().find(|t| t.name == name).unwrap()
}

const ORDERS: &str = "CREATE TABLE orders (id INTEGER PRIMARY KEY, item TEXT, qty INTEGER, at TEXT);";

fn orders(rows: &[(i64, &str, i64, &str)]) -> String {
    let mut sql = ORDERS.to_string();
    for (id, item, qty, at) in rows {
        sql.push_str(&format!("INSERT INTO orders VALUES ({id}, '{item}', {qty}, '{at}');"));
    }
    sql
}

// ------------------------------------------------------------------------------------- read

#[test]
fn a_database_is_recognised_by_its_first_bytes() {
    let dir = TempDir::new().unwrap();
    let db = make(&dir, "a.db", "CREATE TABLE t (x);");
    assert!(is_sqlite(&db));
    let text = dir.path().join("a.txt");
    std::fs::write(&text, "SQLite format 3 but not really").unwrap();
    assert!(!is_sqlite(&text));
    std::fs::write(dir.path().join("short"), "SQL").unwrap();
    assert!(!is_sqlite(&dir.path().join("short")));
    assert!(!is_sqlite(&dir.path().join("missing")));
    assert!(!is_sqlite(dir.path()));
}

#[test]
fn tables_come_in_name_order_with_their_rows_columns_and_key() {
    let dir = TempDir::new().unwrap();
    let db = content(
        &dir,
        "a.db",
        "CREATE TABLE zebra (a INTEGER, b TEXT);
         CREATE TABLE apple (id INTEGER PRIMARY KEY, name TEXT,
                             note   TEXT);
         INSERT INTO apple VALUES (1, 'x', NULL), (2, 'y', 'n');
         CREATE INDEX apple_name ON apple (name);
         CREATE VIEW names AS SELECT name FROM apple;
         CREATE TRIGGER t1 AFTER INSERT ON zebra BEGIN SELECT 1; END;",
    );
    let names: Vec<&str> = db.tables.iter().map(|t| t.name.as_str()).collect();
    assert_eq!(names, ["apple", "zebra"]);
    let apple = table(&db, "apple");
    assert_eq!(
        (apple.rows, apple.columns.clone(), apple.key.clone()),
        (2, vec!["id".into(), "name".into(), "note".into()], vec!["id".to_string()])
    );
    assert_eq!(
        apple.schema, "CREATE TABLE apple (id INTEGER PRIMARY KEY, name TEXT, note TEXT)",
        "white space is collapsed"
    );
    assert_eq!(apple.lines.clone().unwrap(), ["(1, 'x', NULL)", "(2, 'y', 'n')"]);
    assert_eq!(table(&db, "zebra").rows, 0);
    assert_eq!(table(&db, "zebra").digest.len(), 32);
    let other: Vec<&str> = db.other.iter().map(|(n, _)| n.as_str()).collect();
    assert_eq!(other, ["index apple_name", "view names", "trigger t1"]);
    assert!(
        db.other.iter().any(|(n, sql)| n == "index apple_name" && sql == "CREATE INDEX apple_name ON apple (name)")
    );
}

#[test]
fn values_are_written_so_that_different_values_never_look_alike() {
    let dir = TempDir::new().unwrap();
    let db = content(
        &dir,
        "a.db",
        "CREATE TABLE v (a, b);
         INSERT INTO v VALUES (1, 1.0), ('1', x'0aff'), (NULL, 'it''s'), (-0.0, 'two' || char(10) || 'lines'), (0.1, 'back\\slash');",
    );
    let lines = table(&db, "v").lines.clone().unwrap();
    assert!(lines.contains(&"(1, 1.0)".to_string()), "{lines:?}");
    assert!(lines.contains(&"('1', x'0aff')".to_string()));
    assert!(lines.contains(&"(NULL, 'it''s')".to_string()));
    assert!(lines.contains(&"(-0.0, 'two\\nlines')".to_string()));
    assert!(lines.contains(&"(0.1, 'back\\\\slash')".to_string()));
    assert!(lines.iter().all(|l| !l.contains('\n')));
    // one text with a line break is not two texts
    let one = content(&dir, "one.db", "CREATE TABLE t (a); INSERT INTO t VALUES ('a' || char(10) || 'b');");
    let two = content(&dir, "two.db", "CREATE TABLE t (a); INSERT INTO t VALUES ('a'), ('b');");
    assert_ne!(table(&one, "t").digest, table(&two, "t").digest);
    // an integer, a float and a text of the same digits are three values
    let kinds = |name: &str, sql: &str| content(&dir, name, sql);
    let int = kinds("k1.db", "CREATE TABLE t (a); INSERT INTO t VALUES (1);");
    let float = kinds("k2.db", "CREATE TABLE t (a); INSERT INTO t VALUES (1.0);");
    let text = kinds("k3.db", "CREATE TABLE t (a); INSERT INTO t VALUES ('1');");
    let digests = [&int, &float, &text].map(|d| table(d, "t").digest.clone());
    assert_eq!(digests.iter().collect::<std::collections::BTreeSet<_>>().len(), 3);
}

#[test]
fn text_blobs_and_nulls_in_any_language_survive() {
    let dir = TempDir::new().unwrap();
    let sql =
        "CREATE TABLE t (a, b); INSERT INTO t VALUES ('日本語', 'ß İ é e'||char(769)), (NULL, x''), ('😀', x'00');";
    let a = content(&dir, "a.db", sql);
    let b = content(&dir, "b.db", sql);
    assert_eq!(a, b);
    assert_eq!(table(&a, "t").rows, 3);
    assert!(table(&a, "t").lines.clone().unwrap().contains(&"('日本語', 'ß İ é e\u{301}')".to_string()));
    assert!(diff(&a, &b, None).same);
}

#[test]
fn sqlite_internal_statistics_tables_are_left_out_and_odd_names_work() {
    let dir = TempDir::new().unwrap();
    let db = content(
        &dir,
        "a.db",
        "CREATE TABLE \"my table\" (\"a b\" INTEGER, \"q\"\"x\" TEXT);
         CREATE INDEX i ON \"my table\" (\"a b\");
         INSERT INTO \"my table\" VALUES (1, 'x'), (2, 'y');
         ANALYZE;",
    );
    assert_eq!(db.tables.len(), 1, "{:?}", db.tables.iter().map(|t| &t.name).collect::<Vec<_>>());
    assert_eq!(db.tables[0].name, "my table");
    assert_eq!(db.tables[0].columns, ["a b", "q\"x"]);
    assert_eq!(db.tables[0].rows, 2);
}

#[test]
fn a_table_without_a_rowid_and_an_autoincrement_counter_are_read_too() {
    let dir = TempDir::new().unwrap();
    let db = content(
        &dir,
        "a.db",
        "CREATE TABLE w (k TEXT PRIMARY KEY, v INTEGER) WITHOUT ROWID;
         INSERT INTO w VALUES ('b', 2), ('a', 1);
         CREATE TABLE auto (id INTEGER PRIMARY KEY AUTOINCREMENT, x);
         INSERT INTO auto (x) VALUES ('p'), ('q');",
    );
    assert_eq!(table(&db, "w").lines.clone().unwrap(), ["('a', 1)", "('b', 2)"]);
    assert_eq!(table(&db, "w").key, ["k"]);
    assert!(db.tables.iter().any(|t| t.name == "sqlite_sequence"), "the counters are content");
}

#[test]
fn reading_leaves_the_file_and_the_folder_exactly_as_they_were() {
    let dir = TempDir::new().unwrap();
    let path = make(&dir, "a.db", &orders(&[(1, "x", 1, "t")]));
    let before_bytes = std::fs::read(&path).unwrap();
    let before_time = std::fs::metadata(&path).unwrap().modified().unwrap();
    let listing = |d: &Path| {
        let mut names: Vec<String> =
            std::fs::read_dir(d).unwrap().map(|e| e.unwrap().file_name().to_string_lossy().into_owned()).collect();
        names.sort();
        names
    };
    let before_dir = listing(dir.path());
    for _ in 0..3 {
        let db = read(&path).unwrap();
        assert_eq!(table(&db, "orders").rows, 1);
    }
    assert_eq!(std::fs::read(&path).unwrap(), before_bytes);
    assert_eq!(std::fs::metadata(&path).unwrap().modified().unwrap(), before_time);
    assert_eq!(listing(dir.path()), before_dir);
}

#[test]
fn a_database_in_wal_mode_is_read_from_a_copy_with_its_log() {
    let dir = TempDir::new().unwrap();
    let path = dir.path().join("wal.db");
    let conn = Connection::open(&path).unwrap();
    let mode: String = conn.query_row("PRAGMA journal_mode = WAL", [], |r| r.get(0)).unwrap();
    assert_eq!(mode.to_lowercase(), "wal");
    conn.execute_batch("PRAGMA wal_autocheckpoint = 0; CREATE TABLE t (a); INSERT INTO t VALUES (1), (2), (3);")
        .unwrap();
    assert!(sibling(&path, "-wal").is_file(), "the rows are still in the log");
    let listing = |d: &Path| {
        let mut names: Vec<(String, u64)> = std::fs::read_dir(d)
            .unwrap()
            .map(|e| {
                let e = e.unwrap();
                (e.file_name().to_string_lossy().into_owned(), e.metadata().unwrap().len())
            })
            .collect();
        names.sort();
        names
    };
    let before = listing(dir.path());
    let db = read(&path).unwrap();
    assert_eq!(table(&db, "t").rows, 3, "the log's rows are seen");
    assert_eq!(listing(dir.path()), before, "nothing beside the database was created or changed");
    drop(conn);
    // after a clean close the log is gone; the header still says WAL: still no files made
    let again = read(&path).unwrap();
    assert_eq!(table(&again, "t").rows, 3);
    assert_eq!(std::fs::read_dir(dir.path()).unwrap().count(), listing(dir.path()).len());
    assert!(!sibling(&path, "-shm").exists() || before.iter().any(|(n, _)| n.ends_with("-shm")));
}

#[test]
fn something_that_is_not_a_database_is_refused_plainly() {
    let dir = TempDir::new().unwrap();
    let path = dir.path().join("x.db");
    std::fs::write(&path, "hello").unwrap();
    let err = read(&path).unwrap_err();
    let fault = fa_core::Fault::of(&err).unwrap();
    assert_eq!(fault.code, "not-a-database");
    assert!(fault.hint.is_some());
    assert!(read(&dir.path().join("missing.db")).is_err());
}

// ------------------------------------------------------------------------------------- diff

#[test]
fn the_same_rows_written_in_another_order_are_the_same_content() {
    let dir = TempDir::new().unwrap();
    let a_path =
        make(&dir, "a.db", "CREATE TABLE t (name TEXT, n INTEGER); INSERT INTO t VALUES ('a', 1), ('b', 2), ('c', 3);");
    let b_path =
        make(&dir, "b.db", "CREATE TABLE t (name TEXT, n INTEGER); INSERT INTO t VALUES ('c', 3), ('a', 1), ('b', 2);");
    assert_ne!(std::fs::read(&a_path).unwrap(), std::fs::read(&b_path).unwrap(), "the bytes differ");
    let (a, b) = (read(&a_path).unwrap(), read(&b_path).unwrap());
    assert_eq!(table(&a, "t").digest, table(&b, "t").digest);
    let verdict = diff(&a, &b, None);
    assert!(verdict.same && verdict.lines.is_empty() && verdict.loose_tables.is_empty(), "{verdict:?}");
}

#[test]
fn a_changed_value_names_the_rows_on_both_sides() {
    let dir = TempDir::new().unwrap();
    let a = content(&dir, "a.db", &orders(&[(1, "x", 1, "t"), (2, "y", 2, "t"), (3, "z", 3, "t")]));
    let b = content(&dir, "b.db", &orders(&[(1, "x", 1, "t"), (2, "y", 20, "t"), (3, "z", 3, "t")]));
    let verdict = diff(&a, &b, None);
    assert!(!verdict.same);
    assert_eq!(
        verdict.lines,
        [
            "orders: 1 rows differ of 3; only in the original: (2, 'y', 2, 't'); only in the candidate: (2, 'y', 20, 't')"
        ]
    );
}

#[test]
fn a_missing_or_extra_row_is_named() {
    let dir = TempDir::new().unwrap();
    let a = content(&dir, "a.db", &orders(&[(1, "x", 1, "t"), (2, "y", 2, "t"), (3, "z", 3, "t")]));
    let b = content(&dir, "b.db", &orders(&[(1, "x", 1, "t"), (3, "z", 3, "t")]));
    assert_eq!(
        diff(&a, &b, None).lines,
        ["orders: 2 rows in the candidate, 3 in the original; only in the original: (2, 'y', 2, 't')"]
    );
    assert_eq!(
        diff(&b, &a, None).lines,
        ["orders: 3 rows in the candidate, 2 in the original; only in the candidate: (2, 'y', 2, 't')"]
    );
    // a row written twice is not the same as once
    let twice = content(
        &dir,
        "c.db",
        &orders(&[(1, "x", 1, "t"), (3, "z", 3, "t")]).replace(
            ";INSERT INTO orders VALUES (3",
            ";INSERT INTO orders VALUES (4, 'z', 3, 't'); INSERT INTO orders VALUES (3",
        ),
    );
    assert!(!diff(&b, &twice, None).same);
}

#[test]
fn only_three_examples_a_side_are_named_and_long_values_are_cut() {
    let dir = TempDir::new().unwrap();
    let rows_a: Vec<(i64, &str, i64, &str)> = (1..=10).map(|i| (i, "keep", 1, "t")).collect();
    let long = "z".repeat(300);
    let mut rows_b: Vec<(i64, &str, i64, &str)> = (1..=10).map(|i| (i, "other", 1, "t")).collect();
    rows_b[0].1 = &long;
    let a = content(&dir, "a.db", &orders(&rows_a));
    let b = content(&dir, "b.db", &orders(&rows_b));
    let verdict = diff(&a, &b, None);
    let line = &verdict.lines[0];
    assert!(line.starts_with("orders: 10 rows differ of 10; only in the original: "), "{line}");
    assert!(line.contains("and 7 more"), "{line}");
    assert_eq!(line.matches("'keep'").count(), 3);
    assert!(line.contains('…') && !line.contains(&"z".repeat(100)), "{line}");
}

#[test]
fn tables_and_definitions_that_are_missing_unexpected_or_changed_are_named() {
    let dir = TempDir::new().unwrap();
    let a = content(
        &dir,
        "a.db",
        "CREATE TABLE keep (a INTEGER, b TEXT); CREATE TABLE gone (x); CREATE INDEX idx ON keep (a); CREATE VIEW v AS SELECT a FROM keep;",
    );
    let b = content(
        &dir,
        "b.db",
        "CREATE TABLE keep (a INTEGER, b TEXT, c REAL); CREATE TABLE added (y); CREATE VIEW v AS SELECT b FROM keep; CREATE INDEX other ON keep (b);",
    );
    let verdict = diff(&a, &b, None);
    let text = verdict.lines.join("\n");
    assert!(text.contains("the table gone is missing from the candidate's database"), "{text}");
    assert!(text.contains("the table added is in the candidate's database and not in the original's"), "{text}");
    assert!(text.contains("keep: the table is defined differently (original: CREATE TABLE keep (a INTEGER, b TEXT); candidate: CREATE TABLE keep (a INTEGER, b TEXT, c REAL))"), "{text}");
    assert!(text.contains("the index idx is missing from the candidate's database"), "{text}");
    assert!(text.contains("the index other is in the candidate's database and not in the original's"), "{text}");
    assert!(text.contains("the view v is defined differently"), "{text}");
    assert!(!verdict.same);
    // a changed schema is not also reported row by row
    assert!(!text.contains("rows differ"));
}

#[test]
fn an_unstable_timestamp_column_is_left_out_under_a_control_and_the_rest_is_still_judged() {
    let dir = TempDir::new().unwrap();
    let base = content(&dir, "base.db", &orders(&[(1, "x", 1, "09:00:01"), (2, "y", 2, "09:00:01")]));
    let control = content(&dir, "control.db", &orders(&[(1, "x", 1, "09:00:07"), (2, "y", 2, "09:00:07")]));
    let candidate = content(&dir, "cand.db", &orders(&[(1, "x", 1, "09:05:00"), (2, "y", 2, "09:05:00")]));
    assert!(!diff(&base, &candidate, None).same, "without a control the timestamps are differences");
    let verdict = diff(&base, &candidate, Some(&control));
    assert!(verdict.same, "{verdict:?}");
    assert_eq!(verdict.loose_tables, ["orders"]);

    let wrong = content(&dir, "wrong.db", &orders(&[(1, "x", 1, "09:05:00"), (2, "y", 99, "09:05:00")]));
    let verdict = diff(&base, &wrong, Some(&control));
    assert!(!verdict.same);
    assert_eq!(verdict.loose_tables, ["orders"]);
    assert!(
        verdict.lines[0].starts_with("orders: 1 rows differ of 2; only in the original: (1, 'x', 1)")
            || verdict.lines[0].contains("only in the original: (2, 'y', 2)"),
        "{:?}",
        verdict.lines
    );
    assert!(
        verdict.lines[0].contains("left out because they differ between runs of the original: at"),
        "{:?}",
        verdict.lines
    );
    // the control agrees with the base: the table is stable and judged in full
    let verdict = diff(&base, &candidate, Some(&base));
    assert!(!verdict.same && verdict.loose_tables.is_empty());
}

#[test]
fn an_unstable_random_primary_key_is_left_out_by_lining_rows_up_in_stored_order() {
    let dir = TempDir::new().unwrap();
    let make_users = |ids: [&str; 3], names: [&str; 3]| {
        let mut sql = "CREATE TABLE users (id TEXT PRIMARY KEY, name TEXT, age INTEGER);".to_string();
        for (i, (id, name)) in ids.iter().zip(names).enumerate() {
            sql.push_str(&format!("INSERT INTO users VALUES ('{id}', '{name}', {});", 20 + i));
        }
        sql
    };
    let base = content(&dir, "base.db", &make_users(["u-1a", "u-2b", "u-3c"], ["ann", "bob", "cy"]));
    let control = content(&dir, "control.db", &make_users(["u-9z", "u-8y", "u-7x"], ["ann", "bob", "cy"]));
    let same_names = content(&dir, "same.db", &make_users(["u-5q", "u-4p", "u-6r"], ["ann", "bob", "cy"]));
    let verdict = diff(&base, &same_names, Some(&control));
    assert!(verdict.same, "{verdict:?}");
    assert_eq!(verdict.loose_tables, ["users"]);
    let other_names = content(&dir, "other.db", &make_users(["u-5q", "u-4p", "u-6r"], ["ann", "bob", "dee"]));
    let verdict = diff(&base, &other_names, Some(&control));
    assert!(!verdict.same, "{verdict:?}");
    assert!(
        verdict.lines[0].starts_with(
            "users: 1 rows differ of 3; only in the original: ('cy', 22); only in the candidate: ('dee', 22)"
        ),
        "{:?}",
        verdict.lines
    );
    assert!(verdict.lines[0].contains("left out because they differ between runs of the original: id"));
}

#[test]
fn rows_that_cannot_be_lined_up_are_only_counted() {
    let dir = TempDir::new().unwrap();
    let rows = |n: usize, text: &str| {
        let mut sql = "CREATE TABLE log (msg TEXT);".to_string();
        for i in 0..n {
            sql.push_str(&format!("INSERT INTO log VALUES ('{text} {i}');"));
        }
        sql
    };
    let base = content(&dir, "base.db", &rows(3, "run a"));
    let control = content(&dir, "control.db", &rows(5, "run b"));
    // the number of rows differs between the two runs of the original: anything between is fine
    let inside = content(&dir, "in.db", &rows(4, "zzz"));
    let verdict = diff(&base, &inside, Some(&control));
    assert!(verdict.same, "{verdict:?}");
    assert_eq!(verdict.loose_tables, ["log"]);
    let outside = content(&dir, "out.db", &rows(9, "zzz"));
    let verdict = diff(&base, &outside, Some(&control));
    assert!(!verdict.same);
    assert!(
        verdict.lines[0].starts_with("log: 9 rows in the candidate; the original has 3 to 5"),
        "{:?}",
        verdict.lines
    );
    let none = content(&dir, "none.db", &rows(0, ""));
    assert!(!diff(&base, &none, Some(&control)).same);
}

#[test]
fn a_table_where_every_column_varies_is_compared_by_its_row_count() {
    let dir = TempDir::new().unwrap();
    let make_ids = |a: &str, b: &str| format!("CREATE TABLE ids (x TEXT); INSERT INTO ids VALUES ('{a}'), ('{b}');");
    let base = content(&dir, "base.db", &make_ids("a", "b"));
    let control = content(&dir, "control.db", &make_ids("c", "d"));
    let two = content(&dir, "two.db", &make_ids("e", "f"));
    let three = content(&dir, "three.db", "CREATE TABLE ids (x TEXT); INSERT INTO ids VALUES ('e'), ('f'), ('g');");
    assert!(diff(&base, &two, Some(&control)).same);
    let verdict = diff(&base, &three, Some(&control));
    assert!(!verdict.same);
    assert!(verdict.lines[0].starts_with("ids: 3 rows in the candidate, 2 in the original"), "{:?}", verdict.lines);
}

#[test]
fn a_control_with_another_definition_is_not_used_for_that_table() {
    let dir = TempDir::new().unwrap();
    let base = content(&dir, "base.db", "CREATE TABLE t (a); INSERT INTO t VALUES (1);");
    let control = content(&dir, "control.db", "CREATE TABLE t (a, b); INSERT INTO t VALUES (2, 3);");
    let candidate = content(&dir, "cand.db", "CREATE TABLE t (a); INSERT INTO t VALUES (5);");
    let verdict = diff(&base, &candidate, Some(&control));
    assert!(!verdict.same && verdict.loose_tables.is_empty());
}

#[test]
fn a_big_table_is_compared_by_its_digest_only() {
    let dir = TempDir::new().unwrap();
    let fill = |name: &str, skew: i64| {
        let path = dir.path().join(name);
        let mut conn = Connection::open(&path).unwrap();
        conn.execute_batch("CREATE TABLE big (id INTEGER PRIMARY KEY, v INTEGER);").unwrap();
        let tx = conn.transaction().unwrap();
        for i in 0..60_000_i64 {
            tx.execute("INSERT INTO big VALUES (?1, ?2)", [i, if i == 777 { skew } else { i * 2 }]).unwrap();
        }
        tx.commit().unwrap();
        drop(conn);
        read(&path).unwrap()
    };
    let (a, b, c) = (fill("a.db", 1554), fill("b.db", 1554), fill("c.db", -1));
    let big = table(&a, "big");
    assert_eq!(big.rows, 60_000);
    assert!(big.lines.is_none() && big.cells.is_none(), "too many rows to keep");
    assert_eq!(big.digest.len(), 32);
    assert!(diff(&a, &b, None).same);
    let verdict = diff(&a, &c, None);
    assert!(!verdict.same);
    assert_eq!(
        verdict.lines,
        ["big: the rows differ (60000 in the original, 60000 in the candidate; the table is too big to name them)"]
    );
    // with a control that disagrees, a big table can only be counted
    let verdict = diff(&a, &c, Some(&c));
    assert!(verdict.same, "{verdict:?}");
    assert_eq!(verdict.loose_tables, ["big"]);
}

#[test]
fn contents_can_be_stored_and_read_back() {
    let dir = TempDir::new().unwrap();
    let db = content(&dir, "a.db", &orders(&[(1, "x", 1, "t")]));
    let text = serde_json::to_string(&db).unwrap();
    let back: DbContent = serde_json::from_str(&text).unwrap();
    assert_eq!(back, db);
    let old: TableContent = serde_json::from_str(r#"{"name":"t","rows":2,"digest":"ab"}"#).unwrap();
    assert!(old.key.is_empty() && old.cells.is_none());
    let verdict = DbVerdict { same: true, ..DbVerdict::default() };
    assert_eq!(serde_json::from_str::<DbVerdict>(&serde_json::to_string(&verdict).unwrap()).unwrap(), verdict);
}

fn big_table(dir: &TempDir, name: &str, edit: impl Fn(i64) -> (i64, String, String)) -> DbContent {
    let path = dir.path().join(name);
    let mut conn = Connection::open(&path).unwrap();
    conn.execute_batch("CREATE TABLE big (id INTEGER PRIMARY KEY, n INTEGER, stamp TEXT, who TEXT);").unwrap();
    let tx = conn.transaction().unwrap();
    for i in 0..60_000_i64 {
        let (n, stamp, who) = edit(i);
        tx.execute("INSERT INTO big VALUES (?1, ?2, ?3, ?4)", rusqlite::params![i, n, stamp, who]).unwrap();
    }
    tx.commit().unwrap();
    drop(conn);
    read(&path).unwrap()
}

#[test]
fn a_big_table_with_one_unstable_column_still_has_its_other_columns_compared() {
    let dir = TempDir::new().unwrap();
    let plain = |i: i64| (i * 2, "t".to_string(), format!("user{i}"));
    let base = big_table(&dir, "base.db", plain);
    // the control differs in one timestamp, in one row
    let control = big_table(&dir, "control.db", |i| {
        let (n, stamp, who) = plain(i);
        (n, if i == 5 { "other".to_string() } else { stamp }, who)
    });
    assert!(table(&base, "big").lines.is_none(), "the rows are not kept");
    assert!(table(&base, "big").cell_hashes.is_some(), "but every cell is hashed");
    // a candidate that changes another row's name is caught, though the table is big and unstable
    let renamed = big_table(&dir, "renamed.db", |i| {
        let (n, stamp, who) = plain(i);
        (n, stamp, if i == 77 { "mallory".to_string() } else { who })
    });
    let verdict = diff(&base, &renamed, Some(&control));
    assert!(!verdict.same, "{verdict:?}");
    assert_eq!(verdict.loose_tables, ["big"]);
    assert!(verdict.lines[0].contains("outside stamp") && verdict.lines[0].contains("too big"), "{verdict:?}");
    // a changed number is caught the same way
    let counted = big_table(&dir, "counted.db", |i| {
        let (n, stamp, who) = plain(i);
        (if i == 59_999 { -1 } else { n }, stamp, who)
    });
    assert!(!diff(&base, &counted, Some(&control)).same);
    // a candidate that differs only in the unstable column is fine
    let later = big_table(&dir, "later.db", |i| {
        let (n, _, who) = plain(i);
        (n, format!("stamp {i}"), who)
    });
    let verdict = diff(&base, &later, Some(&control));
    assert!(verdict.same, "{verdict:?}");
    // and one that drops a row is caught by the count
    let fewer = {
        let path = dir.path().join("fewer.db");
        std::fs::copy(dir.path().join("base.db"), &path).unwrap();
        Connection::open(&path).unwrap().execute("DELETE FROM big WHERE id = 100", []).unwrap();
        read(&path).unwrap()
    };
    let verdict = diff(&base, &fewer, Some(&control));
    assert!(!verdict.same && verdict.lines[0].contains("59999 rows in the candidate"), "{verdict:?}");
}

#[test]
fn rows_are_folded_in_as_they_stream_so_the_digest_of_a_big_table_ignores_row_order() {
    let dir = TempDir::new().unwrap();
    let make_reversed = |name: &str, reversed: bool| {
        let path = dir.path().join(name);
        let mut conn = Connection::open(&path).unwrap();
        conn.execute_batch("CREATE TABLE big (a INTEGER, b TEXT);").unwrap();
        let tx = conn.transaction().unwrap();
        for k in 0..60_000_i64 {
            let i = if reversed { 59_999 - k } else { k };
            tx.execute("INSERT INTO big VALUES (?1, ?2)", rusqlite::params![i % 1000, format!("v{}", i / 1000)])
                .unwrap();
        }
        tx.commit().unwrap();
        drop(conn);
        read(&path).unwrap()
    };
    let (a, b) = (make_reversed("a.db", false), make_reversed("b.db", true));
    assert_eq!(table(&a, "big").digest, table(&b, "big").digest);
    assert!(diff(&a, &b, None).same);
}

#[test]
fn the_migration_number_and_application_id_are_part_of_the_content() {
    let dir = TempDir::new().unwrap();
    let a = content(&dir, "a.db", "CREATE TABLE t (x); PRAGMA user_version = 1; PRAGMA application_id = 7;");
    let same = content(&dir, "b.db", "CREATE TABLE t (x); PRAGMA user_version = 1; PRAGMA application_id = 7;");
    let migrated = content(&dir, "c.db", "CREATE TABLE t (x); PRAGMA user_version = 2; PRAGMA application_id = 7;");
    let renamed = content(&dir, "d.db", "CREATE TABLE t (x); PRAGMA user_version = 1; PRAGMA application_id = 8;");
    assert_eq!((a.user_version, a.application_id), (1, 7));
    assert!(diff(&a, &same, None).same);
    let verdict = diff(&a, &migrated, None);
    assert_eq!(verdict.lines, ["the database's user_version is 2 in the candidate and 1 in the original"]);
    assert!(!diff(&a, &renamed, None).same);
}

#[test]
fn generated_columns_are_read_and_compared_like_any_other() {
    let dir = TempDir::new().unwrap();
    let sql = |factor: i64| {
        format!(
            "CREATE TABLE t (id INTEGER PRIMARY KEY, a INTEGER, b INTEGER GENERATED ALWAYS AS (a * {factor}) STORED, \
             c INTEGER AS (a + 1)); INSERT INTO t (id, a) VALUES (1, 5), (2, 6);"
        )
    };
    let a = content(&dir, "a.db", &sql(2));
    let t = table(&a, "t");
    assert_eq!(t.columns, ["id", "a", "b", "c"]);
    assert_eq!(t.cells.as_ref().unwrap()[0], ["1", "5", "10", "6"]);
    assert_eq!(t.cell_hashes.as_ref().unwrap().len(), 8);
    let b = content(&dir, "b.db", &sql(3));
    assert!(!diff(&a, &b, None).same, "the definition and the stored values differ");
}

#[test]
fn examples_are_cut_value_by_value() {
    let dir = TempDir::new().unwrap();
    let long = "q".repeat(200);
    let a = content(&dir, "a.db", &format!("CREATE TABLE t (x, y); INSERT INTO t VALUES ('{long}', '{long}');"));
    let b = content(&dir, "b.db", "CREATE TABLE t (x, y); INSERT INTO t VALUES ('short', 'short');");
    let line = &diff(&a, &b, None).lines[0];
    assert!(line.contains("only in the candidate: ('short', 'short')"), "{line}");
    let cut_both = line.matches('…').count();
    assert_eq!(cut_both, 2, "{line}");
    assert!(line.contains(&format!("('{}…, '{}…)", "q".repeat(78), "q".repeat(78))), "{line}");
}
