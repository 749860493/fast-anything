import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { racket } from '../dist/calls/racket.js';
import { scheme } from '../dist/calls/scheme.js';
import { lisp } from '../dist/calls/lisp.js';
import { answers, compare, records, suite, verifyBaseline } from '../dist/calls/evidence.js';

const runtimes = [
  {
    adapter: racket,
    file: 'main.rkt',
    commands: ['racket'],
    args: [],
    header: '#lang racket/base\n',
    source: `(define (work xs n)
  (define total (+ n (apply + xs)))
  (list total n))
(display (work '(4 5) -3))`,
    expected: '(6 -3)',
    edit: ['total n', 'n n'],
    result: [6, -3],
    unsupported: [
      '(define work (lambda (x) x))',
      '(define (work [x 1]) x)',
      '(define (work x) x)\n(define work (lambda (x) x))',
    ],
  },
  {
    adapter: scheme,
    file: 'main.scm',
    commands: ['scheme', 'chezscheme'],
    args: ['--script'],
    header: '',
    source: `(define (work xs n)
  (when (pair? xs) (set-car! xs (+ n (car xs))))
  n)
(display (work (list 4 5) -3))`,
    expected: '-3',
    edit: ['(+ n (car xs))', '(car xs)'],
    result: -3,
    unsupported: [
      '(define (work x . rest) x)',
      '(define (work x) x) (set! work (lambda (x) x))',
      '(let () (define (work x) x) (work 1))',
    ],
  },
  {
    adapter: lisp,
    file: 'main.lisp',
    commands: ['sbcl'],
    args: ['--script'],
    header: '',
    source: `(defun work (xs n)
  "Leave the return value unchanged."
  (declare (type integer n))
  (when xs (incf (car xs) n))
  n)
(princ (work (list 4 5) -3))`,
    expected: '-3',
    edit: ['(incf (car xs) n)', '(incf (car xs) 0)'],
    result: -3,
    unsupported: [
      '(defun work (x &optional y) x)',
      '(defun work (x) x) (defun WORK (&rest x) x)',
      '(defun work (x) x) (flet ((work (x) x)) (work 2))',
      '(in-package :test) (defun work (x) x)',
    ],
  },
];

function run(t, rt, source, input, fail = false) {
  const { adapter, file, command, args } = rt;
  const [binding, ...rest] = adapter.discover(source, file);
  assert.ok(binding);
  assert.deepEqual(rest, []);
  const code = adapter.instrument(source, file, binding, input === undefined ? 'record' : 'replay');
  assert.ok(code && code !== source);
  const root = mkdtempSync(join(tmpdir(), 'fa lists '));
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 4 }));
  const output = join(root, 'output.jsonl'),
    payload = join(root, 'input.jsonl');
  writeFileSync(join(root, file), code);
  if (input !== undefined) writeFileSync(payload, input);
  const r = spawnSync(command, [...args, file], {
    cwd: root,
    windowsHide: true,
    encoding: 'utf8',
    timeout: 30000,
    env: { ...process.env, FAST_ANYTHING_INPUT: payload, FAST_ANYTHING_OUTPUT: output },
  });
  assert.ifError(r.error);
  assert.equal(r.status, fail ? 86 : 0, r.stderr);
  assert.equal(r.stderr, '');
  if (input !== undefined) assert.equal(r.stdout, '');
  const data = existsSync(output) ? readFileSync(output, 'utf8') : '';
  if (fail) assert.equal(data, '');
  return { binding, stdout: r.stdout.trim(), data };
}

