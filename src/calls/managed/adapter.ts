import type { Adapter, Binding, ProbeMode, Shape } from '../types.js';
import { lex, type Language, type Token } from './lex.js';

const shapes: Record<string, Shape> = {
  int: 'int',
  long: 'int',
  uint: 'uint',
  ulong: 'uint',
  boolean: 'bool',
  bool: 'bool',
  String: 'string',
  string: 'string',
  'int[]': 'ints',
  'long[]': 'ints',
  'uint[]': 'uints',
  'ulong[]': 'uints',
  'String[]': 'strings',
  'string[]': 'strings',
  Int: 'int',
  Long: 'int',
  Boolean: 'bool',
  IntArray: 'ints',
  LongArray: 'ints',
  'Array<String>': 'strings',
  'List<String>': 'strings',
  'List<Int>': 'ints',
};
const types = {
  java: new Set(['int', 'long', 'boolean', 'String', 'int[]', 'long[]', 'String[]']),
  csharp: new Set([
    'int',
    'long',
    'uint',
    'ulong',
    'bool',
    'string',
    'int[]',
    'long[]',
    'uint[]',
    'ulong[]',
    'string[]',
  ]),
  kotlin: new Set([
    'Int',
    'Long',
    'Boolean',
    'String',
    'IntArray',
    'LongArray',
    'Array<String>',
    'List<String>',
    'List<Int>',
  ]),
};
type Parameter = { type: string; name: string };
export type Method = {
  binding: Binding;
  params: Parameter[];
  unit: boolean;
  result: string;
  topLevel: boolean;
};
type Declaration = Method & { open: number; end: number; expression?: string };
type Probe = (method: Method, mode: ProbeMode) => { entry: string; helper: string };

const identifier = /^[a-zA-Z_][a-zA-Z0-9_]*$/;
const flat = (tokens: Token[]) => tokens.map((t) => t.word).join('');
const jvmNames = new Set([
  'String',
  'Object',
  'Long',
  'Integer',
  'Character',
  'Boolean',
  'StringBuilder',
  'java',
]);
const kotlinNames = new Set([
  ...types.kotlin,
  'Any',
  'Array',
  'List',
  'Unit',
  'java',
  'kotlin',
  'StringBuilder',
]);

function parameters(tokens: Token[], lang: Language) {
  const params: Parameter[] = [];
  while (tokens.length) {
    const comma = tokens.findIndex((t) => t.word === ',');
    const words = tokens.splice(0, comma < 0 ? tokens.length : comma).map((t) => t.word);
    if (comma >= 0) tokens.shift();
    let name: string | undefined;
    if (lang === 'kotlin') {
      name = words.shift();
      if (words.shift() !== ':') return;
      const eq = words.indexOf('=');
      // The defaults have already been evaluated at function entry.
      if (eq >= 0 && !/^(?:-?\d+[Ll]?|true|false)$/.test(words.splice(eq).slice(1).join(''))) return;
    } else {
      if (lang === 'java' && words[0] === 'final') words.shift();
      name = words.pop();
    }
    const type = words.join('');
    if (!name || !identifier.test(name) || !types[lang].has(type)) return;
    if (params.some((p) => p.name === name)) return;
    params.push({ name, type });
  }
  return params;
}

