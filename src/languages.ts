import { automatic } from './calls/registry.js';
import { z } from 'zod';
import { basename, extname, relative, isAbsolute } from 'node:path';
import { readFileSync, statSync } from 'node:fs';
import { git, safe } from './workspace.js';
import { executableLookup } from './toolchains.js';
import type { Hot, Scan } from './model.js';

const extensions: Record<string, string> = {
  python: 'py pyw',
  javascript: 'js mjs cjs jsx',
  typescript: 'ts tsx mts cts',
  ruby: 'rb rake',
  php: 'php phtml',
  java: 'java',
  kotlin: 'kt kts',
  go: 'go',
  rust: 'rs',
  zig: 'zig',
  c: 'c h',
  cpp: 'cpp cc cxx hpp hh hxx',
  cuda: 'cu cuh',
  swift: 'swift',
  csharp: 'cs csx',
  r: 'r',
  powershell: 'ps1 psm1',
  lua: 'lua',
  luau: 'luau',
  julia: 'jl',
  scala: 'scala sc',
  dart: 'dart',
  elixir: 'ex exs',
  erlang: 'erl hrl',
  haskell: 'hs lhs',
  ocaml: 'ml mli',
  clojure: 'clj cljs cljc',
  fsharp: 'fs fsx',
  vb: 'vb',
  perl: 'pl pm',
  shell: 'sh bash zsh fish',
  batch: 'bat cmd',
  fortran: 'f f90 f95 f03 f08',
  nim: 'nim',
  groovy: 'groovy',
  crystal: 'cr',
  objectivec: 'm mm',
  d: 'd di',
  odin: 'odin',
  pascal: 'pas pp',
  gdscript: 'gd',
  solidity: 'sol',
  sql: 'sql',
  css: 'css scss',
  vue: 'vue',
  svelte: 'svelte',
  assembly: 'asm s',
  wasm: 'wat',
  jvm: 'j',
  cobol: 'cob cbl',
  racket: 'rkt',
  scheme: 'scm',
  lisp: 'lisp lsp',
  haxe: 'hx',
  v: 'v',
  tcl: 'tcl',
  gleam: 'gleam',
  elm: 'elm',
  vhdl: 'vhd vhdl',
  verilog: 'sv',
  mojo: 'mojo',
};
const executables: Record<string, string> = {
  rust: 'rustc',
  c: 'clang',
  cpp: 'clang++',
  kotlin: 'kotlinc',
  swift: 'swiftc',
  jvm: 'java',
  css: 'node',
  scheme: 'scheme',
  tcl: 'tclsh',
  typescript: 'node',
  javascript: 'node',
  csharp: 'dotnet',
  python: 'python',
  powershell: 'pwsh',
  shell: 'sh',
  batch: 'cmd',
  scala: 'scalac',
  elixir: 'elixir',
  erlang: 'erl',
  haskell: 'ghc',
  ocaml: 'ocamlc',
  fsharp: 'dotnet',
  vb: 'dotnet',
  r: 'Rscript',
  objectivec: 'clang',
  gdscript: 'godot',
  luau: 'luau',
  fortran: 'gfortran',
  d: 'dmd',
  pascal: 'fpc',
  solidity: 'solc',
  sql: 'sqlite3',
  cuda: 'nvcc',
  vue: 'node',
  svelte: 'node',
  wasm: 'wat2wasm',
  assembly: 'nasm',
  vhdl: 'ghdl',
  verilog: 'iverilog',
  lisp: 'sbcl',
  clojure: 'clj',
  cobol: 'cobc',
};
export function manualTarget(lang: string) {
  return {
    language: lang,
    tool: executables[lang] ?? lang,
    extension: extensions[lang]!.split(' ')[0]!,
    manual: true,
    reason:
      'Explicit target. Provide an idiomatic integration and a reproducible build or syntax check. Measure runtime startup and transfer costs.',
  };
}
const registry = new Map(
  Object.entries(extensions).flatMap(([lang, list]) => list.split(' ').map((ext) => [ext, lang] as const)),
);
export const coverage = {
  replay: ['python', 'javascript', 'typescript'],
  callProbes: automatic,
  callDriver: 'Use --calls with a trusted fast-replay.json for other languages and unsupported signatures.',
  commandReplay:
    'Use --inputs cases.json --focus FILE -- COMMAND to replay stdin and compare stdout for any executable.',
  profile: [
    'ruby',
    'java',
    'kotlin',
    'go',
    'php',
    'c',
    'cpp',
    'cuda',
    'swift',
    'csharp',
    'r',
    'powershell',
    'rust',
  ],
  workload: 'Any executable workload with deterministic results',
  sources: Object.keys(extensions),
};
export function language(file: string) {
  const ext = extname(file).toLowerCase().slice(1);
  return registry.get(ext) ?? (ext || 'source');
}
const alternatives: Record<string, string[]> = {
  c: ['gcc', 'cl'],
  cpp: ['g++', 'cl'],
  rust: ['cargo'],
  python: ['python3', 'py'],
  kotlin: ['gradle'],
  swift: ['swift'],
  powershell: ['powershell'],
  shell: ['bash'],
  lua: ['lua5.4'],
  erlang: ['erlc'],
  d: ['ldc2', 'gdc'],
  clojure: ['clojure'],
  scheme: ['chezscheme', 'guile'],
  lisp: ['clisp'],
  gdscript: ['godot4'],
  sql: ['node'],
  assembly: ['as', 'clang'],
  wasm: ['wasmtime'],
  solidity: ['solcjs'],
  verilog: ['verilator'],
};
const hints: Record<string, string> = {
  cuda: 'Free functions on the host. Exercise GPU kernels in the complete workload.',
  objectivec:
    'Free C or C++ functions in .m or .mm files. Exercise Objective-C messages in the complete workload.',
  vue: 'Select a named function in a script block with --calls --focus Component.vue::name and a Node SSR workload.',
  svelte:
    'Select a named function in a script block with --calls --focus Component.svelte::name and a Node SSR workload.',
  shell: 'Supported shell functions compare exit status and stdout for string arguments.',
  powershell: 'Use a plain function with explicit parameters and a deterministic PowerShell script.',
  gdscript: 'Run a Godot 4 headless script. Use disposable project data.',
  zig: 'Use a conventional main function in the selected Zig file.',
  sql: 'Bind query inputs to a database fixture with fast-replay.json. See examples/v4-driver.',
  wasm: 'Build the module and call its exports from a driver. See examples/v4-wasm.',
  css: 'Exercise a deterministic page at fixed viewport sizes. Compare computed layout in a local driver.',
  batch:
    'Use cmd.exe with fixed arguments. Pass varying data via stdin to a batch command that reads it literally.',
  solidity: 'Use a deterministic local development chain and compare simulated calls and state.',
  assembly: 'Assemble and link in checks.build. Drive the resulting executable or a test harness.',
  jvm: 'Assemble the class in checks.build. Run a fixed JVM entry point with input cases.',
  cobol: 'Compile the program in checks.build. Compare reports, files and stdin cases on a fixture.',
  elm: 'Build the module and compare port messages through a deterministic host.',
  vhdl: 'Run a simulator testbench and compare its output for each vector.',
  verilog:
    'Use .sv for SystemVerilog. Use a simulator testbench to compare output vectors. The .v suffix selects V.',
  mojo: 'Build a CLI or a local test entry point, then supply stdin cases or an explicit driver.',
};
const aliases: Record<string, string> = {
  'c++': 'cpp',
  'c#': 'csharp',
  'f#': 'fsharp',
  'objective-c': 'objectivec',
  'objective-c++': 'objectivec',
  'vb.net': 'vb',
  webassembly: 'wasm',
};

