//! JavaScript and TypeScript smells: a positive case and a near miss for each.

use super::*;
use fa_core::graph::SmellKind::*;

#[test]
fn nested_loop_over_two_independent_arrays() {
    let f = js(
        "function f(a, b) {\n  const out = [];\n  for (const x of a) {\n    for (const y of b) { out.push([x, y]); }\n  }\n  return out;\n}\n",
    );
    assert!(has_smell(&f, "f", NestedLoop));
}

#[test]
fn nested_loop_with_callbacks_counts_too() {
    let f = js("function f(a, b) { return a.map((x) => b.map((y) => [x, y])); }\n");
    assert!(has_smell(&f, "f", NestedLoop));
}

#[test]
fn nested_loop_over_the_items_own_field_is_fine() {
    let f = js("function f(rows) { return rows.map((r) => r.cells.map((c) => c.v)); }\n");
    assert!(!has_smell(&f, "f", NestedLoop));
}

#[test]
fn linear_search_includes_in_a_loop() {
    let f = js("function f(items, wanted) {\n  return items.filter((x) => wanted.includes(x));\n}\n");
    assert!(has_smell(&f, "f", LinearSearchInLoop));
}

#[test]
fn linear_search_in_a_set_or_a_literal_list_is_fine() {
    let f = js(
        "function f(items, wanted) {\n  const w = new Set(wanted);\n  return items.filter((x) => w.has(x));\n}\nfunction g(items) {\n  return items.filter((x) => ['a', 'b'].includes(x));\n}\nfunction h(items) {\n  return items.filter((x) => x.tags.includes('new'));\n}\n",
    );
    assert!(!has_smell(&f, "f", LinearSearchInLoop));
    assert!(!has_smell(&f, "g", LinearSearchInLoop), "a literal list is tiny");
    assert!(!has_smell(&f, "h", LinearSearchInLoop), "the item's own field");
}

#[test]
fn string_concat_in_a_loop() {
    let f = js("function f(parts) {\n  let s = '';\n  for (const p of parts) { s += p; }\n  return s;\n}\n");
    assert!(has_smell(&f, "f", StringConcatInLoop));
}

#[test]
fn numeric_accumulation_is_not_string_concat() {
    let f = js("function f(parts) {\n  let n = 0;\n  for (const p of parts) { n += p.size; }\n  return n;\n}\n");
    assert!(!has_smell(&f, "f", StringConcatInLoop));
}

#[test]
fn regex_constructed_in_a_loop() {
    let f = js("function f(lines) {\n  return lines.filter((l) => new RegExp('^a+').test(l));\n}\n");
    assert!(has_smell(&f, "f", RegexCompileInLoop));
}

#[test]
fn a_regex_literal_hoisted_out_of_the_loop_is_fine() {
    let f = js("const RE = /^a+/;\nfunction f(lines) { return lines.filter((l) => RE.test(l)); }\n");
    assert!(!has_smell(&f, "f", RegexCompileInLoop));
}

#[test]
fn sort_in_a_loop() {
    let f = js("function f(items, qs) {\n  return qs.map((q) => items.sort()[0]);\n}\n");
    assert!(has_smell(&f, "f", SortInLoop));
}

#[test]
fn sorting_each_items_own_list_is_still_a_sort_in_a_loop() {
    let f = js("function f(groups) { return groups.map((g) => g.sort()); }\n");
    assert!(has_smell(&f, "f", SortInLoop), "the spec has no exception for the loop's own item");
}

#[test]
fn a_sort_outside_every_loop_is_fine() {
    let f = js("function f(groups) { const s = groups.sort(); return s.map((g) => g.length); }\n");
    assert!(!has_smell(&f, "f", SortInLoop));
}

#[test]
fn printing_and_logging_in_a_loop_are_io_in_a_loop() {
    let f = js("function f(items) {\n  for (const x of items) { console.log(x); }\n}\n");
    assert!(has_smell(&f, "f", IoInLoop), "console.log is io, so the loop has io in it");
    let g = js("function g(items) { console.log(items.length); return items; }\n");
    assert!(!has_smell(&g, "g", IoInLoop), "one log outside any loop");
}

