//! Symbols, loops and the slow patterns that show in one function's own body, for Dart, Scala, Lua
//! and shell scripts. Their grammars differ only in the node names asked about here; effects are not
//! judged, so no function of these is ever reported pure on the strength of this map.

use crate::facts::Facts;
use crate::model::{CallFact, ConcatFact, Container, FnSpan, LoopFact, LoopKind, Scan, SearchFact};
use crate::smells::{SymCtx, evaluate};
use crate::text::{body_hash, end_line_of, line_of, one_line, txt};
use fa_core::Language;
use fa_core::graph::{CallSite, Effects, Import, LoopInfo, Symbol, SymbolKind};
use std::collections::{HashMap, HashSet};
use tree_sitter::Node;

fn children(n: Node<'_>) -> Vec<Node<'_>> {
    let mut cursor = n.walk();
    n.named_children(&mut cursor).collect()
}

/// The name a definition that opens a scope of names gives: a class, object, mixin or the like.
fn container<'a>(n: Node<'_>, src: &'a str) -> Option<&'a str> {
    matches!(
        n.kind(),
        "class_declaration"
            | "mixin_declaration"
            | "extension_declaration"
            | "enum_declaration"
            | "class_definition"
            | "object_definition"
            | "trait_definition"
    )
    .then(|| n.child_by_field_name("name").map(|c| txt(c, src)))?
}

/// The name of a function, and the node with its body.
fn function<'t>(n: Node<'t>, src: &str, language: Language) -> Option<(String, Node<'t>)> {
    let (name, body) = match (language, n.kind()) {
        (Language::Dart, "function_declaration" | "method_declaration" | "local_function_declaration") => {
            let signature = n.child_by_field_name("signature")?;
            (named_within(signature, src)?, n.child_by_field_name("body")?)
        }
        (Language::Scala, "function_definition") => {
            (txt(n.child_by_field_name("name")?, src).to_string(), n.child_by_field_name("body")?)
        }
        (Language::Lua, "function_declaration") => {
            let name = txt(n.child_by_field_name("name")?, src).replace(':', ".");
            (name, n.child_by_field_name("body")?)
        }
        // `local f = function() ... end`
        (Language::Lua, "assignment_statement") => {
            let target = children(n).into_iter().find(|c| c.kind() == "variable_list")?;
            let values = children(n).into_iter().find(|c| c.kind() == "expression_list")?;
            let value = values.named_child(0).filter(|v| v.kind() == "function_definition")?;
            (txt(target.named_child(0)?, src).to_string(), value.child_by_field_name("body")?)
        }
        (Language::Shell, "function_definition") => {
            (txt(n.child_by_field_name("name")?, src).to_string(), n.child_by_field_name("body")?)
        }
        _ => return None,
    };
    Some((name, body))
}

/// The first `name` field at or under a Dart signature.
fn named_within(n: Node<'_>, src: &str) -> Option<String> {
    if let Some(name) = n.child_by_field_name("name") {
        return Some(txt(name, src).to_string());
    }
    children(n).into_iter().find_map(|c| named_within(c, src))
}

fn is_loop(kind: &str) -> bool {
    matches!(
        kind,
        "for_statement"
            | "while_statement"
            | "do_statement"
            | "repeat_statement"
            | "for_expression"
            | "while_expression"
            | "do_while_expression"
            | "c_style_for_statement"
    )
}

/// The collection a loop walks, when it is a plain name: `for x in items`, `x <- items`,
/// `in ipairs(items)`, `for x in $items`.
fn iterated(n: Node<'_>, src: &str, language: Language) -> Option<String> {
    let value = match language {
        Language::Dart => n.child_by_field_name("value"),
        // `x <- items`: the last plain value of the first enumerator.
        Language::Scala => {
            let enumerators = children(n).into_iter().find(|c| c.kind() == "enumerators")?;
            children(enumerators.named_child(0)?).pop()
        }
        Language::Lua => {
            let clause = n.child_by_field_name("clause")?;
            let list = children(clause).into_iter().find(|c| c.kind() == "expression_list")?;
            list.named_child(0).and_then(|call| match call.child_by_field_name("arguments") {
                Some(args) => args.named_child(0),
                None => Some(call),
            })
        }
        // `for x in $items`, or `while read x; do …; done <<< "$items"`.
        Language::Shell => n.child_by_field_name("value").or_else(|| {
            let redirected = n.parent().filter(|p| p.kind() == "redirected_statement")?;
            let text = children(redirected).into_iter().find(|c| c.kind() == "herestring_redirect")?;
            text.named_child(0)
        }),
        _ => None,
    }?;
    let text = txt(value, src).trim_matches('"').trim_start_matches('$').trim_matches(['{', '}']);
    (!text.is_empty() && text.chars().all(|c| c.is_alphanumeric() || c == '_' || c == '.')).then(|| text.to_string())
}

