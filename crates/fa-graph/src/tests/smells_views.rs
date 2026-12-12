//! Smells that the first rules missed: a search in a list the function made itself, and a loop over
//! a slice or a view of the collection an outer loop already walks.

use super::*;
use fa_core::graph::SmellKind::*;

/// The text of `proving/ts-feed/src/dedupe.ts`, exactly.
const TS_UNIQUE_BY_TITLE: &str = r##"/** A title in a canonical form: Unicode-normalised, lower case, single spaces, no trailing punctuation. */
export function normalizeTitle(title: string): string {
  return title
    .normalize('NFKC')
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/[.!?]+$/, '');
}

/**
 * The articles with distinct normalised titles. When several share a title the first one in
 * `articles` is kept, and the order of the kept articles is unchanged.
 */
export function uniqueByTitle<T extends { readonly title: string }>(articles: readonly T[]): T[] {
  const seenTitles: string[] = [];
  const kept: T[] = [];
  for (const article of articles) {
    const title = normalizeTitle(article.title);
    if (seenTitles.includes(title)) continue;
    seenTitles.push(title);
    kept.push(article);
  }
  return kept;
}
"##;

/// The text of `proving/py-shop/shop/catalog.py`, exactly.
const PY_FIND_DUPLICATES: &str = r##""""Catalog hygiene: finding products that are listed more than once."""

from __future__ import annotations

import re
from typing import Sequence

from shop.models import Product

_NON_WORD = re.compile(r"[^a-z0-9]+")


def normalise(name: str) -> str:
    """Reduce a product name to lower-case words separated by single spaces."""
    return _NON_WORD.sub(" ", name.lower()).strip()


def find_duplicates(products: Sequence[Product]) -> list[tuple[int, int]]:
    """Return `(duplicate id, original id)` for every product listed again under another spelling.

    The original is the first earlier product with the same normalised name. Results follow
    the order of `products`.
    """
    found = []
    for index, product in enumerate(products):
        for earlier in products[:index]:
            if normalise(earlier.name) == normalise(product.name):
                found.append((product.id, earlier.id))
                break
    return found


