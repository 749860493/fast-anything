//! What a candidate changed: which functions differ between two trees, judged by code and not by text.
//!
//! The referee refuses a candidate that changed a function nothing exercises, so it needs to know
//! which functions really changed. Two definitions are the same when their syntax trees are the same
//! once comments (and, in Python, docstrings) are dropped: the same tokens, grouped the same way.
//! So re-indenting, re-wrapping, blank lines, line ends and comment edits are never changes, but
//! moving a statement into or out of a block is (Python carries blocks in indentation, which gives no
//! token, and JavaScript line breaks can end a statement).
//!
//! Choices worth knowing:
//!
//! - A function's code is its whole definition: decorators, signature and body. A nested function
//!   or lambda belongs to the outermost function around it. A class is never listed itself, but its
//!   methods are. For an arrow function or function expression bound to a name, the declaration
//!   (`const`, `let`, `var`, and `export` when it wraps it) is part of the definition, so changing
//!   that keyword changes the function. For `export function f` the `export` keyword is outside the
//!   function and shows as `module_level`.
//! - JSX text is compared as JSX reads it: a space between two inline elements counts, line breaks
//!   and the indentation around them do not.
//! - A file that is not valid UTF-8 is compared byte by byte where it is broken, so two different
//!   accented bytes are two different texts.
//! - Python `.pyi` stubs and `.d.ts` declaration files are not indexed by the map, so they go to
//!   `other_files`.
//! - Everything outside function definitions (imports, constants, class headers and class-level
//!   attributes, top-level statements) is compared the same way and reported per file, as
//!   `module_level`. A new file with such code is listed there too; so is a deleted one.
//! - A Python docstring is dropped wherever it leads a body (module, class or function), because it
//!   is documentation. Changing a string anywhere else is a change.
//! - A name defined twice in one file (a property and its setter) is one entry: it changed when
//!   any of its definitions did.
//! - A path that exists in neither tree is ignored. A file that cannot be read is an error.

use crate::model::FnSpan;
use anyhow::{Context, Result};
use fa_core::fault::Fault;
use fa_core::lang::Language;
use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, BTreeSet};
use std::path::Path;
use tree_sitter::Node;

/// How a function differs between the base tree and the candidate tree.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum ChangeKind {
    /// Only the candidate has it.
    Added,
    /// Only the base has it.
    Removed,
    /// Both have it and its code differs.
    Changed,
}

/// One function that differs.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SymbolChange {
    /// `path/to/file.py::Class.method`, as `SymbolRef::id` writes it.
    pub id: String,
    /// Whether the function is new, gone or different.
    pub kind: ChangeKind,
    /// 1-based line of the definition in the candidate (in the base for a removed function).
    pub line: u32,
}

/// Everything a candidate changed, as far as the map can tell.
#[derive(Debug, Clone, PartialEq, Eq, Default, Serialize, Deserialize)]
pub struct TreeDiff {
    /// The functions added, removed or changed, sorted by id.
    pub functions: Vec<SymbolChange>,
    /// Files whose code outside function definitions changed (imports, constants, class-level
    /// attributes, top-level statements), sorted.
    pub module_level: Vec<String>,
    /// Changed files in a language the map does not index, sorted.
    pub other_files: Vec<String>,
}

/// The code of one file, ready to compare.
#[derive(Default)]
struct Digest {
    /// Name of each outermost function: the line of its (first) definition and its tokens.
    functions: BTreeMap<String, (u32, String)>,
    /// The tokens outside every function definition.
    module: String,
}

