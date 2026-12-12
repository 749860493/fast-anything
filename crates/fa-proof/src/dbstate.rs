//! A SQLite database read and compared by content, never by bytes.
//!
//! Two databases that hold the same rows rarely have the same bytes: pages are laid out by the
//! order of the writes, free pages keep old data, a vacuum rewrites everything. So the referee reads
//! what is in them: the tables, their definitions, and the rows as a bag (their order is not part
//! of a table). Reading never changes anything: the file is opened read-only, and a database that
//! has a write-ahead log (or a journal) is copied, with its log, to a temporary folder first, so
//! that no file beside the original is created or touched.
//!
//! The control (see [`diff`]) is a second run of the original: what differs between the two runs
//! on its own (a timestamp, a random id) is left out of the comparison with the candidate.

use anyhow::Context as _;
use rusqlite::types::ValueRef;
use rusqlite::{Connection, OpenFlags};
use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, BTreeSet};
use std::io::Read as _;
use std::path::{Path, PathBuf};

/// The first bytes of every SQLite database file.
const MAGIC: &[u8; 16] = b"SQLite format 3\0";
/// Most rows of a table whose rows are kept (to name the ones that differ).
const KEEP_ROWS: u64 = 50_000;
/// Most cells of a table whose cells are kept as hashes (8 bytes each), to find the columns that
/// vary between runs and to compare the rest, also for tables too big to keep their rows.
const HASH_CELLS: usize = 12_000_000;
/// Most example rows a message names on each side.
const EXAMPLES: usize = 3;
/// Longest example row or definition in a message.
const CUT: usize = 80;

/// Whether `path` is a SQLite database file, by its first bytes.
pub fn is_sqlite(path: &Path) -> bool {
    let mut head = [0u8; 16];
    std::fs::File::open(path).and_then(|mut f| f.read_exact(&mut head)).is_ok() && head == *MAGIC
}

/// What one table holds.
#[derive(Debug, Clone, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(default)]
pub struct TableContent {
    /// The table's name.
    pub name: String,
    /// Its `CREATE TABLE` text, with white space collapsed.
    pub schema: String,
    /// Its column names, in order.
    pub columns: Vec<String>,
    /// How many rows it holds.
    pub rows: u64,
    /// A short hash of the rows taken as a bag: the same for two tables that hold the same rows in
    /// any order.
    pub digest: String,
    /// The rows as canonical text, one line each, sorted. Kept for tables of at most 50,000 rows.
    pub lines: Option<Vec<String>>,
    /// The primary key columns, by name (empty when there is none). Used to line rows up.
    pub key: Vec<String>,
    /// The rows in the order the table stores them, one canonical text per column. Kept when
    /// `lines` is. Used to name the rows that differ when some columns are left out.
    pub cells: Option<Vec<Vec<String>>>,
    /// A 64-bit hash of every cell, row after row in the order the table stores them (`rows` times
    /// the number of columns of them). Kept for tables of up to 12 million cells, big ones too.
    /// Used to find which columns differ between two runs of the original and to compare the
    /// other columns when the rows themselves are not kept.
    pub cell_hashes: Option<Vec<u64>>,
}

/// What a database holds: its tables, and its other definitions (indexes, views, triggers).
#[derive(Debug, Clone, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(default)]
pub struct DbContent {
    /// The tables, in name order, without the `sqlite_stat` ones.
    pub tables: Vec<TableContent>,
    /// `(kind and name, CREATE text with white space collapsed)` of every index, view and trigger.
    pub other: Vec<(String, String)>,
    /// `PRAGMA user_version`: where applications keep the state of their migrations.
    pub user_version: i64,
    /// `PRAGMA application_id`.
    pub application_id: i64,
}

fn collapse(sql: &str) -> String {
    sql.split_whitespace().collect::<Vec<_>>().join(" ")
}

fn quote_ident(name: &str) -> String {
    format!("\"{}\"", name.replace('"', "\"\""))
}

fn hex(bytes: &[u8]) -> String {
    bytes.iter().map(|b| format!("{b:02x}")).collect()
}

