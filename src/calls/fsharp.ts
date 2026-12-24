import { dotnet, parseType, type Line, type Parameter, type Site } from './dotnet/adapter.js';
import { fsharpHelper } from './dotnet/fsharp-runtime.js';

type Method = Site & { start: number; end: number; header: string; body: string; groups: number[] };
const reserved = new Set([
  'box',
  'string',
  'int',
  'int32',
  'int64',
  'float',
  'raise',
  'ignore',
  'not',
  'exit',
  'bool',
]);

function parameters(raw: string) {
  const params: Parameter[] = [],
    groups: number[] = [];
  for (const [, part] of raw.matchAll(/\(([^()]*)\)/g)) {
    const group = part!.trim() ? part!.split(',') : [];
    for (const entry of group) {
      const match = /^\s*([a-z_]\w*)\s*:\s*(.+?)\s*$/.exec(entry);
      if (!match) return;
      const name = match[1]!,
        param = parseType(name, match[2]!, false);
      if (!param || name === '_' || reserved.has(name) || params.some((p) => p.name === name)) return;
      params.push(param);
    }
    groups.push(group.length);
  }
  return { params, groups };
}

function parse(lines: Line[]) {
  const found: Method[] = [],
    names = new Map<string, number>();
  let previous = '',
    moduleName = '';
  for (const [index, line] of lines.entries()) {
    const { code, raw, offset } = line;
    if (!code.trim()) continue;
    const prev = previous;
    previous = code.trimEnd();
    const module = /^module\s+([A-Za-z_][\w.]*)\s*$/.exec(code);
    if (module) moduleName = module[1]! + '.';
    const name = /^\s*(?:let|and)\s+(?:(?:rec|inline|internal|private|public|mutable)\s+)*([a-z_]\w*)/.exec(
      code,
    )?.[1];
    if (!name) continue;
    if (reserved.has(name)) return [];
    names.set(name, (names.get(name) ?? 0) + 1);
    if (name === 'main' || prev.endsWith('>]') || !code.startsWith('let ') || code.length > 4096) continue;
    const head =
      /^let +(?:(rec) +)?(?:(?:internal|private|public) +)?([a-z_]\w*) *((?:\([^()]*\) *)+)(?:: *([^=]+?))? *=/.exec(
        code,
      );
    if (!head || head[2] !== name) continue;
    if (head[4] && head[4].trim() !== 'unit' && !parseType('', head[4], false)) continue;
    const parsed = parameters(head[3]!);
    if (!parsed || parsed.params.some((p) => p.name === name)) continue;
    // Keep an entire offside block together. Never reindent a multiline
    // literal or guess at a continuation of an inline expression.
    const inline = !!code.slice(head[0].length).trim();
    let next = index + 1;
    while (next < lines.length && !/^\S/.test(lines[next]!.code)) next++;
    if (/^and\b/.test(lines[next]?.code ?? '')) continue;
    const rest = lines.slice(index + 1, next);
    if (inline === rest.some((l) => l.code.trim())) continue;
    const header = raw.slice(0, head[0].length).replace(/^let +/, head[1] ? 'let ' : 'let rec ');
    const body = inline
      ? '        ' + raw.slice(head[0].length).trimStart()
      : rest.map((l) => '    ' + l.raw).join('\n');
    const end = inline ? offset + raw.length : lines[next - 1]!.offset + lines[next - 1]!.raw.length;
    const binding = {
      name,
      line: line.line,
      parameters: parsed.params.map((p) => p.shape),
      signature: moduleName + head[0].replace(/\s+/g, ''),
    };
    found.push({ binding, ...parsed, start: offset, end, header, body });
  }
  return found.filter((d) => names.get(d.binding.name) === 1);
}

function call(method: Method, args: string[]) {
  let index = 0;
  const groups = method.groups.map((count) => {
    const params = args.slice(index, index + count);
    index += count;
    return '(' + params.join(', ') + ')';
  });
  return method.binding.name + ' ' + groups.join(' ');
}

function boxed(args: string[]) {
  return '[| ' + args.map((arg) => 'box ' + arg).join('; ') + ' |]';
}

function record(method: Method) {
  const args = method.params.map((p) => p.name);
  return `    if __faCalls.claim () then
        try
            let __faCallsArgs : obj array = ${boxed(args)}
            let __faCallsBefore = __faCalls.capture __faCallsArgs
            let __faCallsStart = global.System.Diagnostics.Stopwatch.GetTimestamp()
            let __faCallsValue = ${call(method, args)}
            let __faCallsTicks = global.System.Diagnostics.Stopwatch.GetTimestamp() - __faCallsStart
            __faCalls.save __faCallsBefore (box __faCallsValue) __faCallsArgs __faCallsTicks
            __faCallsValue
        finally
            __faCalls.gate.Release() |> ignore
    else`;
}

function replay(method: Method) {
  const args = method.params.map((_, i) => '__faCallsArg' + i);
  const declarations = method.params
    .map(
      ({ type }, i) =>
        `let ${args[i]} = global.System.Text.Json.JsonSerializer.Deserialize<${type}>(__faCallsRoot.[${i}].GetRawText())`,
    )
    .join('\n                    ');
  return String.raw`    if __faCalls.gate.Wait(0) then
        let __faCallsStatus =
            try
                for __faCallsLine in global.System.IO.File.ReadLines(global.System.Environment.GetEnvironmentVariable("FAST_ANYTHING_INPUT"),__faCalls.utf8) do
                    if __faCalls.utf8.GetByteCount(__faCallsLine) > 2097152 then raise (global.System.FormatException())
                    use __faCallsDoc = global.System.Text.Json.JsonDocument.Parse(__faCallsLine)
                    let __faCallsRoot = __faCallsDoc.RootElement
                    if __faCallsRoot.GetArrayLength() <> ${args.length} then raise (global.System.FormatException())
                    ${declarations}
                    let __faCallsArgs : obj array = ${boxed(args)}
                    __faCalls.json true __faCallsArgs |> ignore
                    let __faCallsValue = ${call(method, args)}
                    __faCalls.append ("{\"value\":" + __faCalls.json false (box __faCallsValue) + ",\"after\":" + __faCalls.json false __faCallsArgs + "}")
                0
            with _ -> 2
        exit __faCallsStatus
    else`;
}

export const fsharp = dotnet('fsharp', parse, (text, method, mode) => {
  const entry = mode === 'record' ? record(method) : replay(method);
  return (
    text.slice(0, method.start) +
    fsharpHelper(mode) +
    '\n' +
    method.header +
    '\n' +
    entry +
    '\n' +
    method.body +
    text.slice(method.end)
  );
});
