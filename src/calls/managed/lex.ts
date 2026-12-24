export type Language = 'java' | 'csharp' | 'kotlin';
export type Token = {
  word: string;
  start: number;
  end: number;
  line: number;
  parent: number;
  pair: number;
};

// Only declarations are parsed. Keep offsets into the original text so probe
// insertion never reprints user code. Malformed or ambiguous lexing fails shut.
export function lex(text: string, language: Language): Token[] | undefined {
  const cs = language === 'csharp',
    kt = language === 'kotlin';
  // Java translates Unicode escapes *before* recognising comments and quotes.
  if (language === 'java' && /\\u+[a-fA-F0-9]{4}/.test(text)) return;
  if (cs && /^\s*#\s*(if|elif|else|endif)\b/m.test(text)) return;
  if (text.length > 2 * 1024 * 1024 || text.includes('__faCalls')) return;
  const tokens: Token[] = [],
    stack: number[] = [];
  const word = /[\p{ID_Start}_][\p{ID_Continue}]*|[0-9]+[Ll]?|=>|./uy;
  const newline = cs ? /[\n\r\u0085\u2028\u2029]/ : /[\n\r]/;
  let i = 0,
    line = 1,
    nextLine = text.indexOf('\n');
  const at = (pattern: string) => text.startsWith(pattern, i);

  function quoted(depth: number): boolean {
    const verbatim = cs && (at('@"') || at('$@"') || at('@$"'));
    const interpolated = cs && (at('$"') || at('$@"') || at('@$"'));
    if (verbatim || interpolated) i += verbatim && interpolated ? 2 : 1;
    const triple = at('"""');
    const end = triple ? '"""' : text[i]!;
    if (cs && triple && (at('""""') || interpolated || verbatim)) return false;
    i += end.length;
    while (i < text.length) {
      if (verbatim && at('""')) i += 2;
      else if (at(end)) {
        i += end.length;
        return true;
      } else if (at('\\') && !verbatim && (!triple || language === 'java')) i += 2;
      else if (interpolated && at('{{')) i += 2;
      else if ((kt && end !== "'" && at('$' + '{')) || (interpolated && at('{'))) {
        i += kt ? 2 : 1;
        if (!scan(depth + 1)) return false;
      } else i++;
    }
    return false;
  }

  function scan(depth = 0): boolean {
    if (depth > 64) return false;
    let braces = 0;
    while (i < text.length) {
      const start = i;
      const ch = text[i]!;
      if (/\s/.test(ch)) {
        i++;
        continue;
      }
      if (at('//')) {
        while (i < text.length && !newline.test(text[i]!)) i++;
        continue;
      }
      if (at('/*')) {
        i += 2;
        let blocks = 1;
        while (i < text.length && blocks) {
          if (at('*/')) {
            blocks--;
            i += 2;
          } else if (kt && at('/*')) {
            blocks++;
            i += 2;
          } else i++;
        }
        if (blocks) return false;
        continue;
      }
      let value: string;
      if (cs && (at('$$') || at('\\u') || at('\\U'))) return false;
      if (ch === "'" || ch === '"' || (cs && (at('@"') || at('$"') || at('$@"') || at('@$"')))) {
        if (!quoted(depth)) return false;
        value = '<literal>';
      } else if (kt && ch === '\x60') {
        i = text.indexOf(ch, i + 1);
        if (i < 0) return false;
        i++;
        value = text.slice(start, i);
      } else {
        word.lastIndex = i;
        value = word.exec(text)?.[0] ?? '';
        if (!value) return false;
        i += value.length;
      }
      if (depth) {
        if (value === '{') braces++;
        if (value === '}' && --braces < 0) return true;
        continue;
      }
      if (tokens.length > 300000) return false;
      while (nextLine >= 0 && nextLine < start) {
        line++;
        nextLine = text.indexOf('\n', nextLine + 1);
      }
      const index = tokens.length;
      const t: Token = { word: value, start, end: i, line, parent: stack.at(-1) ?? -1, pair: -1 };
      tokens.push(t);
      if (value === '(' || value === '[' || value === '{') stack.push(index);
      if (value === ')' || value === ']' || value === '}') {
        const open = stack.pop();
        if (open == null || '([{'.indexOf(tokens[open]!.word) !== ')]}'.indexOf(value)) return false;
        tokens[open]!.pair = index;
        t.pair = open;
      }
    }
    return !depth && !stack.length;
  }
  return scan() ? tokens : undefined;
}
