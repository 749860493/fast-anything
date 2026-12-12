//! Planted bugs: each family of change gives the exact expected text, nothing outside the body is
//! touched, every version parses, and the choice is deterministic and varied.

use crate::{Mutant, plant_bugs};
use fa_core::lang::Language;

/// A realistic Python method: a decorator, a default value, a docstring, comments and strings that
/// all contain things that look like bugs to plant.
const PY: &str = r#"import math

DEFAULT_LIMIT = 10


class Ledger:
    """Keeps entries: 1 < 2."""

    def __init__(self, entries=None):
        self.entries = entries or []

    @staticmethod
    def pick(rows, limit=DEFAULT_LIMIT, newest: bool = True) -> "list[Row]":
        """Choose rows.

        Takes the first `limit` rows when 5 > 3 is true.
        """
        picked = []
        seen = set()
        total = 0
        # a comment with a < b and 7 and not x
        label = "limit: 5 > 3 and x == y"
        note = f"{label} 1 + 2"
        for index in range(len(rows)):
            row = rows[index]
            if row in seen or not row:
                continue
            seen.add(row)
            total += row.amount * 2
            if total >= limit and newest:
                break
            picked.append(row)
        ordered = sorted(picked)
        if not ordered:
            return None
        first = ordered[0]
        best = max(total, 0)
        return first if best > 1 else ordered[-1]
"#;

/// The same shape in TypeScript, with types, a default value and a decorator.
const TS: &str = r#"import { Row } from "./row";

export class Ledger {
  @memo(1)
  summarise(rows: Row[], limit = 10, newest: boolean = true): number | null {
    /** A doc comment: a < b, 5 > 3. */
    const picked: Array<1 | 2> = [];
    const seen = new Set<string>();
    let total = 0;
    // a comment with a < b and 7 and !x
    const label = "limit: 5 > 3 && x === y";
    const note = `${label} 1 + 2`;
    for (let index = 0; index < rows.length; index++) {
      const row = rows[index];
      if (seen.has(row.id) || !row.ok) {
        continue;
      }
      seen.add(row.id);
      total += row.amount * 2;
      if (total >= limit && newest) {
        break;
      }
      picked.push(row);
    }
    const first = picked[0];
    const best = Math.max(total, 0);
    const tail = picked.slice(1, limit);
    if (picked.length === 0) {
      return null;
    }
    return first.ok ? best + tail.length : -1;
  }
}
"#;

fn all(src: &str, language: Language, symbol: &str) -> Vec<Mutant> {
    plant_bugs(src, language, symbol, 1000, 7)
}

/// `src` with the one place `from` replaced by `to` (and a panic if `from` is not there once).
fn swap(src: &str, from: &str, to: &str) -> String {
    assert_eq!(src.matches(from).count(), 1, "`{from}` must occur once");
    src.replacen(from, to, 1)
}

fn find<'a>(muts: &'a [Mutant], expected: &str) -> Option<&'a Mutant> {
    muts.iter().find(|m| m.text == expected)
}

fn assert_has(muts: &[Mutant], src: &str, from: &str, to: &str, kind: &str) {
    let expected = swap(src, from, to);
    let m = find(muts, &expected).unwrap_or_else(|| {
        let lines: Vec<String> =
            muts.iter().map(|m| format!("{} {} `{}` -> `{}`", m.kind, m.line, m.before, m.after)).collect();
        panic!("no mutant makes `{from}` into `{to}`; there are:\n{}", lines.join("\n"))
    });
    assert_eq!(m.kind, kind, "{from} -> {to}");
}

fn parses(text: &str, language: Language) -> bool {
    let path = if language == Language::Python { "m.py" } else { "m.ts" };
    crate::parse_tree(path, text, language).is_some_and(|t| crate::tree_stats(t.root_node()).0 == 0)
}

#[test]
fn python_every_family_of_change_gives_the_exact_text() {
    let m = all(PY, Language::Python, "Ledger.pick");
    assert_has(&m, PY, "if total >= limit and newest:", "if total > limit and newest:", "moved boundary");
    assert_has(&m, PY, "total = 0\n", "total = 1\n", "changed constant");
    assert_has(&m, PY, "first = ordered[0]", "first = ordered[-1]", "off by one");
    assert_has(&m, PY, "if row in seen or not row:", "if row not in seen or not row:", "flipped comparison");
    assert_has(&m, PY, "total += row.amount * 2", "total -= row.amount * 2", "changed arithmetic");
    assert_has(&m, PY, "row.amount * 2", "row.amount / 2", "changed arithmetic");
    assert_has(&m, PY, "total >= limit and newest", "total >= limit or newest", "changed logic");
    assert_has(&m, PY, "if row in seen or not row:", "if row in seen or row:", "changed logic");
    assert_has(&m, PY, "            seen.add(row)\n", "", "dropped statement");
    assert_has(&m, PY, "            total += row.amount * 2\n", "", "dropped statement");
    assert_has(&m, PY, "                continue\n", "                pass\n", "dropped statement");
    assert_has(&m, PY, "                break\n", "                pass\n", "dropped statement");
    assert_has(&m, PY, "max(total, 0)", "min(total, 0)", "changed order");
    assert_has(&m, PY, "sorted(picked)", "list(picked)", "changed order");
}

