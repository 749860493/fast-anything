import assert from 'node:assert/strict';
import { test } from 'node:test';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { collectionRule } from '../dist/calls/collection-rules.js';

const count = `pub fn count(allowed: &[i32], probes: &[i32]) -> usize {
    let mut hits = 0;
    for x in probes {
        if allowed.contains(x) {
            hits += 1;
        }
    }
    hits
}`;

const filter = `fn keep(probes: &[i32], allowed: &[i32]) -> Vec<i32> {
    let mut out = Vec::new();
    for x in probes.iter() {
        if allowed.contains(x) {
            out.push(*x);
        }
    }
    out
}`;
const loop = `func count(probes, allowed []int) int {
    hits := 0
    for _, x := range probes {
        for _, y := range allowed {
            if x == y {
                hits++
                break
            }
        }
    }
    return hits
}`;
const go = 'package main\nimport "fmt"\n' + loop;
const rs = { name: 'count', line: 1, file: 'main.rs' };
const target = { name: 'count', line: 3, file: 'main.go' };

test('collection rules edit one captured declaration and preserve CRLF, signatures and unrelated text', () => {
  const text = (count + '\n' + filter + '\n').replaceAll('\n', '\r\n');
  const first = collectionRule(text, rs);
  assert.equal(first.rule.id, 'rust-index-membership-count');
  assert.equal(first.rule.strategy, 'algorithm');
  assert.ok(first.source.endsWith(filter.replaceAll('\n', '\r\n') + '\r\n'));
  assert.ok(!/(?<!\r)\n/.test(first.source));
  const second = collectionRule(text, { ...rs, name: 'keep', line: 10 });
  assert.equal(second.rule.id, 'rust-index-membership-filter');
  assert.ok(second.source.startsWith(count.replaceAll('\n', '\r\n')));
  assert.equal(collectionRule(first.source, rs), undefined);
  assert.equal(collectionRule(go, target).rule.id, 'go-index-membership-count');
  assert.ok(
    collectionRule(
      go.replace('probes, allowed', 'probes []int, allowed').replace('x == y', 'y == x'),
      target,
    ),
  );
  assert.ok(collectionRule(go.replace('hits := 0', 'var hits int'), target));
});

test('rejects stale targets, comments, literals, macros, unsupported types and changed loop semantics', () => {
  for (const [text, focus] of [
    [go, target],
    [count, rs],
  ]) {
    assert.equal(collectionRule(text, { ...focus, name: 'wrong' }), undefined);
    assert.equal(collectionRule(text, { ...focus, line: focus.line + 1 }), undefined);
    assert.equal(collectionRule(text, { ...focus, file: 'other.cpp' }), undefined);
    assert.equal(collectionRule(text + '\n' + text, focus), undefined);
  }
  for (const text of [
    '/* ' + count + ' */',
    'macro_rules! fake { () => { ' + count + ' } }',
    'const S: &str = r###"' + count + '"###;',
    count.replace('hits += 1;', 'hits += 1; // test'),
    count.replaceAll('i32', 'f32'),
    count.replace('i32', 'u32'),
    count.replace('allowed.contains', 'probes.contains'),
    count.replace('hits += 1;', 'hits += 2;'),
    count.replace('contains(x)', 'contains(&0)'),
    count.replace('let mut hits', 'let mut fa_membership'),
    count.replace('hits +=', 'println!("hi"); hits +='),
    count.replace('probes: &[', 'probes: &mut ['),
    count + '\ntype i32 = i64;',
    filter.replace('out.push(*x)', 'out.push(4)'),
  ])
    assert.equal(
      collectionRule(text, { ...rs, name: text.startsWith('fn keep') ? 'keep' : 'count' }),
      undefined,
      text,
    );
  for (const text of [
    go.replace('break', 'continue'),
    go.replace('break', ''),
    go.replace('hits++', 'hits++; fmt.Println(x)'),
    go.replace('[]int', '[]float64'),
    go.replace('[]int', '[]Custom'),
    go.replace('x == y', 'x == x'),
    go.replace('range allowed', 'range probes'),
    go.replace('hits++', 'hits++ // comment'),
    go.replace('hits++', 'y++'),
    go.replace('return hits', 'return 2'),
    'package main\nvar s = \`\n' + loop + '\n\`',
    go + '\nvar faPresent bool',
  ])
    assert.equal(collectionRule(text, target), undefined, text);
});

function check(compiler, focus, source, targets, expected) {
  const available = spawnSync(compiler, compiler === 'go' ? ['version'] : ['--version']).status === 0;
  test(
    compiler + ' builds both versions and preserves duplicate probes, empty inputs and extreme integers',
    { skip: !available && 'requires ' + compiler },
    (t) => {
      const cwd = mkdtempSync(join(tmpdir(), 'fa-rule-'));
      t.after(() => rmSync(cwd, { recursive: true, force: true, maxRetries: 4 }));
      const file = focus.file;
      function run(code) {
        writeFileSync(join(cwd, file), code);
        const exe = join(cwd, 'app' + (process.platform === 'win32' ? '.exe' : ''));
        const opts = { cwd, env: { ...process.env, GOWORK: 'off' }, encoding: 'utf8', timeout: 120_000 };
        const build = spawnSync(
          compiler,
          compiler === 'go' ? ['build', '-o', exe, file] : [file, '-o', exe],
          opts,
        );
        assert.equal(build.status, 0, build.error?.message ?? build.stderr);
        const result = spawnSync(exe, [], opts);
        assert.equal(result.status, 0, result.stderr);
        return result.stdout.trim().replaceAll('\r\n', '\n');
      }
      const before = run(source);
      assert.equal(before, expected);
      for (const f of targets) source = collectionRule(source, f).source;
      assert.equal(run(source), before);
    },
  );
}

check(
  'rustc',
  rs,
  count +
    '\n' +
    filter +
    `
fn main(){
  let probes = [4, -1, 4, 8, i32::MIN, i32::MAX];
  let allowed = [i32::MAX, 4, 4, i32::MIN, -1];
  println!("{} {:?}", count(&allowed,&probes),keep(&probes,&allowed));
  println!("{} {:?}", count(&[],&probes),keep(&[],&allowed));
}`,
  [{ ...rs, name: 'keep', line: 10 }, rs],
  '5 [4, -1, 4, -2147483648, 2147483647]\n0 []',
);

check(
  'go',
  target,
  go +
    `
func main(){
  probes := []int{4,-1,4,8,-2147483648,2147483647}
  allowed := []int{2147483647,4,4,-2147483648,-1}
  fmt.Println(count(probes,allowed),count([]int{},allowed),count(probes,nil),count(probes,probes))
}`,
  [target],
  '5 0 0 6',
);
