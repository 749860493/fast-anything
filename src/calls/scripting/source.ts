import type { Adapter, Binding, ProbeMode } from '../types.js';

type Language = 'ruby' | 'php' | 'powershell';
export type Site = { binding: Binding; entry: number; names: string[] };

// Preserve offsets, line numbers and a marker for string tokens. Reject literal
// forms whose contents could otherwise be mistaken for an executable header.
function mask(text: string, language: Language) {
  const php = language === 'php';
  const ps = language === 'powershell';
  const ruby = language === 'ruby';
  const parts: string[] = [];
  let start = 0;
  let i = 0;
  while (i < text.length) {
    const at = i;
    const c = text[i++]!;
    const pair = c + text[i];
    let literal = false;
    if ((php && pair === '/*') || (ps && pair === '<#')) {
      const end = text.indexOf(php ? '*/' : '#>', i + 1);
      if (end < 0 || (ps && text.slice(i + 1, end).includes('<#'))) return;
      i = end + 2;
    } else if (c === '#' || (php && pair === '//')) {
      if (php && pair === '#[') return;
      const end = text.indexOf('\n', i);
      i = end < 0 ? text.length : end;
      if (php && text.slice(at, i).includes('?>')) return;
    } else if (c === "'" || c === '"' || (!ps && c === '\x60')) {
      literal = true;
      const escape = ps ? '\x60' : '\\';
      for (;;) {
        if (i >= text.length) return;
        const next = text[i++]!;
        if (next === c) {
          if (ps && text[i] === c) {
            i++;
            continue;
          }
          break;
        }
        if (next === escape && !(ps && c === "'")) i++;
        if (ps && c === '"' && next === '$' && text[i] === '(') return;
        if (php && c !== "'" && ((next === '{' && text[i] === '$') || (next === '$' && text[i] === '{')))
          return;
        if (ruby && c !== "'" && next === '#' && text[i] === '{') {
          // Interpolation may itself contain quoted literals. Only allow
          // simple expressions with no nested strings or blocks.
          const end = text.indexOf('}', i + 1);
          if (end < 0 || /[{}"'\\\x60#]/.test(text.slice(i + 1, end))) return;
          i = end + 1;
        }
      }
    } else {
      if (ps && (c === '\x60' || pair === '@"' || pair === "@'" || /[‘’‚‛“”„‟]/.test(c))) return;
      if (php && text.startsWith('<<<', at)) return;
      if (ruby && (c === '/' || c === '%')) {
        // Distinguish the common arithmetic spelling from a regexp or
        // delimited percent literal, either of which could span lines.
        let left = at - 1;
        while (left >= 0 && /[ \t]/.test(text[left]!)) left--;
        if (left < 0 || !/[\w)\]]/.test(text[left]!) || !/[ \t0-9=]/.test(text[i] ?? '')) return;
      }
      if (
        ruby &&
        ((pair === '<<' && /[-~'"\x60a-z_]/i.test(text[i + 1] ?? '')) ||
          (text.startsWith('=begin', at) && (at === 0 || text[at - 1] === '\n')))
      )
        return;
      continue;
    }
    parts.push(text.slice(start, at), literal ? '~' : ' ', text.slice(at + 1, i).replace(/[^\r\n]/g, ' '));
    start = i;
  }
  return parts.join('') + text.slice(start);
}

export function scriptAdapter<T extends Site>(
  language: Language,
  parse: (code: string) => T[],
  emit: (site: T, mode: ProbeMode) => string,
): Adapter {
  return entryAdapter(
    language,
    (text) => {
      const code = mask(text, language);
      return code ? parse(code) : [];
    },
    emit,
  );
}

export function entryAdapter<T extends Site>(
  language: string,
  parse: (text: string) => T[],
  emit: (site: T, mode: ProbeMode) => string,
): Adapter {
  function sites(text: string) {
    if (text.length > 2000000 || /__fa_probe_/i.test(text) || /\r(?!\n)/.test(text)) return [];
    return parse(text);
  }
  return {
    languages: [language],
    discover(text) {
      return sites(text).map((s) => s.binding);
    },
    instrument(text, _file, target, mode) {
      // Only interpolate names parsed directly from the current source.
      const site = sites(text).find(
        ({ binding: b }) =>
          b.name === target.name &&
          b.line === target.line &&
          b.signature === target.signature &&
          b.parameters.join() === target.parameters.join(),
      );
      if (!site) return;
      const probe = '\n' + emit(site, mode) + '\n';
      return (
        text.slice(0, site.entry) +
        (text.includes('\r\n') ? probe.replaceAll('\n', '\r\n') : probe) +
        text.slice(site.entry)
      );
    },
  };
}

// A second declaration, including an unsupported signature or a nested
// definition, can change which function is called. Count those names too.
export function bracedSites<T extends Site>(
  code: string,
  parse: (at: number, line: number) => T | undefined,
) {
  const found: T[] = [];
  const names = new Set<string>();
  const ambiguous = new Set<string>();
  const stack: string[] = [];
  const header = /(?:function|filter)(?:\s+(?:&\s*)?|&\s*)(?:\w+:)?([\w-]+)/iy;
  let line = 1;
  for (const token of code.matchAll(/\n|[{}()[\]]|\b(?:function|filter)\b/gi)) {
    const c = token[0];
    if (c === '\n') line++;
    else if (c === '{') stack.push('}');
    else if (c === '(') stack.push(')');
    else if (c === '[') stack.push(']');
    else if (c.length === 1) {
      if (stack.pop() !== c) return [];
    } else {
      header.lastIndex = token.index;
      const name = header.exec(code)?.[1]?.toLowerCase();
      if (!name) continue;
      if (names.has(name)) ambiguous.add(name);
      names.add(name);
      let prev = token.index - 1;
      while (prev >= 0 && /[ \t\r\ufeff]/.test(code[prev]!)) prev--;
      if (
        !stack.length &&
        (prev < 0 || /[;\n}]/.test(code[prev]!) || code.slice(prev - 4, prev + 1).toLowerCase() === '<?php')
      ) {
        const site = parse(token.index, line);
        if (site) found.push(site);
      }
    }
  }
  return stack.length ? [] : found.filter((s) => !ambiguous.has(s.binding.name.toLowerCase()));
}

export function parameters(list: string) {
  return list
    .trim()
    .replace(/,$/, '')
    .split(',')
    .map((p) => p.trim());
}
