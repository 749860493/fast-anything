import type { Adapter, Binding, ProbeMode, Shape } from './types.js';

// POSIX sh and Bash adapter. A function is offered only when a static allowlist shows that it
// is a noninteractive text transformation of its positional parameters: no file operands or
// output files, no global writes, no program text built from data. What a caller can observe
// is {status, stdout}; positional parameters cannot be mutated from inside a function.

type Token = {
  kind: 'word' | 'op' | 'newline' | 'arith';
  text: string; // raw word, operator, or arithmetic body
  start: number;
  end: number;
  value: string; // literal prefix of a word after quote removal
  fixed: boolean; // the whole word is literal
  split: boolean; // unquoted expansion, so field splitting and globbing apply
  glob: boolean;
  bad: boolean; // uses a construct outside the supported subset
  reserved: boolean; // shell keyword in command position
  vars: string[];
  arith: string[];
  subs: Token[][];
};
type Definition = { name: string; at: number; head: Token; body: Token[]; end: number; clean: boolean };
type Definitions = Map<string, Definition | null>;

class Unsupported extends Error {}
function reject(): never {
  throw new Unsupported();
}

const operators = [
  ';;&',
  '<<<',
  '<<-',
  '&>>',
  ';;',
  ';&',
  '&&',
  '||',
  '|&',
  '<<',
  '>>',
  '<&',
  '>&',
  '<>',
  '>|',
  '&>',
  ';',
  '&',
  '|',
  '(',
  ')',
  '<',
  '>',
];
const keywords = new Set([
  'if',
  'then',
  'elif',
  'else',
  'fi',
  'while',
  'until',
  'do',
  'done',
  'for',
  'case',
  'esac',
  '!',
  '{',
  '}',
  '[[',
  'function',
]);
const commandPosition = (previous: Token | undefined): boolean =>
  !previous ||
  previous.kind === 'newline' ||
  previous.kind === 'arith' ||
  previous.reserved ||
  (previous.kind === 'op' && !/[<>]/.test(previous.text));