// Commands are relative to the installed package or source checkout. Keep
// the example selection independent of what happens to be on this PATH.
const samples: Record<string, [string, string?]> = {
  javascript: ['v4-dispatch'],
  typescript: ['ts-invoices'],
  python: ['python'],
  c: ['c', '--focus main.c::mix -- clang -O2 main.c'],
  cpp: ['cpp', '--focus main.cpp::unique_count -- clang++ -O2 main.cpp'],
  cuda: ['cuda', '--focus app.cu::count_multiples -- nvcc -O2 app.cu'],
  // `.\` keeps the script found when Windows hides the current folder from cmd.exe.
  batch: ['v4-batch', '--inputs cases.json --focus region.cmd -- cmd.exe /d /q /c .\\region.cmd'],
  assembly: ['v4-assembly'],
  cobol: ['v4-cobol', '--focus invoice.cob::price-order -- node check.mjs'],
  sql: ['v4-driver'],
  wasm: ['v4-wasm'],
  css: ['v4-css'],
  solidity: ['v4-solidity'],
  jvm: ['v4-jvm'],
  elm: ['v4-elm'],
  vhdl: ['v4-hdl', '--focus adder.vhd::add_bytes -- node check.mjs vhd'],
  verilog: ['v4-hdl', '--focus adder.sv::add_bytes -- node check.mjs sv'],
  mojo: ['v4-mojo', '--inputs cases.json --focus length.mojo -- ./length'],
};
function exampleCommand(name: string) {
  const sample =
    samples[name] ??
    ([
      'go',
      'rust',
      'java',
      'php',
      'ruby',
      'csharp',
      'r',
      'powershell',
      'shell',
      'swift',
      'kotlin',
    ].includes(name)
      ? [name]
      : undefined);
  if (!sample) return;
  const [folder, tail] = sample;
  return [
    'fast-anything scan --cwd examples/' + folder,
    !tail?.startsWith('--inputs') ? '--calls' : undefined,
    tail,
  ]
    .filter(Boolean)
    .join(' ');
}
export function languageInfo(filter?: string, installed?: Record<string, string | null>) {
  const search = filter?.trim().toLowerCase();
  const key =
    search &&
    (Object.hasOwn(aliases, search)
      ? aliases[search]
      : Object.hasOwn(extensions, search)
        ? search
        : registry.get(search.replace(/^.*\./, '')));
  if (filter !== undefined && !key)
    throw new Error('Unknown language or extension. Run languages to list source families.');
  const available = executableLookup(installed);
  return (key ? [key] : coverage.sources).map((name) => {
    const integrated = coverage.replay.includes(name);
    const probe = coverage.callProbes.includes(name);
    const tools = [executables[name] ?? name, ...(alternatives[name] ?? [])];
    return {
      language: name,
      extensions: extensions[name]!.split(' '),
      tools,
      onPath: tools.filter(available),
      profile: integrated ? 'integrated' : coverage.profile.includes(name) ? 'optional' : 'custom',
      replay: integrated ? 'integrated' : probe ? 'automatic' : 'driver',
      stdin: true,
      workload: true,
      example: exampleCommand(name),
      note:
        hints[name] ??
        (integrated
          ? 'Integrated replay includes observed writes for supported functions.'
          : probe
            ? 'Select a supported function reached by the original workload.'
            : 'Provide a trusted driver or a repeatable executable.'),
    };
  });
}
export function protectedSource(file: string) {
  return (
    /(^|\/)(?:fast-(?:service|replay)\.json|(?:check|checks)\.[cm]?[jt]sx?)$/i.test(file) ||
    /(?:Test|Tests|Spec)\.\w+$/.test(file) ||
    /(^|\/)(?:__tests__|tests?|specs?|fixtures?|\.github|\.git|vendor|node_modules|\.venv|target|dist|build)(?:\/|$)|(^|[\/._-])(?:test|spec)(?:[._-]|$)|(?:^|\/)(?:fast\.toml|fast-targets\.json|Cargo\.toml|package\.json|go\.mod|Makefile|CMakeLists\.txt|.*lock(?:\.json)?)$/i.test(
      file,
    )
  );
}
// Patterns that explain CPU time spent in the function that holds them.
const structural = new Set([
  'nested-loop',
  'linear-search-in-loop',
  'sort-in-loop',
  'queue-on-array-in-loop',
  'string-concat-in-loop',
  'regex-compile-in-loop',
  'deep-copy-in-loop',
  'serialize-in-loop',
  'recursion-without-memo',
]);
const profileSchema = z
  .array(
    z.object({
      name: z.string().min(1).max(1000),
      file: z.string().min(1),
      line: z.number().int().nonnegative().default(1),
      calls: z.number().int().nonnegative().nullable().default(null),
      self: z.number().nonnegative(),
      total: z.number().nonnegative().optional(),
      share: z.number().min(0).optional(),
      portable: z.boolean().default(false),
      // From the code map, for the languages it reads: slow patterns in the function's body.
      smells: z
        .array(
          z.object({ kind: z.string().max(64), line: z.number().int().nonnegative(), detail: z.string() }),
        )
        .max(8)
        .optional(),
    }),
  )
  .max(5000);
