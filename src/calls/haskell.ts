// Haskell calls are probed without renaming anything: the original signature and
// equations move, uniformly indented, into the where block of a wrapper with the
// same name. Self recursion therefore stays direct and layout is preserved.
import type { Adapter, Binding, ProbeMode, Shape } from './types.js';

type Kind = { shape: Shape; read: string; input: string; output: string; force: string };
type Token = { text: string; at: number };
type Range = [number, number];
type Site = {
  binding: Binding;
  parameters: Kind[];
  result: Kind;
  signature: Range;
  equations: Range;
  pragmaAt: number;
  importAt: number;
  hasPrelude: boolean;
};

const scalar = (shape: Shape, read: string, input: string, output: string): Kind => ({
  shape,
  read,
  input,
  output,
  force: 'faCallsDone',
});
const list = (item: Kind): Kind => ({
  shape: 'ints',
  read: `(faCallsReadList ${item.read})`,
  input: `(faCallsList ${item.input})`,
  output: `(faCallsList ${item.output})`,
  force: 'faCallsForce',
});
const int = scalar('int', 'faCallsReadInt', 'faCallsArgInt', 'faCallsOutInt');
const integer = scalar('int', 'faCallsReadInteger', 'faCallsExact', 'faCallsWide');
const kinds = new Map<string, Kind>([
  ['Int', int],
  ['Integer', integer],
  ['Bool', scalar('bool', 'faCallsReadBool', 'faCallsBool', 'faCallsBool')],
  ['[Int]', list(int)],
  ['[Integer]', list(integer)],
]);