// A tokenizer for quoting and nesting. It fails only on unterminated input; constructs that are
// merely unsupported are flagged, so they disqualify the functions using them and nothing else.
function lex(source: string, from = 0, nested = false): { tokens: Token[]; end: number } {
  const tokens: Token[] = [];
  const documents: { stop: string; strip: boolean }[] = [];
  let pos = from,
    parens = 0,
    cases = 0,
    test = false;
  const token = (kind: Token['kind'], text: string, start: number, end: number): Token => ({
    kind,
    text,
    start,
    end,
    value: '',
    fixed: true,
    split: false,
    glob: false,
    bad: false,
    reserved: false,
    vars: [],
    arith: [],
    subs: [],
  });
  const literal = (word: Token, text: string): void => {
    if (word.fixed) word.value += text;
  };
  const past = (quote: string): void => {
    while (pos < source.length && source[pos] !== quote) pos += source[pos] === '\\' ? 2 : 1;
    if (source[pos++] !== quote) reject();
  };
  const arithmeticEnd = (at: number): number => {
    for (let open = 0; at < source.length; at++) {
      if (source[at] === '(') open++;
      else if (source[at] === ')') {
        if (!open) return source[at + 1] === ')' ? at : -1;
        open--;
      }
    }
    return -1;
  };
  const references = (word: Token, body: string): void => {
    word.arith.push(body);
    for (const match of body.matchAll(/\$(?:\{#?([A-Za-z_]\w*|\d+|[?#@*])|([A-Za-z_]\w*|\d|[?#@*$!-]))/g))
      word.vars.push((match[1] ?? match[2])!);
    word.bad ||= /\$\(|`|\$\{!|\$\{\w+:?=|@[A-Za-z]\}/.test(body);
  };
  function backtick(word: Token): void {
    pos++;
    past('`');
    word.bad = true;
    word.fixed = false;
  }
  function single(word: Token): void {
    const close = source.indexOf("'", pos + 1);
    if (close < 0) reject();
    literal(word, source.slice(pos + 1, close));
    pos = close + 1;
  }
  function doubled(word: Token): void {
    pos++;
    while (pos < source.length && source[pos] !== '"') {
      const char = source[pos]!,
        next = source[pos + 1] ?? '';
      if (char === '$') expansion(word, true);
      else if (char === '`') backtick(word);
      else if (char === '\\') {
        if (next !== '\n') literal(word, '$`"\\'.includes(next) ? next : char + next);
        pos += 2;
      } else {
        literal(word, char);
        pos++;
      }
    }
    if (source[pos++] !== '"') reject();
  }
  function braced(word: Token, quoted: boolean): void {
    pos += 2;
    word.fixed = false;
    const head = /^(#(?=[\w@*])|!(?=[\w@*#]))?([A-Za-z_]\w*|\d+|[?#@*$!-])/.exec(
      source.slice(pos, pos + 256),
    );
    if (!head || head[1] === '!') word.bad = true;
    if (head) {
      word.vars.push(head[2]!);
      pos += head[0].length;
    }
    let tail = '';
    while (pos < source.length && source[pos] !== '}') {
      const char = source[pos]!;
      if (char === '$') expansion(word, true);
      else if (char === '`') backtick(word);
      else if (char === '"') doubled(word);
      else if (char === "'" && !quoted) single(word);
      else {
        const size = char === '\\' ? 2 : 1;
        tail += source.slice(pos, pos + size);
        pos += size;
      }
    }
    if (source[pos++] !== '}') reject();
    const rest = tail.replace(/^\[[^\]]*\]/, (index) => {
      word.arith.push(index.slice(1, -1));
      return '';
    });
    if (!/^(?:$|:?[-+?]|:(?!=)|[#%/^,])/.test(rest)) word.bad = true;
    else if (/^:(?![-+?])/.test(rest)) word.arith.push(rest.slice(1));
    word.split ||= !quoted && head?.[1] !== '#';
  }
  function expansion(word: Token, quoted: boolean): void {
    const next = source[pos + 1];
    if (next === '{') return braced(word, quoted);
    if (next === '(') {
      word.fixed = false;
      const end = source[pos + 2] === '(' ? arithmeticEnd(pos + 3) : -1;
      if (end >= 0) {
        references(word, source.slice(pos + 3, end));
        pos = end + 2;
        return;
      }
      const inner = lex(source, pos + 2, true);
      word.subs.push(inner.tokens);
      word.split ||= !quoted;
      pos = inner.end;
      return;
    }
    if (next === "'" && !quoted) {
      pos += 2;
      past("'");
      word.fixed = false;
      return;
    }
    const name = /^\$([A-Za-z_]\w*|[0-9?#@*$!-])/.exec(source.slice(pos, pos + 256))?.[1];
    if (!name) {
      literal(word, '$');
      pos++;
      return;
    }
    word.vars.push(name);
    word.fixed = false;
    word.split ||= !quoted && name !== '?' && name !== '#';
    pos += name.length + 1;
  }
  function word(): Token {
    const result = token('word', '', pos, pos);
    while (pos < source.length && !' \t\n;&|<>()'.includes(source[pos]!)) {
      const char = source[pos]!;
      if (char === "'") single(result);
      else if (char === '"') doubled(result);
      else if (char === '$') expansion(result, false);
      else if (char === '`') backtick(result);
      else if (char === '\\') {
        if (source[pos + 1] !== '\n') literal(result, source[pos + 1] ?? '');
        pos += 2;
      } else {
        result.glob ||= '*?['.includes(char);
        literal(result, char);
        pos++;
      }
    }
    result.end = Math.min(pos, source.length);
    result.text = source.slice(result.start, result.end);
    return result;
  }
  while (pos < source.length) {
    const char = source[pos]!;
    if (char === ' ' || char === '\t') pos++;
    else if (char === '\\' && source[pos + 1] === '\n') pos += 2;
    else if (char === '#') while (pos < source.length && source[pos] !== '\n') pos++;
    else if (char === '\n') {
      tokens.push(token('newline', '\n', pos, ++pos));
      for (const { stop, strip } of documents.splice(0)) {
        for (let row: string | undefined; row !== stop;) {
          if (pos >= source.length) reject();
          const found = source.indexOf('\n', pos),
            end = found < 0 ? source.length : found;
          row = source.slice(pos, end);
          if (strip) row = row.replace(/^\t+/, '');
          pos = end + 1;
        }
      }
    } else {
      const previous = tokens.at(-1);
      const operator = operators.find((item) => source.startsWith(item, pos));
      const end =
        operator === '(' && source[pos + 1] === '(' && commandPosition(previous)
          ? arithmeticEnd(pos + 2)
          : -1;
      if (!operator) {
        const result = word();
        if (previous?.text === '<<' || previous?.text === '<<-')
          documents.push({ stop: result.value, strip: previous.text === '<<-' });
        result.reserved =
          result.text === ']]' ? test : keywords.has(result.text) && commandPosition(previous);
        if (result.reserved) {
          if (result.text === 'case') cases++;
          if (result.text === 'esac') cases--;
          if (result.text === '[[') test = true;
          if (result.text === ']]') test = false;
        }
        tokens.push(result);
      } else if (end >= 0) {
        const result = token('arith', source.slice(pos + 2, end), pos, end + 2);
        references(result, result.text);
        tokens.push(result);
        pos = end + 2;
      } else {
        if (operator === '(') parens++;
        if (operator === ')') {
          if (nested && !parens && !cases) return { tokens, end: pos + 1 };
          if (parens) parens--;
        }
        tokens.push(token('op', operator, pos, pos + operator.length));
        pos += operator.length;
      }
    }
  }
  if (nested) reject();
  return { tokens, end: pos };
}

function definitions(tokens: Token[]): Definitions {
  const found: Definitions = new Map();
  for (let i = 0; i < tokens.length; i++) {
    const first = tokens[i]!;
    if (first.kind !== 'word' || !commandPosition(tokens[i - 1])) continue;
    const keyword = first.text === 'function';
    const head = keyword ? tokens[i + 1] : first;
    let open = i + (keyword ? 2 : 1);
    const paired = tokens[open]?.text === '(' && tokens[open + 1]?.text === ')';
    if (!head || !(keyword || paired) || !/^[A-Za-z_][\w:.-]*$/.test(head.text)) continue;
    if (paired) open += 2;
    while (tokens[open]?.kind === 'newline') open++;
    let close = open,
      depth = 1;
    if (tokens[open]?.text === '{') {
      while (depth && ++close < tokens.length) {
        const { reserved, text } = tokens[close]!;
        if (reserved && text === '{') depth++;
        if (reserved && text === '}') depth--;
      }
    }
    const after = tokens[close + 1];
    found.set(
      head.text,
      found.has(head.text) || depth
        ? null
        : {
            name: head.text,
            at: first.start,
            head,
            body: tokens.slice(open + 1, close),
            end: tokens[close]!.end,
            clean: !after || after.kind === 'newline' || after.text === ';',
          },
    );
    if (keyword) i++;
  }
  return found;
}

const fileTest = /^-(?:[a-hkprstuvwxLNOGS]|nt|ot|ef)$/;
const volatile =
  /^(?:[$!-]|RANDOM|SRANDOM|SECONDS|EPOCH\w+|BASHPID|PPID|FUNCNAME|LINENO|BASH_SOURCE|BASH_LINENO)$/;
// Stream filters: flags, options taking a value, and the number of non-file operands.
const filters = new Map<string, readonly [string, string, number]>([
  ['tr', ['cCds', '', 2]],
  ['cut', ['s', 'bcdf', 0]],
  ['sort', ['bcdfghinMrsuV', 'kt', 0]],
  ['uniq', ['cdiu', 'fsw', 0]],
  ['head', ['q0123456789', 'cn', 0]],
  ['tail', ['q0123456789', 'cn', 0]],
  ['wc', ['clmwL', '', 0]],
  ['rev', ['', '', 0]],
  ['tac', ['', '', 0]],
  ['fold', ['bs', 'w', 0]],
  ['cat', ['', '', 0]],
  ['grep', ['EFGPabchinoqsvwxz', 'ABCem', 1]],
]);
// sed is limited to substitution, transliteration and simple line commands (never r, w or e).
const address = String.raw`(?:\d+|\$|/(?:\\.|[^/\\\n])*/)`;
const sedStep = String.raw`[ \t]*(?:${address}(?:,${address})?[ \t]*!?[ \t]*)?(?:s(?<s>[/|#,:_])(?:\\.|(?!\k<s>)[^\\\n])*\k<s>(?:\\.|(?!\k<s>)[^\\\n])*\k<s>[gpiI0-9]*|y(?<y>[/|#,:_])(?:\\.|(?!\k<y>)[^\\\n])*\k<y>(?:\\.|(?!\k<y>)[^\\\n])*\k<y>|[dpq=])[ \t]*(?:[;\n]|$)`;
function safeSed(script: string): boolean {
  const step = new RegExp(sedStep, 'y');
  do {
    if (!step.exec(script)) return false;
  } while (step.lastIndex < script.length);
  return true;
}

function awkReads(program: string): boolean {
  // Blank strings, comments and regular expressions before looking for I/O syntax.
  const code = program.replace(
    /"(?:\\.|[^"\\\n])*"|#.*|(?<=(?:^|[(,~!&|{};=\n])[ \t]*)\/(?:\\.|\[(?:\\.|[^\]\\\n])*\]|[^/\\\n[])+\//g,
    '_',
  );
  if (
    /\b(?:system|getline|ENVIRON|ARGV|ARGC|PROCINFO|rand|srand|systime|strftime)\b|@|>>|(?<!\|)\|(?!\|)|\bprintf?\b[^;}\n]*>/.test(
      code,
    )
  )
    reject();
  // A program made of one BEGIN block never reads input.
  return !/^\s*BEGIN\s*\{(?:[^{}]|\{(?:[^{}]|\{[^{}]*\})*\})*\}\s*$/.test(code);
}

// Returns whether the command consumes standard input; rejects whatever could touch files.
function utility(name: string, args: Token[], locals: Set<string>): boolean {
  if (/^(?::|true|false|break|continue|return|echo|basename|dirname|expr|seq)$/.test(name)) return false;
  if (name === '[' || name === 'test') {
    if (args.some((arg) => arg.fixed && fileTest.test(arg.value))) reject();
    return false;
  }
  if (name === 'printf') {
    let at = 0;
    if (args[0]?.text === '-v') {
      if (!locals.has(args[1]?.text ?? '')) reject();
      at = 2;
    }
    const ended = args[at]?.text === '--';
    const format = args[ended ? at + 1 : at];
    // `%n` assigns a variable and `%(...)T` reads the clock.
    if (
      !format?.fixed ||
      (!ended && format.value.startsWith('-')) ||
      /%[-+ #0-9.*']*[n(]/.test(format.value.replaceAll('%%', ''))
    )
      reject();
    return false;
  }
  if (name === 'read') {
    const targets: string[] = [];
    for (let i = 0; i < args.length; i++) {
      const option = args[i]!.text;
      if (/^-r*[dnN]$/.test(option)) i++;
      else if (/^-r*a$/.test(option)) targets.push(args[++i]?.text ?? '');
      else if (!/^-r+$/.test(option)) targets.push(option);
    }
    if (!targets.length || !targets.every((target) => locals.has(target))) reject();
    return true;
  }
  if (name === 'sed') {
    const inline: Token[] = [],
      operands: Token[] = [];
    for (let i = 0; i < args.length; i++) {
      const arg = args[i]!;
      if (/^-[nEr]+$/.test(arg.text)) continue;
      if (arg.text === '-e') inline.push(args[++i] ?? reject());
      else operands.push(arg);
    }
    if (
      operands.length !== (inline.length ? 0 : 1) ||
      ![...inline, ...operands].every((script) => script.fixed && safeSed(script.value))
    )
      reject();
    return true;
  }
  if (name === 'awk') {
    let program: Token | undefined;
    for (let i = 0; i < args.length; i++) {
      const arg = args[i]!;
      if (arg.text === '-F' || arg.text === '-v') i++;
      else if (arg.value.startsWith('-F')) continue;
      else if (program || !arg.fixed || arg.value.startsWith('-')) reject();
      else program = arg;
    }
    return awkReads((program ?? reject()).value);
  }
  const [flags, valued, limit] = filters.get(name) ?? reject();
  const operands: Token[] = [];
  let ended = false,
    expression = false;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (!ended && arg.text === '--') ended = true;
    else if (!ended && arg.value.length > 1 && arg.value.startsWith('-')) {
      let at = 1;
      while (at < arg.value.length && flags.includes(arg.value[at]!)) at++;
      const letter = arg.value[at];
      if (letter === undefined) {
        if (!arg.fixed) reject();
        continue;
      }
      if (!valued.includes(letter)) reject();
      expression ||= letter === 'e';
      if (arg.fixed && at === arg.value.length - 1) i++;
    } else if (arg.value !== '-' || !arg.fixed) {
      // Data in the pattern position could otherwise be read as an option such as -f or -r.
      if (name === 'grep' && !ended && !arg.fixed && /^(?:-|$)/.test(arg.value)) reject();
      operands.push(arg);
    }
  }
  if (operands.length > (name === 'grep' && expression ? 0 : limit)) reject();
  return true;
}

// Walks one function, and the file functions it calls, against the allowlist.
function analyze(
  name: string,
  known: Definitions,
  callers = new Set<string>(),
): { arity: number; stdin: boolean } {
  const definition = known.get(name);
  if (!definition || callers.has(name)) reject();
  const helper = callers.size > 0;
  callers.add(name);
  const locals = new Set<string>();
  const frames = [{ kind: 'function', piped: false, reads: false }];
  let arity = 0;

  const arithmetic = (body: string): void => {
    if (/\b(?:RANDOM|SRANDOM|SECONDS|EPOCH\w+|BASHPID)\b/.test(body)) reject();
    const writes =
      /(?:\+\+|--)\s*([A-Za-z_]\w*)|\b([A-Za-z_]\w*)\s*(?:\[[^\]]*\])?\s*(?:\+\+|--|(?:<<|>>|[-+*/%&^|])?=(?!=))/g;
    for (const match of body.matchAll(writes)) if (!locals.has((match[1] ?? match[2])!)) reject();
  };
  const inspect = (word: Token): void => {
    if (word.bad) reject();
    for (const used of word.vars) {
      if (/^\d+$/.test(used)) arity = Math.max(arity, Number(used) || reject());
      else if (/^[@*#]$/.test(used) ? !helper : volatile.test(used)) reject();
    }
    word.arith.forEach(arithmetic);
    word.subs.forEach((tokens) => walk(tokens));
  };
  const command = (words: Token[], fed: boolean): void => {
    let at = 0;
    const assigned: string[] = [];
    for (; at < words.length; at++) {
      const match = /^([A-Za-z_]\w*)(\[[^\]]*\])?\+?=/.exec(words[at]!.text);
      if (!match) break;
      inspect(words[at]!);
      if (match[2]) arithmetic(match[2]);
      assigned.push(match[1]!);
    }
    const head = words[at];
    if (!head) {
      if (!assigned.every((item) => locals.has(item))) reject();
      return;
    }
    if (!head.fixed || !assigned.every((item) => /^(?:IFS|LANG|LC_\w+)$/.test(item))) reject();
    const args = words.slice(at + 1);
    args.forEach(inspect);
    if (/^(?:local|declare|typeset)$/.test(head.text) && !known.has(head.text)) {
      for (const arg of args)
        if (!/^-[air]+$/.test(arg.text))
          locals.add(/^([A-Za-z_]\w*)(?:\+?=|$)/.exec(arg.text)?.[1] ?? reject());
      return;
    }
    if (head.value !== 'return' && args.some((arg) => arg.split || arg.glob)) reject();
    const reads = known.has(head.value)
      ? analyze(head.value, known, callers).stdin
      : utility(head.value, args, locals);
    if (reads && !fed) frames.at(-1)!.reads = true;
  };
  const walk = (list: Token[]): void => {
    const base = frames.length;
    let i = 0,
      piped = false;
    // Allows discarding output, joining stderr and here-strings. `fed` means stdin was replaced.
    const redirect = (): { fed: boolean } | undefined => {
      let at = i;
      const first = list[at],
        second = list[at + 1];
      if (
        first?.kind === 'word' &&
        /^\d+$/.test(first.text) &&
        second?.start === first.end &&
        /^[<>]/.test(second.text)
      )
        at++;
      const operator = list[at],
        target = list[at + 1];
      if (operator?.kind !== 'op' || !/[<>]/.test(operator.text)) return undefined;
      if (target?.kind !== 'word') reject();
      const here = operator.text === '<<<';
      if (here) inspect(target);
      else if (
        !target.fixed ||
        !(target.value === '/dev/null'
          ? /^(?:&?>>?|>\||<)$/.test(operator.text)
          : operator.text === '>&' && /^[12]$/.test(target.value))
      )
        reject();
      i = at + 2;
      return { fed: here || operator.text === '<' };
    };
    const open = (kind: string): void => {
      frames.push({ kind, piped, reads: false });
      i++;
    };
    const close = (kind: string): void => {
      const frame = frames.length > base ? frames.pop()! : reject();
      if (frame.kind !== kind) reject();
      i++;
      let fed = frame.piped;
      for (let found = redirect(); found; found = redirect()) fed ||= found.fed;
      if (frame.reads && !fed) frames.at(-1)!.reads = true;
    };
    const skipNewlines = (): void => {
      while (list[i]?.kind === 'newline') i++;
    };
    // Skips one `case` pattern list, leaving `esac` to the main loop.
    const pattern = (): void => {
      skipNewlines();
      if (list[i]?.reserved && list[i]!.text === 'esac') return;
      for (; list[i] && list[i]!.text !== ')'; i++) inspect(list[i]!);
      i++;
    };
    while (i < list.length) {
      const { kind, text, reserved } = list[i]!;
      if (kind === 'newline') {
        if (!list[i - 1]?.text.startsWith('|')) piped = false;
        i++;
      } else if (kind === 'arith') inspect(list[i++]!);
      else if (kind === 'op' && !/[<>]/.test(text)) {
        if (text === '(') {
          open('(');
          piped = false;
        } else if (text === ')') close('(');
        else if (text === '|' || text === '|&') {
          piped = true;
          i++;
        } else if (text === ';' || text === '&&' || text === '||') {
          piped = false;
          i++;
        } else if (/^;[;&]&?$/.test(text) && frames.at(-1)!.kind === 'case') {
          piped = false;
          i++;
          pattern();
        } else reject(); // background jobs
      } else if (reserved) {
        if (text === 'if') open('if');
        else if (text === 'while' || text === 'until') open('do');
        else if (text === '{') open('{');
        else if (text === 'fi') close('if');
        else if (text === 'done') close('do');
        else if (text === '}') close('{');
        else if (text === 'esac') close('case');
        else if (/^(?:then|elif|else|do|!)$/.test(text)) i++;
        else if (text === 'for') {
          open('do');
          const variable = list[i++] ?? reject();
          if (variable.kind === 'arith') inspect(variable);
          else if (!locals.has(variable.text)) reject();
          else if (list[i]?.text === 'in') {
            for (i++; list[i]?.kind === 'word'; i++) {
              inspect(list[i]!);
              if (list[i]!.split || list[i]!.glob) reject();
            }
          } else if (!helper) reject();
        } else if (text === 'case') {
          open('case');
          inspect(list[i++] ?? reject());
          skipNewlines();
          if (list[i++]?.text !== 'in') reject();
          pattern();
        } else if (text === '[[') {
          for (i++; list[i]?.text !== ']]'; i++) {
            const part = list[i] ?? reject();
            inspect(part);
            if (part.fixed && fileTest.test(part.value)) reject();
          }
          i++;
        } else reject();
      } else {
        const words: Token[] = [];
        let fed = piped;
        for (;;) {
          const redirected = redirect();
          if (redirected) {
            fed ||= redirected.fed;
            continue;
          }
          const next = list[i];
          if (next?.kind !== 'word') break;
          words.push(next);
          i++;
          if (next.text.endsWith('=') && list[i]?.text === '(' && list[i]!.start === next.end) {
            for (i++; list[i]?.text !== ')'; i++) {
              const item = list[i] ?? reject();
              inspect(item);
              if (item.split || item.glob) reject();
            }
            i++;
          }
        }
        if (list[i]?.text === '(') reject(); // nested function definition
        command(words, fed);
      }
    }
    if (frames.length !== base) reject();
  };

  walk(definition.body);
  callers.delete(name);
  return { arity, stdin: frames[0]!.reads };
}

// Shell runtime. `@{` stands for `${`, which a template literal would interpolate.
// Data moves as decimal bytes and octal escapes, so it is never parsed as shell or awk code.
const encoder = String.raw`
_fa_json() {
  LC_ALL=C command od -An -v -tu1 | LC_ALL=C command awk -v strict="@{1:-0}" '
    function unit(u) { printf "\\u%04x", u }
    function take(b) {
      if (need) {
        if (b < low || b > high) exit 3
        low = 128; high = 191; code = code * 64 + b % 64
        if (--need) return
        if (code < 65536) unit(code)
        else { unit(55296 + int((code - 65536) / 1024)); unit(56320 + code % 1024) }
        return
      }
      if (strict && (b == 36 || b == 96)) exit 3
      if (b == 34 || b == 92) printf "\\%c", b
      else if (b < 32) unit(b)
      else if (b < 128) printf "%c", b
      else {
        low = 128; high = 191
        if (b >= 194 && b <= 223) { need = 1; code = b - 192 }
        else if (b >= 224 && b <= 239) { need = 2; code = b - 224; if (b == 224) low = 160; if (b == 237) high = 159 }
        else if (b >= 240 && b <= 244) { need = 3; code = b - 240; if (b == 240) low = 144; if (b == 244) high = 143 }
        else exit 3
      }
    }
    { for (i = 1; i <= NF; i++) take($i + 0) }
    END { if (need) exit 3 }
  '
}
`;
const recorder = String.raw`
_fa_record() (
  set +eu
  _fa_want=$1
  shift
  [ "$#" -eq "$_fa_want" ] && [ -n "@{FAST_ANYTHING_OUTPUT:-}" ] || exit 0
  LC_ALL=C
  _fa_total=0
  for _fa_arg do _fa_total=$((_fa_total + @{#_fa_arg})); done
  [ "$_fa_total" -le 2097152 ] || exit 0
  : >>"$FAST_ANYTHING_OUTPUT" || exit 0
  command awk 'END { exit NR >= 16 }' <"$FAST_ANYTHING_OUTPUT" || exit 0
  _fa_args=
  for _fa_arg do
    _fa_item=$(command printf '%s' "$_fa_arg" | _fa_json 1) || exit 0
    _fa_args=$_fa_args@{_fa_args:+,}\"$_fa_item\"
  done
  _fa_line="{\"args\":[$_fa_args]}"
  _fa_size=$(command wc -c <"$FAST_ANYTHING_OUTPUT")
  [ $((_fa_size + @{#_fa_line} + 1)) -le 8388608 ] || exit 0
  command printf '%s\n' "$_fa_line" >>"$FAST_ANYTHING_OUTPUT"
)
`;
// The first call may sit in a subshell, so the main shell is stopped through a signal.
const replayer = String.raw`
_fa_fail() {
  command kill -USR2 $$
  exit 70
}
_fa_replay() {
  case $- in *e*) _fa_errexit=-e ;; *) _fa_errexit=+e ;; esac
  set +e
  _fa_want=$1
  _fa_call=$2
  [ -n "@{FAST_ANYTHING_OUTPUT:-}" ] && [ -r "@{FAST_ANYTHING_INPUT:-}" ] || _fa_fail
  _fa_dir=$FAST_ANYTHING_OUTPUT.fa-$$
  if ! command mkdir "$_fa_dir" 2>/dev/null; then
    [ -d "$_fa_dir" ] || _fa_fail
    exit 0
  fi
  command od -An -v -tu1 <"$FAST_ANYTHING_INPUT" | LC_ALL=C command awk -v want="$_fa_want" '
    function out(b) { if (b == 0 || b == 36 || b == 96) exit 3; printf "\\%03o", b }
    function utf(u) {
      if (u < 128) out(u)
      else if (u < 2048) { out(192 + int(u / 64)); out(128 + u % 64) }
      else if (u < 65536) { out(224 + int(u / 4096)); out(128 + int(u / 64) % 64); out(128 + u % 64) }
      else { out(240 + int(u / 262144)); out(128 + int(u / 4096) % 64); out(128 + int(u / 64) % 64); out(128 + u % 64) }
    }
    function hex(p,   k, b, v) {
      for (k = 0; k < 4; k++) {
        b = c[p + k]
        if (b >= 48 && b <= 57) v = v * 16 + b - 48
        else if (b >= 65 && b <= 70) v = v * 16 + b - 55
        else if (b >= 97 && b <= 102) v = v * 16 + b - 87
        else exit 3
      }
      return v
    }
    function text(p,   b, u, l) {
      while (p <= n) {
        b = c[p++]
        if (b == 34) return p
        if (b < 32) exit 3
        if (b != 92) { out(b); continue }
        b = c[p++]
        if (b == 34 || b == 92 || b == 47) out(b)
        else if (b == 98) out(8)
        else if (b == 102) out(12)
        else if (b == 110) out(10)
        else if (b == 114) out(13)
        else if (b == 116) out(9)
        else if (b == 117) {
          u = hex(p); p += 4
          if (u >= 56320 && u <= 57343) exit 3
          if (u >= 55296 && u <= 56319) {
            if (c[p] != 92 || c[p + 1] != 117) exit 3
            l = hex(p + 2); p += 6
            if (l < 56320 || l > 57343) exit 3
            u = 65536 + (u - 55296) * 1024 + l - 56320
          }
          utf(u)
        } else exit 3
      }
      exit 3
    }
    function number(p) {
      if (c[p] == 45) out(c[p++])
      if (c[p] == 48) { out(c[p++]); return p }
      if (c[p] < 49 || c[p] > 57) exit 3
      while (c[p] >= 48 && c[p] <= 57) out(c[p++])
      return p
    }
    function row(   p, count) {
      if (!n) return
      c[n + 1] = 0
      p = 1
      if (c[p++] != 91) exit 3
      while (c[p] != 93) {
        if (count++ && c[p++] != 44) exit 3
        if (c[p] == 34) p = text(p + 1)
        else p = number(p)
        printf "\n"
      }
      if (p != n || count != want) exit 3
      n = 0
    }
    { for (i = 1; i <= NF; i++) if ($i == 10) row(); else c[++n] = $i + 0 }
    END { row() }
  ' >"$_fa_dir/args" || _fa_fail
  while :; do
    set --
    while [ "$#" -lt "$_fa_want" ]; do
      IFS= read -r _fa_octal <&3 || break 2
      _fa_arg=$(command printf "$_fa_octal" && command printf x) || _fa_fail
      set -- "$@" "@{_fa_arg%x}"
    done
    (set "$_fa_errexit"; "$_fa_call" "$@") </dev/null >|"$_fa_dir/stdout" 3<&-
    _fa_status=$?
    [ "$(command wc -c <"$_fa_dir/stdout")" -le 8388608 ] || _fa_fail
    _fa_text=$(_fa_json <"$_fa_dir/stdout") || _fa_fail
    _fa_after=
    for _fa_arg do
      _fa_item=$(command printf '%s' "$_fa_arg" | _fa_json) || _fa_fail
      _fa_after=$_fa_after@{_fa_after:+,}\"$_fa_item\"
    done
    command printf '{"value":{"status":%s,"stdout":"%s"},"after":[%s]}\n' "$_fa_status" "$_fa_text" "$_fa_after" >>"$FAST_ANYTHING_OUTPUT" || _fa_fail
  done 3<"$_fa_dir/args"
  trap - EXIT
  command kill -USR1 $$
  exit 0
}
trap 'command rm -rf "@{FAST_ANYTHING_OUTPUT:?}.fa-$$"; trap - EXIT; exit 0' USR1
trap 'command rm -rf "@{FAST_ANYTHING_OUTPUT:?}.fa-$$"; trap - EXIT; exit 70' USR2
`;

const inert = new Set([
  'echo',
  'printf',
  'local',
  'declare',
  'typeset',
  'export',
  'readonly',
  'return',
  '[',
  'test',
  '[[',
  'case',
  'for',
  ':',
  'true',
]);

// Replay stops the main shell between commands. If the first call is inside `$(...)`, the command
// holding that substitution still runs once with empty text, so only inert commands may hold one.
function inertCallSites(tokens: Token[], known: Definitions, target: string): boolean {
  const callers = new Set([target]);
  const calls = (list: Token[]): boolean =>
    list.some(
      (item) =>
        callers.has(item.value) ||
        item.subs.some(calls) ||
        (item.text.includes('`') && [...callers].some((name) => item.text.includes(name))),
    );
  for (let size = 0; size !== callers.size;) {
    size = callers.size;
    for (const definition of known.values())
      if (definition && calls(definition.body)) callers.add(definition.name);
  }
  const check = (list: Token[]): boolean => {
    let head: string | undefined,
      holds = false,
      test = false;
    for (let i = 0; i <= list.length; i++) {
      const item = list[i];
      if (
        !item ||
        (!test && (item.kind === 'newline' || (item.kind === 'op' && !/[<>]/.test(item.text))))
      ) {
        if (holds && head !== undefined && !inert.has(head)) return false;
        head = undefined;
        holds = false;
        continue;
      }
      if (item.reserved && item.text === '[[') test = true;
      if (item.reserved && item.text === ']]') test = false;
      if (
        item.kind === 'word' &&
        (!item.reserved || inert.has(item.text)) &&
        !/^[A-Za-z_]\w*(?:\[[^\]]*\])?\+?=/.test(item.text)
      )
        head ??= item.value || item.text;
      holds ||= item.subs.some(calls) || (item.text.includes('`') && calls([item]));
      if (!item.subs.every((sub) => check(sub))) return false;
    }
    return true;
  };
  return check(tokens);
}

function parse(text: string, file: string): { tokens: Token[]; known: Definitions } | undefined {
  const first = text.split('\n', 1)[0]!;
  const supported = first.startsWith('#!')
    ? /^#!\s*(?:\S*\/env\s+(?:-S\s+)?)?(?:\S*\/)?(?:ba|da|a)?sh(?:\s|$)/.test(first)
    : /\.(?:sh|bash)$/i.test(file);
  // Aliases, exported functions and our own signals would change what the probe means.
  if (
    !supported ||
    /\r|_fa_/.test(text) ||
    /^[ \t]*alias[ \t]|\btrap\b.*\b(?:SIG)?USR[12]\b|\bexport[ \t]+-f\b/m.test(text)
  )
    return undefined;
  try {
    const { tokens } = lex(text);
    const known = definitions(tokens);
    return ['command', 'builtin', 'set', 'trap', 'kill', 'exit', 'read', 'shift'].some((name) =>
      known.has(name),
    )
      ? undefined
      : { tokens, known };
  } catch (error) {
    if (error instanceof Unsupported) return undefined;
    throw error;
  }
}

function discover(text: string, file: string): Binding[] {
  const parsed = parse(text, file);
  if (!parsed) return [];
  const { tokens, known } = parsed;
  const found: Binding[] = [];
  for (const definition of known.values()) {
    if (!definition?.clean) continue;
    try {
      const { arity, stdin } = analyze(definition.name, known);
      if (!arity || stdin || !inertCallSites(tokens, known, definition.name)) continue;
      found.push({
        name: definition.name,
        line: text.slice(0, definition.at).split('\n').length,
        parameters: Array<Shape>(arity).fill('string'),
        signature: `${definition.name}()`,
      });
    } catch (error) {
      if (!(error instanceof Unsupported)) throw error;
    }
  }
  return found;
}

function instrument(text: string, file: string, target: Binding, mode: ProbeMode): string | undefined {
  const binding = discover(text, file).find(
    (item) => item.name === target.name && item.line === target.line && item.signature === target.signature,
  );
  if (!binding || binding.parameters.length !== target.parameters.length) return undefined;
  const { head, end } = parse(text, file)!.known.get(target.name)!;
  const original = `_fa_orig_${target.name}`,
    count = binding.parameters.length;
  const wrapper =
    mode === 'record'
      ? `${target.name}() { _fa_record ${count} "$@" || :; ${original} "$@"; }`
      : `${target.name}() { _fa_replay ${count} ${original}; }`;
  const runtime = (encoder + (mode === 'record' ? recorder : replayer)).replaceAll('@{', () => '${');
  const top = text.startsWith('#!') ? text.indexOf('\n') + 1 : 0;
  return (
    text.slice(0, top) +
    runtime +
    text.slice(top, head.start) +
    original +
    text.slice(head.end, end) +
    '\n' +
    wrapper +
    text.slice(end)
  );
}

export const shell = { languages: ['shell'], discover, instrument } satisfies Adapter;
