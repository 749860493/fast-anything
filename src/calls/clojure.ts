import type { Adapter, Binding, Shape } from './types.js';
import { clojureHelper } from './functional/clojure-runtime.js';

type Form = { name: string; start: number; end: number; line: number; children: Form[] };
type Definition = {
  binding: Binding;
  params: string[];
  kinds: string[];
  start: number;
  body: number;
  end: number;
};
const symbol = /^[A-Za-z_][A-Za-z0-9_!?-]*$/;
const hints = new Map<string, Shape>([
  ['^long', 'int'],
  ['^Long', 'int'],
  ['^Boolean', 'bool'],
  ['^clojure.lang.IPersistentVector', 'ints'],
  ['^clojure.lang.PersistentVector', 'ints'],
  ['^clojure.lang.IPersistentList', 'ints'],
  ['^clojure.lang.PersistentList', 'ints'],
]);

function argumentsOf(name: string, forms: Form[]) {
  const params: string[] = [],
    kinds: string[] = [],
    parameters: Shape[] = [];
  for (let i = 0; i < forms.length; i++) {
    const hint = forms[i]!.name.startsWith('^') ? forms[i++]!.name : undefined;
    const shape = hint ? hints.get(hint) : 'json';
    const id = forms[i]?.name;
    if (!shape || !id || !symbol.test(id) || id === name || params.includes(id) || params.length >= 20)
      return;
    params.push(id);
    parameters.push(shape);
    kinds.push(hint?.endsWith('List') ? 'list' : shape);
  }
  return { params, kinds, parameters };
}

// Reader syntax is intentionally narrow. Never search inside a quoted form,
// comment, string, discarded form or macro body for a declaration.
function forms(text: string) {
  const roots: Form[] = [],
    stack: Form[] = [];
  let i = 0,
    line = 1,
    count = 0;
  while (i < text.length) {
    const start = i,
      ch = text[i]!;
    if (/[,\s]/.test(ch)) {
      i++;
      if (ch === '\n') line++;
      continue;
    }
    if (ch === ';' || text.startsWith('#!', i)) {
      while (i < text.length && text[i] !== '\n') i++;
      continue;
    }
    if (')]}'.includes(ch)) {
      const open = stack.pop();
      if (!open || '([{'.indexOf(open.name) !== ')]}'.indexOf(ch)) return;
      open.end = ++i;
      continue;
    }
    if (++count > 200000 || stack.length > 128 || (!stack.length && ch !== '(')) return;
    if (ch === '\\' || text.startsWith('#_', i) || text.startsWith('#=', i)) return;
    const form: Form = { name: ch, start, end: 0, line, children: [] };
    (stack.at(-1)?.children ?? roots).push(form);
    if ('([{'.includes(ch)) {
      stack.push(form);
      i++;
      continue;
    }
    if (ch === '"') {
      i++;
      while (i < text.length && text[i] !== '"') {
        if (text[i] === '\n') line++;
        i += text[i] === '\\' ? 2 : 1;
      }
      if (i >= text.length) return;
      i++;
    } else {
      while (i < text.length && !/[\s,;()\[\]{}"]/.test(text[i]!)) i++;
      form.name = text.slice(start, i);
    }
    form.end = i;
  }
  return stack.length ? undefined : roots;
}

function inspect(text: string, file: string): Definition[] {
  if (!file.endsWith('.clj') || text.length > 2 * 1024 * 1024 || text.includes('faCallsV4')) return [];
  const roots = forms(text);
  if (!roots) return [];
  const names = new Map<string, number>(),
    sites: Definition[] = [];
  let ns = '';
  for (const form of roots) {
    const [head, id, ...tail] = form.children;
    if (!head || !id) continue;
    if (head.name === 'ns') {
      if (ns || form !== roots[0] || text.slice(form.start, form.end).includes(':refer-clojure')) return [];
      ns = id.name + '/';
      continue;
    }
    if (['in-ns', 'declare', 'intern'].includes(head.name)) return [];
    if (!['defn', 'defn-', 'def', 'defonce', 'defmacro', 'defmulti'].includes(head.name)) continue;
    if (id.name.startsWith('^')) return [];
    const name = id.name;
    names.set(name, (names.get(name) ?? 0) + 1);
    if (head.name !== 'defn' || !symbol.test(name) || name === 'main') continue;
    const args = tail[0]?.name === '"' ? tail[1] : tail[0];
    if (args?.name !== '[' || tail.at(-1) === args || tail[tail.indexOf(args) + 1]?.name === '{') continue;
    const parsed = argumentsOf(name, args.children);
    if (!parsed) continue;
    const { params, parameters, kinds } = parsed;
    const binding = {
      name,
      line: form.line,
      parameters,
      signature: ns + name + '[' + args.children.map((t) => t.name).join(' ') + ']',
    };
    sites.push({ binding, params, kinds, start: form.start, body: args.end, end: form.end - 1 });
  }
  return sites.filter((t) => names.get(t.binding.name) === 1);
}

export const clojure: Adapter = {
  languages: ['clojure'],
  discover(text, file) {
    return inspect(text, file).map((t) => t.binding);
  },
  instrument(text, file, target, mode) {
    const site = inspect(text, file).find(
      ({ binding: b }) =>
        b.name === target.name &&
        b.line === target.line &&
        b.signature === target.signature &&
        b.parameters.join() === target.parameters.join() &&
        !target.parameterLengths,
    );
    if (!site) return;
    const { binding, params, start, body, end } = site;
    const args = params.join(' ');
    const kinds = '[' + site.kinds.map((k) => ':' + k).join(' ') + ']';
    const replayArgs = params.map((_, i) => '(clojure.core/nth faCallsV4Args ' + i + ')').join(' ');
    const entry =
      mode === 'record'
        ? `
  (if (faCallsV4Claim)
    (try
      (clojure.core/let [faCallsV4Before (faCallsV4Capture [${args}] ${kinds})
            faCallsV4Start (java.lang.System/nanoTime)
            faCallsV4Value (${binding.name} ${args})]
        (faCallsV4Save faCallsV4Before faCallsV4Value (clojure.core/- (java.lang.System/nanoTime) faCallsV4Start))
        faCallsV4Value)
      (finally (clojure.core/reset! faCallsV4Busy false)))`
        : String.raw`
  (if (clojure.core/compare-and-set! faCallsV4Busy false true)
    (try
      (clojure.core/with-open [faCallsV4In (java.io.BufferedReader. (java.io.InputStreamReader.
        (java.io.FileInputStream. (java.lang.System/getenv "FAST_ANYTHING_INPUT")) "UTF-8"))]
        (clojure.core/doseq [faCallsV4Line (clojure.core/line-seq faCallsV4In)]
          (clojure.core/let [faCallsV4Args (faCallsV4Typed ${kinds} (faCallsV4Read faCallsV4Line ${params.length}) true)
                faCallsV4Value (${binding.name} ${replayArgs})]
            (faCallsV4Append (clojure.core/str "{\"value\":" (faCallsV4Json faCallsV4Value false)
              ",\"after\":" (faCallsV4ArgsJson faCallsV4Args) "}")))))
      (java.lang.System/exit 0)
      (catch java.lang.Throwable faCallsV4Error (java.lang.System/exit 2)))`;
    return (
      text.slice(0, start) +
      clojureHelper(mode) +
      '\n' +
      text.slice(start, body) +
      entry +
      '\n    (do\n' +
      text.slice(body, end) +
      '\n    ))' +
      text.slice(end)
    );
  },
};