// Extensions that change neither evaluation order nor the meaning of the probe.
const extensions = new Set([
  'BangPatterns',
  'BinaryLiterals',
  'GHC2021',
  'Haskell2010',
  'LambdaCase',
  'MultiWayIf',
  'NumericUnderscores',
  'RecordWildCards',
  'ScopedTypeVariables',
  'TupleSections',
]);
const fileKinds = ['LANGUAGE', 'OPTIONS_GHC', 'OPTIONS'];
const word = /(?:[A-Z][\w']*\.)*[A-Za-z_][\w']*|[!#$%&*+./<=>?@\\^|~:-]+|\S/g;
const tokenize = (code: string): Token[] =>
  [...code.matchAll(word)].map((m) => ({ text: m[0], at: m.index! }));
const clean = (text: string) => text.replace(/^﻿/, '');

// Blank comments and literal contents while keeping every offset and newline.
function mask(text: string) {
  const code = text.split('');
  const spans: Range[] = [];
  const pragmas: { kind: string; body: string; end: number }[] = [];
  const lexeme = /\{-|[!#$%&*+./<=>?@\\^|~:-]+|[A-Za-z_][\w']*|"|'(?:\\(?:\\|'|[^'\\\n]+)|[^'\\\n])'/uy;
  const escape = /\\(?:\s+\\|[^\n])/y; // string gap or ordinary escape
  const blank = (from: number, to: number) => {
    for (let i = from; i < to; i++) if (code[i] !== '\n' && code[i] !== '\r') code[i] = ' ';
    spans.push([from, to]);
  };
  for (let i = 0; i < text.length;) {
    lexeme.lastIndex = i;
    const found = lexeme.exec(text)?.[0];
    if (!found) {
      i++;
      continue;
    }
    let end = i + found.length;
    if (found === '{-') {
      let depth = 1;
      for (; depth && end < text.length; end++) {
        if (text.startsWith('{-', end)) (depth++, end++);
        else if (text.startsWith('-}', end)) (depth--, end++);
      }
      if (depth) return;
      const pragma = /^\{-#\s*(\w+)([\s\S]*)#-\}$/.exec(text.slice(i, end));
      if (pragma) pragmas.push({ kind: pragma[1]!.toUpperCase(), body: pragma[2]!, end });
      blank(i, end);
    } else if (/^--+$/.test(found)) {
      const newline = text.indexOf('\n', i);
      end = newline < 0 ? text.length : newline;
      blank(i, end);
    } else if (found === '"') {
      if (text.startsWith('"""', i)) return;
      while (text[end] !== '"') {
        if (end >= text.length || text[end] === '\n') return;
        if (text[end] !== '\\') end++;
        else {
          escape.lastIndex = end;
          if (!escape.test(text)) return;
          end = escape.lastIndex;
        }
      }
      blank(i + 1, ++end);
    } else if (found.startsWith("'")) blank(i + 1, end);
    i = end;
  }
  return { code: code.join(''), spans, pragmas };
}

function analyze(source: string, file: string): Site[] {
  if (!file.endsWith('.hs') || /faCalls|\t/i.test(source)) return [];
  const lexed = mask(source.replace(/^#!.*/, (line) => ' '.repeat(line.length)));
  if (!lexed) return [];
  const { code, spans, pragmas } = lexed;
  if (/^#|[^\x00-\x7f]/m.test(code)) return []; // CPP or non-ASCII identifiers
  for (const { kind, body } of pragmas) {
    if (kind === 'LANGUAGE' && !body.split(',').every((e) => extensions.has(e.trim()))) return [];
    if (
      kind.startsWith('OPTIONS') &&
      !body
        .trim()
        .split(/\s+/)
        .every((o) => /^-(?:O[0-2]?|w|W[\w=-]*)$/.test(o))
    )
      return [];
  }
  // The end of a line, extended past any comment or literal that crosses it.
  const lineEnd = (at: number): number => {
    const newline = source.indexOf('\n', at);
    const end = newline < 0 ? source.length : newline;
    const crossing = spans.find(([from, to]) => from < end && to > end);
    return crossing ? lineEnd(crossing[1]) : end;
  };

  const header = /^\s*module\s+([A-Z][\w']*(?:\.[A-Z][\w']*)*)/.exec(code);
  let body = 0;
  if (header) {
    let depth = 0;
    const where = tokenize(code.slice(header[0].length)).find(({ text }) => {
      if (text === '(') depth++;
      if (text === ')') depth--;
      return !depth && text === 'where';
    });
    if (!where) return [];
    body = header[0].length + where.at + where.text.length;
  }
  const offset = code.slice(body).search(/\S/);
  const start = body + offset;
  // Only ordinary layout with declarations in column zero is understood.
  if (offset < 0 || code[start] === '{' || (start && code[start - 1] !== '\n')) return [];
  const starts = [...code.matchAll(/^\S/gm)].map((m) => m.index!).filter((at) => at >= start);
  const chunks = starts.map((at, i) => {
    const end = lineEnd(at + code.slice(at, starts[i + 1] ?? code.length).trimEnd().length - 1);
    const part = code.slice(at, end);
    return { start: at, end, code: part, tokens: tokenize(part) };
  });

  if (
    chunks.some((c) => /^(?:data|newtype|type(?:\s+family)?|class)\s+(?:Int|Integer|Bool)\b/.test(c.code))
  )
    return [];
  const preludes = chunks.filter(
    (c) => c.tokens[0]?.text === 'import' && c.tokens.some((t) => t.text === 'Prelude'),
  );
  if (
    !preludes.every(
      (c) =>
        /^import\s+Prelude(?:\s+hiding\s*\([\s\S]*\))?\s*$/.test(c.code) &&
        !/\b(?:Int|Integer|Bool)\b/.test(c.code),
    )
  )
    return [];

  const headPragmas = pragmas.filter((p) => fileKinds.includes(p.kind) && p.end <= start);
  const importAt = header
    ? lineEnd(body) + 1
    : headPragmas.length
      ? lineEnd(headPragmas.at(-1)!.end) + 1
      : source.startsWith('#!')
        ? source.indexOf('\n') + 1
        : 0;
  const pragmaAt = header ? header[0].indexOf('module') : importAt;

  const signatures = chunks.flatMap((chunk) => {
    const match = /^([a-z_][\w']*(?:\s*,\s*[a-z_][\w']*)*)\s*::(?![!#$%&*+./<=>?@\\^|~:-])([\s\S]*)$/.exec(
      chunk.code.trimEnd(),
    );
    return match ? [{ chunk, names: match[1]!.split(',').map((n) => n.trim()), type: match[2]! }] : [];
  });

  return signatures.flatMap(({ chunk, names, type }): Site[] => {
    const name = names[0]!;
    if (names.length !== 1 || name === 'main') return [];
    if (signatures.filter((s) => s.names.includes(name)).length !== 1) return [];
    const types = type.split('->').map((part) => kinds.get(part.trim().replace(/\[\s*(\w+)\s*\]/, '[$1]')));
    if (types.length < 2 || types.some((kind) => !kind)) return [];
    const own = chunks.flatMap((c, i) =>
      c.tokens[0]?.text === name && !['::', ','].includes(c.tokens[1]?.text ?? '') ? [i] : [],
    );
    if (!own.length || own.at(-1)! - own[0]! !== own.length - 1) return [];
    // Require an argument pattern: a CAF or point-free binding could lose sharing.
    const equations = own.every((i) => {
      const {
        code: part,
        tokens: [, next],
      } = chunks[i]!;
      if (!next || part.includes(';')) return false;
      if (!/^[!#$%&*+./<=>?@\\^|~:`-]/.test(next.text)) return true;
      return /^[!~]$/.test(next.text) && part[next.at - 1] === ' ' && /\S/.test(part[next.at + 1] ?? ' ');
    });
    const clash = chunks.some((c, i) => {
      if (own.includes(i)) return false;
      const all = c.tokens.map((t) => t.text);
      const stop = all.findIndex((t) => t === '=' || t === '|');
      const left = all.slice(0, stop < 0 ? all.length : stop).join(' ');
      return (
        left.includes('` ' + name + ' `') ||
        (/^infix[lr]?$/.test(all[0]!) && all.includes(name)) ||
        all.some((t, k) => t === ';' && all[k + 1] === name)
      );
    });
    const pragma = pragmas.some(
      (p) => !fileKinds.includes(p.kind) && tokenize(p.body).some((t) => t.text === name),
    );
    if (!equations || clash || pragma) return [];
    const parameters = types.slice(0, -1) as Kind[];
    return [
      {
        binding: {
          name,
          line: code.slice(0, chunk.start).split('\n').length,
          parameters: parameters.map((kind) => kind.shape),
          signature: (header?.[1] ?? 'Main') + '.' + name + '::' + type.replace(/\s+/g, ''),
        },
        parameters,
        result: types.at(-1)!,
        signature: [chunk.start, chunk.end],
        equations: [chunks[own[0]!]!.start, chunks[own.at(-1)!]!.end],
        pragmaAt,
        importAt,
        hasPrelude: preludes.length > 0,
      },
    ];
  });
}

const modules = [
  'Control.Concurrent.MVar as FaCallsM',
  'Control.Exception as FaCallsE',
  'Data.IORef as FaCallsR',
  'Data.List as FaCallsL',
  'Foreign.C.Types as FaCallsC',
  'GHC.Clock as FaCallsT',
  'System.Environment as FaCallsV',
  'System.IO as FaCallsI',
  'System.IO.Unsafe as FaCallsU',
  'System.Timeout as FaCallsW',
  'Prelude as FaCallsP',
];

function instrument(source: string, file: string, target: Binding, mode: ProbeMode) {
  const text = clean(source);
  const site = analyze(text, file).find(
    ({ binding: b }) =>
      b.name === target.name &&
      b.line === target.line &&
      b.signature === target.signature &&
      b.parameters.join() === target.parameters.join() &&
      !target.parameterLengths,
  );
  if (!site) return;
  const eol = text.includes('\r\n') ? '\r\n' : '\n';
  const { name } = site.binding;
  const args = site.parameters.map((_, i) => 'faCallsA' + i);
  const call = [name, ...args].join(' ');
  const row = (values: string[]) =>
    'faCallsRow [' + site.parameters.map((kind, i) => kind.input + ' ' + values[i]).join(', ') + ']';
  const probe =
    mode === 'record'
      ? `faCallsRecord (${row(args)}) ${site.result.force} ${site.result.output} (${call})`
      : `faCallsReplay faCallsDecode ${site.result.output} (${call})`;

  const decoder: string[] = [];
  if (mode === 'replay') {
    const values = site.parameters.map((_, i) => 'faCallsB' + i);
    decoder.push('faCallsDecode faCallsS0 = do', "  faCallsS1 <- faCallsChar '[' faCallsS0");
    site.parameters.forEach((kind, i) => {
      const at = 2 * i + 1;
      const close = i === values.length - 1 ? ']' : ',';
      decoder.push(`  (${values[i]}, faCallsS${at + 1}) <- ${kind.read} faCallsS${at}`);
      decoder.push(`  faCallsS${at + 2} <- faCallsChar '${close}' faCallsS${at + 1}`);
    });
    decoder.push(
      `  if FaCallsP.null faCallsS${2 * values.length + 1}`,
      `    then FaCallsP.Just (${[name, ...values].join(' ')}, ${row(values)})`,
      '    else FaCallsP.Nothing',
    );
  }
  const indented = ([from, to]: Range) => '    ' + text.slice(from, to).replace(/\n/g, '\n    ');
  const wrapper = [
    `{-# NOINLINE ${name} #-}`,
    call + ' =',
    '    ' + probe,
    '  where',
    ...decoder.map((line) => '    ' + line),
    indented(site.signature).replace(/\r$/, ''), // the equations keep the original line end
    indented(site.equations),
  ].join(eol);
  const imports = [
    ...modules.map((m) => 'import qualified ' + m),
    ...(site.hasPrelude ? [] : ['import Prelude']),
  ];
  return (
    text.slice(0, site.pragmaAt) +
    '{-# OPTIONS_GHC -w #-}' +
    eol + // after user pragmas, so -Werror stays quiet
    text.slice(site.pragmaAt, site.importAt) +
    imports.join(eol) +
    eol +
    text.slice(site.importAt, site.equations[0]) +
    wrapper +
    text.slice(site.equations[1]) +
    eol +
    eol +
    (common + (mode === 'record' ? record : replay)).replace(/\n/g, eol)
  );
}

export const haskell: Adapter = {
  languages: ['haskell'],
  discover: (text, file) => analyze(clean(text), file).map((site) => site.binding),
  instrument,
};

// Everything below is Haskell using base only. Every reference is qualified so
// that application definitions can never make a probe name ambiguous.
const common = String.raw`{-# NOINLINE faCallsGate #-}
faCallsGate :: FaCallsM.MVar ()
faCallsGate = FaCallsU.unsafePerformIO (FaCallsM.newMVar ())

-- One probe at a time. Nested and concurrent calls just run the original.
faCallsGated :: r -> FaCallsP.IO r -> FaCallsP.IO r
faCallsGated value action = do
  claim <- FaCallsM.tryTakeMVar faCallsGate
  case claim of
    FaCallsP.Nothing -> FaCallsP.return value
    FaCallsP.Just () -> FaCallsE.finally action (FaCallsM.putMVar faCallsGate ())

faCallsSafe :: FaCallsP.Integer -> FaCallsP.Bool
faCallsSafe n = FaCallsP.abs n FaCallsP.<= 9007199254740991

faCallsExact, faCallsWide :: FaCallsP.Integer -> FaCallsP.Maybe FaCallsP.String
faCallsExact n = if faCallsSafe n then FaCallsP.Just (FaCallsP.show n) else FaCallsP.Nothing
faCallsWide n = FaCallsP.Just (if faCallsSafe n then FaCallsP.show n else FaCallsP.show (FaCallsP.show n))

faCallsArgInt, faCallsOutInt :: FaCallsP.Int -> FaCallsP.Maybe FaCallsP.String
faCallsArgInt n = faCallsExact (FaCallsP.toInteger n)
faCallsOutInt n = faCallsWide (FaCallsP.toInteger n)
faCallsBool :: FaCallsP.Bool -> FaCallsP.Maybe FaCallsP.String
faCallsBool flag = FaCallsP.Just (if flag then "true" else "false")

-- Bounded, so an infinite list is rejected instead of traversed forever.
faCallsList :: (a -> FaCallsP.Maybe FaCallsP.String) -> [a] -> FaCallsP.Maybe FaCallsP.String
faCallsList encode items = faCallsJoin 0 [] items
  where
    faCallsJoin _ done [] = FaCallsP.Just ('[' : FaCallsL.intercalate "," (FaCallsP.reverse done) FaCallsP.++ "]")
    faCallsJoin count done (item : rest)
      | count FaCallsP.>= (300000 :: FaCallsP.Int) = FaCallsP.Nothing
      | FaCallsP.otherwise = case encode item of
          FaCallsP.Nothing -> FaCallsP.Nothing
          FaCallsP.Just text -> faCallsJoin (count FaCallsP.+ 1) (text : done) rest

faCallsRow :: [FaCallsP.Maybe FaCallsP.String] -> FaCallsP.Maybe FaCallsP.String
faCallsRow items = faCallsList (\item -> item) items

faCallsFit :: FaCallsP.Int -> FaCallsP.Maybe FaCallsP.String -> FaCallsP.Maybe FaCallsP.String
faCallsFit limit (FaCallsP.Just text)
  | FaCallsP.null (FaCallsP.drop limit text) = FaCallsP.Just text
faCallsFit _ _ = FaCallsP.Nothing

faCallsAppend :: FaCallsP.FilePath -> FaCallsP.Integer -> FaCallsP.String -> FaCallsP.IO FaCallsP.Bool
faCallsAppend file limit line = FaCallsI.withBinaryFile file FaCallsI.AppendMode write
  where
    write handle = do
      size <- FaCallsI.hFileSize handle
      let fits = size FaCallsP.+ FaCallsL.genericLength line FaCallsP.<= limit
      if fits then FaCallsI.hPutStr handle line else FaCallsP.return ()
      FaCallsP.return fits
`;

const record = String.raw`
faCallsForce :: [a] -> FaCallsP.Maybe FaCallsP.String
faCallsForce items = faCallsWalk 0 items
  where
    faCallsWalk _ [] = FaCallsP.Just ""
    faCallsWalk count (item : rest)
      | count FaCallsP.>= (300000 :: FaCallsP.Int) = FaCallsP.Nothing
      | FaCallsP.otherwise = FaCallsP.seq item (faCallsWalk (count FaCallsP.+ 1) rest)
faCallsDone :: r -> FaCallsP.Maybe FaCallsP.String
faCallsDone _ = FaCallsP.Just ""

-- A value that throws, takes too long or is too large is simply not sampled.
-- An interrupted thunk stays resumable for the application.
faCallsTry :: FaCallsP.Int -> FaCallsP.Maybe FaCallsP.String -> FaCallsP.IO (FaCallsP.Maybe FaCallsP.String)
faCallsTry limit text = FaCallsE.catch bounded faCallsSkip
  where
    bounded = do
      done <- FaCallsW.timeout 500000 (FaCallsE.evaluate (faCallsFit limit text))
      FaCallsP.return (FaCallsP.maybe FaCallsP.Nothing (\fitted -> fitted) done)

faCallsSkip :: FaCallsE.SomeException -> FaCallsP.IO (FaCallsP.Maybe a)
faCallsSkip problem = case FaCallsE.fromException problem of
  FaCallsP.Just asynchronous -> FaCallsE.throwIO (asynchronous :: FaCallsE.SomeAsyncException)
  FaCallsP.Nothing -> FaCallsP.return FaCallsP.Nothing

{-# NOINLINE faCallsCount #-}
faCallsCount :: FaCallsR.IORef (FaCallsP.Int, FaCallsP.Int)
faCallsCount = FaCallsU.unsafePerformIO (FaCallsR.newIORef (0, 0))

faCallsKept :: FaCallsP.Bool -> FaCallsP.IO ()
faCallsKept written =
  if written
    then FaCallsR.modifyIORef faCallsCount (\(attempts, records) -> (attempts, records FaCallsP.+ 1))
    else FaCallsP.return ()

faCallsIgnore :: FaCallsE.IOException -> FaCallsP.IO ()
faCallsIgnore _ = FaCallsP.return ()

{-# NOINLINE faCallsRecord #-}
faCallsRecord :: FaCallsP.Maybe FaCallsP.String -> (r -> FaCallsP.Maybe FaCallsP.String) -> (r -> FaCallsP.Maybe FaCallsP.String) -> r -> r
faCallsRecord args force encode value = FaCallsU.unsafePerformIO (faCallsGated value sample)
  where
    sample = do
      (attempts, records) <- FaCallsR.readIORef faCallsCount
      destination <- FaCallsV.lookupEnv "FAST_ANYTHING_OUTPUT"
      case destination of
        FaCallsP.Just file | attempts FaCallsP.< 64, records FaCallsP.< 16 -> do
          FaCallsR.writeIORef faCallsCount (attempts FaCallsP.+ 1, records)
          before <- faCallsTry 2097152 args
          case before of
            FaCallsP.Nothing -> FaCallsP.return ()
            FaCallsP.Just row -> do
              start <- FaCallsT.getMonotonicTimeNSec
              result <- FaCallsE.evaluate value
              forced <- faCallsTry 0 (force result)
              stop <- FaCallsT.getMonotonicTimeNSec
              after <- faCallsTry 8388608 (FaCallsP.maybe FaCallsP.Nothing (\_ -> encode result) forced)
              case after of
                FaCallsP.Nothing -> FaCallsP.return ()
                FaCallsP.Just out -> FaCallsE.catch (faCallsAppend file 8388608 ("{\"args\":" FaCallsP.++ row FaCallsP.++ ",\"value\":" FaCallsP.++ out FaCallsP.++ ",\"after\":" FaCallsP.++ row FaCallsP.++ ",\"ns\":" FaCallsP.++ FaCallsP.show (stop FaCallsP.- start) FaCallsP.++ "}\n") FaCallsP.>>= faCallsKept) faCallsIgnore
          FaCallsP.return value
        _ -> FaCallsP.return value
`;

const replay = String.raw`
foreign import ccall unsafe "_exit" faCallsExit :: FaCallsC.CInt -> FaCallsP.IO ()

faCallsChar :: FaCallsP.Char -> FaCallsP.String -> FaCallsP.Maybe FaCallsP.String
faCallsChar expected (found : rest) | found FaCallsP.== expected = FaCallsP.Just rest
faCallsChar _ _ = FaCallsP.Nothing
faCallsDigit :: FaCallsP.Char -> FaCallsP.Bool
faCallsDigit c = c FaCallsP.>= '0' FaCallsP.&& c FaCallsP.<= '9'
faCallsPlace :: FaCallsP.Integer -> FaCallsP.Char -> FaCallsP.Integer
faCallsPlace total c = total FaCallsP.* 10 FaCallsP.+ FaCallsP.toInteger (FaCallsP.fromEnum c FaCallsP.- 48)

faCallsReadNatural :: FaCallsP.String -> FaCallsP.Maybe (FaCallsP.Integer, FaCallsP.String)
faCallsReadNatural text = case FaCallsL.span faCallsDigit text of
  (digits@(leading : more), rest)
    | FaCallsP.null more FaCallsP.|| leading FaCallsP./= '0', faCallsSafe number -> FaCallsP.Just (number, rest)
    where
      number = FaCallsL.foldl' faCallsPlace 0 (FaCallsP.take 17 digits)
  _ -> FaCallsP.Nothing

faCallsReadInteger :: FaCallsP.String -> FaCallsP.Maybe (FaCallsP.Integer, FaCallsP.String)
faCallsReadInteger ('-' : text) = FaCallsP.fmap (\(number, rest) -> (FaCallsP.negate number, rest)) (faCallsReadNatural text)
faCallsReadInteger text = faCallsReadNatural text

faCallsReadInt :: FaCallsP.String -> FaCallsP.Maybe (FaCallsP.Int, FaCallsP.String)
faCallsReadInt text = case faCallsReadInteger text of
  FaCallsP.Just (number, rest)
    | FaCallsP.toInteger (FaCallsP.fromInteger number :: FaCallsP.Int) FaCallsP.== number ->
        FaCallsP.Just (FaCallsP.fromInteger number, rest)
  _ -> FaCallsP.Nothing
faCallsReadBool :: FaCallsP.String -> FaCallsP.Maybe (FaCallsP.Bool, FaCallsP.String)
faCallsReadBool ('t' : 'r' : 'u' : 'e' : rest) = FaCallsP.Just (FaCallsP.True, rest)
faCallsReadBool ('f' : 'a' : 'l' : 's' : 'e' : rest) = FaCallsP.Just (FaCallsP.False, rest)
faCallsReadBool _ = FaCallsP.Nothing

faCallsReadList :: (FaCallsP.String -> FaCallsP.Maybe (a, FaCallsP.String)) -> FaCallsP.String -> FaCallsP.Maybe ([a], FaCallsP.String)
faCallsReadList _ ('[' : ']' : rest) = FaCallsP.Just ([], rest)
faCallsReadList item ('[' : text) = faCallsItems [] text
  where
    faCallsItems done more = case item more of
      FaCallsP.Just (value, ',' : rest) -> faCallsItems (value : done) rest
      FaCallsP.Just (value, ']' : rest) -> FaCallsP.Just (FaCallsP.reverse (value : done), rest)
      _ -> FaCallsP.Nothing
faCallsReadList _ _ = FaCallsP.Nothing

faCallsCase :: (FaCallsP.String -> FaCallsP.Maybe (r, FaCallsP.Maybe FaCallsP.String)) -> (r -> FaCallsP.Maybe FaCallsP.String) -> FaCallsP.FilePath -> FaCallsP.String -> FaCallsP.IO ()
faCallsCase decode encode output line =
  case faCallsFit 2097152 (FaCallsP.Just (FaCallsP.filter (FaCallsP./= '\r') line)) FaCallsP.>>= decode of
    FaCallsP.Nothing -> faCallsExit 2
    FaCallsP.Just (value, after) -> do
      result <- FaCallsE.evaluate value
      case (encode result, after) of
        (FaCallsP.Just out, FaCallsP.Just row) -> do
          written <- faCallsAppend output 33554432 ("{\"value\":" FaCallsP.++ out FaCallsP.++ ",\"after\":" FaCallsP.++ row FaCallsP.++ "}\n")
          if written then FaCallsP.return () else faCallsExit 2
        _ -> faCallsExit 2

faCallsFail :: FaCallsE.SomeException -> FaCallsP.IO a
faCallsFail _ = faCallsExit 2 FaCallsP.>> FaCallsP.return FaCallsP.undefined

-- _exit skips the rest of the workload even inside pure code or a catch-all.
{-# NOINLINE faCallsReplay #-}
faCallsReplay :: (FaCallsP.String -> FaCallsP.Maybe (r, FaCallsP.Maybe FaCallsP.String)) -> (r -> FaCallsP.Maybe FaCallsP.String) -> r -> r
faCallsReplay decode encode value = FaCallsU.unsafePerformIO (faCallsGated value (FaCallsE.catch run faCallsFail))
  where
    run = do
      input <- FaCallsV.getEnv "FAST_ANYTHING_INPUT"
      output <- FaCallsV.getEnv "FAST_ANYTHING_OUTPUT"
      cases <- FaCallsI.readFile input
      FaCallsP.mapM_ (faCallsCase decode encode output) (FaCallsP.lines cases)
      faCallsExit 0
      FaCallsP.return value
`;