/// A value as one piece of canonical text: `NULL`, an integer, a float that reads back as the same
/// float (`1.0`, never `1`), quoted text, or a blob in hex. Nothing in it spans lines.
fn canonical(value: ValueRef<'_>) -> String {
    match value {
        ValueRef::Null => "NULL".to_string(),
        ValueRef::Integer(n) => n.to_string(),
        ValueRef::Real(f) => format!("{f:?}"),
        ValueRef::Text(bytes) => match std::str::from_utf8(bytes) {
            Ok(text) => {
                let escaped = text.replace('\\', "\\\\").replace('\n', "\\n").replace('\r', "\\r").replace('\'', "''");
                format!("'{escaped}'")
            }
            Err(_) => format!("t'{}'", hex(bytes)),
        },
        ValueRef::Blob(bytes) => format!("x'{}'", hex(bytes)),
    }
}

/// A folder in the system's temporary folder that goes away when this does.
struct Scratch(PathBuf);

impl Scratch {
    fn new() -> anyhow::Result<Scratch> {
        static COUNTER: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);
        let n = COUNTER.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
        let path =
            std::env::temp_dir().join(format!("fast-anything-db-{}-{}-{n}", std::process::id(), fa_core::now_ms()));
        std::fs::create_dir_all(&path).with_context(|| format!("could not create {}", path.display()))?;
        Ok(Scratch(path))
    }
}

