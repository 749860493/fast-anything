export type Script = { start: number; line: number; code: string; typed: boolean; context: string };
const voidTags = new Set('area base br col embed hr img input link meta param source track wbr'.split(' '));

// Parse only top-level inline script blocks. A script-looking string in a
// template, style, attribute or comment must never become executable source.
function script(attrs: string, vue: boolean) {
  const values = new Map<string, string>();
  const attribute = /\s+([\w:-]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>]+)))?/y;
  let i = 0;
  while (i < attrs.trimEnd().length) {
    attribute.lastIndex = i;
    const match = attribute.exec(attrs);
    if (!match || values.has(match[1]!)) return;
    const key = match[1]!,
      value = match[2] ?? match[3] ?? match[4] ?? '';
    if (key === 'lang') {
      if (value !== 'js' && value !== 'ts') return;
    } else if (
      vue
        ? key !== 'setup' || value
        : !((key === 'module' && !value) || (key === 'context' && value === 'module'))
    )
      return;
    values.set(key, value);
    i = attribute.lastIndex;
  }
  if (values.has('module') && values.has('context')) return;
  const context = vue
    ? values.has('setup')
      ? 'setup'
      : 'module'
    : values.has('module') || values.has('context')
      ? 'module'
      : 'instance';
  return { typed: values.get('lang') === 'ts', context };
}

function expressionEnd(text: string, start: number) {
  let depth = 1,
    quote = '';
  for (let i = start + 1; i < text.length; i++) {
    const c = text[i]!;
    if (quote) {
      if (quote === '\x60' && text.startsWith('$' + '{', i)) return -1;
      if (c === '\\') i++;
      else if (c === quote) quote = '';
    } else if (c === '/') {
      // Avoid confusing a regex or comment with the end of an expression.
      if (i !== start + 1 || !/^\/(?:if|each|await|key|snippet)\s*}/.test(text.slice(i, i + 32))) return -1;
    } else if (c === '"' || c === "'" || c === '\x60') quote = c;
    else if (c === '{') depth++;
    else if (c === '}' && !--depth) return i + 1;
  }
  return -1;
}

export function scripts(text: string, vue: boolean): Script[] {
  const found: Script[] = [],
    stack: string[] = [];
  if (text.length > 2 * 1024 * 1024 || text.includes('__faCalls')) return [];
  const tag = /<(\/?)([a-zA-Z][\w:.-]*)/y;
  let blocks = 0,
    i = 0;
  while (i < text.length) {
    if (text.startsWith('<!--', i)) {
      i = text.indexOf('-->', i + 4);
      if (i < 0) return [];
      i += 3;
      continue;
    }
    if (!vue && text[i] === '{') {
      const kind = text[i + 1];
      if (kind === '#') blocks++;
      if (kind === '/' && --blocks < 0) return [];
      i = expressionEnd(text, i);
      if (i < 0) return [];
      continue;
    }
    if (text[i] !== '<') {
      i++;
      continue;
    }
    tag.lastIndex = i;
    const m = tag.exec(text);
    if (!m) {
      i++;
      continue;
    }
    const name = m[2]!.toLowerCase();
    i = tag.lastIndex;
    for (; i < text.length && text[i] !== '>'; i++) {
      const c = text[i]!;
      if (c === '"' || c === "'") {
        i = text.indexOf(c, i + 1);
        if (i < 0) return [];
      } else if (!vue && c === '{') {
        i = expressionEnd(text, i) - 1;
        if (i < 0) return [];
      }
    }
    if (i === text.length) return [];
    const attrs = text.slice(tag.lastIndex, i++);
    if (m[1]) {
      if (stack.pop() !== name) return [];
      continue;
    }
    if (name === 'script' || name === 'style') {
      const close = name === 'script' ? /<\/script\s*>/gi : /<\/style\s*>/gi;
      close.lastIndex = i;
      const end = close.exec(text);
      if (!end) return [];
      if (name === 'script' && !stack.length && !blocks) {
        const info = script(attrs, vue);
        if (!info || found.some((s) => s.context === info.context)) return [];
        const line = 1 + (text.slice(0, i).match(/\n/g)?.length ?? 0);
        found.push({ ...info, start: i, line, code: text.slice(i, end.index) });
      }
      i = close.lastIndex;
    } else if (!attrs.trimEnd().endsWith('/') && !voidTags.has(name)) stack.push(name);
  }
  return stack.length || blocks ? [] : found;
}