#[test]
fn python_the_rest_of_the_catalogue() {
    let m = all(PY, Language::Python, "Ledger.pick");
    let ret = "return first if best > 1 else ordered[-1]";
    assert_has(&m, PY, ret, "return None", "changed return");
    assert_has(&m, PY, ret, "return ordered[-1] if best > 1 else first", "changed return");
    assert_has(&m, PY, ret, "return first if best >= 1 else ordered[-1]", "moved boundary");
    assert_has(&m, PY, ret, "return first if best > 0 else ordered[-1]", "changed constant");
    assert_has(&m, PY, ret, "return first if not (best > 1) else ordered[-1]", "changed logic");
    assert_has(&m, PY, "ordered[-1]", "ordered[0]", "off by one");
    assert_has(&m, PY, "range(len(rows))", "range(len(rows) + 1)", "off by one");
    assert_has(&m, PY, "range(len(rows))", "range(len(rows) - 1)", "off by one");
    assert_has(&m, PY, "rows[index]", "rows[index + 1]", "off by one");
    assert_has(&m, PY, "rows[index]", "rows[index - 1]", "off by one");
    assert_has(&m, PY, "if not ordered:", "if ordered:", "changed logic");
    assert_has(&m, PY, "if total >= limit and newest:", "if not (total >= limit and newest):", "changed logic");
    assert_has(&m, PY, "ordered[0]", "ordered[1]", "changed constant");
    assert_has(&m, PY, "row.amount * 2", "row.amount * 3", "changed constant");
    assert_has(&m, PY, "            picked.append(row)\n", "", "dropped statement");
}

#[test]
fn python_a_removed_flag_a_float_and_a_comprehension_condition() {
    let src = "def rank(xs, flag=False):\n    ys = sorted(xs, reverse=True)\n    scale = 0.5\n    keep = [y for y in ys if y > 2.5]\n    return ys[0] if flag else keep\n";
    let m = all(src, Language::Python, "rank");
    assert_has(&m, src, "reverse=True", "reverse=False", "changed order");
    assert_has(&m, src, "scale = 0.5", "scale = 1.5", "changed constant");
    assert_has(&m, src, "y > 2.5", "y > 3.5", "changed constant");
    assert_has(&m, src, "if y > 2.5]", "if not (y > 2.5)]", "changed logic");
    assert_has(&m, src, "y > 2.5", "y >= 2.5", "moved boundary");
    assert!(m.iter().all(|x| !x.text.contains("flag=True")), "default values stay");
}

#[test]
fn python_nothing_outside_the_body_is_ever_touched() {
    let m = all(PY, Language::Python, "Ledger.pick");
    assert!(m.len() > 30, "{} mutants", m.len());
    let untouched = [
        "class Ledger:",
        "    \"\"\"Keeps entries: 1 < 2.\"\"\"",
        "    @staticmethod",
        "    def pick(rows, limit=DEFAULT_LIMIT, newest: bool = True) -> \"list[Row]\":",
        "        \"\"\"Choose rows.",
        "        Takes the first `limit` rows when 5 > 3 is true.",
        "        # a comment with a < b and 7 and not x",
        "        label = \"limit: 5 > 3 and x == y\"",
        "        note = f\"{label} 1 + 2\"",
        "    def __init__(self, entries=None):",
        "        self.entries = entries or []",
        "DEFAULT_LIMIT = 10",
    ];
    for x in &m {
        for line in untouched {
            assert!(x.text.lines().any(|l| l == line), "{} changed `{line}`: {} -> {}", x.kind, x.before, x.after);
        }
    }
}