/// Compares the files of `changed_paths` (relative, forward slashes; a file may exist on one side
/// only) between the base tree and the candidate tree, function by function and by code.
///
/// A path in a language the map does not index goes to `other_files`. For the others both versions
/// are parsed: a function present on one side only is added or removed (a renamed one is both), a
/// function whose tokens differ is changed, and a file whose code outside functions differs is
/// listed in `module_level`. See the module notes for what counts as a change.
pub fn diff_trees(base_root: &Path, candidate_root: &Path, changed_paths: &[String]) -> Result<TreeDiff> {
    let paths: BTreeSet<String> = changed_paths.iter().map(|p| fa_core::norm_path(p)).collect();
    let mut out = TreeDiff::default();
    let mut module_level = BTreeSet::new();
    let mut other_files = BTreeSet::new();
    for path in paths {
        check_path(&path)?;
        if crate::discover::is_declaration_or_stub(&path) {
            other_files.insert(path);
            continue;
        }
        let Some(language) = Language::from_path(&path) else {
            other_files.insert(path);
            continue;
        };
        let (base, candidate) = (read(base_root, &path)?, read(candidate_root, &path)?);
        if base.is_none() && candidate.is_none() {
            continue;
        }
        let base = digest(&path, base.as_deref().unwrap_or(""), language, base_root)?;
        let candidate = digest(&path, candidate.as_deref().unwrap_or(""), language, candidate_root)?;
        for (name, (line, tokens)) in &candidate.functions {
            let kind = match base.functions.get(name) {
                None => ChangeKind::Added,
                Some((_, old)) if old != tokens => ChangeKind::Changed,
                Some(_) => continue,
            };
            out.functions.push(SymbolChange { id: format!("{path}::{name}"), kind, line: *line });
        }
        for (name, (line, _)) in &base.functions {
            if !candidate.functions.contains_key(name) {
                out.functions.push(SymbolChange {
                    id: format!("{path}::{name}"),
                    kind: ChangeKind::Removed,
                    line: *line,
                });
            }
        }
        if base.module != candidate.module {
            module_level.insert(path);
        }
    }
    out.functions.sort_by(|a, b| a.id.cmp(&b.id));
    out.module_level = module_level.into_iter().collect();
    out.other_files = other_files.into_iter().collect();
    Ok(out)
}

/// Refuses a path that is not relative to the project root.
fn check_path(path: &str) -> Result<()> {
    use std::path::Component;
    let outside = path.is_empty()
        || path.starts_with('/')
        || Path::new(path).is_absolute()
        || Path::new(path)
            .components()
            .any(|c| matches!(c, Component::Prefix(_) | Component::RootDir | Component::ParentDir));
    if outside {
        return Err(anyhow::Error::new(
            Fault::usage("path-outside-project", format!("`{path}` is not a path inside the project"))
                .hint("Pass paths relative to the project root, with forward slashes, like `src/app.py`."),
        ));
    }
    Ok(())
}

/// The text of a file in one tree, `None` when the tree does not have it. Bytes that are not valid
/// UTF-8 each become their own private-use character, so two different broken bytes stay different.
fn read(root: &Path, path: &str) -> Result<Option<String>> {
    let full = root.join(path);
    match std::fs::metadata(&full) {
        Ok(m) if m.is_file() => {}
        Ok(_) => return Ok(None),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(e) => return Err(e).with_context(|| format!("cannot look at {}", full.display())),
    }
    let bytes = std::fs::read(&full).with_context(|| format!("cannot read {}", full.display()))?;
    Ok(Some(decode_keeping_bytes(&bytes)))
}

/// Decodes UTF-8; each byte that is not valid becomes U+F700 plus the byte (a private-use character).
fn decode_keeping_bytes(bytes: &[u8]) -> String {
    let mut out = String::with_capacity(bytes.len());
    let mut rest = bytes;
    loop {
        match std::str::from_utf8(rest) {
            Ok(valid) => {
                out.push_str(valid);
                return out;
            }
            Err(e) => {
                let (good, bad) = rest.split_at(e.valid_up_to());
                out.push_str(&String::from_utf8_lossy(good));
                let skip = e.error_len().unwrap_or(bad.len()).max(1);
                for b in bad.iter().take(skip) {
                    out.push(char::from_u32(0xF700 + u32::from(*b)).unwrap_or('\u{FFFD}'));
                }
                rest = bad.get(skip..).unwrap_or(&[]);
            }
        }
    }
}

