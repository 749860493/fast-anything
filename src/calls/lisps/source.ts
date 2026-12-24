import type { Adapter, Binding, ProbeMode } from '../types.js';

type Dialect = 'racket' | 'scheme' | 'lisp';
type Form = { word: string; start: number; end: number; line: number; children?: Form[] };
type Definition = { binding: Binding; start: number; body: number; end: number; args: string[] };
const identifier = /^[a-z_][a-z0-9_!?+-]*$/i;

// Recognize the ordinary parenthesized subset without running a language
// reader. In particular, reader macros and datum comments can change which
// definitions are live. Decline such sources instead of guessing.
function forms(text: string, language: Dialect) {
  const roots: Form[] = [],
    stack: Form[] = [];
  const lang = /^\ufeff?#lang[ \t]+racket(?:\/base)?[ \t]*\r?\n/.exec(text);
  if ((language === 'racket') !== !!lang) return [];
  const word = /[^\s()[\]{}"';\x60,|\\#]+/y;
  let i = lang?.[0].length ?? 0,
    line = lang ? 2 : 1,
    count = 0;
  while (i < text.length) {
    const start = i,
      c = text[i++]!;
    if (c === '\n') {
      line++;
      continue;
    }
    if (/\s/.test(c)) continue;
    if (c === ';') {
      const end = text.indexOf('\n', i);
      i = end < 0 ? text.length : end;
      continue;
    }
    if (c === '#' && text[i] === '|') {
      i++;
      let depth = 1;
      while (i < text.length && depth) {
        if (text.startsWith('#|', i)) {
          depth++;
          i += 2;
        } else if (text.startsWith('|#', i)) {
          depth--;
          i += 2;
        } else if (text[i++] === '\n') line++;
      }
      if (depth) return [];
      continue;
    }
    if (c === ')' || c === ']') {
      const f = stack.pop();
      if (!f || (c === ')' ? '(' : '[') !== text[f.start]) return [];
      f.end = i;
      continue;
    }
    if (++count > 200000 || stack.length > 128) return [];
    const f: Form = { start, end: i, line, word: '' };
    (stack.at(-1)?.children ?? roots).push(f);
    if (c === '(' || c === '[') {
      if (c === '[' && language === 'lisp') return [];
      f.children = [];
      stack.push(f);
    } else if (!stack.length) return [];
    else if (c === '"') {
      while (i < text.length && text[i] !== '"') {
        if (text[i] === '\\') i++;
        if (text[i++] === '\n') line++;
      }
      if (i >= text.length) return [];
      f.end = ++i;
      f.word = '<literal>';
    } else if (c === "'") f.word = c;
    else if (c === '#' && (language === 'lisp' ? text[i] === "'" : /[tf]/i.test(text[i] ?? ''))) {
      f.end = ++i;
      f.word = '<constant>';
    } else {
      word.lastIndex = start;
      const token = word.exec(text);
      if (!token) return [];
      f.word = token[0];
      i = f.end = word.lastIndex;
    }
  }
  return stack.length ? [] : roots;
}

function definitions(text: string, language: Dialect) {
  if (text.length > 2000000 || /__fa_probe_|\r(?!\n)/i.test(text)) return [];
  const lisp = language === 'lisp';
  const key = (name: string) => (lisp ? name.toLowerCase() : name);
  const names = new Set<string>(),
    ambiguous = new Set<string>();
  const sites: Definition[] = [];
  const nodes = forms(text, language);
  for (const f of nodes) {
    const items = f.children!;
    const head = key(items[0]?.word ?? '');
    if (
      [
        'in-package',
        'defmacro',
        'define-syntax',
        'define-syntax-rule',
        'define-values',
        'eval',
        'load',
        'require',
        'module',
        'eval-when',
        'declaim',
        'proclaim',
      ].includes(head)
    )
      return [];
    if (
      head === 'import' &&
      language === 'scheme' &&
      !/^\(import\s+\(chezscheme\)\s*\)$/.test(text.slice(f.start, f.end))
    )
      return [];
    if (head !== (lisp ? 'defun' : 'define')) continue;
    const name = lisp ? items[1]?.word : (items[1]?.children?.[0]?.word ?? items[1]?.word);
    if (!name || !identifier.test(name)) continue;
    if (
      !lisp &&
      /^(?:apply|display|write|length|reverse|list\?|number->string|integer\?|exact\?|abs|cons|car|cdr|null\?|string-length|string-append|getenv|exit|file-size|file-length|open-output-file|call-with-input-file|get-line|read-line)$/.test(
        name,
      )
    )
      return [];
    if (names.has(key(name))) ambiguous.add(key(name));
    names.add(key(name));
    const args = lisp ? items[2]?.children : items[1]?.children?.slice(1);
    if (
      !args ||
      args.length > 32 ||
      args.some((a) => !identifier.test(a.word) || key(a.word) === key(name))
    )
      continue;
    const params = args.map((a) => a.word);
    if (new Set(params.map(key)).size !== params.length) continue;
    let pos = lisp ? 3 : 2;
    if (lisp) {
      if (items[pos]?.word === '<literal>' && pos + 1 < items.length) pos++;
      while (key(items[pos]?.children?.[0]?.word ?? '') === 'declare') pos++;
    }
    if (!items[pos]) continue;
    const binding: Binding = {
      name,
      line: f.line,
      parameters: params.map(() => 'json'),
      signature: name + '(' + params.join(',') + ')',
    };
    sites.push({ binding, start: f.start, body: items[pos]!.start, end: f.end - 1, args: params });
  }
  function inspect(f: Form, top: boolean) {
    const words = f.children;
    if (!words) return;
    const head = key(words[0]?.word ?? '');
    if (!top && ['defun', 'define'].includes(head)) {
      ambiguous.add(key(words[1]?.children?.[0]?.word ?? words[1]?.word ?? ''));
    }
    if (head === 'set!' || head === 'setf' || head === 'setq') ambiguous.add(key(words[1]?.word ?? ''));
    if (['flet', 'labels', 'macrolet'].includes(head))
      for (const local of words[1]?.children ?? []) ambiguous.add(key(local.children?.[0]?.word ?? ''));
    for (const child of words) inspect(child, false);
  }
  for (const f of nodes) inspect(f, true);
  return sites.filter((s) => !ambiguous.has(key(s.binding.name)));
}

export function lispAdapter(
  language: Dialect,
  emit: (site: Definition, mode: ProbeMode) => { helpers: string; before: string; after: string },
): Adapter {
  return {
    languages: [language],
    discover(text) {
      return definitions(text, language).map((s) => s.binding);
    },
    instrument(text, _file, target, mode) {
      const site = definitions(text, language).find(
        ({ binding: b }) =>
          b.name === target.name &&
          b.line === target.line &&
          b.signature === target.signature &&
          b.parameters.join() === target.parameters.join(),
      );
      if (!site) return;
      const { helpers, before, after } = emit(site, mode);
      const add = (code: string) => (text.includes('\r\n') ? code.replaceAll('\n', '\r\n') : code);
      return (
        text.slice(0, site.start) +
        add(helpers + '\n') +
        text.slice(site.start, site.body) +
        add(before) +
        text.slice(site.body, site.end) +
        add(after) +
        text.slice(site.end)
      );
    },
  };
}