#[test]
fn typescript_every_family_of_change_gives_the_exact_text() {
    let m = all(TS, Language::TypeScript, "Ledger.summarise");
    assert_has(&m, TS, "index < rows.length", "index <= rows.length", "moved boundary");
    assert_has(&m, TS, "total >= limit &&", "total > limit &&", "moved boundary");
    assert_has(&m, TS, "let total = 0;", "let total = 1;", "changed constant");
    assert_has(&m, TS, "const first = picked[0];", "const first = picked[-1];", "off by one");
    assert_has(&m, TS, "picked.slice(1, limit)", "picked.slice(0, limit)", "off by one");
    assert_has(&m, TS, "picked.slice(1, limit)", "picked.slice(1, limit + 1)", "off by one");
    assert_has(&m, TS, "rows[index]", "rows[index - 1]", "off by one");
    assert_has(&m, TS, "picked.length === 0", "picked.length !== 0", "flipped comparison");
    assert_has(&m, TS, "total += row.amount * 2;", "total -= row.amount * 2;", "changed arithmetic");
    assert_has(&m, TS, "best + tail.length", "best - tail.length", "changed arithmetic");
    assert_has(&m, TS, "total >= limit && newest", "total >= limit || newest", "changed logic");
    assert_has(&m, TS, "|| !row.ok", "|| row.ok", "changed logic");
    assert_has(&m, TS, "if (picked.length === 0)", "if (!(picked.length === 0))", "changed logic");
    assert_has(&m, TS, "      seen.add(row.id);\n", "", "dropped statement");
    assert_has(&m, TS, "        continue;\n", "", "dropped statement");
    assert_has(&m, TS, "        break;\n", "", "dropped statement");
    assert_has(&m, TS, "return first.ok ? best + tail.length : -1;", "return;", "changed return");
    assert_has(
        &m,
        TS,
        "return first.ok ? best + tail.length : -1;",
        "return first.ok ? -1 : best + tail.length;",
        "changed return",
    );
    assert_has(&m, TS, "return null;", "return;", "changed return");
    assert_has(&m, TS, "Math.max(total, 0)", "Math.min(total, 0)", "changed order");
}

#[test]
fn typescript_nothing_outside_the_body_is_ever_touched() {
    let m = all(TS, Language::TypeScript, "Ledger.summarise");
    assert!(m.len() > 30, "{} mutants", m.len());
    let untouched = [
        "import { Row } from \"./row\";",
        "  @memo(1)",
        "  summarise(rows: Row[], limit = 10, newest: boolean = true): number | null {",
        "    /** A doc comment: a < b, 5 > 3. */",
        "    const picked: Array<1 | 2> = [];",
        "    // a comment with a < b and 7 and !x",
        "    const label = \"limit: 5 > 3 && x === y\";",
        "    const note = `${label} 1 + 2`;",
    ];
    for x in &m {
        for line in untouched {
            assert!(x.text.lines().any(|l| l == line), "{} changed `{line}`: {} -> {}", x.kind, x.before, x.after);
        }
    }
}

#[test]
fn every_mutant_parses_and_differs_from_the_original() {
    let squeeze = |s: &str| -> String { s.chars().filter(|c| !c.is_whitespace()).collect() };
    for (src, lang, sym) in [(PY, Language::Python, "Ledger.pick"), (TS, Language::TypeScript, "Ledger.summarise")] {
        let m = all(src, lang, sym);
        assert!(!m.is_empty());
        for x in &m {
            assert!(parses(&x.text, lang), "{} at line {} does not parse:\n{}", x.kind, x.line, x.text);
            assert_ne!(squeeze(&x.text), squeeze(src), "{} at line {}", x.kind, x.line);
        }
    }
}

#[test]
fn ids_lines_and_the_changed_line_are_reported() {
    let m = all(PY, Language::Python, "Ledger.pick");
    for (i, x) in m.iter().enumerate() {
        assert_eq!(x.id, format!("m{}", i + 1));
    }
    assert!(m.windows(2).all(|w| w[0].line <= w[1].line), "source order");
    let original: Vec<&str> = PY.lines().collect();
    for x in &m {
        let want = original[x.line as usize - 1].trim();
        assert_eq!(x.before, want, "{}", x.kind);
        let mutated: Vec<&str> = x.text.lines().collect();
        if x.kind == "dropped statement" && x.after.is_empty() {
            assert_eq!(mutated.len(), original.len() - 1);
        } else {
            assert_eq!(x.after, mutated[x.line as usize - 1].trim(), "{}", x.kind);
            assert_ne!(x.before, x.after);
        }
    }
    let dropped = m.iter().find(|x| x.before == "seen.add(row)").expect("the add is dropped");
    assert_eq!(dropped.after, "");
}

#[test]
fn a_very_long_line_is_cut_to_160_characters() {
    let src = format!("def f(a):\n    total = 0  # {}\n    return total + a\n", "é".repeat(300));
    let m = all(&src, Language::Python, "f");
    assert!(!m.is_empty());
    for x in &m {
        assert!(x.before.chars().count() <= 160 && x.after.chars().count() <= 160);
    }
    assert!(m.iter().any(|x| x.before.ends_with('…')));
}