fn digest(path: &str, text: &str, language: Language, root: &Path) -> Result<Digest> {
    if text.is_empty() {
        return Ok(Digest::default());
    }
    let parsed = crate::parse_with_spans(path, text, language).with_context(|| {
        format!("cannot read the code of {} (too deeply nested, or the parser gave up)", root.join(path).display())
    })?;
    let spans = outermost(&parsed.spans);
    let docs = if language == Language::Python { docstrings(parsed.tree.root_node(), parsed.src) } else { Vec::new() };

    let mut sink = Sink {
        src: parsed.src,
        spans: &spans,
        docs: &docs,
        at: 0,
        doc: 0,
        per_span: vec![String::new(); spans.len()],
        module: String::new(),
        stack: Vec::new(),
    };
    let mut cursor = parsed.tree.walk();
    loop {
        let node = cursor.node();
        // A docstring and a comment are not code: nothing of them, and nothing below them, is kept.
        let skip =
            node.kind() == "comment" || (node.kind() == "expression_statement" && sink.is_doc(node.byte_range()));
        if !skip && sink.enter(node) && cursor.goto_first_child() {
            continue;
        }
        if !skip && node.child_count() > 0 {
            sink.leave();
        }
        loop {
            if cursor.goto_next_sibling() {
                break;
            }
            if !cursor.goto_parent() {
                return Ok(finish(&spans, sink.per_span, sink.module));
            }
            sink.leave();
        }
    }
}

/// Where a piece of the tree is written: inside the function at this index of `spans`, or the module.
type Target = Option<usize>;

/// Collects the tree, in order, into the function each part sits in or into the module. A node
/// with children writes an open mark (its kind) and a close mark, a leaf writes its text, so the
/// grouping of the tokens is part of what is compared.
struct Sink<'a> {
    src: &'a str,
    spans: &'a [&'a FnSpan],
    docs: &'a [std::ops::Range<usize>],
    /// Where the walk is in `spans` and in `docs` (both are in source order).
    at: usize,
    doc: usize,
    per_span: Vec<String>,
    module: String,
    /// Where each open node writes, so that its close mark goes to the same place.
    stack: Vec<Target>,
}

impl Sink<'_> {
    /// True when the range is a docstring statement.
    fn is_doc(&mut self, range: std::ops::Range<usize>) -> bool {
        while self.docs.get(self.doc).is_some_and(|d| d.end <= range.start) {
            self.doc += 1;
        }
        self.docs.get(self.doc).is_some_and(|d| *d == range)
    }

    fn target(&mut self, node: Node<'_>) -> Target {
        let (start, end) = (node.start_byte(), node.end_byte());
        while self.spans.get(self.at).is_some_and(|s| s.outer.end <= start) {
            self.at += 1;
        }
        let at = self.at;
        self.spans.get(at).filter(|s| s.outer.start <= start && end <= s.outer.end).map(|_| at)
    }

    fn write(&mut self, target: Target, text: &str) {
        let out = match target {
            Some(i) => self.per_span.get_mut(i),
            None => Some(&mut self.module),
        };
        if let Some(out) = out {
            out.push_str(text);
        }
    }

    /// Records a node. Returns true when the walk should go into its children.
    fn enter(&mut self, node: Node<'_>) -> bool {
        let target = self.target(node);
        if node.child_count() > 0 {
            self.stack.push(target);
            self.write(target, &format!("\u{3}{}\u{4}", node.kind_id()));
            return true;
        }
        let (start, end) = (node.start_byte(), node.end_byte());
        if start == end || node.kind() == "line_continuation" {
            return false;
        }
        let text = self.src.get(start..end).unwrap_or("");
        let mut token = String::new();
        if node.kind() == "jsx_text" {
            token = jsx_text(text);
            if token.is_empty() {
                return false;
            }
        } else {
            token.extend(text.chars().filter(|c| *c != '\r'));
        }
        token.push('\u{1}');
        self.write(target, &token);
        false
    }

    /// Closes the node that was last opened.
    fn leave(&mut self) {
        if let Some(target) = self.stack.pop() {
            self.write(target, "\u{5}");
        }
    }
}

