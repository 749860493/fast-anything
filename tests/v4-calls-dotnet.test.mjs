import { test } from 'node:test';
import { strict as assert } from 'node:assert';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { vb } from '../dist/calls/vb.js';
import { fsharp } from '../dist/calls/fsharp.js';

const basic = `Option Strict On
Option Infer Off
Imports System
Module Program
    ' Function Fake(n As Integer) As Integer
    Public Function edit(ids() As Integer, n As Integer, ByVal tags As String(), s As String, replace As Boolean, stamp As Long) As Long
        If n = 2 Then Return edit(ids,1,tags,s,replace,stamp)
        If n = -99 Then Throw New InvalidOperationException()
        If ids.Length > 0 Then ids(0) += n
        If replace Then tags(0) = s
        Return If(n = 1, Long.MaxValue, stamp)
    End Function
    Sub Main()
        Dim ids As Integer() = {-3}
        Dim tags As String() = {"old"}
        edit(ids, 0, tags, "unsafe", False, Long.MaxValue)
        For i As Integer = 0 To 19
            ids(0) = -3
            tags(0) = "old"
            Dim result As Long = edit(ids, 2, tags, "λ🙂", True, 0)
            If result <> Long.MaxValue OrElse ids(0) <> -2 OrElse tags(0) <> "λ🙂" Then Throw New Exception()
        Next
        Console.WriteLine("done")
    End Sub
End Module`;

const functional = `module Program
(* nested (* comment *)
let fake (x:int) = 0
*)
let rec private edit (ids:int array) (n:int, tags:string[], s:string, replace:bool, stamp:int64) =
    if n = 2 then edit ids (1,tags,s,replace,stamp)
    else
        if n = -99 then invalidOp "failed"
        if ids.Length > 0 then ids.[0] <- ids.[0] + n
        if replace then tags.[0] <- s
        if n = 1 then System.Int64.MaxValue else stamp

[<EntryPoint>]
let main argv =
    edit [||] (0,[||],"unsafe",false,System.Int64.MaxValue) |> ignore
    for i = 0 to 19 do
        let ids = [| -3 |]
        let tags = [| "old" |]
        let result = edit ids (2,tags,"λ🙂",true,0L)
        if result <> System.Int64.MaxValue || ids.[0] <> -2 || tags.[0] <> "λ🙂" then invalidOp "wrong result"
    printfn "done"
    0`;

test('VB.NET and F# reject ambiguous declarations, unsupported signatures and shadowing', () => {
  const vbProgram = (body) => 'Module P\n' + body + '\nEnd Module';
  for (const src of [
    vbProgram('Sub F(ByRef x As Integer)\nEnd Sub'),
    vbProgram('Sub F(F As Integer)\nEnd Sub'),
    vbProgram('Function F(x As Object) As String\nEnd Function'),
    vbProgram('Function F(x As Integer) As String\nEnd Function\nSub f(s As String)\nEnd Sub'),
    vbProgram('Sub F(x As Integer)'),
    'Class P\nSub Test(x As Integer)\nEnd Sub\nEnd Class',
    '#If DEBUG Then\n' + basic + '\n#End If',
    basic.replace('Module Program', 'Module __faCalls'),
  ])
    assert.deepEqual(vb.discover(src, 'P.vb'), [], src);
  for (const src of [
    'let f x = x',
    'let f (x:obj) = x',
    'let f (x:int) = x\nlet f (y:string) = y',
    'let f (f:int) = f',
    'let inline f (x:int) = x',
    'let f (x:int) = x\nand g (x:int) = x',
    'let f (x:int) =\n',
    'module M =\n    let x (n:int) = n',
    'let rec f (x:int) = x\n(*',
    '[<EntryPoint>]\nlet f (x:string[]) = 0',
    '#if DEBUG\nlet f (x:int) = x\n#endif',
    'let __faCalls = 1\nlet f (x:int) = x',
  ])
    assert.deepEqual(fsharp.discover(src, 'P.fs'), [], src);
});

test('accepts shared VB methods and F# script functions with typed signatures', () => {
  const [m] = vb.discover('Class P\nShared Sub Change(x As Long())\nEnd Sub\nEnd Class', 'P.vb');
  assert.deepEqual(m.parameters, ['ints']);
  const src = 'let sum (a:int[]) (n:int32) : int = Array.sum a + n\nprintfn "%d" (sum [||] 1)';
  const [b] = fsharp.discover(src, 'P.fsx');
  assert.deepEqual(b.parameters, ['ints', 'int']);
  assert.ok(fsharp.instrument(src, 'P.fsx', b, 'record'));
});

