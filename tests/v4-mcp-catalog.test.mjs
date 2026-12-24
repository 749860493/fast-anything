import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { action } from '../dist/guidance.js';
import { mapMcpActions } from '../dist/mcp-routes.js';

const cli = fileURLToPath(new URL('../dist/cli.js', import.meta.url));
const groups = {
  inspect: ['doctor', 'languages'],
  status: ['context', 'history', 'diff'],
  resources: ['service', 'leaks'],
  guard: ['investigate'],
  optimize: ['go'],
  report: ['studio'],
};
const single = ['check', 'size', 'scan', 'plan', 'prepare', 'verify', 'apply', 'undo'];
const primary = [...Object.keys(groups), ...single];
const aliases = Object.values(groups).flat();
const hash = 'a'.repeat(64);

async function connect(t, legacy = false) {
  const box = mkdtempSync(join(tmpdir(), 'fa mcp catalog '));
  const root = join(box, 'demo project');
  const home = join(box, 'vault');
  mkdirSync(root);
  for (const file of ['fast-service.json', 'fast-leaks.json', 'asset.json'])
    writeFileSync(join(root, file), '{}');
  const client = new Client({ name: 'catalog-test', version: '1' });
  t.after(async () => {
    try {
      await client.close();
    } finally {
      rmSync(box, { recursive: true, force: true, maxRetries: 5 });
    }
  });
  await client.connect(
    new StdioClientTransport({
      command: process.execPath,
      args: [cli, 'mcp', '--cwd', root, ...(legacy ? ['--legacy-tools'] : [])],
      env: { ...process.env, FAST_ANYTHING_HOME: home },
    }),
  );
  const call = (name, args = {}, options) =>
    client.callTool({ name: 'fast_' + name, arguments: args }, undefined, options);
  const read = async (name, args, options) => {
    const result = await call(name, args, options);
    assert.equal(result.isError, false, JSON.stringify(result.content));
    assert.deepEqual(result.structuredContent, JSON.parse(result.content[0].text));
    assert.equal(result.structuredContent.schema, 1);
    return result.structuredContent;
  };
  const invalid = async (name, args) => {
    const result = await call(name, args);
    assert.equal(result.isError, true, name + ' ' + JSON.stringify(args));
    assert.match(result.content[0].text, /invalid arguments/i);
  };
  return { client, home, call, read, invalid };
}

for (const legacy of [false, true]) {
  test(
    (legacy ? 'legacy' : 'default') + ' catalog has strict object schemas and safe annotations',
    async (t) => {
      const { client } = await connect(t, legacy);
      const tools = (await client.listTools()).tools;
      const expected = legacy ? [...primary, ...aliases] : primary;
      assert.deepEqual(tools.map((tool) => tool.name).sort(), expected.map((cmd) => 'fast_' + cmd).sort());
      for (const tool of tools) {
        const { name, inputSchema, annotations } = tool;
        const cmd = name.slice(5);
        const read = [
          'inspect',
          'doctor',
          'languages',
          'status',
          'history',
          'context',
          'diff',
          'plan',
          'size',
        ].includes(cmd);
        assert.equal(annotations.readOnlyHint, read, name);
        assert.equal(annotations.openWorldHint, !read, name);
        assert.equal(annotations.destructiveHint, ['apply', 'undo'].includes(cmd), name);
        assert.equal(inputSchema.type, 'object');
        assert.equal(inputSchema.additionalProperties, false);
        const fields = inputSchema.properties;
        for (const key of ['anyOf', 'oneOf']) assert.equal(inputSchema[key], undefined);
        for (const key of ['agent', 'rounds']) assert.equal(fields[key], undefined);
        assert.equal(fields.compact.type, 'boolean');
        for (const key of ['noMemory', 'autonomous', 'objectives'])
          assert.equal(!!fields[key], cmd === 'optimize', name + ' ' + key);
        for (const key of ['checks', 'planHash'])
          assert.equal(!!fields[key], cmd === 'check' || cmd === 'optimize', name + ' ' + key);
        if (!legacy && groups[cmd]) {
          assert.deepEqual(fields.action.enum, [cmd, ...groups[cmd]]);
          assert.equal(fields.action.default, cmd);
          assert.ok(!inputSchema.required?.includes('action'));
        } else assert.equal(fields.action, undefined);
      }
    },
  );
}