function declarations(text: string, lang: Language): Declaration[] {
  const t = lex(text, lang);
  if (!t) return [];
  const word = (i: number) => t[i]?.word ?? '';
  const kt = lang === 'kotlin',
    cs = lang === 'csharp';
  const names = new Map<string, number>();
  const owners = new Map<number, string>();
  const found: Declaration[] = [];
  for (let i = 0; i < t.length; i++) {
    const { word: name, parent } = t[i]!;
    if (kt && name.startsWith('\x60') && word(i + 1) === '(') names.set(name.slice(1, -1), 2);
    if (
      lang === 'java' &&
      ['class', 'interface', 'enum', 'record'].includes(name) &&
      jvmNames.has(word(i + 1))
    )
      return [];
    if (kt && ['class', 'typealias', 'interface', 'object'].includes(name) && kotlinNames.has(word(i + 1)))
      return [];
    if (!cs && name === 'import') {
      let j = i + 1;
      while (word(j + 1) === '.') j += 2;
      const imported = flat(t.slice(i + 1, j + 1));
      if (
        kt &&
        kotlinNames.has(word(j + 1) === 'as' ? word(j + 2) : word(j)) &&
        !imported.startsWith('kotlin.')
      )
        return [];
      if (!kt && jvmNames.has(word(j)) && !imported.startsWith('java.lang.')) return [];
    }
    if (!kt && (name === 'class' || (cs && name === 'namespace')) && identifier.test(word(i + 1))) {
      if (parent !== -1 && !owners.has(parent)) continue;
      let j = i + 2;
      while (j < i + 128 && word(j) && !['{', ';', '}'].includes(word(j))) j++;
      if (word(j) === '{') owners.set(j, (owners.get(parent) ?? '') + word(i + 1) + '.');
    }
    if (!identifier.test(name) || name.toLowerCase() === 'main') continue;
    if (cs && word(i + 1) === '<' && identifier.test(word(i + 2))) {
      let j = i + 2;
      while (j < i + 128 && (identifier.test(word(j)) || word(j) === ',')) j++;
      if (word(j) === '>' && word(j + 1) === '(') names.set(name, 2);
    }
    if (word(i + 1) !== '(') continue;
    const close = t[i + 1]!.pair;
    // Count unsupported overloads too. Only one declaration may own the name.
    const prev = word(i - 1),
      next = word(close + 1);
    if (
      kt
        ? prev === 'fun' || prev === '>' || (prev === '.' && word(i - 3) === 'fun')
        : ['{', '=>', 'throws', 'where'].includes(next) ||
          (next === ';' &&
            (identifier.test(prev) || [']', '>'].includes(prev)) &&
            !['return', 'throw', 'new', 'else'].includes(prev))
    ) {
      names.set(name, (names.get(name) ?? 0) + 1);
    }
    if (close - i > 512) continue;
    let start = i - 1,
      body = close + 1,
      result: string;
    if (kt) {
      if (prev !== 'fun' || parent !== -1) continue;
      while (['public', 'internal', 'private'].includes(word(start - 1))) start--;
      if (
        ['suspend', 'external', 'inline', 'tailrec', 'infix', 'operator', 'actual', 'expect'].includes(
          word(start - 1),
        )
      )
        continue;
      result = 'Unit';
      if (next === ':') {
        body++;
        while (body < close + 14 && word(body) && !['{', '='].includes(word(body))) body++;
        result = flat(t.slice(close + 2, body));
      } else if (next !== '{') continue;
    } else {
      if (!owners.has(parent) && !(cs && parent === -1)) continue;
      if (prev === ']') start -= 2;
      result = flat(t.slice(start, i));
      const first = start;
      while (
        [
          'static',
          'private',
          'protected',
          'public',
          ...(cs ? ['internal', 'new'] : ['final', 'strictfp', 'synchronized']),
        ].includes(word(start - 1))
      )
        start--;
      if (
        !t.slice(start, first).some((token) => token.word === 'static') ||
        ![';', '{', '}', ''].includes(word(start - 1)) ||
        (parent === -1 && (first - start !== 1 || word(start) !== 'static'))
      )
        continue;
      if (!cs && next === 'throws') {
        body++;
        while (body < close + 128 && (identifier.test(word(body)) || ['.', ','].includes(word(body))))
          body++;
      }
    }
    const unit = result === (kt ? 'Unit' : 'void');
    if (!unit && !types[lang].has(result) && !(kt && result === 'List<List<Int>>')) continue;
    const params = parameters(t.slice(i + 2, close), lang);
    if (!params || params.some((p) => p.name === name || p.name === 'java' || p.name === 'kotlin'))
      continue;
    const binding: Binding = {
      name,
      line: t[start]!.line,
      parameters: params.map((p) => shapes[p.type]!),
      signature:
        (owners.get(parent) ?? '') +
        t
          .slice(start, body)
          .map((token) => token.word)
          .join(' '),
    };
    const method = { binding, params, unit, result, topLevel: parent === -1 };
    const open = t[body]!;
    if (open?.word === '{') {
      // C# locals can hide a method throughout the enclosing block, even
      // before their declaration. Reject possible local delegate bindings.
      if (
        cs &&
        t
          .slice(body + 1, open.pair)
          .some(
            (token, k) =>
              token.word === name && ['=', ';'].includes(word(body + k + 2)) && word(body + k) !== '.',
          )
      )
        continue;
      found.push({ ...method, open: open.start, end: t[open.pair]!.end });
    } else if ((kt && open?.word === '=') || (cs && open?.word === '=>')) {
      // Only a single line of Kotlin, or a C# expression ending with a semicolon.
      let j = body + 1;
      while (word(j) && word(j) !== ';' && (!kt || t[j]!.line === open.line)) {
        if (['(', '[', '{'].includes(word(j))) j = t[j]!.pair;
        j++;
      }
      const last = t[j - 1]!;
      if (j === body + 1 || (cs && word(j) !== ';') || (kt && last.line !== open.line)) continue;
      if (
        kt &&
        word(j) !== ';' &&
        word(j) &&
        !['fun', 'val', 'var', 'class', 'object', 'private', 'internal', 'public', '@'].includes(word(j))
      )
        continue;
      const expression = text.slice(open.end, last.end);
      if (word(body + 1) === 'throw') continue;
      found.push({
        ...method,
        open: open.start,
        end: word(j) === ';' ? t[j]!.end : last.end,
        expression,
      });
    }
  }
  return found.filter((d) => names.get(d.binding.name) === 1);
}

export function managed(language: Language, probe: Probe): Adapter {
  const ext = { java: '.java', csharp: '.cs', kotlin: '.kt' }[language];
  return {
    languages: [language],
    discover(text, file) {
      if (!file.toLowerCase().endsWith(ext)) return [];
      return declarations(text, language).map((d) => d.binding);
    },
    instrument(text, file, target, mode) {
      if (!file.toLowerCase().endsWith(ext) || target.parameterLengths) return;
      const d = declarations(text, language).find(
        ({ binding: b }) =>
          b.name === target.name &&
          b.line === target.line &&
          b.signature === target.signature &&
          b.parameters.join() === target.parameters.join(),
      );
      if (!d) return;
      const { entry, helper } = probe(d, mode);
      const original =
        d.expression === undefined
          ? text.slice(d.open + 1, d.end - 1)
          : (d.unit ? '' : 'return ') + d.expression + (language === 'kotlin' ? '' : ';');
      const head = text.slice(0, d.open) + '{\n' + entry + '\n' + original + '\n}\n';
      const tail = text.slice(d.end);
      // Top-level C# statements must precede every type declaration.
      return language === 'csharp' && d.topLevel
        ? head + tail + '\n' + helper + '\n'
        : head + helper + '\n' + tail;
    },
  };
}
