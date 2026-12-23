//! Speed and incremental behaviour on a large project.

use super::*;
use crate::{IndexOptions, build};
use fa_core::graph::Graph;
use fa_core::progress::NoProgress;

/// About 200 lines of realistic Python: classes, methods, loops, calls and imports.
fn python_module(n: usize) -> String {
    let mut s = format!("import os\nimport json\nfrom .mod_{} import Helper\n\n", (n + 1) % 100);
    for k in 0..10 {
        s.push_str(&format!(
            "class Worker{k}:\n    def __init__(self, name):\n        self.name = name\n        self.items = []\n\n    def add(self, item):\n        self.items.append(item)\n        return len(self.items)\n\n    def total(self):\n        t = 0\n        for i in self.items:\n            t += i.price * 2\n        return t\n\n    def label(self):\n        return self.name.upper() + str(self.total())\n\ndef helper_{k}(a, b=1, *rest, **kw):\n    out = []\n    for x in a:\n        if x > b:\n            out.append(json.dumps(x))\n    return out\n\n",
        ));
    }
    s
}

/// About 200 lines of realistic TypeScript.
fn ts_module(n: usize) -> String {
    let mut s = format!("import {{ Helper }} from './mod{}';\n\n", (n + 1) % 100);
    for k in 0..10 {
        s.push_str(&format!(
            "export class Service{k} {{\n  private items: number[] = [];\n\n  constructor(public name: string) {{}}\n\n  add(item: number): number {{\n    this.items.push(item);\n    return this.items.length;\n  }}\n\n  total(): number {{\n    let t = 0;\n    for (const i of this.items) {{\n      t += i * 2;\n    }}\n    return t;\n  }}\n\n  label(): string {{\n    return this.name.toUpperCase() + String(this.total());\n  }}\n}}\n\nexport function helper{k}(a: number[], b = 1): string[] {{\n  return a.filter((x) => x > b).map((x) => JSON.stringify(x));\n}}\n\n",
        ));
    }
    s
}

fn big_project(files: usize) -> Project {
    let p = Project::new();
    for n in 0..files {
        match n % 3 {
            0 | 1 => p.write(&format!("pkg{}/mod_{}.py", n % 20, n), &python_module(n)),
            _ => p.write(&format!("web{}/mod{}.ts", n % 20, n), &ts_module(n)),
        };
    }
    p
}

#[test]
fn two_thousand_files_build_fast_and_a_second_build_parses_nothing() {
    // shared Windows runners write and read thousands of small files far slower than a real machine
    let limit = if cfg!(debug_assertions) {
        20.0
    } else if cfg!(windows) {
        12.0
    } else {
        5.0
    };
    let p = big_project(2_000);
    let started = std::time::Instant::now();
    let first = build(p.root(), &IndexOptions::default(), &Graph::default(), &NoProgress).expect("build");
    let took = started.elapsed().as_secs_f64();
    assert_eq!(first.report.files_total, 2_000);
    assert_eq!(first.report.files_parsed, 2_000);
    assert!(first.report.symbols > 2_000 * 30, "{} symbols", first.report.symbols);
    assert!(first.report.parse_errors.is_empty(), "{:?}", first.report.parse_errors);
    assert!(took < limit, "building 2000 files took {took:.1}s (limit {limit}s)");

    let started = std::time::Instant::now();
    let second = build(p.root(), &IndexOptions::default(), &first.graph, &NoProgress).expect("build");
    let again = started.elapsed().as_secs_f64();
    assert_eq!(second.report.files_parsed, 0);
    assert_eq!(second.report.files_reused, 2_000);
    assert!(again < limit, "the no-change build took {again:.1}s");
    assert_eq!(second.graph, first.graph);
}

#[test]
fn the_generated_modules_are_about_two_hundred_lines() {
    let lines = python_module(0).lines().count();
    assert!((150..=300).contains(&lines), "{lines}");
    let lines = ts_module(0).lines().count();
    assert!((150..=300).contains(&lines), "{lines}");
}