/// The text of a piece of JSX text as JSX reads it: line breaks and the indentation around them go,
/// a space next to markup on the same line stays.
fn jsx_text(text: &str) -> String {
    let lines: Vec<String> = text
        .replace("\r\n", "\n")
        .replace('\r', "\n")
        .split('\n')
        .enumerate()
        .map(|(i, line)| {
            let line = line.replace('\t', " ");
            let line = if i == 0 { line.as_str() } else { line.trim_start_matches(' ') };
            line.to_string()
        })
        .collect();
    let last = lines.len().saturating_sub(1);
    let trimmed: Vec<String> = lines
        .iter()
        .enumerate()
        .map(|(i, l)| if i == last { l.clone() } else { l.trim_end_matches(' ').to_string() })
        .collect();
    let last_non_empty = trimmed.iter().rposition(|l| !l.is_empty());
    let mut out = String::new();
    for (i, line) in trimmed.iter().enumerate() {
        if line.is_empty() {
            continue;
        }
        out.push_str(line);
        if Some(i) != last_non_empty {
            out.push(' ');
        }
    }
    out
}

fn finish(spans: &[&FnSpan], per_span: Vec<String>, module: String) -> Digest {
    let mut functions: BTreeMap<String, (u32, String)> = BTreeMap::new();
    for (span, tokens) in spans.iter().zip(per_span) {
        let entry = functions.entry(span.name.clone()).or_insert((span.line, String::new()));
        entry.1.push_str(&tokens);
        entry.1.push('\u{2}');
    }
    // Only marks and no token: the file has no code outside its functions.
    let module = if module.contains('\u{1}') { module } else { String::new() };
    Digest { functions, module }
}

/// The functions that are not inside another function, in source order.
fn outermost(all: &[FnSpan]) -> Vec<&FnSpan> {
    let mut sorted: Vec<&FnSpan> = all.iter().collect();
    sorted.sort_by(|a, b| a.outer.start.cmp(&b.outer.start).then(b.outer.end.cmp(&a.outer.end)));
    let mut kept: Vec<&FnSpan> = Vec::new();
    for s in sorted {
        if kept.last().is_some_and(|k| s.outer.end <= k.outer.end) {
            continue;
        }
        kept.push(s);
    }
    kept
}

/// The leading docstring statements of the module, of every class and of every function, in order.
fn docstrings(root: Node<'_>, src: &str) -> Vec<std::ops::Range<usize>> {
    let mut out = Vec::new();
    let mut cursor = root.walk();
    loop {
        let node = cursor.node();
        let body = match node.kind() {
            "module" => Some(node),
            "function_definition" | "class_definition" => node.child_by_field_name("body"),
            _ => None,
        };
        if let Some(body) = body {
            let mut c = body.walk();
            let first = body.named_children(&mut c).find(|x| x.kind() != "comment");
            if let Some(stmt) = first
                && stmt.kind() == "expression_statement"
                && stmt.named_child_count() == 1
                && stmt.named_child(0).is_some_and(|e| is_plain_string(e))
                && src.get(stmt.byte_range()).is_some()
            {
                out.push(stmt.byte_range());
            }
        }
        if cursor.goto_first_child() {
            continue;
        }
        loop {
            if cursor.goto_next_sibling() {
                break;
            }
            if !cursor.goto_parent() {
                out.sort_by_key(|r| r.start);
                return out;
            }
        }
    }
}

/// A string literal that is only text: an f-string runs code, so it is not documentation.
fn is_plain_string(node: Node<'_>) -> bool {
    match node.kind() {
        "string" => {
            let mut c = node.walk();
            !node.children(&mut c).any(|x| x.kind() == "interpolation")
        }
        "concatenated_string" => {
            let mut c = node.walk();
            node.named_children(&mut c).all(|x| x.kind() == "string" && is_plain_string(x))
        }
        _ => false,
    }
}