function sourcePaths(base: string) {
  return git(base, ['ls-files', '-z'])
    .split('\0')
    .filter((file) => file && !protectedSource(file));
}
export function sourceFocus(base: string, wanted: string): Hot {
  // A Rust method is named Type::method, so only the first separator ends the file.
  const [file, ...rest] = wanted.replaceAll('\\', '/').split('::');
  const name = rest.join('::');
  if (!file || !sourcePaths(base).includes(file))
    throw new Error('Select one unprotected source file in this snapshot');
  const path = safe(base, file);
  if (!statSync(path).isFile() || statSync(path).size > 2000000 || readFileSync(path).includes(0))
    throw new Error('Select a text source file under 2 MB');
  return {
    symbol: { file, name: name || '[workload]', line: 1 },
    pure: false,
    known: true,
    share: 0,
    total: 0,
    self: 0,
    distinct: null,
    calls: null,
  };
}
export function integrate(scan: Scan, base: string, scenario?: string) {
  if (scan.level === 'replay') return;
  const files = sourcePaths(base);
  const args = scan.profileArgv ?? [];
  const hints = new Set(args.map((a) => a.replaceAll('\\', '/').replace(/^\.\//, '')));
  const scenarioKey = scenario
    ?.replaceAll('\\', '/')
    .replace(/^(\.\/)+/, '')
    .toLowerCase();
  const sources = files.filter(
    (path) =>
      path.toLowerCase() !== scenarioKey &&
      (registry.has(extname(path).slice(1).toLowerCase()) || hints.has(path)),
  );
  scan.files = sources.length;
  scan.languages = [...new Set(sources.map(language))];
  const candidates: Hot[] = [];
  const patterns = new Map<string, { kind: string; line: number; detail: string }[]>();
  for (const h of profileSchema.parse(scan.functions ?? [])) {
    if (!h.file || !h.name) continue;
    const file = (isAbsolute(h.file) ? relative(base, h.file) : h.file)
      .replaceAll('\\', '/')
      .replace(/^\.\//, '');
    if (!files.includes(file)) continue;
    const share = Math.max(0, Math.min(1, h.share ?? (scan.seconds > 0 ? h.self / scan.seconds : 0)));
    const symbol = { file, name: h.name, line: h.line };
    if (h.smells?.length) patterns.set(file + '::' + h.name, h.smells);
    candidates.push({
      symbol,
      pure: h.portable,
      known: true,
      share,
      self: h.self,
      total: h.total ?? h.self,
      calls: h.calls,
      distinct: null,
    });
  }
  delete scan.functions;
  if (candidates.length) {
    scan.languages = [...new Set([...scan.languages, ...candidates.map((h) => language(h.symbol.file))])];
    scan.level = 'profile';
    scan.probes = 1;
    scan.symbols = candidates.length;
    scan.hot = candidates.sort((a, b) => b.self - a.self).slice(0, 40);
    scan.issues = scan.hot
      .filter((h) => h.share >= 0.02)
      .slice(0, 8)
      .map((h) => {
        // A slow pattern in the measured function names the cost and points at its line.
        const found = (patterns.get(h.symbol.file + '::' + h.symbol.name) ?? []).filter((s) =>
          structural.has(s.kind),
        );
        const words = found[0]?.kind.replaceAll('-', ' ');
        return {
          id: 'cpu:' + h.symbol.file + '::' + h.symbol.name,
          kind: found[0]?.kind ?? 'hot-compute',
          title:
            h.symbol.name +
            ' · ' +
            (h.share * 100).toFixed(1) +
            '% measured self time' +
            (words ? ' · ' + words + ' at line ' + found[0]!.line : ''),
          targets: [h.symbol],
          share: h.share,
          strategies: ['algorithm'],
          portable: h.pure,
          ...(found.length
            ? {
                locations: found.map((s) => ({
                  file: h.symbol.file,
                  line: s.line,
                  end_line: s.line,
                  note: s.kind.replaceAll('-', ' ') + ': ' + s.detail,
                })),
              }
            : {}),
          evidence: [{ label: 'calls', value: String(h.calls) }],
          risk: 'medium',
        };
      });
  } else {
    scan.level = 'workload';
    const rank = (file: string) =>
      hints.has(file) ? 0 : /^(main|app|program|lib|index|run)\./i.test(basename(file)) ? 1 : 2;
    sources.sort((a, b) => rank(a) - rank(b) || a.localeCompare(b));
    scan.hot = sources.slice(0, 40).map((file) => ({
      symbol: { file, name: '[workload]', line: 1 },
      known: true,
      share: 0,
      self: 0,
      total: 0,
      calls: null,
      distinct: null,
      pure: false,
    }));
    scan.notes.unshift(
      'No function timing. Listed files are source candidates only. Choose --focus path/to/file for an explicit scope.',
    );
  }
}