#[test]
fn the_same_inputs_give_the_same_list() {
    for max in [1, 3, 7, 1000] {
        let a = plant_bugs(PY, Language::Python, "Ledger.pick", max, 42);
        let b = plant_bugs(PY, Language::Python, "Ledger.pick", max, 42);
        assert_eq!(a, b, "max {max}");
        let c = plant_bugs(TS, Language::TypeScript, "Ledger.summarise", max, 42);
        assert_eq!(c, plant_bugs(TS, Language::TypeScript, "Ledger.summarise", max, 42));
    }
}

#[test]
fn the_seed_decides_between_equal_choices() {
    let lists: Vec<Vec<String>> = (0..16u64)
        .map(|seed| plant_bugs(PY, Language::Python, "Ledger.pick", 3, seed).into_iter().map(|m| m.text).collect())
        .collect();
    let distinct: std::collections::HashSet<&Vec<String>> = lists.iter().collect();
    assert!(distinct.len() >= 3, "only {} different lists over 16 seeds", distinct.len());
    assert!(lists.iter().all(|l| l.len() == 3));
}

#[test]
fn max_is_respected_and_the_kinds_are_varied() {
    for (src, lang, sym) in [(PY, Language::Python, "Ledger.pick"), (TS, Language::TypeScript, "Ledger.summarise")] {
        assert!(plant_bugs(src, lang, sym, 0, 1).is_empty());
        for max in 1..=9u32 {
            let m = plant_bugs(src, lang, sym, max, 5);
            assert_eq!(m.len(), max as usize, "max {max}");
            let kinds: std::collections::HashSet<&str> = m.iter().map(|x| x.kind.as_str()).collect();
            assert_eq!(kinds.len(), max as usize, "max {max}: {kinds:?}");
        }
        let three = plant_bugs(src, lang, sym, 3, 5);
        let kinds: std::collections::HashSet<&str> = three.iter().map(|x| x.kind.as_str()).collect();
        assert_eq!(kinds, ["moved boundary", "changed constant", "off by one"].into_iter().collect());
        let lines: std::collections::HashSet<u32> = three.iter().map(|x| x.line).collect();
        assert_eq!(lines.len(), 3, "spread over the body");
    }
}

#[test]
fn the_bugs_are_spread_over_the_body() {
    let m = plant_bugs(PY, Language::Python, "Ledger.pick", 6, 3);
    let (lo, hi) = (m.iter().map(|x| x.line).min().unwrap_or(0), m.iter().map(|x| x.line).max().unwrap_or(0));
    assert!(hi - lo >= 8, "lines {lo}..{hi}");
}

#[test]
fn nothing_to_mutate_gives_an_empty_list() {
    assert!(plant_bugs("def f(x):\n    return x\n", Language::Python, "f", 10, 1).is_empty());
    assert!(
        plant_bugs("def f(x):\n    \"\"\"Only a doc: 1 < 2.\"\"\"\n    pass\n", Language::Python, "f", 10, 1)
            .is_empty()
    );
    assert!(
        plant_bugs("def f(x):\n    print(x)\n    logger.info('a')\n    return x\n", Language::Python, "f", 10, 1)
            .is_empty()
    );
    assert!(
        plant_bugs("def f(b):\n    return 'a' + b\n", Language::Python, "f", 10, 1).is_empty(),
        "a string is not subtracted"
    );
    assert!(plant_bugs("function f(x) { return x; }\n", Language::JavaScript, "f", 10, 1).is_empty());
    assert!(plant_bugs("function f(x) { console.log(x); return x; }\n", Language::JavaScript, "f", 10, 1).is_empty());
    assert!(plant_bugs("", Language::Python, "f", 10, 1).is_empty());
}

#[test]
fn an_unknown_symbol_gives_an_empty_list() {
    assert!(plant_bugs(PY, Language::Python, "Ledger.nope", 10, 1).is_empty());
    assert!(plant_bugs(PY, Language::Python, "pick", 10, 1).is_empty(), "the dotted name is needed");
    assert!(plant_bugs(PY, Language::Python, "Ledger", 10, 1).is_empty(), "a class is not a function");
    assert!(plant_bugs(TS, Language::TypeScript, "summarise", 10, 1).is_empty());
}