impl Drop for Scratch {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

/// `path` with `suffix` added to its file name (`app.db` and `-wal` give `app.db-wal`).
fn sibling(path: &Path, suffix: &str) -> PathBuf {
    let mut name = path.file_name().map(std::ffi::OsString::from).unwrap_or_default();
    name.push(suffix);
    path.with_file_name(name)
}

/// Whether the file's header says the database is in write-ahead-log mode.
fn header_says_wal(path: &Path) -> bool {
    let mut head = [0u8; 20];
    std::fs::File::open(path).and_then(|mut f| f.read_exact(&mut head)).is_ok() && (head[18] == 2 || head[19] == 2)
}

/// Reads the database at `path` by content. Nothing beside it is created or changed: it is opened
/// read-only, and one that has a `-wal` or `-journal` file (or says it is in WAL mode) is read from
/// a copy in a temporary folder.
pub fn read(path: &Path) -> anyhow::Result<DbContent> {
    if !is_sqlite(path) {
        return Err(fa_core::Fault::new("not-a-database", format!("{} is not a SQLite database", path.display()))
            .hint("only SQLite files can be compared by content")
            .into());
    }
    let extras: Vec<(PathBuf, &str)> = ["-wal", "-shm", "-journal"]
        .iter()
        .map(|suffix| (sibling(path, suffix), *suffix))
        .filter(|(p, _)| p.is_file())
        .collect();
    let copy_needed = extras.iter().any(|(_, s)| *s != "-shm") || header_says_wal(path);
    if !copy_needed {
        let conn =
            Connection::open_with_flags(path, OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX)
                .with_context(|| format!("could not open {}", path.display()))?;
        return read_connection(&conn).with_context(|| format!("could not read {}", path.display()));
    }
    let scratch = Scratch::new()?;
    let name = path.file_name().map(std::ffi::OsString::from).unwrap_or_else(|| "db".into());
    let target = scratch.0.join(&name);
    std::fs::copy(path, &target).with_context(|| format!("could not copy {}", path.display()))?;
    for (extra, suffix) in &extras {
        let mut copied = name.clone();
        copied.push(suffix);
        std::fs::copy(extra, scratch.0.join(copied)).with_context(|| format!("could not copy {}", extra.display()))?;
    }
    // the copy is ours: it may be recovered from its log without anyone noticing
    let conn =
        Connection::open_with_flags(&target, OpenFlags::SQLITE_OPEN_READ_WRITE | OpenFlags::SQLITE_OPEN_NO_MUTEX)
            .with_context(|| format!("could not open a copy of {}", path.display()))?;
    let content = read_connection(&conn).with_context(|| format!("could not read {}", path.display()));
    drop(conn);
    content
}

fn read_connection(conn: &Connection) -> anyhow::Result<DbContent> {
    let mut content = DbContent::default();
    let mut tables: Vec<(String, String)> = Vec::new();
    {
        let mut stmt = conn.prepare("SELECT type, name, sql FROM sqlite_master WHERE sql IS NOT NULL ORDER BY name")?;
        let mut rows = stmt.query([])?;
        while let Some(row) = rows.next()? {
            let (kind, name, sql): (String, String, String) = (row.get(0)?, row.get(1)?, row.get(2)?);
            if kind == "table" {
                if !name.starts_with("sqlite_stat") {
                    tables.push((name, collapse(&sql)));
                }
            } else {
                content.other.push((format!("{kind} {name}"), collapse(&sql)));
            }
        }
    }
    for (name, schema) in tables {
        content.tables.push(read_table(conn, name, schema)?);
    }
    content.user_version = conn.query_row("PRAGMA user_version", [], |r| r.get(0))?;
    content.application_id = conn.query_row("PRAGMA application_id", [], |r| r.get(0))?;
    Ok(content)
}

/// The first 128 bits of the BLAKE3 hash of `text`, as a number.
fn hash128(text: &str) -> u128 {
    let hash = blake3::hash(text.as_bytes());
    let mut head = [0u8; 16];
    head.copy_from_slice(&hash.as_bytes()[..16]);
    u128::from_le_bytes(head)
}

fn hash64(text: &str) -> u64 {
    u64::try_from(hash128(text) & u128::from(u64::MAX)).unwrap_or(0)
}

fn read_table(conn: &Connection, name: String, schema: String) -> anyhow::Result<TableContent> {
    let quoted = quote_ident(&name);
    let mut key: Vec<(i64, String)> = Vec::new();
    {
        // table_xinfo also lists generated columns; the primary key is the same in both
        let mut stmt = conn.prepare(&format!("PRAGMA table_xinfo({quoted})"))?;
        let mut rows = stmt.query([])?;
        while let Some(row) = rows.next()? {
            let column: String = row.get(1)?;
            let in_key: i64 = row.get(5)?;
            if in_key > 0 {
                key.push((in_key, column));
            }
        }
    }
    key.sort();
    let without_rowid = schema.to_ascii_uppercase().contains("WITHOUT ROWID");
    let ordered = format!("SELECT * FROM {quoted} ORDER BY rowid");
    let plain = format!("SELECT * FROM {quoted}");
    let mut stmt = match (without_rowid, conn.prepare(&ordered)) {
        (false, Ok(stmt)) => stmt,
        _ => conn.prepare(&plain).with_context(|| format!("could not read the table {name}"))?,
    };
    // the columns a read gives are the ones that are compared (generated ones included)
    let columns: Vec<String> = stmt.column_names().map(str::to_string).collect();
    let width = columns.len();
    let mut rows = stmt.query([]).with_context(|| format!("could not read the table {name}"))?;
    let mut lines: Vec<String> = Vec::new();
    let mut cells: Vec<Vec<String>> = Vec::new();
    let mut hashes: Vec<u64> = Vec::new();
    let mut hashing = true;
    let mut sum: u128 = 0;
    let mut count: u64 = 0;
    while let Some(row) = rows.next().with_context(|| format!("could not read the table {name}"))? {
        let mut parts = Vec::with_capacity(width);
        for i in 0..width {
            parts.push(canonical(row.get_ref(i)?));
        }
        count += 1;
        let line = format!("({})", parts.join(", "));
        // rows are folded in as they stream by, so a table never has to fit in memory
        sum = sum.wrapping_add(hash128(&line));
        if hashing {
            if hashes.len() + width > HASH_CELLS {
                hashing = false;
                hashes = Vec::new();
            } else {
                hashes.extend(parts.iter().map(|p| hash64(p)));
            }
        }
        if count <= KEEP_ROWS {
            lines.push(line);
            cells.push(parts);
        } else if !lines.is_empty() {
            lines = Vec::new();
            cells = Vec::new();
        }
    }
    let kept = count <= KEEP_ROWS;
    let digest = if kept {
        lines.sort();
        let mut hasher = blake3::Hasher::new();
        for line in &lines {
            hasher.update(line.as_bytes());
            hasher.update(b"\n");
        }
        hasher.finalize().to_hex().as_str()[..32].to_string()
    } else {
        // too many rows to sort in memory: a sum of row hashes, which does not depend on the order
        format!("{sum:032x}")
    };
    Ok(TableContent {
        name,
        schema,
        columns,
        rows: count,
        digest,
        lines: kept.then_some(lines),
        key: key.into_iter().map(|(_, c)| c).collect(),
        cells: kept.then_some(cells),
        cell_hashes: hashing.then_some(hashes),
    })
}

// -------------------------------------------------------------------------------- comparison

/// What comparing two databases found.
#[derive(Debug, Clone, PartialEq, Eq, Default, Serialize, Deserialize)]
pub struct DbVerdict {
    /// True when nothing differs beyond what already differs between runs of the original.
    pub same: bool,
    /// What differs, as plain lines a person can act on.
    pub lines: Vec<String>,
    /// The tables that were compared loosely, because they differ between two runs of the original.
    pub loose_tables: Vec<String>,
}

fn cut(text: &str, max: usize) -> String {
    if text.chars().count() <= max {
        text.to_string()
    } else {
        let head: String = text.chars().take(max.saturating_sub(1)).collect();
        format!("{head}…")
    }
}

/// The rows in `a` that `b` does not have, and the rows in `b` that `a` does not have (both lists
/// sorted, each row counted as often as it occurs).
fn bag_difference<'l>(a: &'l [String], b: &'l [String]) -> (Vec<&'l String>, Vec<&'l String>) {
    let (mut only_a, mut only_b) = (Vec::new(), Vec::new());
    let (mut i, mut j) = (0, 0);
    while i < a.len() && j < b.len() {
        match a[i].cmp(&b[j]) {
            std::cmp::Ordering::Equal => {
                i += 1;
                j += 1;
            }
            std::cmp::Ordering::Less => {
                only_a.push(&a[i]);
                i += 1;
            }
            std::cmp::Ordering::Greater => {
                only_b.push(&b[j]);
                j += 1;
            }
        }
    }
    only_a.extend(&a[i..]);
    only_b.extend(&b[j..]);
    (only_a, only_b)
}

