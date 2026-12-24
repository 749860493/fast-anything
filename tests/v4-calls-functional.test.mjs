import { test } from 'node:test';
import { strict as assert } from 'node:assert';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { clojure } from '../dist/calls/clojure.js';
import { erlang } from '../dist/calls/erlang.js';
import { elixir } from '../dist/calls/elixir.js';

const clj = `(ns sample)
; (defn fake [x] x)
(defn score "Check list identity" [^clojure.lang.IPersistentList xs ^long n ^Boolean b]
  (cond (not (list? xs)) (throw (Exception.))
        (= n -99) (throw (Exception.))
        (= n 2) (score xs 1 b)
        (= n 1) Long/MAX_VALUE
        (= n 7) xs
        b (+ (reduce + xs) n)
        :else 0))
(score (list) 9007199254740992 false)
(dotimes [_ 20] (assert (= Long/MAX_VALUE (score (list -3 1) 2 true))))
(println "done")`;

const erl = `-module(sample).
-export([main/0, score/4]).
% fake(Y) -> Y.
score(Xs, N, B, S) when is_list(Xs), is_integer(N), is_boolean(B), is_binary(S) ->
  case N of
    -99 -> error(oops);
    2 -> score(Xs,1,B,S);
    1 -> 9223372036854775807;
    7 -> S;
    _ when B -> lists:sum(Xs)+N;
    _ -> 0
  end.
main() ->
  score([],9007199254740992,false,<<>>),
  [9223372036854775807 = score([-3,1],2,true,<<"label">>) || _ <- lists:seq(1,20)],
  io:format("done~n").`;

const ex = `defmodule Sample do
  # def fake(x), do: x
  def score(xs,n,b,s) when is_list(xs) and is_integer(n) and is_boolean(b) and is_binary(s) do
    case n do
      -99 -> raise "oops"
      2 -> score(xs,1,b,s)
      1 -> 9223372036854775807
      7 -> s
      _ when b -> Enum.sum(xs)+n
      _ -> 0
    end
  end
end
Sample.score([],9007199254740992,false,"")
for _ <- 1..20, do: 9223372036854775807 = Sample.score([-3,1],2,true,"label")
IO.puts("done")`;

test('functional adapters reject private, quoted, conditional and ambiguous declarations', () => {
  const mod = (body) => 'defmodule App do\n' + body + '\nend';
  const module = (body) => '-module(app).\n-export([f/1]).\n' + body;
  for (const [adapter, file, sources] of [
    [
      clojure,
      'sample.clj',
      [
        '(defn- f [x] x)',
        '(defn f ([x] x) ([x y] y))',
        '(defn f [x & more] x)',
        '(defn f [x] x) (def f 3)',
        '(defn f [f] f)',
        '(defn f [[x]] x)',
        '(defn f [x] {:pre [(pos? x)]} x)',
        '(comment (defn f [x] x))',
        "'(defn f [x] x)",
        '#_ (defn f [x] x)',
        '(defn f [x] x',
      ],
    ],
    [
      erlang,
      'sample.erl',
      [
        '-module(app). f(X) -> X.',
        module('f(0) -> 0; f(X) -> X.'),
        module('f(X) -> X; f(0) -> 0.'),
        module('f(X) -> X. f(X,Y) -> X+Y.'),
        module('f(_) -> 0.'),
        module('f({X}) -> X.'),
        module('f(X) when X > 0 -> X.'),
        module('-ifdef(TEST).\nf(X) -> X.\n-endif.'),
        module('g() -> "f(X) -> X.".'),
        module('f(X) -> X'),
      ],
    ],
    [
      elixir,
      'sample.exs',
      [
        mod('defp f(x), do: x'),
        mod('def f(x), do: x\ndef f(x,y), do: x+y'),
        mod('def f(0), do: 0\ndef f(x), do: x'),
        mod('def f({x}), do: x'),
        mod('def f(f), do: f'),
        mod('if true do\ndef f(x), do: x\nend'),
        mod('quote do\ndef f(x), do: x\nend'),
        mod('def f(x) when x > 0, do: x'),
        mod('@doc """\ndef f(x), do: x\n"""'),
        mod('def f(x) do\n x'),
      ],
    ],
  ])
    for (const source of sources) assert.deepEqual(adapter.discover(source, file), [], source);
});

test('accepts unguarded public functions and preserves simple vector and scalar names', () => {
  for (const [adapter, file, source] of [
    [clojure, 'x.clj', '(defn add-all [xs n] (+ (reduce + xs) n))'],
    [elixir, 'x.ex', 'defmodule X do\n  def add_all(xs,n), do: Enum.sum(xs)+n\nend'],
    [erlang, 'x.erl', '-module(x). -export([add_all/2]). add_all(Xs,N) -> lists:sum(Xs)+N.'],
  ]) {
    const [binding] = adapter.discover(source, file);
    assert.deepEqual(binding.parameters, ['json', 'json']);
    assert.ok(adapter.instrument(source, file, binding, 'replay'));
    assert.equal(
      adapter.instrument(source, file, { ...binding, parameters: ['int', 'int'] }, 'replay'),
      undefined,
    );
  }
});