/// The loop as written before its body: `for x in a`, `for i = 1, #a`.
fn header<'a>(n: Node<'_>, src: &'a str) -> &'a str {
    let end = n.child_by_field_name("body").map_or(n.end_byte(), |body| body.start_byte());
    src.get(n.start_byte()..end).unwrap_or_default()
}

/// The collection a counting loop measures: `i < a.length`, `0 until a.size`, `a.indices`,
/// `1, #a` in Lua and `${#a[@]}` in a shell.
fn measured(header: &str, language: Language) -> Option<String> {
    let word = |c: char| c.is_alphanumeric() || c == '_';
    let part = |c: char| word(c) || c == '.';
    if matches!(language, Language::Lua | Language::Shell) {
        return header.match_indices('#').find_map(|(at, _)| {
            let name: String = header[at + 1..].chars().take_while(|&c| part(c)).collect();
            name.starts_with(|c: char| c.is_alphabetic() || c == '_').then_some(name)
        });
    }
    [".length", ".size", ".indices"].iter().find_map(|size| {
        header.match_indices(size).find_map(|(at, _)| {
            if header[at + size.len()..].starts_with(word) {
                return None;
            }
            let before = &header[..at];
            let name = &before[before.trim_end_matches(part).len()..];
            (!name.is_empty()).then(|| name.to_string())
        })
    })
}

/// The names a loop gives to each item or step.
fn bound(header: &str) -> HashSet<String> {
    header
        .split([';', '\n'])
        .filter_map(|piece| {
            let left = piece.split_once("<-").or_else(|| piece.split_once(" in ")).or_else(|| piece.split_once('='));
            left.map(|p| p.0).or_else(|| piece.split_once("read ").map(|p| p.1))
        })
        .flat_map(|names| names.split(|c: char| !(c.is_alphanumeric() || c == '_')))
        .filter(|name| !name.is_empty())
        .map(String::from)
        .collect()
}

/// The callee of a call as written.
fn callee<'a>(n: Node<'_>, src: &'a str, language: Language) -> Option<&'a str> {
    let node = match (language, n.kind()) {
        (Language::Dart | Language::Scala, "call_expression") => n.child_by_field_name("function"),
        (Language::Lua, "function_call") => n.child_by_field_name("name"),
        (Language::Shell, "command") => n.child_by_field_name("name"),
        _ => None,
    }?;
    Some(txt(node, src))
}

fn is_text(n: Node<'_>) -> bool {
    matches!(n.kind(), "string_literal" | "string" | "interpolated_string_expression" | "raw_string")
}

/// The name that grows when a statement builds text piece by piece: `s += "x"`, `s = s .. x`,
/// `s+="x"` in a shell.
fn grown(n: Node<'_>, src: &str, language: Language, strings: &HashMap<String, u32>) -> Option<String> {
    let (target, value) = match (language, n.kind()) {
        (Language::Dart, "assignment_expression") => (n.child_by_field_name("left"), n.child_by_field_name("right")),
        (Language::Scala, "infix_expression" | "assignment_expression") => {
            (n.child_by_field_name("left"), n.child_by_field_name("right"))
        }
        (Language::Lua, "assignment_statement") => {
            let list = children(n);
            (list.first().and_then(|l| l.named_child(0)), list.get(1).and_then(|l| l.named_child(0)))
        }
        (Language::Shell, "variable_assignment") => (n.child_by_field_name("name"), n.child_by_field_name("value")),
        _ => return None,
    };
    let (name, value) = (txt(target?, src).to_string(), value?);
    let whole = txt(n, src);
    let grows = if language == Language::Lua {
        value.kind() == "binary_expression" && txt(value, src).starts_with(&format!("{name} .."))
    } else {
        whole.contains("+=") && (is_text(value) || strings.contains_key(&name))
    };
    grows.then_some(name)
}