test('default actions and hidden original names both dispatch, preserving progress and structured errors', async (t) => {
  const { call, read } = await connect(t);
  const inspection = await read('inspect', { compact: true });
  assert.equal(inspection.action, 'inspect');
  assert.deepEqual(await read('inspect', { compact: true, action: 'inspect' }), inspection);
  for (const alias of groups.resources) {
    const next = inspection.actions.find((a) => a.command === alias);
    assert.equal(next.tool, 'fast_resources');
    assert.equal(next.args.action, alias);
    assert.equal(next.argv[2], alias);
  }
  assert.deepEqual(await read('status', { action: 'history' }), await read('history'));
  const language = await read('inspect', { action: 'languages', language: 'js' });
  assert.equal(language.languageSupport[0].language, 'javascript');
  assert.deepEqual(language, await read('languages', { language: 'js' }));
  const messages = [];
  const size = await read(
    'optimize',
    { goal: 'size', artifact: 'asset.json' },
    {
      onprogress: (step) => messages.push(step),
    },
  );
  assert.ok(messages.length > 0);
  assert.ok(messages.every((p, i) => p.progress === i + 1 && p.message.length <= 320));
  const next = size.actions.find((a) => a.command === 'studio');
  assert.deepEqual(next.args, { action: 'studio' });
  assert.equal(next.tool, 'fast_report');
  assert.equal((await read('report', next.args)).action, 'studio');
  assert.equal((await read('studio')).action, 'studio');
  for (const [name, action] of [
    ['status', 'context'],
    ['status', 'diff'],
    ['optimize', 'go'],
  ]) {
    const grouped = await call(name, { action, session: 'missing' });
    assert.equal(grouped.isError, true);
    assert.equal(grouped.structuredContent.code, 'session_missing');
    assert.deepEqual(grouped, await call(action, { session: 'missing' }));
  }
});

test('cancelling an active call leaves subsequent grouped requests available', async (t) => {
  const { call, read } = await connect(t);
  const stop = new AbortController();
  await assert.rejects(
    call(
      'size',
      { artifact: 'asset.json' },
      {
        signal: stop.signal,
        onprogress: () => stop.abort(new Error('Cancelled during indexing')),
      },
    ),
    /Cancelled during indexing/,
  );
  assert.equal((await read('status', { action: 'history' })).action, 'history');
});

test('every action validates its own contract before opening a session or running a workload', async (t) => {
  const { home, invalid } = await connect(t);
  for (const [name, args] of [
    ['inspect', { language: 'js' }],
    ['inspect', { action: 'doctor', language: 'js' }],
    ['inspect', { action: 'apply' }],
    ['status', { action: 'history', session: 'abc' }],
    ['status', { action: 'diff', focus: 'work' }],
    ['status', { attempt: 'a1' }],
    ['resources', { resident: true }],
    ['resources', { action: 'leaks', runs: 3 }],
    ['resources', { action: 'service', argv: ['node', 'run.mjs'] }],
    ['guard', { steps: 2 }],
    ['guard', { action: 'investigate' }],
    ['optimize', { action: 'go', goal: 'size' }],
    ['optimize', { action: 'go', autonomous: true }],
    ['optimize', { action: 'go', checks: 'plan.json', planHash: hash }],
    ['optimize', { objectives: ['speed', 'speed'] }],
    ['optimize', { checks: 'plan.json' }],
    ['optimize', { planHash: hash }],
    ['optimize', { agent: 'editor' }],
    ['report', { action: 'studio', session: 'abc' }],
    ['history', { action: 'status' }],
    ['investigate', {}],
    ['go', { agent: 'editor' }],
    ['go', { noMemory: true }],
    ['apply', { action: 'undo', session: 'abc' }],
    ['scan', { action: 'scan' }],
  ])
    await invalid(name, args);
  assert.equal(existsSync(home), false);
});

