//! Which calls make a callback loop: only real callbacks do, not a value that shares the name.

use super::*;
use fa_core::graph::SmellKind;

fn callees(f: &FileIndex, name: &str) -> Vec<(String, u8)> {
    sym(f, name).calls.iter().map(|c| (c.callee.clone(), c.loop_depth)).collect()
}

#[test]
fn a_repository_find_with_a_plain_value_is_not_a_loop() {
    let f = js("function c(repo, id) { return repo.find(id); }\n");
    let s = sym(&f, "c");
    assert!(s.loops.is_empty(), "{:?}", s.loops);
    assert_eq!(callees(&f, "c"), vec![("repo.find".to_string(), 0)], "`id` is a value, not a call");
}

#[test]
fn a_find_inside_a_real_loop_is_neither_a_nested_loop_nor_a_linear_search() {
    let f = ts(
        "export class Svc {\n  async load(ids: string[]) {\n    for (const id of ids) {\n      await this.repo.find(id);\n    }\n  }\n}\n",
    );
    let s = sym(&f, "Svc.load");
    assert_eq!(s.loops.len(), 1);
    assert_eq!(callees(&f, "Svc.load"), vec![("this.repo.find".to_string(), 1)]);
    let kinds = smells_of(&f, "Svc.load");
    assert!(!kinds.contains(&SmellKind::NestedLoop), "{kinds:?}");
    assert!(!kinds.contains(&SmellKind::LinearSearchInLoop), "a repository lookup is not an array scan: {kinds:?}");
}

#[test]
fn a_find_with_a_function_is_a_loop_and_a_linear_search_inside_a_loop() {
    let f = js(
        "function f(ids, users) {\n  const out = [];\n  for (const id of ids) { out.push(users.find((u) => u.id === id)); }\n  return out;\n}\n",
    );
    assert!(has_smell(&f, "f", SmellKind::LinearSearchInLoop));
    assert!(has_smell(&f, "f", SmellKind::NestedLoop), "the callback runs once per user, inside the loop over ids");
}

#[test]
fn list_find_with_a_plain_value_has_no_phantom_call() {
    let f = js("function f(list, id) { return list.find(id); }\n");
    assert_eq!(callees(&f, "f"), vec![("list.find".to_string(), 0)]);
}

#[test]
fn lodash_style_receivers_take_the_collection_first_and_the_callback_second() {
    let f = js("import _ from 'lodash';\nfunction f(items) { return _.map(items, (x) => process(x)); }\n");
    let got = callees(&f, "f");
    assert!(got.contains(&("_.map".to_string(), 0)), "{got:?}");
    assert!(got.contains(&("process".to_string(), 1)), "the callback body is one level down: {got:?}");
    assert!(!got.iter().any(|(c, _)| c == "items"), "the collection is not a call: {got:?}");
}

#[test]
fn an_empty_lodash_call_is_not_repeated_work() {
    let f = js("import _ from 'lodash';\nfunction d() { return _.map([]); }\n");
    assert!(sym(&f, "d").loops.is_empty());
    assert!(!has_smell(&f, "d", SmellKind::RepeatedWork));
}

#[test]
fn a_known_function_passed_to_map_runs_once_per_item() {
    let f = js("function parse(x) { return x; }\nfunction f(items) { return items.map(parse); }\n");
    assert_eq!(callees(&f, "f"), vec![("items.map".to_string(), 0), ("parse".to_string(), 1)]);
    let g = js("function g(ids) { return ids.map(Number); }\n");
    assert_eq!(callees(&g, "g"), vec![("ids.map".to_string(), 0), ("Number".to_string(), 1)]);
}

#[test]
fn an_unknown_name_passed_to_map_is_not_taken_for_a_callback() {
    let f = js("function f(items, fn) { return items.map(fn); }\n");
    assert_eq!(callees(&f, "f"), vec![("items.map".to_string(), 0)]);
    let g = js("function g(items) { return items.map(this.transform); }\n");
    assert_eq!(callees(&g, "g"), vec![("items.map".to_string(), 0)]);
}

#[test]
fn a_function_defined_in_the_same_function_counts_as_a_callback() {
    let f = js("function f(items) {\n  const norm = (x) => x.trim();\n  return items.map(norm);\n}\n");
    assert!(callees(&f, "f").contains(&("norm".to_string(), 1)));
}

#[test]
fn iteration_callbacks_still_count_as_one_loop_level_each() {
    let f = js("function f(rows) { return rows.filter((r) => r.ok).map((r) => g(r)); }\n");
    assert!(callees(&f, "f").contains(&("g".to_string(), 1)));
}
