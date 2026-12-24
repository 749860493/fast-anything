import type { Adapter, Binding, ProbeMode, Shape } from './types.js';
import { sameBinding } from './native.js';

// The probe never rewrites a function body. It adds a module at the top of the
// file and shadows the selected function right after its definition, so that
// recursive calls stay on the original and only outer calls are observed.
type Token = { text: string; start: number; end: number; depth: number };
type Site = { binding: Binding; result: string; top: number; end: number };

const space = /\s+/y;
const quoted = /\{(?:%%?[A-Za-z_][\w'.]*[ \t]*)?([a-z_]*)\|/y;
const literal = String.raw`"[^"\\]*(?:\\[\s\S][^"\\]*)*"`;
const character = String.raw`'(?:\\(?:[\\"'ntbr ]|\d{3}|x[\da-fA-F]{2}|o[0-3][0-7]{2})|\r?\n|[^\\'\r\n])'`;
const identifier = String.raw`[\p{L}_][\p{L}\p{M}\p{N}_']*`;
const lexeme = new RegExp(
  [
    literal,
    character,
    String.raw`(?:\\#)?` + identifier,
    String.raw`\d(?:[eEpP][+-]|[\w.])*`,
    ';;',
    String.raw`[()[\]{};,'"\x60]`,
    String.raw`[!$%&*+\-./:<=>?@^|~#]+`,
    String.raw`\\`,
  ].join('|'),
  'uy',
);
const inComment = new RegExp(
  [String.raw`\(\*`, String.raw`\*\)`, quoted.source, literal, '"', character, identifier].join('|'),
  'gu',
);
const openers = new Set(['(', '[', '{', 'begin', 'struct', 'sig', 'object', 'do']);
const closers = new Map([
  [')', ['(']],
  [']', ['[']],
  ['}', ['{']],
  ['end', ['begin', 'struct', 'sig', 'object']],
  ['done', ['do']],
]);
const keywords = new Set(
  (
    'and as assert asr begin class constraint do done downto effect else end exception external false for ' +
    'fun function functor if in include inherit initializer land lazy let lor lsl lsr lxor match method mod ' +
    'module mutable new nonrec object of open or private rec sig struct then to true try type val virtual ' +
    'when while with _'
  ).split(' '),
);
const lower = /^[a-z_][\w']*$/;
const shapes = new Map<string, Shape>([
  ['int', 'int'],
  ['bool', 'bool'],
  ['int list', 'ints'],
]);
const structure = new Set([
  'type',
  'module',
  'open',
  'include',
  'exception',
  'external',
  'class',
  'val',
  'method',
]);

// Offset after a {id|...|id} literal, or -1 when it never closes.
function closeQuoted(text: string, open: RegExpExecArray) {
  const close = `|${open[1]}}`;
  const at = text.indexOf(close, open.index + open[0]!.length);
  return at < 0 ? -1 : at + close.length;
}

// Comments nest, and literals inside them may contain comment delimiters.
function closeComment(text: string, from: number) {
  inComment.lastIndex = from + 2;
  let depth = 1;
  let match: RegExpExecArray | null;
  while ((match = inComment.exec(text))) {
    const part = match[0]!;
    if (part === '(*') depth++;
    else if (part === '*)') {
      if (!--depth) return inComment.lastIndex;
    } else if (part === '"') break;
    else if (part.startsWith('{')) {
      const end = closeQuoted(text, match);
      if (end < 0) break;
      inComment.lastIndex = end;
    }
  }
  return -1;
}

function lex(text: string, from: number) {
  const tokens: Token[] = [],
    open: string[] = [];
  for (let start = from; start < text.length;) {
    space.lastIndex = start;
    if (space.test(text)) {
      start = space.lastIndex;
      continue;
    }
    if (text.startsWith('(*', start)) {
      start = closeComment(text, start);
      if (start < 0) return;
      continue;
    }
    quoted.lastIndex = lexeme.lastIndex = start;
    const raw = quoted.exec(text);
    const word = raw ? '""' : lexeme.exec(text)?.[0];
    const end = raw ? closeQuoted(text, raw) : start + (word?.length ?? 0);
    if (!word || word === '"' || end < 0) return;
    const expected = closers.get(word);
    if (expected && !expected.includes(open.pop() ?? '')) return;
    tokens.push({ text: word, start, end, depth: open.length });
    if (openers.has(word)) open.push(word);
    start = end;
  }
  return open.length ? undefined : tokens;
}

// The name after `let` or `and`, skipping an attribute such as [@inline] and `rec`.
function boundName(tokens: Token[], from: number) {
  let i = from + 1;
  if (tokens[i]?.text === '[') {
    while (i < tokens.length && !(tokens[i]!.text === ']' && !tokens[i]!.depth)) i++;
    i++;
  }
  if (tokens[i]?.text === 'rec') i++;
  return tokens[i]?.text ?? '';
}

// let [rec] name (a : T) ... : R =
function head(tokens: Token[], start: number) {
  const at = (i: number) => tokens[i]?.text ?? '';
  let i = start + (at(start + 1) === 'rec' ? 2 : 1);
  const name = at(i++);
  if (!lower.test(name) || keywords.has(name)) return;
  const annotation = (stop: string) => {
    const words: string[] = [];
    while (words.length < 3 && at(i) && at(i) !== stop) words.push(at(i++));
    return at(i++) === stop ? words.join(' ') : '';
  };
  const parameters: Shape[] = [];
  while (at(i) === '(') {
    const parameter = at(i + 1);
    if (!lower.test(parameter) || (parameter !== '_' && keywords.has(parameter)) || at(i + 2) !== ':')
      return;
    i += 3;
    const shape = shapes.get(annotation(')'));
    if (!shape) return;
    parameters.push(shape);
  }
  if (!parameters.length || at(i++) !== ':') return;
  const spelled = annotation('=');
  const result = spelled === 'unit' ? spelled : shapes.get(spelled);
  return result ? { name, parameters, result, body: i } : undefined;
}

// Index of the token that starts the next structure item. Undefined when the
// body cannot be delimited safely, including mutually recursive `and` chains.
function bodyEnd(text: string, tokens: Token[], from: number, definitions: Set<number>) {
  let locals = 0,
    i = from;
  for (; i < tokens.length; i++) {
    const { text: word, depth, start } = tokens[i]!;
    if (depth) continue;
    if (word === ';;' || definitions.has(i)) break;
    if (word === 'let') locals++;
    else if (word === 'in') locals--;
    else if (word === 'and' && !locals) return;
    else if (structure.has(word) && !['let', 'with', '|'].includes(tokens[i - 1]!.text)) {
      if (text[start - 1] === '\n') break;
      return;
    }
  }
  return i > from ? i : undefined;
}

function parse(text: string, file: string): Site[] {
  if (!file.endsWith('.ml') || text.includes('Fav4_probe')) return [];
  const top = /^#!.*\n/.exec(text)?.[0]?.length ?? 0;
  const tokens = lex(text, top);
  if (!tokens) return [];
  // `in` closes the nearest open `let`. A `let` left open is a structure item.
  const open: number[] = [];
  for (const [i, { text: word, depth }] of tokens.entries()) {
    if (depth) continue;
    if (word === 'let') open.push(i);
    else if (word === 'in' && open.pop() === undefined) return [];
  }
  const definitions = new Set(open),
    bound = new Map<string, number>();
  for (const [i, token] of tokens.entries()) {
    if (token.depth || !(definitions.has(i) || token.text === 'and')) continue;
    const name = boundName(tokens, i);
    bound.set(name, (bound.get(name) ?? 0) + 1);
  }
  const found: Site[] = [];
  for (const i of open) {
    const { start } = tokens[i]!;
    if (start !== top && text[start - 1] !== '\n') continue;
    const parsed = head(tokens, i);
    if (!parsed || bound.get(parsed.name) !== 1) continue;
    const next = bodyEnd(text, tokens, parsed.body, definitions);
    if (next === undefined) continue;
    const { name, parameters, result, body } = parsed;
    const signature = tokens
      .slice(i, body - 1)
      .map((t) => t.text)
      .filter((word) => word !== 'rec')
      .join(' ');
    const binding = { name, line: text.slice(0, start).split('\n').length, parameters, signature };
    found.push({ binding, result, top, end: tokens[next - 1]!.end });
  }
  return found;
}

// Standard library only. `open Stdlib` protects the probe from -open flags.
const common = String.raw`  [@@@ocaml.warning "-a"]
  open Stdlib

  exception Skip

  let busy = ref false
  let count = ref 0
  let bytes = ref 0
  let require ok = if not ok then raise Skip

  let wide n =
    let w = Int64.of_int n in
    w > 9007199254740991L || w < -9007199254740991L

  let put_int input b n =
    if wide n then begin
      require (not input);
      Buffer.add_char b '"';
      Buffer.add_string b (string_of_int n);
      Buffer.add_char b '"'
    end else Buffer.add_string b (string_of_int n)

  let int n input b = put_int input b n
  let bool v _ b = Buffer.add_string b (string_of_bool v)
  let unit () _ b = Buffer.add_string b "null"

  let ints xs input b =
    let rec each i = function
      | [] -> ()
      | x :: rest ->
          require (i < 300000);
          if i > 0 then Buffer.add_char b ',';
          put_int input b x;
          each (i + 1) rest
    in
    Buffer.add_char b '[';
    each 0 xs;
    Buffer.add_char b ']'

  let array input items =
    let b = Buffer.create 256 in
    Buffer.add_char b '[';
    List.iteri (fun i add -> if i > 0 then Buffer.add_char b ','; add input b) items;
    Buffer.add_char b ']';
    require (not input || Buffer.length b <= 2097152);
    Buffer.contents b

  let text value =
    let b = Buffer.create 64 in
    value false b;
    Buffer.contents b

  let save limit row =
    require (!bytes + String.length row < limit);
    let out =
      open_out_gen [ Open_wronly; Open_append; Open_creat; Open_binary ] 0o600
        (Sys.getenv "FAST_ANYTHING_OUTPUT")
    in
    output_string out row;
    output_char out '\n';
    close_out out;
    bytes := !bytes + String.length row + 1;
    incr count
`;

// Arguments are immutable OCaml values, so `after` is the captured input.
// No `ns`: the standard library has no monotonic wall clock.
const recorder = String.raw`
  let record args result run =
    if !busy || !count >= 16 then run ()
    else begin
      busy := true;
      let before = try Some (array true args) with _ -> None in
      let value = try run () with e -> busy := false; raise e in
      (try
         match before with
         | Some a ->
             save 8388608
               ("{\"args\":" ^ a ^ ",\"value\":" ^ text (result value) ^ ",\"after\":" ^ a ^ "}")
         | None -> ()
       with _ -> ());
      busy := false;
      value
    end
`;

// A reader for exactly the compact JSON the coordinator writes for these types.
const replayer = String.raw`
  let line = ref ""
  let pos = ref 0
  let peek () = if !pos < String.length !line then String.get !line !pos else ' '
  let expect c = require (peek () = c); incr pos
  let finish () = require (!pos = String.length !line)

  let read_int () =
    let first = !pos in
    if peek () = '-' then incr pos;
    let digits = !pos in
    while peek () >= '0' && peek () <= '9' do incr pos done;
    let size = !pos - digits in
    require (size >= 1 && size <= 16 && (size = 1 || String.get !line digits <> '0'));
    let exact = Int64.of_string (String.sub !line first (!pos - first)) in
    let value = Int64.to_int exact in
    require (Int64.of_int value = exact && not (wide value));
    value

  let read_bool () =
    let is_true = peek () = 't' in
    String.iter expect (string_of_bool is_true);
    is_true

  let read_ints () =
    expect '[';
    let rec each items size =
      require (size < 300000);
      let items = read_int () :: items in
      if peek () = ',' then (incr pos; each items (size + 1))
      else (expect ']'; List.rev items)
    in
    if peek () = ']' then (incr pos; []) else each [] 0

  let answer args value =
    let after = array false args in
    save 33554432 ("{\"value\":" ^ text value ^ ",\"after\":" ^ after ^ "}")

  let replay (_ : 'r -> bool -> Buffer.t -> unit) (run : unit -> 'r) case : 'r =
    if !busy then run ()
    else begin
      busy := true;
      let status =
        try
          let input = open_in_bin (Sys.getenv "FAST_ANYTHING_INPUT") in
          require (in_channel_length input <= 16777216);
          let rec each seen =
            match input_line input with
            | exception End_of_file -> require (seen > 0)
            | next ->
                require (seen < 48 && String.length next <= 2097152);
                line := next;
                pos := 0;
                case ();
                each (seen + 1)
          in
          each 0;
          0
        with _ -> 2
      in
      exit status
    end
`;

function wrapper({ binding: { name, parameters }, result }: Site, mode: ProbeMode) {
  const args = parameters.map((_, i) => 'fav4a' + i);
  const encoded = (values: string[]) =>
    '[ ' + parameters.map((shape, i) => `Fav4_probe.${shape} ${values[i]}`).join('; ') + ' ]';
  const original = `(fun () -> ${name} ${args.join(' ')})`;
  const start = `let ${name} ${args.join(' ')} =\n`;
  const finish = '\n  [@@ocaml.warning "-a"]';
  if (mode === 'record')
    return `${start}  Fav4_probe.record
    ${encoded(args)}
    Fav4_probe.${result}
    ${original}${finish}`;
  const cases = parameters.map((_, i) => 'fav4b' + i);
  const reads = parameters
    .map((shape, i) => `      let ${cases[i]} = Fav4_probe.read_${shape} () in`)
    .join("\n      Fav4_probe.expect ',';\n");
  return `${start}  Fav4_probe.replay Fav4_probe.${result}
    ${original}
    (fun () ->
      Fav4_probe.expect '[';
${reads}
      Fav4_probe.expect ']';
      Fav4_probe.finish ();
      let fav4value = ${name} ${cases.join(' ')} in
      Fav4_probe.answer
        ${encoded(cases)}
        (Fav4_probe.${result} fav4value))${finish}`;
}

export const ocaml: Adapter = {
  languages: ['ocaml'],
  discover: (text, file) => parse(text, file).map((site) => site.binding),
  instrument(text, file, target, mode) {
    const site = parse(text, file).find((s) => sameBinding(s.binding, target));
    if (!site) return;
    const probe =
      'module Fav4_probe = struct\n' +
      common +
      (mode === 'record' ? recorder : replayer) +
      'end [@@ocaml.warning "-a"]';
    return (
      text.slice(0, site.top) +
      probe +
      '\n\n' +
      text.slice(site.top, site.end) +
      '\n\n' +
      wrapper(site, mode) +
      '\n' +
      text.slice(site.end)
    );
  },
};