def sample_queries(products: Sequence[Product], count: int) -> list[str]:
    """Names as a customer might mistype them, evenly spread over the catalog.

    Half have one letter dropped; the others have their last word moved to the front.
    """
    step = max(1, len(products) // count)
    queries = []
    for position, product in enumerate(products[::step][:count]):
        name = normalise(product.name)
        if position % 2 == 1:
            *rest, last = name.split()
            queries.append(" ".join([last, *rest]))
        else:
            cut = len(name) // 2
            queries.append(name[:cut] + name[cut + 1 :])
    return queries
"##;

fn smell_lines(f: &FileIndex, name: &str, kind: SmellKind) -> Vec<u32> {
    sym(f, name).smells.iter().filter(|s| s.kind == kind).map(|s| s.line).collect()
}

#[test]
fn the_typescript_dedupe_of_the_feed_project_is_a_linear_search_in_a_loop() {
    let f = ts(TS_UNIQUE_BY_TITLE);
    assert_eq!(smell_lines(&f, "uniqueByTitle", LinearSearchInLoop), vec![20]);
    assert!(!has_smell(&f, "normalizeTitle", LinearSearchInLoop));
}

#[test]
fn the_python_twin_of_the_dedupe_is_a_linear_search_in_a_loop() {
    let f = py(
        "def unique_by_title(articles):\n    seen = []\n    kept = []\n    for article in articles:\n        title = normalise(article.title)\n        if title in seen:\n            continue\n        seen.append(title)\n        kept.append(article)\n    return kept\n",
    );
    assert_eq!(smell_lines(&f, "unique_by_title", LinearSearchInLoop), vec![6]);
}

#[test]
fn a_known_list_is_a_linear_search_whatever_it_is_called() {
    for name in ["seen", "lookup", "cache", "keys", "table", "registry", "by_id"] {
        let src = format!(
            "def f(items):\n    {name} = []\n    for x in items:\n        if x in {name}:\n            continue\n        {name}.append(x)\n"
        );
        assert!(has_smell(&py(&src), "f", LinearSearchInLoop), "python list called {name}");
        let src = format!(
            "function f(items) {{\n  const {name} = [];\n  for (const x of items) {{\n    if ({name}.includes(x)) continue;\n    {name}.push(x);\n  }}\n}}\n"
        );
        assert!(has_smell(&js(&src), "f", LinearSearchInLoop), "javascript array called {name}");
    }
}

#[test]
fn a_known_deque_or_list_built_by_a_call_is_a_linear_search() {
    let f = py(
        "def f(items):\n    seen = deque()\n    for x in items:\n        if x in seen:\n            continue\n        seen.append(x)\n\ndef g(items):\n    seen = list()\n    for x in items:\n        if x in seen:\n            continue\n        seen.append(x)\n",
    );
    assert!(has_smell(&f, "f", LinearSearchInLoop));
    assert!(has_smell(&f, "g", LinearSearchInLoop));
    let f =
        js("function f(items) {\n  const seen = Array.from(items);\n  return items.map((x) => seen.indexOf(x));\n}\n");
    assert!(has_smell(&f, "f", LinearSearchInLoop));
}

#[test]
fn a_set_or_a_dict_the_function_made_is_not_a_linear_search() {
    let f = py(
        "def f(items):\n    seen = set()\n    for x in items:\n        if x in seen:\n            continue\n        seen.add(x)\n\ndef g(items):\n    seen = {}\n    for x in items:\n        if x in seen:\n            continue\n        seen[x] = 1\n\ndef h(items):\n    items_set = set(items)\n    return [x for x in items if x in items_set]\n",
    );
    for name in ["f", "g", "h"] {
        assert!(!has_smell(&f, name, LinearSearchInLoop), "{name}");
    }
    let f = js(
        "function f(items) {\n  const seen = new Set();\n  for (const x of items) {\n    if (seen.has(x)) continue;\n    seen.add(x);\n  }\n}\nfunction g(items) {\n  const seen = new Map();\n  for (const x of items) {\n    if (seen.has(x)) continue;\n    seen.set(x, 1);\n  }\n}\nfunction h(items) {\n  const seen = {};\n  for (const x of items) {\n    if (seen.hasOwnProperty(x)) continue;\n    seen[x] = 1;\n  }\n}\n",
    );
    for name in ["f", "g", "h"] {
        assert!(!has_smell(&f, name, LinearSearchInLoop), "{name}");
    }
}

#[test]
fn a_substring_test_on_a_known_string_is_not_a_linear_search() {
    let f = py("def f(items):\n    text = 'a,b,c'\n    return [x for x in items if x in text]\n");
    assert!(!has_smell(&f, "f", LinearSearchInLoop));
    let f = js("function f(items) {\n  const text = 'a,b,c';\n  return items.filter((x) => text.includes(x));\n}\n");
    assert!(!has_smell(&f, "f", LinearSearchInLoop));
}

#[test]
fn a_set_made_from_the_list_hides_the_search_again() {
    let f = py("def f(items):\n    seen = []\n    seen = set(seen)\n    return [x for x in items if x in seen]\n");
    assert!(!has_smell(&f, "f", LinearSearchInLoop));
}

#[test]
fn a_list_inside_an_object_still_goes_by_its_name() {
    // Only the name itself says what it holds: `cfg = []` tells nothing about `cfg.allowed`.
    let f = py("def f(items):\n    cfg = []\n    return [x for x in items if x in cfg.allowed]\n");
    assert!(has_smell(&f, "f", LinearSearchInLoop));
    let f = py("def f(items):\n    cfg = []\n    return [x for x in items if x in cfg.lookup]\n");
    assert!(!has_smell(&f, "f", LinearSearchInLoop));
}

#[test]
fn a_list_declared_inside_the_loop_is_not_a_search_across_iterations() {
    let f = py(
        "def f(rows):\n    for row in rows:\n        seen = []\n        for c in row:\n            if c in seen:\n                break\n            seen.append(c)\n",
    );
    assert!(!smell_lines(&f, "f", LinearSearchInLoop).contains(&5));
}

#[test]
fn needles_that_are_literals_stay_quiet_for_known_lists() {
    let f = py(
        "def f(items):\n    names = []\n    for x in items:\n        names.append(x)\n    return ['a' in names for _ in items]\n",
    );
    assert!(!has_smell(&f, "f", LinearSearchInLoop));
    let f = js("function f(items) {\n  const names = [];\n  return items.map((x) => names.includes('a'));\n}\n");
    assert!(!has_smell(&f, "f", LinearSearchInLoop));
}

#[test]
fn the_python_find_duplicates_of_the_shop_project_is_a_nested_loop() {
    let f = py(PY_FIND_DUPLICATES);
    assert_eq!(smell_lines(&f, "find_duplicates", NestedLoop), vec![26]);
    let loops = &sym(&f, "find_duplicates").loops;
    assert_eq!(loops.len(), 2);
    assert_eq!(loops[0].over.as_deref(), Some("products"));
    assert_eq!(loops[1].over.as_deref(), Some("products"), "the slice is still the same collection");
}

#[test]
fn every_python_view_of_the_outer_collection_is_the_same_collection() {
    let views = [
        "items[:n]",
        "items[a:b]",
        "items[::2]",
        "items[1:][::2]",
        "enumerate(items)",
        "reversed(items)",
        "sorted(items)",
        "sorted(items[:n])",
        "list(items)",
        "tuple(items)",
        "zip(items, other)",
        "items.items()",
        "items.keys()",
        "items.values()",
        "enumerate(items[:n])",
        "self.items[:n]",
    ];
    for view in views {
        let src = format!(
            "def f(self, items, other, n, a, b):\n    for x in items:\n        for y in {view}:\n            x.meet(y)\n"
        );
        let f = py(&src);
        let want = if view.starts_with("self.") { "self.items" } else { "items" };
        let loops = &sym(&f, "f").loops;
        assert_eq!(loops[1].over.as_deref(), Some(want), "{view}");
        assert!(has_smell(&f, "f", NestedLoop), "{view}");
    }
}

#[test]
fn a_python_slice_of_the_outer_items_own_field_is_not_a_nested_loop() {
    let f = py("def f(rows):\n    for row in rows:\n        for cell in row.cells[:3]:\n            cell.touch()\n");
    assert!(!has_smell(&f, "f", NestedLoop));
    let f = py("def f(rows):\n    for row in rows:\n        for cell in row[1:]:\n            cell.touch()\n");
    assert!(!has_smell(&f, "f", NestedLoop));
}

#[test]
fn a_python_inner_loop_over_a_small_literal_or_a_plain_index_is_not_a_nested_loop() {
    let f = py("def f(rows):\n    for row in rows:\n        for k in [1, 2, 3]:\n            row.touch(k)\n");
    assert!(!has_smell(&f, "f", NestedLoop));
    let f =
        py("def f(rows, table):\n    for row in rows:\n        for k in table[row.key]:\n            row.touch(k)\n");
    assert!(!has_smell(&f, "f", NestedLoop), "an index is not a slice: the data comes from the item");
    let f =
        py("def f(rows):\n    for row in rows:\n        for k in enumerate(['a', 'b']):\n            row.touch(k)\n");
    assert!(!has_smell(&f, "f", NestedLoop));
}

#[test]
fn a_python_comprehension_over_a_slice_inside_a_loop_is_a_nested_loop() {
    let f = py(
        "def f(items):\n    out = []\n    for i, x in enumerate(items):\n        out.append([y for y in items[:i] if y == x])\n    return out\n",
    );
    assert!(has_smell(&f, "f", NestedLoop));
}

#[test]
fn every_javascript_view_of_the_outer_collection_is_the_same_collection() {
    let views = [
        "items.slice(0, i)",
        "items.slice(1)",
        "items.slice()",
        "items.entries()",
        "items.keys()",
        "items.values()",
        "Object.entries(items)",
        "Object.keys(items)",
        "Object.values(items)",
        "Array.from(items)",
        "[...items]",
        "items.slice(1).entries()",
        "Object.entries(items.slice(1))",
        "Array.from(items.values())",
        "(items as any[]).slice(1)",
    ];
    for view in views {
        let src = format!(
            "function f(items, i) {{\n  for (const x of items) {{\n    for (const y of {view}) {{\n      x.meet(y);\n    }}\n  }}\n}}\n"
        );
        let f = ts(&src);
        let loops = &sym(&f, "f").loops;
        assert_eq!(loops[1].over.as_deref(), Some("items"), "{view}");
        assert!(has_smell(&f, "f", NestedLoop), "{view}");
    }
}

#[test]
fn a_javascript_slice_callback_inside_a_loop_is_a_nested_loop() {
    let f = js(
        "function f(items) {\n  items.forEach((x, i) => {\n    items.slice(0, i).forEach((y) => x.meet(y));\n  });\n}\n",
    );
    assert!(has_smell(&f, "f", NestedLoop));
}

#[test]
fn a_javascript_view_of_the_items_own_field_or_a_small_literal_is_not_a_nested_loop() {
    let f = js(
        "function f(rows) {\n  for (const row of rows) {\n    for (const c of row.cells.slice(1)) c.touch();\n  }\n}\n",
    );
    assert!(!has_smell(&f, "f", NestedLoop));
    let f =
        js("function f(rows) {\n  for (const row of rows) {\n    for (const k of [1, 2, 3]) row.touch(k);\n  }\n}\n");
    assert!(!has_smell(&f, "f", NestedLoop));
    let f = js(
        "function f(rows) {\n  for (const row of rows) {\n    for (const [k, v] of Object.entries(row)) row.touch(k, v);\n  }\n}\n",
    );
    assert!(!has_smell(&f, "f", NestedLoop));
    let f = js(
        "function f(rows, extra) {\n  for (const row of rows) {\n    for (const k of [...row.parts, ...extra]) row.touch(k);\n  }\n}\n",
    );
    assert!(!has_smell(&f, "f", NestedLoop), "two spreads are not a copy of one collection");
}

#[test]
fn a_loop_over_a_view_keeps_its_collection_in_the_map() {
    let f = py("def f(items):\n    for x in enumerate(items[:3]):\n        pass\n");
    assert_eq!(sym(&f, "f").loops[0].over.as_deref(), Some("items"));
}

#[test]
fn the_other_functions_of_the_two_proving_files_stay_quiet() {
    let f = py(PY_FIND_DUPLICATES);
    for name in ["normalise", "sample_queries"] {
        assert!(sym(&f, name).smells.is_empty(), "{name}: {:?}", sym(&f, name).smells);
    }
    let f = ts(TS_UNIQUE_BY_TITLE);
    assert!(sym(&f, "normalizeTitle").smells.is_empty());
}

#[test]
fn a_small_constant_list_is_not_worth_a_search_smell() {
    let f = py(
        "def f(xs):\n    ok = ['a', 'b', 'c']\n    return [x for x in xs if x in ok]\n\ndef g(xs):\n    ok = list(range(100))\n    return [x for x in xs if x in ok]\n",
    );
    assert!(!has_smell(&f, "f", LinearSearchInLoop));
    assert!(has_smell(&f, "g", LinearSearchInLoop));
    let f = js(
        "function f(xs) {\n  const ok = ['a', 'b'];\n  return xs.filter((x) => ok.includes(x));\n}\nfunction g(xs, ys) {\n  const ok = ys.map((y) => y.id);\n  return xs.filter((x) => ok.includes(x));\n}\n",
    );
    assert!(!has_smell(&f, "f", LinearSearchInLoop));
    assert!(has_smell(&f, "g", LinearSearchInLoop), "the result of map is a list");
    let long = format!(
        "def h(xs):\n    ok = [{}]\n    return [x for x in xs if x in ok]\n",
        (0..9).map(|i| format!("'k{i}'")).collect::<Vec<_>>().join(", ")
    );
    assert!(has_smell(&py(&long), "h", LinearSearchInLoop), "nine items is not tiny");
}

#[test]
fn a_sorted_or_filtered_result_is_a_list_whatever_it_is_called() {
    let f = py("def f(xs, ys):\n    seen = sorted(ys)\n    return [x for x in xs if x in seen]\n");
    assert!(has_smell(&f, "f", LinearSearchInLoop));
    let f =
        js("function f(xs, ys) {\n  const seen = ys.filter(Boolean);\n  return xs.map((x) => seen.includes(x));\n}\n");
    assert!(has_smell(&f, "f", LinearSearchInLoop));
}

#[test]
fn a_name_that_was_a_set_and_a_list_is_not_reported() {
    let f = py(
        "def f(xs):\n    seen = set()\n    for x in xs:\n        if x in seen:\n            continue\n        seen.add(x)\n    seen = []\n    return seen\n",
    );
    assert!(!has_smell(&f, "f", LinearSearchInLoop), "the loop saw a set");
    let f = js(
        "function f(xs) {\n  let seen = new Set();\n  for (const x of xs) {\n    if (seen.has(x)) continue;\n  }\n  seen = [];\n  return seen;\n}\nfunction g(xs) {\n  let seen = [];\n  for (const x of xs) {\n    if (seen.includes(x)) continue;\n  }\n  seen = new Set();\n  return seen;\n}\n",
    );
    assert!(!has_smell(&f, "f", LinearSearchInLoop));
    assert!(!has_smell(&f, "g", LinearSearchInLoop), "mixed names say nothing either way");
}

#[test]
fn a_loop_over_a_few_items_of_the_outer_collection_is_not_a_nested_loop() {
    for view in ["rows[:2]", "rows[0:3]", "rows[-3:]", "enumerate(rows[:4])", "rows[1:3]"] {
        let src = format!("def f(rows):\n    for r in rows:\n        for c in {view}:\n            r.touch(c)\n");
        let f = py(&src);
        assert_eq!(sym(&f, "f").loops[1].over.as_deref(), Some("rows"), "{view}: still named");
        assert!(!has_smell(&f, "f", NestedLoop), "{view}");
    }
    for view in ["rows[1:]", "rows[:n]", "rows[::2]", "rows[:100]", "rows[:]"] {
        let src = format!("def f(rows, n):\n    for r in rows:\n        for c in {view}:\n            r.touch(c)\n");
        assert!(has_smell(&py(&src), "f", NestedLoop), "{view}");
    }
    for view in ["rows.slice(0, 2)", "rows.slice(-3)", "Array.from(rows.slice(0, 3))"] {
        let src = format!(
            "function f(rows) {{\n  for (const r of rows) {{\n    for (const c of {view}) r.touch(c);\n  }}\n}}\n"
        );
        assert!(!has_smell(&js(&src), "f", NestedLoop), "{view}");
    }
    for view in ["rows.slice(1)", "rows.slice(0, n)", "rows.slice()", "rows.slice(0, 100)"] {
        let src = format!(
            "function f(rows, n) {{\n  for (const r of rows) {{\n    for (const c of {view}) r.touch(c);\n  }}\n}}\n"
        );
        assert!(has_smell(&js(&src), "f", NestedLoop), "{view}");
    }
}