#[test]
fn python_nested_closures_and_lambdas_belong_to_their_function() {
    let src = "def outer(items, scale=2):\n    \"\"\"Outer doc.\"\"\"\n    total = 0\n\n    def inner(x, bias=1):\n        return x * scale + bias\n\n    key = lambda v, d=1: v + d\n    for item in items:\n        total += inner(item) - 1\n    return total\n";
    let m = all(src, Language::Python, "outer");
    assert_has(&m, src, "return x * scale + bias", "return x / scale + bias", "changed arithmetic");
    assert_has(&m, src, "lambda v, d=1: v + d", "lambda v, d=1: v - d", "changed arithmetic");
    assert_has(&m, src, "inner(item) - 1", "inner(item) + 1", "changed arithmetic");
    assert!(m.iter().all(|x| x.text.contains("def inner(x, bias=1):") && x.text.contains("d=1:")));
    assert!(m.iter().all(|x| x.text.contains("def outer(items, scale=2):")));

    let only_inner = all(src, Language::Python, "outer.<locals>.inner");
    assert!(!only_inner.is_empty());
    assert!(only_inner.iter().all(|x| x.line == 6), "{:?}", only_inner.iter().map(|x| x.line).collect::<Vec<_>>());
}

#[test]
fn python_async_functions_and_methods_work() {
    let src = "class Loader:\n    async def fetch(self, ids, retries=3):\n        out = []\n        for i in range(retries):\n            data = await self.load(ids[i])\n            if data is None:\n                continue\n            out.append(data)\n        return out\n";
    let m = all(src, Language::Python, "Loader.fetch");
    assert_has(&m, src, "data is None", "data is not None", "flipped comparison");
    assert_has(&m, src, "ids[i]", "ids[i + 1]", "off by one");
    assert_has(&m, src, "range(retries)", "range(retries - 1)", "off by one");
    assert_has(&m, src, "            out.append(data)\n", "", "dropped statement");
    assert!(m.iter().all(|x| x.text.contains("async def fetch(self, ids, retries=3):")));
}

#[test]
fn python_a_changed_step_that_could_loop_forever_is_never_offered() {
    let src = "def drain(queue):\n    count = 0\n    while count < len(queue):\n        queue.pop()\n        count += 1\n    i = 0\n    while True:\n        i += 5\n        if i > 9:\n            break\n    return i\n";
    let m = all(src, Language::Python, "drain");
    assert!(!m.is_empty());
    for x in &m {
        assert!(x.text.contains("        count += 1\n"), "{} {}", x.kind, x.before);
        assert!(x.text.contains("            break\n"), "{} {}", x.kind, x.before);
        // The counter an `if` tests inside `while True` is the only way out: never changed.
        assert!(x.text.contains("        i += 5\n"), "{} {}", x.kind, x.before);
    }
}

#[test]
fn a_counter_that_a_while_true_tests_to_break_is_never_changed_but_other_statements_are() {
    let src = "def f(xs):\n    total = 0\n    out = []\n    while True:\n        total += 1\n        out.append(total)\n        if total > 10:\n            break\n    return out\n";
    let m = all(src, Language::Python, "f");
    for x in &m {
        assert!(x.text.contains("        total += 1\n"), "{} {}", x.kind, x.before);
    }
    assert_has(&m, src, "        out.append(total)\n", "", "dropped statement");
    let js = "function f() {\n  let total = 0;\n  const out = [];\n  while (true) {\n    total++;\n    out.push(total);\n    if (total > 10) break;\n  }\n  return out;\n}\n";
    let m = all(js, Language::JavaScript, "f");
    for x in &m {
        assert!(x.text.contains("    total++;\n"), "{} {}", x.kind, x.before);
    }
    assert_has(&m, js, "    out.push(total);\n", "", "dropped statement");
    let q = "def g(q):\n    n = 0\n    while q:\n        q.pop()\n        n += 1\n    return n\n";
    for x in all(q, Language::Python, "g") {
        assert!(x.text.contains("        q.pop()\n"), "{} {}", x.kind, x.before);
    }
    assert_has(&all(q, Language::Python, "g"), q, "        n += 1\n", "", "dropped statement");
}

#[test]
fn typescript_arrow_functions_assigned_to_const_and_expression_bodies() {
    let src = "export const clamp = (v: number, lo = 0, hi = 10): number => v < lo ? lo : v > hi ? hi : v;\n";
    let m = all(src, Language::TypeScript, "clamp");
    assert_has(&m, src, "v < lo ?", "v <= lo ?", "moved boundary");
    assert_has(&m, src, "v > hi ?", "v >= hi ?", "moved boundary");
    assert_has(&m, src, "v < lo ? lo : v > hi ? hi : v", "v < lo ? v > hi ? hi : v : lo", "changed return");
    assert!(m.iter().all(|x| x.text.contains("lo = 0, hi = 10): number =>")), "defaults stay");

    let block = "const total = async (rows: number[]) => {\n  let sum = 0;\n  for (const r of rows) { sum += r; }\n  if (sum > 100) { return 100; }\n  return sum;\n};\n";
    let m = all(block, Language::TypeScript, "total");
    assert_has(&m, block, "let sum = 0;", "let sum = 1;", "changed constant");
    assert_has(&m, block, "sum += r;", "sum -= r;", "changed arithmetic");
    assert_has(&m, block, "return 100;", "return;", "changed return");
    assert_has(&m, block, "return sum;", "return;", "changed return");
}

