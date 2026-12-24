import { test } from 'node:test';
import { strict as assert } from 'node:assert';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { delimiter, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { java } from '../dist/calls/java.js';
import { csharp } from '../dist/calls/csharp.js';
import { kotlin } from '../dist/calls/kotlin.js';

const label = 'a "quoted" path \\ ☃🙂\n';
const wide = '9223372036854775807';
const recorded = [3, [-5, 1], [], label, ['old'], true, 11];
const expected = { value: wide, after: [3, [-3, 1], [], label, [label], true, 11] };

function source(cs) {
  const string = cs ? 'string' : 'String',
    max = cs ? 'long.MaxValue' : 'Long.MAX_VALUE';
  const empty = 'new int[0]';
  return `class Program {
    static long update(int n, int[] ids, int[] other, ${string} text, ${string}[] names, ${cs ? 'bool' : 'boolean'} replace, long stamp) {
      if (n == 3) return update(2,ids,other,text,names,replace,stamp);
      if (n == -99) throw new ${cs ? 'System.Exception' : 'IllegalStateException'}();
      if (ids.${cs ? 'Length' : 'length'} > 0) ids[0] += n;
      if (replace) names[0] = text;
      return n == 2 ? ${max} : stamp;
    }
    public static void ${cs ? 'Main()' : 'main(String[] args)'} {
      int[] shared = ${empty};
      update(0,shared,shared,"",new ${string}[0],false,0);
      update(0,shared,${empty},"",new ${string}[0],false,${max});
      update(0,shared,${empty},new ${string}(${cs ? "'x',2100000" : 'new char[2100000]'}),new ${string}[0],false,0);
      try { update(-99,shared,${empty},"",new ${string}[0],false,0); }
      catch (${cs ? 'System.Exception' : 'IllegalStateException ignored'}) {}
      for(int i=0;i<20;i++) {
        int[] a = new int[]{-5,1};
        ${string}[] names = new ${string}[]{"old"};
        long result = update(3,a,shared,${JSON.stringify(label)},names,true,11);
        if (result != ${max} || a[0] != -3 || ${cs ? 'names[0] != ' + JSON.stringify(label) : '!names[0].equals(' + JSON.stringify(label) + ')'}) throw new ${cs ? 'System.Exception' : 'AssertionError'}();
      }
      ${cs ? 'System.Console.WriteLine' : 'System.out.println'}("done");
    }
  }`;
}

const kt = `fun update(n: Int, ids: IntArray, other: IntArray, text: String, names: Array<String>, replace: Boolean, stamp: Long = 11): Long {
  if (n == 3) return update(2, ids, other, text, names, replace, stamp)
  if (n == -99) throw IllegalStateException()
  if (ids.isNotEmpty()) ids[0] += n
  if (replace) names[0] = text
  return if (n == 2) Long.MAX_VALUE else stamp
}
fun main() {
  val shared = intArrayOf()
  update(0,shared,shared,"",emptyArray(),false)
  update(0,shared,intArrayOf(),"",emptyArray(),false,Long.MAX_VALUE)
  update(0,shared,intArrayOf(),"x".repeat(2100000),emptyArray(),false)
  try { update(-99,shared,intArrayOf(),"",emptyArray(),false) } catch (e: IllegalStateException) {}
  repeat(20) {
    val a = intArrayOf(-5,1)
    val names = arrayOf("old")
    check(update(3,a,shared,${JSON.stringify(label)},names,true) == Long.MAX_VALUE)
    check(a[0] == -3 && names[0] == ${JSON.stringify(label)})
  }
  println("done")
}`;

function toolchain(adapter, cwd, run) {
  if (adapter === java) {
    if (run('javac', ['-version']).status !== 0 || run('java', ['-version']).status !== 0) return;
    return {
      compile: ['javac', ['-encoding', 'UTF-8', 'Program.java']],
      start: ['java', ['-cp', '.', 'Program']],
    };
  }
  if (adapter === csharp) {
    const major = Number(run('dotnet', ['--version']).stdout?.split('.')[0]);
    if (!(major >= 8)) return;
    const framework = 'net' + major + '.0';
    writeFileSync(
      join(cwd, 'Program.csproj'),
      '<Project Sdk="Microsoft.NET.Sdk"><PropertyGroup><OutputType>Exe</OutputType><TargetFramework>' +
        framework +
        '</TargetFramework><Nullable>enable</Nullable></PropertyGroup></Project>',
    );
    writeFileSync(
      join(cwd, 'NuGet.Config'),
      '<configuration><packageSources><clear /></packageSources></configuration>',
    );
    return {
      compile: ['dotnet', ['build', '-c', 'Release', '--disable-build-servers', '-warnaserror']],
      start: ['dotnet', [join('bin', 'Release', framework, 'Program.dll')]],
    };
  }
  if (run('java', ['-version']).status !== 0) return;
  const lib = process.env.KOTLIN_HOME && join(process.env.KOTLIN_HOME, 'lib');
  const cp = lib ? join(lib, '*') : process.env.CLASSPATH;
  const stdlib = lib
    ? join(lib, 'kotlin-stdlib.jar')
    : cp?.split(delimiter).find((j) => /kotlin-stdlib(?:-\d[^/]*)?\.jar$/.test(j));
  if (cp && stdlib && existsSync(stdlib) && (lib || cp.includes('kotlin-compiler'))) {
    return {
      compile: [
        'java',
        [
          '-cp',
          cp,
          'org.jetbrains.kotlin.cli.jvm.K2JVMCompiler',
          '-no-stdlib',
          '-no-reflect',
          '-cp',
          stdlib,
          '-d',
          'program.jar',
          'Program.kt',
        ],
      ],
      start: ['java', ['-cp', 'program.jar' + delimiter + stdlib, 'ProgramKt']],
    };
  }
  if (run('kotlinc', ['-version']).status !== 0) return;
  return {
    compile: ['kotlinc', ['Program.kt', '-include-runtime', '-d', 'program.jar']],
    start: ['java', ['-jar', 'program.jar']],
  };
}

for (const [adapter, file, text] of [
  [java, 'Program.java', source(false)],
  [csharp, 'Program.cs', source(true)],
  [kotlin, 'Program.kt', kt],
]) {
  test(file + ' records recursive calls once and replays typed values, mutations and failures', (t) => {
    const target = fileURLToPath(new URL('../target', import.meta.url));
    mkdirSync(target, { recursive: true });
    const cwd = mkdtempSync(join(target, 'managed-calls-'));
    t.after(() => rmSync(cwd, { recursive: true, force: true, maxRetries: 5 }));
    const input = join(cwd, 'input.jsonl'),
      output = join(cwd, 'output.jsonl');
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
      NUGET_PACKAGES: join(cwd, 'packages'),
    };
    const run = (binary, args) => spawnSync(binary, args, { cwd, env, encoding: 'utf8', timeout: 120_000 });
    const tools = toolchain(adapter, cwd, run);
    if (!tools) return t.skip('Compiler or runtime unavailable');
    function ok(command, status = 0) {
      const result = run(...command);
      assert.equal(result.status, status, [result.error, result.stdout, result.stderr].join('\n'));
      return result;
    }
    const [binding] = adapter.discover(text, file);
    assert.deepEqual(binding.parameters, ['int', 'ints', 'ints', 'string', 'strings', 'bool', 'int']);
    function compile(mode) {
      writeFileSync(join(cwd, file), adapter.instrument(text, file, binding, mode));
      ok(tools.compile);
    }
    const rows = () =>
      readFileSync(output, 'utf8')
        .trim()
        .split('\n')
        .map((s) => JSON.parse(s));
    compile('record');
    const recordedRun = ok(tools.start);
    assert.equal(recordedRun.stdout.trim(), 'done');
    assert.equal(recordedRun.stderr, '');
    const calls = rows();
    assert.equal(calls.length, 16);
    for (const { ns, ...row } of calls) {
      assert.ok(Number.isSafeInteger(ns) && ns >= 0);
      assert.deepEqual(row, { args: recorded, ...expected });
    }
    compile('replay');
    const payload = '"\\\n\t\b\f\r\0${exit(2)}; ☃🙂';
    const another = [-2, [-1], [3], payload, [''], true, Number.MAX_SAFE_INTEGER];
    const empty = [-1, [], [], '', [], false, -42];
    writeFileSync(
      input,
      [recorded, empty, another]
        .map((x) => JSON.stringify(x))
        .join('\n')
        .replace('☃', '\\u2603') + '\n',
    );
    writeFileSync(output, '');
    const replay = ok(tools.start);
    assert.equal(replay.stdout, '');
    assert.equal(replay.stderr, '');
    assert.deepEqual(rows(), [
      expected,
      { value: -42, after: empty },
      {
        value: Number.MAX_SAFE_INTEGER,
        after: [-2, [-3], [3], payload, [payload], true, Number.MAX_SAFE_INTEGER],
      },
    ]);
    for (const invalid of [
      '[1,[]]',
      JSON.stringify(empty.with(0, -99)),
      JSON.stringify(empty.with(0, 2147483648)),
      JSON.stringify(empty.with(6, Number.MAX_SAFE_INTEGER + 1)),
      JSON.stringify(empty.with(1, [null])),
      JSON.stringify(empty) + ';exit(0)',
    ]) {
      writeFileSync(input, invalid + '\n');
      writeFileSync(output, '');
      const failed = ok(tools.start, 2);
      assert.equal(failed.stdout + failed.stderr, '');
      assert.equal(readFileSync(output, 'utf8'), '');
    }
  });
}