/// The name a statement declares, and the value it starts with.
fn declared<'t>(n: Node<'t>, src: &str, language: Language) -> Option<(String, Node<'t>)> {
    let (name, value) = match (language, n.kind()) {
        (Language::Dart, "initialized_variable_declaration") => {
            (n.child_by_field_name("name")?, n.child_by_field_name("value")?)
        }
        (Language::Scala, "val_definition" | "var_definition") => {
            (n.child_by_field_name("pattern")?, n.child_by_field_name("value")?)
        }
        (Language::Lua, "assignment_statement") => {
            let list = children(n);
            (list.first()?.named_child(0)?, list.get(1)?.named_child(0)?)
        }
        (Language::Shell, "variable_assignment") => (n.child_by_field_name("name")?, n.child_by_field_name("value")?),
        _ => return None,
    };
    Some((txt(name, src).to_string(), value))
}

fn held(value: Node<'_>, src: &str) -> Option<Container> {
    let text = txt(value, src);
    if is_text(value) {
        Some(Container::Str)
    } else if value.kind() == "set_or_map_literal"
        || ["Set(", "Set<", "HashSet", "Map(", "HashMap", "<String>{", "<int>{", "mutable.Set", "mutable.Map"]
            .iter()
            .any(|p| text.starts_with(p))
    {
        Some(Container::Set)
    } else {
        None
    }
}

struct Walker<'a> {
    src: &'a str,
    language: Language,
    symbols: Vec<Symbol>,
    spans: Vec<FnSpan>,
}