#[test]
fn a_log_right_before_leaving_the_function_is_not_io_in_a_loop() {
    // Reported once per call of the function, however many items came before.
    let f = js(
        "function f(items) {\n  let n = 0;\n  for (const x of items) {\n    if (x < 0) {\n      console.error('negative', x);\n      throw new Error('negative');\n    }\n    n += x;\n  }\n  return n;\n}\n",
    );
    assert!(!has_smell(&f, "f", IoInLoop), "console.error then throw");
    let g = js(
        "function g(items) {\n  for (const x of items) {\n    if (x < 0) {\n      console.error('negative', x); // give up\n      return -1;\n    }\n  }\n  return 0;\n}\n",
    );
    assert!(!has_smell(&g, "g", IoInLoop), "console.error then return");
    // Near misses: the log still runs once per item.
    let h = js(
        "function h(items) {\n  for (const x of items) {\n    if (x < 0) {\n      console.error('negative', x);\n      continue;\n    }\n  }\n}\n",
    );
    assert!(has_smell(&h, "h", IoInLoop), "continue keeps the loop going");
    let k = js(
        "function k(items) {\n  return items.map((x) => {\n    if (x < 0) {\n      console.error('negative', x);\n      return null;\n    }\n    return x;\n  });\n}\n",
    );
    assert!(has_smell(&k, "k", IoInLoop), "a return inside a callback only ends that item");
    let m = js(
        "function m(items) {\n  for (const x of items) {\n    try {\n      if (x < 0) {\n        console.error('negative', x);\n        throw new Error('negative');\n      }\n    } catch (e) {\n      continue;\n    }\n  }\n}\n",
    );
    assert!(has_smell(&m, "m", IoInLoop), "a handler inside the loop catches the throw");
}

#[test]
fn io_in_a_loop() {
    let f = js(
        "const fs = require('fs');\nfunction f(paths) {\n  const out = [];\n  for (const p of paths) { out.push(fs.readFileSync(p, 'utf8')); }\n  return out;\n}\n",
    );
    assert!(has_smell(&f, "f", IoInLoop));
}

#[test]
fn io_outside_loops_is_fine() {
    let f = js(
        "const fs = require('fs');\nfunction f(p) {\n  const t = fs.readFileSync(p, 'utf8');\n  return t.split('\\n').map((l) => l.trim());\n}\n",
    );
    assert!(!has_smell(&f, "f", IoInLoop));
}

#[test]
fn await_in_a_for_of_loop() {
    let f = js(
        "async function f(urls) {\n  const out = [];\n  for (const u of urls) { out.push(await fetch(u)); }\n  return out;\n}\n",
    );
    assert!(has_smell(&f, "f", AwaitInLoop));
}

#[test]
fn await_with_promise_all_is_fine() {
    let f = js("async function f(urls) {\n  return await Promise.all(urls.map((u) => fetch(u)));\n}\n");
    assert!(!has_smell(&f, "f", AwaitInLoop));
}

#[test]
fn an_await_inside_an_async_callback_does_not_wait_for_the_outer_loop() {
    let f = js(
        "async function f(urls) {\n  await Promise.all(urls.map(async (u) => { const r = await fetch(u); return r; }));\n}\n",
    );
    assert!(!has_smell(&f, "f", AwaitInLoop));
}

#[test]
fn deep_copy_with_json_roundtrip_is_one_deep_copy_smell() {
    let f = js(
        "function f(tpl, n) {\n  const out = [];\n  for (let i = 0; i < n; i++) { out.push(JSON.parse(JSON.stringify(tpl))); }\n  return out;\n}\n",
    );
    assert!(has_smell(&f, "f", DeepCopyInLoop));
    assert!(!has_smell(&f, "f", SerializeInLoop), "the round trip is reported once, as a deep copy");
}

#[test]
fn cloning_the_items_own_value_is_a_deep_copy_in_a_loop() {
    let f = js("function f(rows) { return rows.map((r) => structuredClone(r)); }\n");
    assert!(has_smell(&f, "f", DeepCopyInLoop));
    let g = js(
        "function g(rows) { const out = []; for (const r of rows) { out.push(JSON.parse(JSON.stringify(r))); } return out; }\n",
    );
    assert!(has_smell(&g, "g", DeepCopyInLoop), "the JSON round trip of the loop variable");
    assert!(!has_smell(&g, "g", SerializeInLoop), "...is reported once, as a deep copy");
}

#[test]
fn a_deep_copy_outside_every_loop_is_fine() {
    let f = js("function f(a) { const b = structuredClone(a); return b.map((x) => x + 1); }\n");
    assert!(!has_smell(&f, "f", DeepCopyInLoop));
}

#[test]
fn serialising_in_a_loop() {
    let f = js(
        "function f(cfg, n) {\n  const out = [];\n  for (let i = 0; i < n; i++) { out.push(JSON.stringify(cfg)); }\n  return out;\n}\n",
    );
    assert!(has_smell(&f, "f", SerializeInLoop));
}

#[test]
fn serialising_once_is_fine() {
    let f = js("function f(rows) { return JSON.stringify(rows.map((r) => r.id)); }\n");
    assert!(!has_smell(&f, "f", SerializeInLoop));
}

