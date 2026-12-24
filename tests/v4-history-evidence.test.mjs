import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { verifyEvidence } from '../scripts/qa/history/evidence.mjs';
import { markdown, render } from '../scripts/qa/history/render.mjs';
import { digest } from '../scripts/qa/history/identity.mjs';

const original = readFileSync(new URL('../docs/benchmarks/v4-history.json', import.meta.url), 'utf8');
const read = () => JSON.parse(original);
const find = (data, id, kind = 'history', index = 0) =>
  data.rounds[index].records.find((e) => e.id === id && e.kind === kind);
function invalid(change) {
  const data = read();
  change(data);
  assert.throws(() => verifyEvidence(data), assert.AssertionError);
}

test('the offline PR report reproduces every case and the exact evidence digest', () => {
  const data = read();
  const counts = verifyEvidence(data);
  const html = readFileSync(new URL('../docs/benchmarks/v4-history.html', import.meta.url), 'utf8');
  assert.ok(html === render(data, counts), 'Run the history report builder to refresh the page');
  assert.ok(html.includes(digest(original)));
  assert.equal(
    markdown(data, counts),
    readFileSync(new URL('../docs/benchmarks/v4-history.md', import.meta.url), 'utf8'),
  );
  assert.doesNotMatch(html, /<script\b|(?:src|href)="(?:https?:)?\/\/(?!github\.com\/)/i);
  for (const { repo, pr } of data.sources)
    assert.ok(html.includes('https://github.com/' + repo + '/pull/' + pr));
  for (const { controls } of counts)
    assert.equal(
      Object.values(controls).reduce((a, b) => a + b),
      11,
    );
  for (const round of data.rounds)
    assert.equal(
      round.records.filter((r) => r.kind === 'semantics' && r.report.status === 'mismatch').length,
      2,
    );
  assert.ok(
    html.includes('Automatic patches offered') &&
      html.includes('Agent edit') &&
      html.includes('V4 automatic edit'),
  );
});

test('the history verifier rejects missing controls, altered readings and mixed builds', () => {
  invalid((data) => {
    data.rounds[1].records.pop();
  });
  invalid((data) => {
    data.rounds[0].machine.order.reverse();
  });
  invalid((data) => {
    data.rounds[0].machine.workerSha256 = '0'.repeat(64);
  });
  invalid((data) => {
    data.repairs[1].build.distributionSha256 = '0'.repeat(64);
  });
  invalid((data) => {
    find(data, 'zod-lazy').report.checks[0].rows[1].before += 4096;
  });
  invalid((data) => {
    find(data, 'zod-lazy').report.checks[0].rows[0].samples.control.pop();
  });
  invalid((data) => {
    find(data, 'debug-440', 'control').report.checks[0].rows[1].limit = 0.5;
  });
  invalid((data) => {
    find(data, 'vscode').report.checks[0].rows[0].change = 0;
  });
  invalid((data) => {
    find(data, 'cache-origin').report.checks[0].rows[0].samples.base[1] = -1;
  });
  invalid((data) => {
    find(data, 'debug-440', 'control').report.checks[0].rows[0].samples.base[0] = null;
  });
});

test('the report requires actual output differences, recorded tests and independent patch checks', () => {
  invalid((data) => {
    find(data, 'debug-440', 'semantics').report.status = 'pass';
  });
  invalid((data) => {
    find(data, 'cache-origin', 'semantics').report.checks[0].rows = [{}];
  });
  invalid((data) => {
    find(data, 'vscode').report.checks[0].observed.stdout = 'empty';
  });
  invalid((data) => {
    find(data, 'cache-batch').report.checks[0].testCounts.after = 0;
  });
  invalid((data) => {
    data.repairs[0].timing.recheck.agrees = false;
  });
  invalid((data) => {
    data.repairs[0].replay.heldOut = 0;
  });
  invalid((data) => {
    data.repeats[0].before = '1'.repeat(64);
  });
  invalid((data) => {
    data.repeats[1].started = data.repairs[1].started;
  });
  invalid((data) => {
    data.repeats.pop();
  });
  invalid((data) => {
    data.repairs[1].author = 'builtin';
  });
  invalid((data) => {
    data.repairs[1].replay.capture.tests = 'failed';
  });
  invalid((data) => {
    data.repairs[1].timing.resources.memory.after *= 2;
  });
  invalid((data) => {
    data.repairs[1].validation.comparisons--;
  });
  invalid((data) => {
    data.repairs[0].validation.parses--;
  });
});

test('the history study cannot export local paths or command logs', () => {
  invalid((data) => {
    find(data, 'debug-440').report.extra = 'C:\\Users\\Example';
  });
  invalid((data) => {
    find(data, 'cache-batch').report.extra = '/home/example';
  });
  invalid((data) => {
    find(data, 'vscode').report.stderr = 'untrusted';
  });
  invalid((data) => {
    find(data, 'zod-release').report.env = {};
  });
});
