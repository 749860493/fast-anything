//! Broken source, odd encodings and odd names must never panic and must still give a map.

use super::*;
use crate::{Grammar, extract, grammar_for, parse};

/// Runs the extraction without the safety net, so a panic fails the test instead of being hidden.
fn raw(path: &str, text: &str, language: Language) -> usize {
    let tree = parse(text, grammar_for(path, language)).expect("a tree");
    let (symbols, imports, _) = extract(tree.root_node(), text, language);
    symbols.len() + imports.len()
}

fn cut_points(text: &str) -> Vec<usize> {
    let mut cuts: Vec<usize> = text.char_indices().map(|(i, _)| i).step_by(7).collect();
    cuts.push(text.len());
    cuts
}

#[test]
fn every_truncated_prefix_of_every_fixture_indexes_without_panicking() {
    let cases: [(&str, &str, Language); 8] = [
        ("shop/orders.py", PY_ORDERS, Language::Python),
        ("shop/pricing.py", PY_PRICING, Language::Python),
        ("src/models/product.ts", TS_PRODUCT, Language::TypeScript),
        ("src/models/base.ts", TS_BASE, Language::TypeScript),
        ("src/lib/math.ts", TS_MATH, Language::TypeScript),
        ("src/lib/legacy.js", JS_LEGACY, Language::JavaScript),
        ("src/main.ts", TS_MAIN, Language::TypeScript),
        ("src/view.tsx", TSX_VIEW, Language::TypeScript),
    ];
    for (path, text, lang) in cases {
        for cut in cut_points(text) {
            raw(path, &text[..cut], lang);
            let f = index_file(path, &text[..cut], lang);
            assert_eq!(f.path, path);
        }
    }
}

#[test]
fn garbage_input_indexes_without_panicking_and_reports_errors() {
    let garbage = [
        "",
        "\0\0\0",
        "}}}}{{{{",
        "def (:\n  )(",
        "class\n",
        "export default",
        "@@@ ### $$$",
        "((((((((",
        "'unterminated",
        "`${",
    ];
    for g in garbage {
        for (path, lang) in [
            ("g.py", Language::Python),
            ("g.js", Language::JavaScript),
            ("g.ts", Language::TypeScript),
            ("g.tsx", Language::TypeScript),
        ] {
            raw(path, g, lang);
            let f = index_file(path, g, lang);
            if !g.is_empty() && g != "\0\0\0" {
                assert!(f.parse_errors > 0 || f.symbols.is_empty(), "{g:?} in {path}");
            }
        }
    }
}

#[test]
fn a_syntax_error_counts_error_nodes_and_keeps_the_good_parts() {
    let f = py("def good():\n    return 1\n\ndef broken(:\n    pass\n\ndef also_good():\n    return 2\n");
    assert!(f.parse_errors >= 1);
    let names = names(&f);
    assert!(names.contains(&"good") && names.contains(&"also_good"), "{names:?}");
    let clean = py("def good():\n    return 1\n");
    assert_eq!(clean.parse_errors, 0);
}

#[test]
fn crlf_line_ends_give_the_same_symbols_lines_and_hashes_as_lf() {
    for (path, text, lang) in
        [("shop/orders.py", PY_ORDERS, Language::Python), ("src/lib/math.ts", TS_MATH, Language::TypeScript)]
    {
        let lf = index_file(path, &text.replace("\r\n", "\n"), lang);
        let crlf = index_file(path, &text.replace("\r\n", "\n").replace('\n', "\r\n"), lang);
        assert_eq!(crlf.parse_errors, 0);
        assert_eq!(crlf.lines, lf.lines);
        let a: Vec<_> = lf
            .symbols
            .iter()
            .map(|s| (&s.name, s.line, s.end_line, &s.body_hash, s.params.len(), s.calls.len()))
            .collect();
        let b: Vec<_> = crlf
            .symbols
            .iter()
            .map(|s| (&s.name, s.line, s.end_line, &s.body_hash, s.params.len(), s.calls.len()))
            .collect();
        assert_eq!(a, b, "{path}");
        assert_ne!(lf.hash, crlf.hash, "the file hash is of the bytes");
    }
}