#[test]
fn array_shift_in_a_loop() {
    let f = js("function f(q) {\n  const out = [];\n  while (q.length) { out.push(q.shift()); }\n  return out;\n}\n");
    assert!(has_smell(&f, "f", QueueOnArrayInLoop));
}

#[test]
fn pop_from_the_end_is_fine() {
    let f = js("function f(q) {\n  const out = [];\n  while (q.length) { out.push(q.pop()); }\n  return out;\n}\n");
    assert!(!has_smell(&f, "f", QueueOnArrayInLoop));
}

#[test]
fn typescript_recursion_without_memo() {
    let f =
        ts("export function fib(n: number): number {\n  if (n < 2) return n;\n  return fib(n - 1) + fib(n - 2);\n}\n");
    assert!(has_smell(&f, "fib", RecursionWithoutMemo));
}

#[test]
fn a_memoised_or_single_branch_recursion_is_fine() {
    let f = ts(
        "const memo = new Map<number, number>();\nexport function fib(n: number): number {\n  if (n < 2) return n;\n  const hit = memo.get(n);\n  if (hit !== undefined) return hit;\n  const v = fib(n - 1) + fib(n - 2);\n  memo.set(n, v);\n  return v;\n}\nexport function fact(n: number): number { return n < 2 ? 1 : n * fact(n - 1); }\n",
    );
    assert!(!has_smell(&f, "fib", RecursionWithoutMemo));
    assert!(!has_smell(&f, "fact", RecursionWithoutMemo));
}

#[test]
fn repeated_work_reading_a_fixed_file_on_every_call() {
    let f = js(
        "const fs = require('fs');\nfunction rates() {\n  return JSON.parse(fs.readFileSync('rates.json', 'utf8'));\n}\n",
    );
    assert!(has_smell(&f, "rates", RepeatedWork));
}

#[test]
fn reading_the_file_a_parameter_names_is_fine() {
    let f = js("const fs = require('fs');\nfunction read(p) { return fs.readFileSync(p, 'utf8'); }\n");
    assert!(!has_smell(&f, "read", RepeatedWork));
}

#[test]
fn heavy_top_level_import_in_javascript() {
    let f = js(
        "import _ from 'lodash';\nimport path from 'path';\nexport function a(x) { return _.uniq(x); }\nexport function b(p) { return path.basename(p); }\n",
    );
    let s = sym(&f, "a").smells.iter().find(|s| s.kind == HeavyTopLevelImport).expect("smell");
    assert_eq!(s.line, 1);
    assert!(has_smell(&f, "b", HeavyTopLevelImport), "any module used by exactly one function, not only big ones");
}

#[test]
fn a_js_import_used_by_two_functions_or_at_load_time_is_not_lazy_material() {
    let two = js(
        "import _ from 'lodash';\nexport function a(x) { return _.uniq(x); }\nexport function b(x) { return _.sum(x); }\n",
    );
    assert!(!has_smell(&two, "a", HeavyTopLevelImport) && !has_smell(&two, "b", HeavyTopLevelImport));
    let at_load = js("import _ from 'lodash';\nconst ids = _.range(3);\nexport function a() { return _.uniq(ids); }\n");
    assert!(!has_smell(&at_load, "a", HeavyTopLevelImport), "also used when the module loads");
    let default_value = js(
        "import _ from 'lodash';\nexport function a(x = _.noop) { return _.uniq(x); }\nexport function b() { return 1; }\n",
    );
    assert!(!has_smell(&default_value, "a", HeavyTopLevelImport), "a default value runs when the module loads");
    let relative = js("import { f } from './f.js';\nexport function a(x) { return f(x); }\n");
    assert!(!has_smell(&relative, "a", HeavyTopLevelImport), "a project file is not a library to load lazily");
}

#[test]
fn a_type_only_import_of_a_heavy_library_is_free() {
    let f = ts("import type { Dayjs } from 'dayjs';\nexport function a(d: Dayjs) { return d; }\n");
    assert!(!has_smell(&f, "a", HeavyTopLevelImport));
}

#[test]
fn a_js_method_with_no_parameters_that_calls_this_is_not_constant() {
    let f = js(
        "class T {\n  total() {\n    let t = 0;\n    for (let i = 0; i < 100; i++) { t += this.price(i); }\n    return t;\n  }\n}\n",
    );
    assert!(!has_smell(&f, "T.total", RepeatedWork));
    let g = js(
        "function table() {\n  let t = 0;\n  for (let i = 0; i < 100; i++) { t += Math.sqrt(i); }\n  return t;\n}\n",
    );
    assert!(has_smell(&g, "table", RepeatedWork));
}