function tools(adapter, file, run) {
  const home = process.env.FAST_ANYTHING_FUNCTIONAL_HOME;
  const exe = process.platform === 'win32' ? '.exe' : '';
  if (adapter === clojure) {
    const cp = home ? join(home, 'clojure', '*') : process.env.CLASSPATH;
    if (cp && /clojure/i.test(cp) && run('java', ['-version']).status === 0) {
      return { start: ['java', ['-cp', cp, 'clojure.main', file]] };
    }
    if (!home && run('clojure', ['-e', '(clojure-version)']).status === 0)
      return { start: ['clojure', [file]] };
    return;
  }
  const bin = home ? join(home, 'otp_win64_28.3', 'bin') : '';
  const erlTool = join(bin, 'erl' + exe);
  const flags = ['+S', '2:2', '+A', '1', '-noshell'];
  if (
    run(erlTool, [
      ...flags,
      '-eval',
      'case code:ensure_loaded(json) of {module,json} -> halt(0); _ -> halt(1) end.',
    ]).status !== 0
  )
    return;
  if (adapter === erlang) {
    const compiler = join(bin, 'erlc' + exe);
    if (run(compiler, ['-help']).error) return;
    return {
      compile: [compiler, ['-Werror', file]],
      start: [erlTool, [...flags, '-s', 'sample', 'main', '-s', 'init', 'stop']],
    };
  }
  if (home) {
    const lib = join(home, 'elixir-otp-28', 'lib');
    return {
      start: [
        erlTool,
        [
          ...flags,
          '-elixir_root',
          lib,
          '-pa',
          join(lib, 'elixir', 'ebin'),
          '-s',
          'elixir',
          'start_cli',
          '-extra',
          file,
        ],
      ],
    };
  }
  if (run('elixir', ['--version']).status === 0) return { start: ['elixir', [file]] };
}

for (const [adapter, file, text] of [
  [clojure, 'sample.clj', clj],
  [erlang, 'sample.erl', erl],
  [elixir, 'sample.exs', ex],
]) {
  test(file + ' captures recursive calls once and checks replay inputs before evaluation', (t) => {
    const [binding, ...rest] = adapter.discover(text, file);
    const beam = adapter !== clojure;
    assert.deepEqual(rest, []);
    assert.equal(binding.name, 'score');
    assert.deepEqual(
      binding.parameters,
      beam ? ['ints', 'int', 'bool', 'string'] : ['ints', 'int', 'bool'],
    );
    const target = fileURLToPath(new URL('../target', import.meta.url));
    mkdirSync(target, { recursive: true });
    const cwd = mkdtempSync(join(target, 'functional-calls-'));
    t.after(() => rmSync(cwd, { recursive: true, force: true, maxRetries: 5 }));
    const input = join(cwd, 'in.jsonl'),
      output = join(cwd, 'out.jsonl');
    const env = {
      ...process.env,
      FAST_ANYTHING_INPUT: input,
      FAST_ANYTHING_OUTPUT: output,
      ERL_CRASH_DUMP: join(cwd, 'erl_crash.dump'),
    };
    const run = (cmd, args) => spawnSync(cmd, args, { cwd, env, encoding: 'utf8', timeout: 90000 });
    const tc = tools(adapter, file, run);
    if (!tc) return t.skip('Runtime unavailable');
    function build(mode) {
      const instrumented = adapter.instrument(text, file, binding, mode);
      assert.equal(adapter.instrument(instrumented, file, binding, mode), undefined);
      writeFileSync(join(cwd, file), instrumented);
      if (tc.compile) {
        const result = run(...tc.compile);
        assert.equal(result.status, 0, result.stdout + result.stderr);
      }
    }
    function execute(status, stdout = '') {
      writeFileSync(output, '');
      const result = run(...tc.start);
      assert.equal(result.status, status, result.stdout + result.stderr);
      assert.equal(result.stdout.trim(), stdout);
      assert.equal(result.stderr, '');
      return readFileSync(output, 'utf8')
        .trim()
        .split('\n')
        .filter(Boolean)
        .map((s) => JSON.parse(s));
    }
    build('record');
    const inputs = (xs, n, b, s = 'label') => (beam ? [xs, n, b, s] : [xs, n, b]);
    const args = inputs([-3, 1], 2, true);
    const expected = { value: '9223372036854775807', after: args };
    const rows = execute(0, 'done');
    assert.equal(rows.length, 16);
    for (const { ns, ...row } of rows) {
      assert.ok(Number.isSafeInteger(ns) && ns >= 0);
      assert.deepEqual(row, { args, ...expected });
    }
    build('replay');
    const empty = inputs([], 0, false, '');
    const negative = inputs([-3, 1], -2, true);
    const payload = 'a "quote" \\ tab\t line\n Ω🙂\0';
    const extra = inputs([4, 3, 2], 7, true, payload);
    writeFileSync(input, [args, empty, negative, extra].map((x) => JSON.stringify(x)).join('\n') + '\n');
    assert.deepEqual(execute(0), [
      expected,
      { value: 0, after: empty },
      { value: -4, after: negative },
      { value: beam ? payload : extra[0], after: extra },
    ]);
    for (const bad of [
      '[1]',
      JSON.stringify(empty.with(1, -99)),
      JSON.stringify(empty.with(1, Number.MAX_SAFE_INTEGER + 1)),
      JSON.stringify(empty.with(0, [null])),
      '[#=(+ 1 1),0,false]',
    ]) {
      writeFileSync(input, bad + '\n');
      assert.deepEqual(execute(2), []);
    }
  });
}
