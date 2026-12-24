import { dotnet, parseType, type Line, type Parameter, type Site } from './dotnet/adapter.js';
import { vbHelper } from './dotnet/vb-runtime.js';

type Owner = { type: string; name: string; end: number };
type Method = Site & { owner: Owner; start: number; result?: string };

function parameters(raw: string): Parameter[] | undefined {
  const params: Parameter[] = [];
  if (!raw.trim()) return params;
  for (const part of raw.split(',')) {
    const m = /^\s*(?:ByVal\s+)?([A-Za-z_]\w*)\s*(\(\s*\))?\s+As\s+(.+?)\s*$/i.exec(part);
    if (!m) return;
    const param = parseType(m[1]!, m[3]! + (m[2] ?? ''), true);
    if (!param || params.some((p) => p.name.toLowerCase() === param.name.toLowerCase())) return;
    params.push(param);
  }
  return params;
}

function parse(lines: Line[]) {
  const found: Method[] = [];
  const owners: Owner[] = [];
  const names = new Map<string, number>();
  let active: string | undefined;
  for (const { code, offset, line, raw } of lines) {
    const scope =
      /^\s*(?:(?:Public|Friend|Private|Protected|NotInheritable|MustInherit)\s+)*(Module|Class|Structure|Interface)\s+([A-Za-z_]\w*)\s*$/i.exec(
        code,
      );
    if (scope) {
      owners.push({ type: scope[1]!.toLowerCase(), name: scope[2]!, end: -1 });
      continue;
    }
    const owner = owners.at(-1);
    const end = /^\s*End\s+(Module|Class|Interface|Structure|Function|Sub)\s*$/i
      .exec(code)?.[1]
      ?.toLowerCase();
    if (end === 'sub' || end === 'function') {
      if (active && active !== end) return [];
      active = undefined;
      continue;
    }
    if (end) {
      if (!owner || owner.type !== end || active) return [];
      owner.end = offset;
      owners.pop();
      continue;
    }
    const head = /^\s*((?:[A-Za-z]+\s+)*?)(Function|Sub)\s+\[?([A-Za-z_]\w*)\]?/i.exec(code);
    if (!head) continue;
    const [, modifiers, kind, name] = head;
    const key = name!.toLowerCase();
    names.set(key, (names.get(key) ?? 0) + 1);
    if (!owner || owners.length !== 1 || active || key === 'main' || code.includes('[')) continue;
    const words = modifiers!.toLowerCase().split(/\s+/).filter(Boolean);
    if (words.some((w) => !['public', 'private', 'friend', 'protected', 'shared'].includes(w))) continue;
    if (owner.type !== 'module' && !(owner.type === 'class' && words.includes('shared'))) continue;
    const signature = /^\s*\(((?:[^()]|\(\s*\))*)\)\s*(?:As\s+(.+?))?\s*$/i.exec(
      code.slice(head[0].length),
    );
    if (!signature) continue;
    const params = parameters(signature[1]!);
    const fn = kind!.toLowerCase() === 'function';
    const result = signature[2] && parseType('', signature[2], true)?.type;
    if (!params || (fn ? !result : signature[2] !== undefined)) continue;
    if (params.some((p) => [key, owner.name.toLowerCase()].includes(p.name.toLowerCase()))) continue;
    active = kind!.toLowerCase();
    const binding = {
      name: name!,
      line,
      parameters: params.map((p) => p.shape),
      signature: (owner.type + '.' + owner.name + '.' + code.replace(/\s+/g, '')).toLowerCase(),
    };
    found.push({ binding, owner, params, result, start: offset + raw.length + 1 });
  }
  if (owners.length || active) return [];
  return found.filter((site) => names.get(site.binding.name.toLowerCase()) === 1);
}

export const vb = dotnet('vb', parse, (text, method, mode) => {
  const { start, owner } = method;
  const entry = mode === 'record' ? record(method) : replay(method);
  return (
    text.slice(0, start) +
    entry +
    '\n' +
    text.slice(start, owner.end) +
    vbHelper(mode) +
    '\n' +
    text.slice(owner.end)
  );
});

function record({ binding, params, owner, result }: Method) {
  const args = params.map((p) => p.name).join(', ');
  return `If __faCalls.Claim() Then
    Try
        Dim __faCallsArgs As Object() = New Object(){${args}}
        Dim __faCallsBefore As String = __faCalls.Capture(__faCallsArgs)
        If __faCallsBefore IsNot Nothing Then
            Dim __faCallsStart As Long = Global.System.Diagnostics.Stopwatch.GetTimestamp()
            ${result ? 'Dim __faCallsValue As ' + result + ' = ' : 'Call '}${owner.name}.${binding.name}(${args})
            __faCalls.Save(__faCallsBefore, ${result ? '__faCallsValue' : 'Nothing'}, __faCallsArgs, Global.System.Diagnostics.Stopwatch.GetTimestamp() - __faCallsStart)
            Return${result ? ' __faCallsValue' : ''}
        End If
    Finally
        Global.System.Threading.Interlocked.Exchange(__faCalls.Busy, 0)
    End Try
End If`;
}

function replay({ binding, params, owner, result }: Method) {
  const args = params.map((_, i) => '__faCallsArg' + i).join(', ');
  const declarations = params
    .map(
      ({ type }, i) =>
        `Dim __faCallsArg${i} As ${type} = Global.System.Text.Json.JsonSerializer.Deserialize(Of ${type})(__faCallsRoot(${i}).GetRawText())`,
    )
    .join('\n                ');
  return `If Global.System.Threading.Interlocked.CompareExchange(__faCalls.Busy,1,0) = 0 Then
    Try
        For Each __faCallsLine As String In Global.System.IO.File.ReadLines(Global.System.Environment.GetEnvironmentVariable("FAST_ANYTHING_INPUT"),__faCalls.Utf8)
            If __faCalls.Utf8.GetByteCount(__faCallsLine) > 2097152 Then Throw New Global.System.FormatException()
            Using __faCallsDoc As Global.System.Text.Json.JsonDocument = Global.System.Text.Json.JsonDocument.Parse(__faCallsLine)
                Dim __faCallsRoot As Global.System.Text.Json.JsonElement = __faCallsDoc.RootElement
                If __faCallsRoot.GetArrayLength() <> ${params.length} Then Throw New Global.System.FormatException()
                ${declarations}
                Dim __faCallsArgs As Object() = New Object(){${args}}
                __faCalls.Json(__faCallsArgs,True)
                ${result ? 'Dim __faCallsValue As ' + result + ' = ' : 'Call '}${owner.name}.${binding.name}(${args})
                __faCalls.Append("{""value"":" & __faCalls.Json(${result ? '__faCallsValue' : 'Nothing'},False) & ",""after"":" & __faCalls.Json(__faCallsArgs,False) & "}")
            End Using
        Next
    Catch __faCallsError As Global.System.Exception
        Global.System.Environment.Exit(2)
    End Try
    Global.System.Environment.Exit(0)
End If`;
}
