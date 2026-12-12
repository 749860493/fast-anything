//! Quoting a symbol's source for a brief.

use anyhow::Result;
use fa_core::fault::Fault;
use fa_core::graph::Graph;
use fa_core::traits::Excerpt;
use std::path::Path;

/// The first line of the decorators stacked right above the definition that starts on `line`
/// (1-based), found in the syntax tree so a decorator that spans several lines is kept whole.
fn decorator_start(tree: &tree_sitter::Tree, line: u32) -> u32 {
    let mut decorators: Vec<(u32, u32)> = Vec::new();
    let mut cursor = tree.walk();
    // An iterative walk: a generated file can be nested deeper than the stack allows.
    'walk: loop {
        let n = cursor.node();
        if n.kind() == "decorator" {
            decorators.push((crate::text::line_of(n), crate::text::end_line_of(n)));
        }
        if cursor.goto_first_child() {
            continue;
        }
        while !cursor.goto_next_sibling() {
            if !cursor.goto_parent() {
                break 'walk;
            }
        }
    }
    let mut start = line;
    while let Some((first, _)) = decorators.iter().find(|(first, last)| *last + 1 == start && *first < start) {
        start = *first;
    }
    start
}

/// The source of `symbol_id` (see `SymbolRef::id`), with `context_lines` lines of the file around it.
///
/// The file is read and indexed again, and the symbol must still be there with the same body hash it
/// had when the map was built; otherwise the answer is the fault `source-changed`, because quoting
/// other code than the map describes would send a wrong brief. When the code is the same but moved,
/// the lines come from the current file. Decorators right above the definition are included, however
/// many lines they take. `Excerpt::line` and `end_line` are the first and last file line quoted
/// (1-based); the text uses `\n` line ends whatever the file has.
pub fn excerpt(root: &Path, graph: &Graph, symbol_id: &str, context_lines: u32) -> Result<Excerpt> {
    let Some((file, sym)) = graph.find(symbol_id) else {
        return Err(Fault::new("unknown-symbol", format!("`{symbol_id}` is not in the code map"))
            .hint("Run the map again, or check the name with `fast-anything map`.")
            .into());
    };
    let path = root.join(&file.path);
    let bytes = std::fs::read(&path).map_err(|e| {
        anyhow::Error::new(
            Fault::new("source-missing", format!("cannot read `{}`: {e}", file.path))
                .hint("Run the map again after moving or deleting files."),
        )
    })?;
    let raw = String::from_utf8_lossy(&bytes);
    let changed = || {
        anyhow::Error::new(
            Fault::new("source-changed", format!("`{symbol_id}` is not the same code as when the map was built"))
                .hint("The file changed since the map was built: run the map again."),
        )
    };
    let now = crate::index_file(&file.path, &raw, file.language);
    let found = now.symbols.iter().find(|s| s.name == sym.name);
    let (line, end_line) = match found {
        Some(f) if sym.body_hash.is_empty() || f.body_hash == sym.body_hash => (f.line, f.end_line),
        Some(_) => return Err(changed()),
        None if sym.body_hash.is_empty() => (sym.line, sym.end_line),
        None => return Err(changed()),
    };
    let text = raw.strip_prefix('\u{feff}').unwrap_or(&raw);
    let lines: Vec<&str> = text.lines().collect();
    if line == 0 || line as usize > lines.len() {
        return Err(changed());
    }
    let decorators = crate::parse_tree(&file.path, &raw, file.language).map_or(line, |t| decorator_start(&t, line));
    let start = line.saturating_sub(context_lines).max(1).min(decorators) as usize;
    let end = (end_line.saturating_add(context_lines) as usize).min(lines.len()).max(line as usize);
    Ok(Excerpt {
        file: file.path.clone(),
        line: u32::try_from(start).unwrap_or(u32::MAX),
        end_line: u32::try_from(end).unwrap_or(u32::MAX),
        language: Some(file.language),
        text: lines[start - 1..end].join("\n"),
    })
}
