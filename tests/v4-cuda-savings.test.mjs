import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { cudaSavings } from '../dist/cuda.js';

const read = (path) => readFileSync(new URL('../' + path, import.meta.url), 'utf8').replace(/\r\n/g, '\n');
const example = read('examples/v4-gpu/app.cu');
const kernel = (source) => /__global__[\s\S]*?\n}/.exec(source)[0];
function floating(type) {
  return example
    .replaceAll('int *', type + ' *')
    .replaceAll('sizeof(int)', 'sizeof(' + type + ')')
    .replaceAll('vector<int>', 'vector<' + type + '>')
    .replace('left[i] * 3 + (right[i] >> 4)', 'left[i] * right[i]')
    .replace('1 << 23', '1 << 19')
    .replace('round < 32', 'round < 4')
    .replace('output[i] ^ (input[i] * 3 + (input[i] >> 4))', '(output[i] != input[i] * input[i])')
    .replace('output[i] ^ i', 'static_cast<unsigned>(output[i]) ^ i');
}
test('identical float and double uploads keep the original floating point kernel', () => {
  for (const type of ['float', 'double']) {
    const src = floating(type);
    const hit = cudaSavings(src);
    assert.ok(hit, type);
    assert.equal(kernel(hit.source), kernel(src));
    assert.equal(cudaSavings(src.replace(type + ' *right', 'int *right')), undefined);
  }
});

test('the duplicate upload is removed and the kernel is untouched', () => {
  const found = cudaSavings(example);
  assert.ok(found);
  assert.equal(found.rule.id, 'cuda-buffer');
  assert.match(example.split('\n')[found.rule.line - 1], /cudaMalloc\(&right/);
  assert.equal(found.source.split('\n').length, example.split('\n').length - 4);
  assert.equal(kernel(found.source), kernel(example));
  assert.match(found.source, />>>\(left, left, result, count\);/);
  assert.doesNotMatch(found.source, /int \*right = nullptr|&right|cudaMemcpy\(right|cudaFree\(right/);
  assert.equal(cudaSavings(found.source), undefined);
});

test('CRLF sources keep their line endings', () => {
  const found = cudaSavings(example.replace(/\n/g, '\r\n'));
  assert.equal(found?.source, cudaSavings(example).source.replace(/\n/g, '\r\n'));
});

test('an unrelated CUDA program is declined', () => {
  assert.equal(cudaSavings(read('examples/cuda/app.cu')), undefined);
});

const left = 'check(cudaMemcpy(left, input.data(), bytes, cudaMemcpyHostToDevice));';
const right = 'check(cudaMemcpy(right, input.data(), bytes, cudaMemcpyHostToDevice));';
const free = 'check(cudaFree(right));';
const declined = {
  'writable input': ['const int *__restrict__ right', 'int *__restrict__ right'],
  'cast in the kernel': ['out[i] = left[i]', 'out[i] = ((int *)right)[i]++ + left[i]'],
  'call in the kernel': ['(right[i] >> 4)', 'touch(right + i)'],
  'different host sources': [right, right.replace('input.data()', 'output.data()')],
  'partial second upload': [right, right.replace('bytes', 'bytes / 2')],
  'different allocation sizes': ['cudaMalloc(&right, bytes)', 'cudaMalloc(&right, capacity)'],
  'host write between uploads': [left, left + '\n        input[0] += 1;'],
  'size changes during setup': ['check(cudaMalloc(&result, bytes));', 'bytes /= 2;'],
  'second buffer read back': [
    free,
    'check(cudaMemcpy(output.data(), right, bytes, cudaMemcpyDeviceToHost));\n        ' + free,
  ],
  'alias of the first buffer': [right, right + '\n        int *alias = left;'],
  'conditional free': [free, 'if (round) ' + free],
  'shared declaration': ['int *left = nullptr;\n        int *right', 'int *left = nullptr, *right'],
  'wrapper with a side effect': ['if (status', 'std::puts("call");\n    if (status'],
  macro: ['#include <vector>', '#include <vector>\n#define cudaFree release'],
  'local header': ['#include <vector>', '#include <vector>\n#include "kernels.h"'],
  stream: ['int main() {', 'static cudaStream_t stream;\nint main() {'],
  'continued line comment': ['input[round] += 1;', '// note \\\n        input[round] += 1;'],
};

for (const [name, [from, to]] of Object.entries(declined))
  test(`declines ${name}`, () => {
    const changed = example.replace(from, () => to);
    assert.notEqual(changed, example);
    assert.equal(cudaSavings(changed), undefined);
  });

const succeeds = (command, args) => spawnSync(command, args, { encoding: 'utf8' }).status === 0;

for (const type of ['int', 'float', 'double'])
  test(type + ' builds print the same validated checksum', { timeout: 300_000 }, (t) => {
    const source = type === 'int' ? example : floating(type);
    if (!succeeds('nvcc', ['--version'])) return t.skip('nvcc is not on PATH');
    const dir = mkdtempSync(join(tmpdir(), 'fa-cuda-'));
    t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5 }));
    const build = (name, source) => {
      writeFileSync(join(dir, name + '.cu'), source);
      const args = ['-O2', name + '.cu', '-o', name + '.exe'];
      return spawnSync('nvcc', args, { cwd: dir, encoding: 'utf8' });
    };
    const base = build('base', source);
    if (/cannot find compiler/i.test(base.stdout + base.stderr)) return t.skip('nvcc has no host compiler');
    assert.equal(base.status, 0, base.stdout + base.stderr);
    const trial = build('trial', cudaSavings(source).source);
    assert.equal(trial.status, 0, trial.stdout + trial.stderr);
    if (!succeeds('nvidia-smi', ['-L'])) return t.skip('Built both, but no NVIDIA device is visible');
    const [before, after] = ['base', 'trial'].map((name) =>
      spawnSync(join(dir, name + '.exe'), [], { encoding: 'utf8', timeout: 60_000 }),
    );
    assert.equal(before.status, 0, before.stderr);
    assert.equal(after.status, 0, after.stderr);
    assert.match(before.stdout, /^\d+\r?\n$/);
    assert.equal(after.stdout, before.stdout);
  });