#[test]
fn javascript_methods_closures_and_function_expressions() {
    let src = "class Cart {\n  total(items, tax = 0.2) {\n    const price = (i) => i.cost * (1 + tax);\n    let sum = 0;\n    items.forEach((i) => { sum += price(i); });\n    return sum;\n  }\n}\n";
    let m = all(src, Language::JavaScript, "Cart.total");
    assert_has(&m, src, "i.cost * (1 + tax)", "i.cost / (1 + tax)", "changed arithmetic");
    assert_has(&m, src, "(1 + tax)", "(1 - tax)", "changed arithmetic");
    assert_has(&m, src, "(1 + tax)", "(0 + tax)", "changed constant");
    assert_has(&m, src, "sum += price(i);", "sum -= price(i);", "changed arithmetic");
    assert!(m.iter().all(|x| x.text.contains("total(items, tax = 0.2) {")), "defaults stay");
    assert!(plant_bugs(src, Language::JavaScript, "Cart", 5, 1).is_empty());
}

#[test]
fn a_tsx_file_with_jsx_is_understood() {
    let src = "export function Rows({ items, limit }: Props) {\n  let shown = 0;\n  return <ul>{items.map((i) => (shown < limit ? <li key={i}>{i}</li> : null))}</ul>;\n}\n";
    let m = all(src, Language::TypeScript, "Rows");
    assert_has(&m, src, "shown < limit", "shown <= limit", "moved boundary");
    for x in &m {
        assert!(x.text.contains("<ul>") && x.text.contains("key={i}"));
    }
}

#[test]
fn crlf_files_keep_their_line_endings() {
    let crlf = PY.replace('\n', "\r\n");
    let m = all(&crlf, Language::Python, "Ledger.pick");
    assert!(m.len() > 30);
    for x in &m {
        assert_eq!(x.text.matches('\n').count(), x.text.matches("\r\n").count(), "{} {}", x.kind, x.line);
        assert!(!x.before.contains('\r') && !x.after.contains('\r'));
    }
    assert_has(&m, &crlf, "            seen.add(row)\r\n", "", "dropped statement");
    assert_has(&m, &crlf, "                continue\r\n", "                pass\r\n", "dropped statement");
    assert_has(&m, &crlf, "total = 0\r\n", "total = 1\r\n", "changed constant");

    let ts = TS.replace('\n', "\r\n");
    let m = all(&ts, Language::TypeScript, "Ledger.summarise");
    assert!(m.len() > 30);
    for x in &m {
        assert_eq!(x.text.matches('\n').count(), x.text.matches("\r\n").count(), "{} {}", x.kind, x.line);
    }
    assert_has(&m, &ts, "      seen.add(row.id);\r\n", "", "dropped statement");
}

#[test]
fn non_ascii_source_keeps_the_byte_offsets_right() {
    let src = "def café(rows):\n    \"\"\"Résumé: naïve – 日本語.\"\"\"\n    names = [\"é\", \"😀\"]  # 😀 ünïcödé\n    label = \"naïve 😀\"; total = 0\n    for row in rows:\n        if row > 3:\n            total += 1\n    return total + len(names) + len(label)\n";
    let m = all(src, Language::Python, "café");
    assert_has(&m, src, "if row > 3:", "if row >= 3:", "moved boundary");
    assert_has(&m, src, "if row > 3:", "if row > 4:", "changed constant");
    assert_has(&m, src, "total += 1", "total -= 1", "changed arithmetic");
    assert_has(&m, src, "total = 0\n", "total = 1\n", "changed constant");
    assert_has(&m, src, "total + len(names)", "total - len(names)", "changed arithmetic");
    for x in &m {
        assert!(x.text.starts_with(
            "def café(rows):\n    \"\"\"Résumé: naïve – 日本語.\"\"\"\n    names = [\"é\", \"😀\"]  # 😀 ünïcödé\n"
        ));
    }
    let ts = "export function größe(rows: string[]): number {\n  const tag = \"😀 ünï\";\n  let n = 0;\n  for (const r of rows) { if (r.length > 3) { n++; } }\n  return n + tag.length;\n}\n";
    let m = all(ts, Language::TypeScript, "größe");
    assert_has(&m, ts, "r.length > 3", "r.length >= 3", "moved boundary");
    assert_has(&m, ts, "n + tag.length", "n - tag.length", "changed arithmetic");
    assert_has(&m, ts, "let n = 0;", "let n = 1;", "changed constant");
}