#[test]
fn a_byte_order_mark_is_ignored_for_parsing_but_not_for_the_hash() {
    let plain = "import os\n\ndef f(x):\n    return x\n";
    let with_bom = format!("\u{feff}{plain}");
    let a = py(plain);
    let b = py(&with_bom);
    assert_eq!(b.parse_errors, 0);
    assert_eq!(names(&b), vec!["f"]);
    assert_eq!(imports(&b).len(), 1);
    assert_eq!((b.symbols[0].line, imports(&b)[0].line), (3, 1));
    assert_eq!(a.lines, b.lines);
    assert_ne!(a.hash, b.hash);
    let t = ts("\u{feff}export function g(): number { return 1; }\n");
    assert_eq!(t.parse_errors, 0);
    assert_eq!(names(&t), vec!["g"]);
}

#[test]
fn non_ascii_identifiers_strings_and_comments() {
    let f = py(
        "# commento in italiano: così\ndef città(à, ñ='señor'):\n    \"\"\"Docstring ünïcödé\"\"\"\n    return à + ñ\n\nclass Überklasse:\n    def größe(self):\n        return 1\n",
    );
    assert_eq!(f.parse_errors, 0);
    assert_eq!(names(&f), vec!["città", "Überklasse", "Überklasse.größe"]);
    assert_eq!(sym(&f, "città").params[0].name, "à");
    assert_eq!(sym(&f, "città").params[1].default.as_deref(), Some("'señor'"));
    let t = ts(
        "export function 日本語(名前: string): string { return `こんにちは ${名前}`; }\nexport class Café { crème() { return 1; } }\n",
    );
    assert_eq!(t.parse_errors, 0);
    assert_eq!(names(&t), vec!["日本語", "Café", "Café.crème"]);
    assert_eq!(sym(&t, "日本語").params[0].name, "名前");
}

#[test]
fn non_ascii_text_before_a_definition_does_not_shift_its_line() {
    let f = py("x = '日本語日本語日本語'\n\ndef after():\n    return '😀😀'\n");
    assert_eq!((sym(&f, "after").line, sym(&f, "after").end_line), (3, 4));
}

#[test]
fn a_file_with_invalid_utf8_bytes_is_still_indexed_by_a_build() {
    let p = Project::new();
    p.write_bytes("latin.py", b"# caf\xe9\ndef f():\n    return 1\n");
    let b = p.build();
    assert_eq!(b.report.files_total, 1);
    assert_eq!(names(&b.graph.files[0]), vec!["f"]);
}

#[test]
fn very_deep_nesting_does_not_overflow_the_stack() {
    let depth = 2_000;
    let expr = format!("{}1{}", "(".repeat(depth), ")".repeat(depth));
    let f = index_file("deep.py", &format!("def f():\n    return {expr}\n"), Language::Python);
    assert_eq!(names(&f), vec!["f"]);
    let nested_ts = format!("export function g() {{ return {}0{}; }}\n", "[".repeat(depth), "]".repeat(depth));
    let g = index_file("deep.ts", &nested_ts, Language::TypeScript);
    assert_eq!(names(&g), vec!["g"]);
}

#[test]
fn absurdly_deep_trees_are_given_up_on_with_a_parse_error_not_a_crash() {
    let depth = 20_000;
    let src = format!("x = {}1{}\n", "(".repeat(depth), ")".repeat(depth));
    let f = index_file("deeper.py", &src, Language::Python);
    assert!(f.parse_errors >= 1);
}

#[test]
fn an_empty_file_and_a_comment_only_file_have_no_symbols() {
    for text in ["", "\n\n", "# only a comment\n"] {
        let f = py(text);
        assert!(f.symbols.is_empty() && imports(&f).is_empty() && f.parse_errors == 0, "{text:?}");
    }
    assert!(js("// nothing\n").symbols.is_empty());
}

#[test]
fn backslashes_in_the_path_are_turned_into_slashes() {
    let f = index_file("src\\pkg\\mod.py", "x = 1\n", Language::Python);
    assert_eq!(f.path, "src/pkg/mod.py");
}

#[test]
fn the_tsx_grammar_is_chosen_by_the_path_not_by_the_language() {
    assert!(matches!(grammar_for("a.tsx", Language::TypeScript), Grammar::Tsx));
    assert!(matches!(grammar_for("a.ts", Language::TypeScript), Grammar::TypeScript));
    assert!(matches!(grammar_for("A.TSX", Language::TypeScript), Grammar::Tsx));
}

#[test]
fn indexing_from_many_threads_at_once_gives_the_same_answers() {
    let want = index_file("shop/orders.py", PY_ORDERS, Language::Python);
    std::thread::scope(|s| {
        let handles: Vec<_> =
            (0..8).map(|_| s.spawn(|| index_file("shop/orders.py", PY_ORDERS, Language::Python))).collect();
        for h in handles {
            assert_eq!(h.join().expect("thread"), want);
        }
    });
}