/// A row as an example: each value cut at 80 characters, not the row as a whole. `line` is the
/// row's canonical text with the columns in `drop` left out.
fn show_row(table: &TableContent, line: &str, drop: &BTreeSet<usize>) -> String {
    for row in table.cells.iter().flatten() {
        let kept: Vec<&str> =
            row.iter().enumerate().filter(|(i, _)| !drop.contains(i)).map(|(_, v)| v.as_str()).collect();
        if format!("({})", kept.join(", ")) == line {
            let shown: Vec<String> = kept.iter().map(|v| cut(v, CUT)).collect();
            return format!("({})", shown.join(", "));
        }
    }
    cut(line, CUT)
}

fn examples(table: &TableContent, rows: &[&String], drop: &BTreeSet<usize>) -> String {
    let shown: Vec<String> = rows.iter().take(EXAMPLES).map(|r| show_row(table, r, drop)).collect();
    let more = rows.len().saturating_sub(EXAMPLES);
    if more > 0 { format!("{} and {more} more", shown.join(", ")) } else { shown.join(", ") }
}

/// A row with the columns in `drop` taken out, as sorted-bag text.
fn masked_lines(cells: &[Vec<String>], drop: &BTreeSet<usize>) -> Vec<String> {
    let mut lines: Vec<String> = cells
        .iter()
        .map(|row| {
            let kept: Vec<&str> =
                row.iter().enumerate().filter(|(i, _)| !drop.contains(i)).map(|(_, v)| v.as_str()).collect();
            format!("({})", kept.join(", "))
        })
        .collect();
    lines.sort();
    lines
}

/// The cell hashes of a table as rows, when it has them for every row.
fn hashed_rows(t: &TableContent) -> Option<Vec<&[u64]>> {
    let hashes = t.cell_hashes.as_ref()?;
    let width = t.columns.len();
    (width > 0 && hashes.len() as u64 == t.rows.checked_mul(width as u64)?).then(|| hashes.chunks(width).collect())
}

/// The columns whose values differ between two runs of the original, found by lining the rows up:
/// by the primary key when both runs have the same keys, else in the order the table stores them.
fn unstable_columns(base: &TableContent, control: &TableContent) -> Option<BTreeSet<usize>> {
    let (a, b) = (hashed_rows(base)?, hashed_rows(control)?);
    if base.rows != control.rows || base.columns != control.columns {
        return None;
    }
    let key_at: Vec<usize> = base.key.iter().filter_map(|k| base.columns.iter().position(|c| c == k)).collect();
    let key_of = |row: &[u64]| key_at.iter().map(|i| row[*i]).collect::<Vec<u64>>();
    let mut pairs: Vec<(&[u64], &[u64])> = Vec::new();
    if !key_at.is_empty() {
        let mut by_key: BTreeMap<Vec<u64>, &[u64]> = b.iter().map(|r| (key_of(r), *r)).collect();
        let aligned = by_key.len() == b.len()
            && a.iter().all(|row| match by_key.remove(&key_of(row)) {
                Some(other) => {
                    pairs.push((row, other));
                    true
                }
                None => false,
            });
        if !aligned {
            pairs.clear();
        }
    }
    if pairs.is_empty() {
        pairs = a.iter().copied().zip(b.iter().copied()).collect();
    }
    let mut unstable = BTreeSet::new();
    for (x, y) in pairs {
        for (i, (p, q)) in x.iter().zip(y).enumerate() {
            if p != q {
                unstable.insert(i);
            }
        }
    }
    Some(unstable)
}