for (const [adapter, file, source] of [
  [vb, 'Program.vb', basic],
  [fsharp, 'Program.fs', functional],
]) {
  test(file + ' records recursive calls and replays typed values, mutations and exceptions', (t) => {
    const [binding, ...rest] = adapter.discover(source, file);
    assert.deepEqual(rest, []);
    assert.equal(binding.name, 'edit');
    assert.deepEqual(binding.parameters, ['ints', 'int', 'strings', 'string', 'bool', 'int']);
    assert.equal(adapter.instrument(source, file, { ...binding, signature: 'other' }, 'record'), undefined);
    assert.equal(adapter.instrument(source, file, { ...binding, line: 1 }, 'replay'), undefined);
    const target = fileURLToPath(new URL('../target', import.meta.url));
    mkdirSync(target, { recursive: true });
    const cwd = mkdtempSync(join(target, 'dotnet-calls-'));
    t.after(() => rmSync(cwd, { recursive: true, force: true, maxRetries: 5 }));
    const input = join(cwd, 'in.jsonl'),
      output = join(cwd, 'out.jsonl');
    const env = {
      ...process.env,
      FAST_ANYTHING_INPUT: input,
      FAST_ANYTHING_OUTPUT: output,
      DOTNET_NOLOGO: '1',
      DOTNET_CLI_HOME: cwd,
      // A new CLI home would otherwise add its tools folder to the user's PATH for good.
      DOTNET_ADD_GLOBAL_TOOLS_TO_PATH: '0',
      DOTNET_CLI_TELEMETRY_OPTOUT: '1',
      DOTNET_GENERATE_ASPNET_CERTIFICATE: 'false',
      DOTNET_CLI_WORKLOAD_UPDATE_NOTIFY_DISABLE: '1',
      NUGET_PACKAGES: join(cwd, 'packages'),
    };
    const run = (args) => spawnSync('dotnet', args, { cwd, env, encoding: 'utf8', timeout: 180000 });
    const major = Number(run(['--version']).stdout?.split('.')[0]);
    if (!(major >= 8)) return t.skip('Requires .NET SDK 8 or later');
    const framework = 'net' + major + '.0';
    const extra = adapter === fsharp ? '<ItemGroup><Compile Include="Program.fs"/></ItemGroup>' : '';
    writeFileSync(
      join(cwd, file + 'proj'),
      '<Project Sdk="Microsoft.NET.Sdk"><PropertyGroup><TargetFramework>' +
        framework +
        '</TargetFramework><OutputType>Exe</OutputType><NuGetAudit>false</NuGetAudit></PropertyGroup>' +
        extra +
        '</Project>',
    );
    writeFileSync(
      join(cwd, 'NuGet.Config'),
      '<configuration><packageSources><clear /></packageSources></configuration>',
    );
    const compile = (mode) => {
      const program = adapter.instrument(source, file, binding, mode);
      assert.equal(adapter.instrument(program, file, binding, mode), undefined);
      writeFileSync(join(cwd, file), program);
      const built = run(['build', '--disable-build-servers', '-warnaserror']);
      assert.equal(built.status, 0, built.stdout + built.stderr);
    };
    const execute = (status, stdout = '') => {
      writeFileSync(output, '');
      const p = run([join('bin', 'Debug', framework, 'Program.dll')]);
      assert.equal(p.status, status, p.stdout + p.stderr);
      assert.equal(p.stdout.trim(), stdout);
      assert.equal(p.stderr, '');
      return readFileSync(output, 'utf8')
        .trim()
        .split('\n')
        .filter(Boolean)
        .map((s) => JSON.parse(s));
    };
    compile('record');
    const args = [[-3], 2, ['old'], 'λ🙂', true, 0];
    const expected = { value: '9223372036854775807', after: [[-2], 2, ['λ🙂'], 'λ🙂', true, 0] };
    const rows = execute(0, 'done');
    assert.equal(rows.length, 16);
    for (const { ns, ...row } of rows) {
      assert.ok(Number.isSafeInteger(ns) && ns >= 0);
      assert.deepEqual(row, { args, ...expected });
    }
    compile('replay');
    const empty = [[], -7, [], '', false, -12];
    const payload = 'a "quote" \\ tab\t line\n Ω\0';
    const sample = [[42], -2, ['old'], payload, true, Number.MAX_SAFE_INTEGER];
    writeFileSync(input, [args, empty, sample].map((x) => JSON.stringify(x)).join('\n') + '\n');
    assert.deepEqual(execute(0), [
      expected,
      { value: -12, after: empty },
      { value: Number.MAX_SAFE_INTEGER, after: sample.with(0, [40]).with(2, [payload]) },
    ]);
    for (const invalid of [
      '[1]',
      JSON.stringify(empty.with(1, -99)),
      JSON.stringify(empty.with(1, 2147483648)),
      JSON.stringify(empty.with(5, Number.MAX_SAFE_INTEGER + 1)),
      JSON.stringify(empty.with(2, [null])),
      JSON.stringify(empty) + ';exit(0)',
    ]) {
      writeFileSync(input, invalid + '\n');
      assert.deepEqual(execute(2), []);
    }
  });
}
