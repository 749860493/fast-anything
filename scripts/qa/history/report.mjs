// Build the offline report only from two completed, reversed rounds and both patch proofs.
import assert from 'node:assert/strict';
import { readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { sources, verifyEvidence } from './evidence.mjs';
import { markdown, render } from './render.mjs';

const root = resolve(import.meta.dirname, '../../..');
const base = join(root, 'docs/benchmarks/v4-history');
const read = (file) => JSON.parse(readFileSync(file, 'utf8'));
const folder = (name, kind) => {
  assert.ok(
    new RegExp('^' + kind + '-[a-zA-Z0-9]{6}$').test(name),
    'Expected a single ' + kind + ' directory name',
  );
  return join(root, 'target/histories-v4', name);
};
function round(name) {
  const dir = folder(name, 'review');
  const machine = read(join(dir, 'machine.json'));
  const records = readdirSync(dir)
    .filter((name) => name.endsWith('.json') && name !== 'machine.json')
    .sort()
    .map((file) => {
      const row = read(join(dir, file));
      assert.equal(file, row.id + '-' + row.kind + '.json');
      return row;
    });
  return { machine, records };
}
function assemble([first, second, fixes, confirmation]) {
  const trials = (dir) =>
    ['zod', 'vscode'].map((name) => read(join(folder(dir, 'repairs'), name + '-summary.json')));
  return {
    schema: 1,
    sources,
    rounds: [first, second].map(round),
    repairs: trials(fixes),
    repeats: trials(confirmation),
  };
}

const { values, positionals } = parseArgs({
  options: { write: { type: 'boolean' }, verify: { type: 'boolean' } },
  allowPositionals: true,
});
assert.ok(
  values.write !== values.verify && positionals.length === (values.write ? 4 : 0),
  'Use --verify or --write review-FIRST review-SECOND repairs-FIRST repairs-SECOND',
);
const data = values.write ? assemble(positionals) : read(base + '.json');
const counts = verifyEvidence(data);
const html = render(data, counts);
const summary = markdown(data, counts);
const serialized = JSON.stringify(data, null, 2) + '\n';
if (values.write) {
  writeFileSync(base + '.json', serialized);
  writeFileSync(base + '.html', html);
  writeFileSync(base + '.md', summary);
} else {
  assert.ok(
    serialized === readFileSync(base + '.json', 'utf8'),
    'Unexpected evidence encoding or formatting.',
  );
  assert.ok(summary === readFileSync(base + '.md', 'utf8'), 'History summary is out of sync.');
  assert.ok(
    html === readFileSync(base + '.html', 'utf8'),
    'History page is out of sync with its evidence.',
  );
}
console.log(
  'Verified 2 rounds, 14 historical reviews, 22 unchanged workload controls, 4 behavior checks and 4 optimization trials.',
);
for (const [i, r] of counts.entries())
  console.log(
    'Round',
    i + 1,
    'unchanged workloads',
    r.controls,
    'exact recount differences',
    r.disagreements,
  );