for (const rt of runtimes) {
  const { adapter, file, header } = rt;
  const lang = adapter.languages[0];
  const common = adapter === lisp;
  const def = common ? '(defun work (x) x)' : '(define (work x) x)';
  rt.command = rt.commands.find((c) => {
    const r = spawnSync(c, adapter === scheme ? ['-q'] : ['--version'], {
      input: '(display (scheme-version))\n',
      windowsHide: true,
      timeout: 10000,
      encoding: 'utf8',
    });
    return r.status === 0 && (adapter !== scheme || /Chez Scheme/.test(r.stdout));
  });
  const check = (title, body) =>
    test(lang + ' · ' + title, { skip: rt.command ? false : 'Requires ' + lang }, body);

  test(lang + ' · only unique ordinary top-level definitions are eligible', () => {
    for (const text of [
      ...rt.unsupported,
      "'" + def,
      '#;' + def,
      '#.' + def,
      '; ' + def,
      '#| ' + def + ' |#',
      '(quote ' + def + ')',
      def + '\n' + def,
      def.slice(0, -1),
    ])
      assert.deepEqual(adapter.discover(header + text, file), [], text);
    const source = (header + '; ignored\n#| comment |#\n' + def).replaceAll('\n', '\r\n');
    const [binding] = adapter.discover(source, file);
    assert.equal(binding.name, 'work');
    assert.equal(binding.line, header ? 4 : 3);
    const changed = adapter.instrument(source, file, binding, 'record');
    assert.doesNotMatch(changed, /(?<!\r)\n/);
    assert.equal(adapter.instrument(source, file, { ...binding, signature: 'other' }, 'record'), undefined);
  });

  check('checks full calls and detects changes in results or caller-visible list updates', (t) => {
    const source = header + rt.source;
    const captured = run(t, rt, source);
    assert.equal(captured.stdout, rt.expected);
    const rows = records(captured.data, captured.binding);
    assert.deepEqual(rows, [
      { args: [[4, 5], -3], value: rt.result, after: [adapter === racket ? [4, 5] : [1, 5], -3] },
    ]);
    const cases = suite(captured.binding, rows);
    assert.ok(cases.inputs.some((args) => args[0].length === 0));
    const baseline = answers(run(t, rt, source, cases.payload).data, cases, true);
    verifyBaseline(rows, cases, baseline);
    const candidate = answers(run(t, rt, source.replace(...rt.edit), cases.payload).data, cases, false);
    assert.throws(
      () => compare(baseline, candidate),
      adapter === racket ? /return value/ : /argument mutation/,
    );
  });

  check(
    'replays recursion in order, rejects malformed input and never passes data to the language reader',
    (t) => {
      const source =
        header +
        (common
          ? '(defun total (n) (if (< n 1) 0 (+ n (total (- n 1)))))\n(princ (total 3))'
          : '(define (total n) (if (< n 1) 0 (+ n (total (- n 1)))))\n(display (total 3))');
      const rows = run(t, rt, source, '[4]\r\n[0]\r\n[-1]\r\n')
        .data.trim()
        .split('\n')
        .map((l) => JSON.parse(l));
      assert.deepEqual(rows, [
        { after: [4], value: 10 },
        { after: [0], value: 0 },
        { after: [-1], value: 0 },
      ]);
      for (const bad of ['[#.(exit 0)]\n', '[1,2]\n', '[9007199254740992]\n', '[[1,]]\n'])
        run(t, rt, source, bad, true);
    },
  );

  check('skips unsupported calls, caps capture and encodes exact wide integer results', (t) => {
    const source =
      header +
      (common
        ? '(defun wide (x) (if x 9007199254740993 0))\n(wide "x") (wide 9007199254740992) (wide 1.5)\n(dotimes (i 20) (wide i))\n(princ 1)'
        : '(define (wide x) 9007199254740993)\n(for-each wide (list "x" 9007199254740992 1.5))\n(do ((i 0 (+ i 1))) ((= i 20) (display 1)) (wide i))');
    const capture = run(t, rt, source);
    assert.equal(capture.stdout, '1');
    assert.deepEqual(
      records(capture.data, capture.binding).map((r) => r.args),
      Array.from({ length: 16 }, (_, i) => [i]),
    );
    const out = run(t, rt, source, '[1]\n');
    assert.deepEqual(JSON.parse(out.data), { value: '9007199254740993', after: [1] });
  });
}