#[test]
fn a_byte_order_mark_is_kept() {
    let with_bom = format!("\u{feff}{PY}");
    let m = all(&with_bom, Language::Python, "Ledger.pick");
    assert!(m.len() > 30);
    assert!(m.iter().all(|x| x.text.starts_with('\u{feff}')));
    assert_has(&m, &with_bom, "total = 0\n", "total = 1\n", "changed constant");
    assert_eq!(m.iter().find(|x| x.before == "total = 0").map(|x| x.line), Some(20));
}

#[test]
fn a_name_defined_twice_is_planted_in_both_definitions() {
    let src = "class A:\n    @property\n    def size(self):\n        return self._n + 1\n\n    @size.setter\n    def size(self, value):\n        self._n = value - 1\n";
    let m = all(src, Language::Python, "A.size");
    assert_has(&m, src, "self._n + 1", "self._n - 1", "changed arithmetic");
    assert_has(&m, src, "value - 1", "value + 1", "changed arithmetic");
}

#[test]
fn a_file_that_already_has_a_syntax_error_elsewhere_still_works() {
    let src = "def good(a):\n    return a > 1 and a < 9\n\ndef bad(:\n    pass\n";
    let m = all(src, Language::Python, "good");
    assert_has(&m, src, "a > 1 and", "a >= 1 and", "moved boundary");
}

#[test]
fn a_deeply_nested_function_does_not_overflow_the_stack() {
    let mut src = String::from("def deep(a):\n    x = 0\n");
    let mut indent = String::from("    ");
    for _ in 0..40 {
        src.push_str(&format!("{indent}if a > 1:\n"));
        indent.push_str("    ");
    }
    src.push_str(&format!("{indent}x = x + 1\n    return x\n"));
    let m = all(&src, Language::Python, "deep");
    assert!(!m.is_empty());
}

/// True when some mutant is this exact change of the original.
fn offers(muts: &[Mutant], src: &str, from: &str, to: &str) -> bool {
    find(muts, &swap(src, from, to)).is_some()
}

#[test]
fn only_real_output_calls_are_never_dropped() {
    let src = "def check(paths, form, logger):\n    warnings = []\n    log = []\n    for p in paths:\n        warnings.append(p)\n        log.append(len(p))\n        form.error(p)\n        logger.info(p)\n        logging.warning(p)\n        self.log.error(p)\n        print(p)\n        warnings.warn(p)\n        sys.stderr.write(p)\n    return warnings, log\n";
    let m = all(src, Language::Python, "check");
    for dropped in ["        warnings.append(p)\n", "        log.append(len(p))\n", "        form.error(p)\n"] {
        assert!(offers(&m, src, dropped, ""), "{dropped} is a call that changes the result");
    }
    for talks in [
        "        logger.info(p)\n",
        "        logging.warning(p)\n",
        "        self.log.error(p)\n",
        "        print(p)\n",
        "        warnings.warn(p)\n",
        "        sys.stderr.write(p)\n",
    ] {
        assert!(!offers(&m, src, talks, ""), "{talks} only talks");
    }
    let js = "function check(paths, form) {\n  const warnings = [];\n  for (const p of paths) {\n    warnings.push(p);\n    form.error(p);\n    console.log(p);\n    logger.warn(p);\n  }\n  return warnings;\n}\n";
    let m = all(js, Language::JavaScript, "check");
    assert!(offers(&m, js, "    warnings.push(p);\n", ""));
    assert!(offers(&m, js, "    form.error(p);\n", ""));
    assert!(!offers(&m, js, "    console.log(p);\n", ""));
    assert!(!offers(&m, js, "    logger.warn(p);\n", ""));
}

#[test]
fn arithmetic_on_strings_and_lists_is_left_alone() {
    let src = "def build(prefix, parts, name: str, extra: list[str], n):\n    msg = prefix + name\n    path = \"/\".join(parts) + \"/\" - name\n    out = []\n    out += parts\n    text = str(n)\n    text += \"!\"\n    both = extra + extra\n    full = text + name\n    total = 0\n    total += n\n    count = n * 2\n    return msg, path, out, both, full, total, count\n";
    let m = all(src, Language::Python, "build");
    let arithmetic: Vec<&Mutant> = m.iter().filter(|x| x.kind == "changed arithmetic").collect();
    // Only `total += n` (a number) and `n * 2` are plausible; `prefix + name` is a guess either way.
    for x in &arithmetic {
        assert!(
            !x.before.contains("name") || x.before.contains("prefix"),
            "a typed string was changed: {} -> {}",
            x.before,
            x.after
        );
        assert!(
            !(x.before.starts_with("out +=") || x.before.starts_with("text +=") || x.before.starts_with("both")),
            "{} -> {}",
            x.before,
            x.after
        );
        assert!(!x.before.starts_with("full ="), "{} -> {}", x.before, x.after);
    }
    assert!(offers(&m, src, "    total += n\n", "    total -= n\n"));
    assert!(offers(&m, src, "    count = n * 2\n", "    count = n / 2\n"));
    let js = "function build(a: string, list: string[], n: number) {\n  const s = a + 'x';\n  const t = list.join(',') + a;\n  const u = [] as string[];\n  let v = '';\n  v += a;\n  let w = 0;\n  w += n;\n  return s + t + u.length + v + w;\n}\n";
    let m = all(js, Language::TypeScript, "build");
    for x in m.iter().filter(|x| x.kind == "changed arithmetic") {
        assert!(x.before.starts_with("w +=") || x.before.starts_with("return"), "{} -> {}", x.before, x.after);
    }
    assert!(offers(&m, js, "  w += n;\n", "  w -= n;\n"));
}