/// A number for the rows of a table with the columns in `drop` left out, the same for the same
/// rows in any order. `None` when the table has no cell hashes.
fn masked_digest(t: &TableContent, drop: &BTreeSet<usize>) -> Option<u128> {
    let rows = hashed_rows(t)?;
    let mut sum: u128 = 0;
    for row in rows {
        let mut hasher = blake3::Hasher::new();
        for (i, h) in row.iter().enumerate() {
            if !drop.contains(&i) {
                hasher.update(&h.to_le_bytes());
            }
        }
        let mut head = [0u8; 16];
        head.copy_from_slice(&hasher.finalize().as_bytes()[..16]);
        sum = sum.wrapping_add(u128::from_le_bytes(head));
    }
    Some(sum)
}

/// What the candidate's database holds against what the original's holds.
///
/// A table or index that is missing, unexpected or defined differently is named, and so are the
/// rows that differ (`orders: 3 rows differ of 120; only in the original: (...); only in the
/// candidate: (...)`, at most three examples a side, each cut at 80 characters).
///
/// `control` is a second run of the original. A table whose content differs between `base` and
/// `control` is unstable. When both runs have the same number of rows and the rows can be lined up
/// (by the primary key, else in the order the table stores them), the columns that differ between
/// the two runs are left out of the comparison for that table. This works for big tables too (up to
/// 12 million cells): their cells are kept as hashes, so the other columns are still compared, but
/// the rows that differ cannot be named. When the rows cannot be lined up, or the table is bigger
/// than that, it is compared by its number of rows only, which must lie between the two runs'
/// counts. Such tables are named in `loose_tables`. The database's `user_version` and
/// `application_id` must be the same.
pub fn diff(base: &DbContent, candidate: &DbContent, control: Option<&DbContent>) -> DbVerdict {
    let mut verdict = DbVerdict::default();
    let find = |content: &'_ DbContent, name: &str| content.tables.iter().position(|t| t.name == name);
    let names: BTreeSet<&str> = base.tables.iter().chain(&candidate.tables).map(|t| t.name.as_str()).collect();
    for name in names {
        let (b, c) = (find(base, name).map(|i| &base.tables[i]), find(candidate, name).map(|i| &candidate.tables[i]));
        match (b, c) {
            (Some(_), None) => verdict.lines.push(format!("the table {name} is missing from the candidate's database")),
            (None, Some(_)) => {
                verdict
                    .lines
                    .push(format!("the table {name} is in the candidate's database and not in the original's"));
            }
            (Some(b), Some(c)) => {
                let k = control.and_then(|k| find(k, name).map(|i| &k.tables[i]));
                compare_table(b, c, k, &mut verdict);
            }
            (None, None) => {}
        }
    }
    let other = |content: &'_ DbContent| -> BTreeMap<String, String> { content.other.iter().cloned().collect() };
    let (ob, oc) = (other(base), other(candidate));
    for (name, sql) in &ob {
        match oc.get(name) {
            None => verdict.lines.push(format!("the {name} is missing from the candidate's database")),
            Some(theirs) if theirs != sql => verdict.lines.push(format!(
                "the {name} is defined differently (original: {}; candidate: {})",
                cut(sql, CUT),
                cut(theirs, CUT)
            )),
            Some(_) => {}
        }
    }
    for name in oc.keys().filter(|n| !ob.contains_key(*n)) {
        verdict.lines.push(format!("the {name} is in the candidate's database and not in the original's"));
    }
    for (what, theirs, ours) in [
        ("user_version", base.user_version, candidate.user_version),
        ("application_id", base.application_id, candidate.application_id),
    ] {
        if theirs != ours {
            verdict
                .lines
                .push(format!("the database's {what} is {ours} in the candidate and {theirs} in the original"));
        }
    }
    verdict.same = verdict.lines.is_empty();
    verdict
}