impl Walker<'_> {
    fn walk(&mut self, node: Node<'_>, scope: &[String]) {
        for child in children(node) {
            if let Some((name, body)) = function(child, self.src, self.language) {
                self.add(child, body, name, scope);
            } else if let Some(name) = container(child, self.src) {
                let mut path = scope.to_vec();
                path.push(name.to_string());
                self.walk(child, &path);
            } else {
                self.walk(child, scope);
            }
        }
    }

    fn add(&mut self, outer: Node<'_>, body: Node<'_>, name: String, scope: &[String]) {
        let mut path = scope.to_vec();
        path.push(name.clone());
        let qualified = path.join(".");
        let mut scan = Scan::default();
        let mut written = Vec::new();
        self.scan(body, &mut scan, &mut Vec::new(), &mut written, &path);
        scan.has_return_value = true;
        let none = HashMap::new();
        let simple = name.rsplit('.').next().unwrap_or(&name).to_string();
        let ctx = SymCtx {
            js: false,
            simple_name: &simple,
            decorators: &[],
            params: &[],
            self_name: None,
            line: line_of(outer),
            module_containers: &none,
            stateless: false,
        };
        let sym = Symbol {
            name: qualified.clone(),
            kind: if scope.is_empty() { SymbolKind::Function } else { SymbolKind::Method },
            line: line_of(outer),
            end_line: end_line_of(outer),
            exported: !simple.starts_with('_'),
            body_hash: body_hash(txt(outer, self.src)),
            calls: scan
                .calls
                .iter()
                .zip(&written)
                .map(|(c, callee): (&CallFact, &String)| CallSite {
                    callee: callee.clone(),
                    line: c.line,
                    loop_depth: u8::try_from(c.loops.len()).unwrap_or(u8::MAX),
                    awaited: false,
                    resolved: None,
                })
                .collect(),
            loops: scan
                .loops
                .iter()
                .map(|l| LoopInfo { line: l.line, end_line: l.end_line, depth: l.depth, over: l.over.clone() })
                .collect(),
            smells: evaluate(&scan, &ctx),
            // Unjudged: an unknown effect keeps the function from counting as pure.
            effects: Effects { io: vec!["not analysed".to_string()], ..Effects::default() },
            ..Symbol::default()
        };
        self.spans.push(FnSpan { name: qualified, line: sym.line, node: outer.byte_range(), outer: outer.byte_range() });
        self.symbols.push(sym);
    }

    fn scan(&mut self, n: Node<'_>, scan: &mut Scan, stack: &mut Vec<usize>, written: &mut Vec<String>, path: &[String]) {
        let (src, language) = (self.src, self.language);
        // A named function inside is its own symbol.
        if let Some((name, body)) = function(n, src, language) {
            self.add(n, body, name, path);
            return;
        }
        let looped = is_loop(n.kind());
        if looped {
            let written = header(n, src);
            let counted = n.kind().contains("for").then(|| measured(written, language)).flatten();
            let is_range = counted.is_some();
            let over = counted.or_else(|| iterated(n, src, language));
            scan.loops.push(LoopFact {
                // A `while read` over a text walks it as a `for` would.
                kind: if n.kind().starts_with("for") || over.is_some() { LoopKind::For } else { LoopKind::While },
                line: line_of(n),
                end_line: end_line_of(n),
                depth: u8::try_from(stack.len() + 1).unwrap_or(u8::MAX),
                parent: stack.last().copied(),
                over_roots: over.iter().map(|o| o.split('.').next().unwrap_or(o).to_string()).collect(),
                over,
                small_range: false,
                is_range,
                bound: bound(written),
                exits_early: false,
                header: one_line(txt(n, src).lines().next().unwrap_or_default(), 120),
            });
            stack.push(scan.loops.len() - 1);
        }
        if let Some((name, value)) = declared(n, src, language) {
            // What a loop body makes is new on each pass, like the item itself.
            if let Some(&inner) = stack.last() {
                scan.loops[inner].bound.insert(name.clone());
            }
            let kind = held(value, src);
            if kind == Some(Container::Str) {
                scan.string_vars.entry(name.clone()).or_insert(line_of(n));
            }
            if stack.is_empty() {
                scan.note_container(&name, kind);
            }
        }
        if !stack.is_empty()
            && let Some(name) = grown(n, src, language, &scan.string_vars)
        {
            scan.concats.push(ConcatFact {
                line: line_of(n),
                loops: stack.clone(),
                name,
                source: one_line(txt(n, src), 120),
            });
        }
        if let Some(callee) = callee(n, src, language) {
            let (target, method) = callee.rsplit_once(['.', ':']).unwrap_or(("", callee));
            if !stack.is_empty() && !target.is_empty() && matches!(method, "contains" | "indexOf" | "lastIndexOf" | "indexWhere" | "find" | "firstWhere") {
                // Lua's `string.find` searches one piece of text, not a collection.
                if !(language == Language::Lua && target == "string") {
                    scan.searches.push(SearchFact {
                        line: line_of(n),
                        loops: stack.clone(),
                        collection: target.to_string(),
                        collection_root: target.split('.').next().unwrap_or(target).to_string(),
                        needle_is_str: false,
                        source: one_line(txt(n, src), 120),
                    });
                }
            }
            // The shared rules know sorting by these names.
            let canon = match callee {
                "table.sort" => "sorted".to_string(),
                _ => callee.to_string(),
            };
            scan.calls.push(CallFact {
                callee: canon.clone(),
                canon,
                line: line_of(n),
                loops: stack.clone(),
                source: one_line(txt(n, src), 120),
                ..CallFact::default()
            });
            written.push(callee.to_string());
        }
        for child in children(n) {
            self.scan(child, scan, stack, written, path);
        }
        if looped {
            stack.pop();
        }
    }
}

fn imports(root: Node<'_>, src: &str) -> Vec<Import> {
    children(root)
        .into_iter()
        .filter_map(|n| {
            let module = match n.kind() {
                "import_or_export" | "import_declaration" => txt(n, src)
                    .trim_start_matches("import")
                    .trim()
                    .trim_end_matches(';')
                    .trim_matches(['\'', '"'])
                    .to_string(),
                _ => return None,
            };
            Some(Import { module, line: line_of(n), top_level: true, ..Import::default() })
        })
        .collect()
}

pub(crate) fn extract(root: Node<'_>, src: &str, language: Language) -> (Vec<Symbol>, Vec<Import>, Vec<FnSpan>) {
    let mut walker = Walker { src, language, symbols: Vec::new(), spans: Vec::new() };
    walker.walk(root, &[]);
    let mut list = imports(root, src);
    list.push(Facts::default().into_import());
    (walker.symbols, list, walker.spans)
}