test('legacy mode returns original continuations and refuses grouped arguments', async (t) => {
  const { home, read, invalid } = await connect(t, true);
  const inspection = await read('inspect');
  for (const alias of groups.resources) {
    const next = inspection.actions.find((a) => a.command === alias);
    assert.equal(next.tool, 'fast_' + alias);
    assert.equal(next.args.action, undefined);
  }
  assert.equal((await read('history')).action, 'history');
  assert.equal((await read('languages', { language: 'js' })).action, 'languages');
  await invalid('inspect', { action: 'languages' });
  await invalid('status', { action: 'history' });
  await invalid('optimize', { action: 'go' });
  await invalid('optimize', { checks: 'plan.json' });
  await invalid('investigate', {});
  await invalid('go', { autonomous: true });
  await invalid('go', { agent: 'editor' });
  assert.equal(existsSync(home), false);
});

test('mapping every original continuation preserves the CLI command, argv and input view', () => {
  const original = {
    action: 'status',
    actions: [...primary, ...aliases].map((cmd) => action(cmd, 'Review', { session: 'abc' })),
  };
  const copy = structuredClone(original);
  const mapped = mapMcpActions(original);
  assert.deepEqual(original, copy);
  assert.deepEqual(mapMcpActions(mapped), mapped);
  assert.equal(mapMcpActions(original, true), original);
  mapped.actions.forEach((item, i) => {
    const input = original.actions[i];
    const owner = Object.keys(groups).find((cmd) => groups[cmd].includes(input.command));
    assert.equal(item.command, input.command);
    assert.deepEqual(item.argv, input.argv);
    assert.equal(item.tool, 'fast_' + (owner ?? input.command));
    assert.deepEqual(item.args, owner ? { ...input.args, action: input.command } : input.args);
  });
});
for (const legacy of [false, true]) {
  test(
    (legacy ? 'legacy' : 'default') + ' machine argv returns continuations the same server accepts',
    async (t) => {
      const { client, home, read, invalid } = await connect(t, legacy);
      const listed = new Set((await client.listTools()).tools.map((tool) => tool.name));
      const history = await read('history');
      const [node, ...args] = history.actions.find((a) => a.command === 'inspect').argv;
      assert.equal(args.includes('--legacy-tools'), legacy);
      const output = JSON.parse(
        execFileSync(node, args, {
          env: { ...process.env, FAST_ANYTHING_HOME: home },
          encoding: 'utf8',
          windowsHide: true,
        }),
      );
      assert.equal(output.schema, 1);
      for (const alias of groups.resources) {
        const next = output.actions.find((a) => a.command === alias);
        assert.ok(listed.has(next.tool), next.tool);
        assert.equal(next.tool, 'fast_' + (legacy ? alias : 'resources'));
        assert.equal(next.args.action, legacy ? undefined : alias);
        assert.equal(next.argv[2], alias);
        assert.equal(next.argv.includes('--legacy-tools'), legacy);
      }
      if (legacy) await invalid('resources', { action: 'leaks' });
    },
  );
}

test('the legacy continuation flag stays machine-only on the CLI', () => {
  const result = spawnSync(process.execPath, [cli, 'history', '--legacy-tools'], {
    encoding: 'utf8',
    windowsHide: true,
  });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /--legacy-tools only/);
});

test('array arguments use the flag names the CLI parser declares', () => {
  const next = action('scan', 'Measure', {
    profileCommand: ['node', 'profile.mjs'],
    test: ['node', 'check.mjs'],
    noInfer: true,
    argv: ['node', 'run.mjs'],
  });
  assert.deepEqual(next.argv, [
    'fast-anything',
    'scan',
    '--profile-command',
    '["node","profile.mjs"]',
    '--test',
    '["node","check.mjs"]',
    '--no-infer',
    '--',
    'node',
    'run.mjs',
  ]);
});