fn compare_table(b: &TableContent, c: &TableContent, k: Option<&TableContent>, verdict: &mut DbVerdict) {
    let name = &b.name;
    if b.schema != c.schema {
        verdict.lines.push(format!(
            "{name}: the table is defined differently (original: {}; candidate: {})",
            cut(&b.schema, CUT),
            cut(&c.schema, CUT)
        ));
        return;
    }
    let control = k.filter(|k| k.schema == b.schema && k.digest != b.digest);
    let Some(control) = control else {
        // stable, or no control: the rows must be the same
        if b.digest != c.digest {
            row_difference(b, c, &BTreeSet::new(), verdict);
        }
        return;
    };
    verdict.loose_tables.push(name.clone());
    match unstable_columns(b, control) {
        Some(drop) => {
            if drop.len() < b.columns.len() {
                row_difference(b, c, &drop, verdict);
            } else if b.rows != c.rows {
                // every column differs between two runs: only the number of rows is left
                verdict.lines.push(format!(
                    "{name}: {} rows in the candidate, {} in the original (every column differs between runs of the original, so only the rows were counted)",
                    c.rows, b.rows
                ));
            }
        }
        None => {
            let (low, high) = (b.rows.min(control.rows), b.rows.max(control.rows));
            if c.rows < low || c.rows > high {
                let range = if low == high { format!("{low}") } else { format!("{low} to {high}") };
                verdict.lines.push(format!(
                    "{name}: {} rows in the candidate; the original has {range} (the rows could not be lined up between runs of the original, so only the rows were counted)",
                    c.rows
                ));
            }
        }
    }
}

fn left_out_names(t: &TableContent, drop: &BTreeSet<usize>) -> String {
    drop.iter().filter_map(|i| t.columns.get(*i).map(String::as_str)).collect::<Vec<_>>().join(", ")
}

/// Reports how the rows of `b` and `c` differ, leaving out the columns in `drop`.
fn row_difference(b: &TableContent, c: &TableContent, drop: &BTreeSet<usize>, verdict: &mut DbVerdict) {
    let name = &b.name;
    let masked = !drop.is_empty();
    let (lines_b, lines_c): (Vec<String>, Vec<String>) = if masked {
        match (&b.cells, &c.cells) {
            (Some(x), Some(y)) => (masked_lines(x, drop), masked_lines(y, drop)),
            _ => {
                let left_out = left_out_names(b, drop);
                if b.rows != c.rows {
                    verdict.lines.push(format!(
                        "{name}: {} rows in the candidate, {} in the original (the other columns were compared; {left_out} differ between runs of the original)",
                        c.rows, b.rows
                    ));
                } else if let (Some(x), Some(y)) = (masked_digest(b, drop), masked_digest(c, drop))
                    && x != y
                {
                    verdict.lines.push(format!(
                        "{name}: the rows differ outside {left_out}, which differ between runs of the original (the table is too big to name the rows)"
                    ));
                }
                return;
            }
        }
    } else {
        match (&b.lines, &c.lines) {
            (Some(x), Some(y)) => (x.clone(), y.clone()),
            _ => {
                verdict.lines.push(format!(
                    "{name}: the rows differ ({} in the original, {} in the candidate; the table is too big to name them)",
                    b.rows, c.rows
                ));
                return;
            }
        }
    };
    let (only_b, only_c) = bag_difference(&lines_b, &lines_c);
    if only_b.is_empty() && only_c.is_empty() {
        return;
    }
    let mut text = if b.rows == c.rows {
        format!("{name}: {} rows differ of {}", only_b.len(), b.rows)
    } else {
        format!("{name}: {} rows in the candidate, {} in the original", c.rows, b.rows)
    };
    if !only_b.is_empty() {
        text.push_str(&format!("; only in the original: {}", examples(b, &only_b, drop)));
    }
    if !only_c.is_empty() {
        text.push_str(&format!("; only in the candidate: {}", examples(c, &only_c, drop)));
    }
    if masked {
        text.push_str(&format!(
            " (left out because they differ between runs of the original: {})",
            left_out_names(b, drop)
        ));
    }
    verdict.lines.push(text);
}

#[cfg(test)]
mod tests;