#[cfg(test)]
mod tests {
    use super::*;
    use fa_core::graph::SmellKind;

    #[test]
    fn a_nested_loop_is_named_in_each_language() {
        let cases = [
            (Language::Dart, "a.dart", "class A {\n int f(List<int> a, List<int> b) {\n  var n = 0;\n  for (final x in a) {\n   for (final y in b) { if (x == y) n++; }\n  }\n  return n;\n }\n}\n", "A.f"),
            (Language::Scala, "a.scala", "object A {\n  def f(a: List[Int], b: List[Int]): Int = {\n    var n = 0\n    for (x <- a) {\n      for (y <- b) { if (x == y) n += 1 }\n    }\n    n\n  }\n}\n", "A.f"),
            (Language::Lua, "a.lua", "local function f(a, b)\n  for _, x in ipairs(a) do\n    for _, y in ipairs(b) do end\n  end\nend\n", "f"),
            (Language::Shell, "b.sh", "f() {\n  while read -r x; do\n    while read -r y; do :; done <<< \"$b\"\n  done <<< \"$a\"\n}\n", "f"),
            (Language::Shell, "a.sh", "f() {\n  for x in $a; do\n    for y in $b; do :; done\n  done\n}\n", "f"),
        ];
        for (language, path, source, name) in cases {
            let index = crate::index_file(path, source, language);
            let symbol = index.symbols.iter().find(|s| s.name == name).unwrap_or_else(|| panic!("{path}: {name}"));
            assert!(symbol.smells.iter().any(|s| s.kind == SmellKind::NestedLoop), "{path}: {:?} {:?}", symbol.smells, symbol.loops);
        }
    }

    #[test]
    fn loops_that_count_up_to_a_length_are_named_too() {
        let cases = [
            (Language::Dart, "a.dart", "void f(List<int> a) {\n  for (var i = 0; i < a.length; i++) {\n    for (var j = 0; j < a.length - 1; j++) {}\n  }\n}\n"),
            (Language::Scala, "a.scala", "object A {\n  def f(a: Array[Int]): Unit = {\n    for (_ <- a.indices) {\n      for (j <- 0 to a.length - 2) {}\n    }\n  }\n}\n"),
            (Language::Lua, "a.lua", "local function f(a)\n  for i = 1, #a do\n    for j = 1, #a do end\n  end\nend\n"),
            (Language::Shell, "a.sh", "f() {\n  for ((i=0; i<${#a[@]}; i++)); do\n    for ((j=0; j<${#a[@]}; j++)); do :; done\n  done\n}\n"),
        ];
        for (language, path, source) in cases {
            let index = crate::index_file(path, source, language);
            let nested = index.symbols[0].smells.iter().any(|s| s.kind == SmellKind::NestedLoop);
            assert!(nested, "{path}: {:?}", index.symbols[0].loops);
        }
    }

    #[test]
    fn walking_what_the_outer_item_holds_is_not_a_nested_loop() {
        let cases = [
            (Language::Dart, "a.dart", "void f(List<List<int>> rows) {\n  for (final row in rows) {\n    for (final cell in row) {}\n    final odd = row.toList();\n    for (final cell in odd) {}\n  }\n}\n"),
            (Language::Scala, "a.scala", "object A {\n  def f(rows: List[List[Int]]): Unit = {\n    for (row <- rows) {\n      for (cell <- row) {}\n    }\n  }\n}\n"),
            (Language::Lua, "a.lua", "local function f(rows)\n  for _, row in ipairs(rows) do\n    for i = 1, #row do end\n    local cells = row.cells\n    for _, c in ipairs(cells) do end\n  end\nend\n"),
            (Language::Shell, "a.sh", "f() {\n  for file in $files; do\n    lines=$(cat \"$file\")\n    for line in $lines; do :; done\n  done\n}\n"),
        ];
        for (language, path, source) in cases {
            let index = crate::index_file(path, source, language);
            let nested = index.symbols[0].smells.iter().any(|s| s.kind == SmellKind::NestedLoop);
            assert!(!nested, "{path}: {:?}", index.symbols[0].loops);
        }
    }
}