#[test]
fn a_set_difference_is_not_turned_into_a_crash() {
    let src = "def f(a, b):\n    gone = set(a) - set(b)\n    rest = len(a) - len(b)\n    return gone, rest\n";
    let m = all(src, Language::Python, "f");
    assert!(!offers(&m, src, "set(a) - set(b)", "set(a) + set(b)"));
    assert!(offers(&m, src, "len(a) - len(b)", "len(a) + len(b)"));
}

#[test]
fn indexes_are_moved_for_any_name_that_holds_a_position() {
    let src = "def at(grid, w, h):\n    x = 0\n    y = h - 1\n    while x < w:\n        v = grid[y][x]\n        x += 1\n    return v\n";
    let m = all(src, Language::Python, "at");
    assert!(offers(&m, src, "grid[y][x]", "grid[y][x + 1]"));
    assert!(offers(&m, src, "grid[y][x]", "grid[y][x - 1]"));
    assert!(offers(&m, src, "grid[y][x]", "grid[y + 1][x]"));
    let looked = "def look(table, key):\n    return table[key]\n";
    assert!(all(looked, Language::Python, "look").is_empty(), "a key is not a position");
    let js = "function at(grid: number[][], w: number) {\n  let x = 0;\n  let t = 0;\n  while (x < w) {\n    t += grid[0][x];\n    x++;\n  }\n  return t;\n}\n";
    let m = all(js, Language::TypeScript, "at");
    assert!(offers(&m, js, "grid[0][x]", "grid[0][x + 1]"));
    assert!(offers(&m, js, "grid[0][x]", "grid[-1][x]"));
}

#[test]
fn javascript_plus_plus_and_minus_minus_are_dropped_and_reversed_except_in_a_for_header() {
    let src = "function count(xs) {\n  let total = 0;\n  let skipped = 0;\n  for (let i = 0; i < xs.length; i++) {\n    if (!xs[i]) {\n      skipped++;\n      continue;\n    }\n    total--;\n  }\n  return total - skipped;\n}\n";
    let m = all(src, Language::JavaScript, "count");
    assert!(offers(&m, src, "      skipped++;\n", "      skipped--;\n"));
    assert!(offers(&m, src, "    total--;\n", "    total++;\n"));
    assert!(offers(&m, src, "      skipped++;\n", ""));
    assert!(offers(&m, src, "    total--;\n", ""));
    for x in &m {
        assert!(x.text.contains("i++)"), "the step of the for header is never touched: {}", x.before);
    }
    let in_while = "function f(n) {\n  let i = 0;\n  while (i < n) {\n    i++;\n  }\n  return i;\n}\n";
    for x in all(in_while, Language::JavaScript, "f") {
        assert!(x.text.contains("    i++;\n"), "{} {}", x.kind, x.before);
    }
}

#[test]
fn a_huge_function_is_chosen_from_in_reasonable_time() {
    let mut src = String::from("def big(xs):\n    total = 0\n");
    for i in 0..1500 {
        src.push_str(&format!("    if xs[{i}] > {i}:\n        total += xs[{i}] * 2\n"));
    }
    src.push_str("    return total\n");
    let started = std::time::Instant::now();
    let m = plant_bugs(&src, Language::Python, "big", 40, 3);
    assert_eq!(m.len(), 40);
    let lines: std::collections::BTreeSet<u32> = m.iter().map(|x| x.line).collect();
    assert!(lines.len() >= 30, "spread over the body: {} different lines", lines.len());
    assert!(started.elapsed().as_secs() < 60, "took {:?}", started.elapsed());
}

#[test]
fn a_function_too_deep_to_read_gives_an_empty_list() {
    let expr = vec!["a"; 6000].join(" + ");
    let src = format!("def f(a):\n    return {expr}\n");
    assert!(plant_bugs(&src, Language::Python, "f", 5, 1).is_empty());
}
