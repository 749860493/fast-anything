// Check the coding agent's follow-up against the actual merged parser, including its new trimming behavior.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { env, hash, json, write } from '../history/fixtures.mjs';
import { lab, pins, followUp } from './prepare.mjs';

export function compare(area, refined = false) {
  const name = refined ? 'semver-refined-repair' : 'semver-repair';
  const source = join(area, name);
  const output = mkdtempSync(join(area, refined ? 'refined-comparison-' : 'comparison-'));
  const clone = (id) => {
    const dest = join(output, id);
    execFileSync(
      'git',
      [
        '-c',
        'core.hooksPath=' + env.GIT_CONFIG_GLOBAL,
        '-c',
        'core.autocrlf=false',
        'clone',
        '--quiet',
        '--no-local',
        '--single-branch',
        '--branch',
        id,
        '--template=',
        source,
        dest,
      ],
      { env, windowsHide: true },
    );
    const local = createRequire(join(dest, 'package.json'));
    return {
      parse: local('./functions/parse.js'),
      source: readFileSync(join(dest, 'functions', 'parse.js'), 'utf8'),
      dir: dest,
    };
  };
  const old = clone('baseline'),
    next = clone('submitted');
  assert.equal(next.source, followUp(old.source, refined));
  const upstream = execFileSync(
    'git',
    ['-C', source, 'show', pins.projects.semver.after + ':functions/parse.js'],
    { env, encoding: 'utf8', windowsHide: true },
  );
  assert.equal(old.source, upstream);
  execFileSync('git', ['apply', '--check', join(area, name + '.patch')], {
    cwd: old.dir,
    env,
    windowsHide: true,
  });
  const lock = readFileSync(join(old.dir, 'field-lock.json'));
  assert.equal(hash(lock), pins.lock.sha256);
  const packages = Object.values(JSON.parse(lock).packages);
  const resolved = packages.map((p) => p.version);
  const requests = packages.flatMap((p) => Object.values(p.dependencies ?? {}));
  let cases = 0;
  function check(input, options) {
    const describe = (fn) => {
      const v = fn(input, options);
      return v === null ? null : [Object.entries(v), v.toString()];
    };
    assert.deepEqual(describe(next.parse), describe(old.parse));
    cases++;
  }
  for (const v of [...resolved, ...requests, ...resolved.map((v) => ' ' + v + ' ')]) {
    for (const o of [undefined, true, { loose: false, includePrerelease: true }]) check(v, o);
  }
  // Cover every leading UTF-16 code unit with the same otherwise valid suffix.
  // The revised guard also needs the multi-character checks below.
  for (let n = 0; n < 65536; n++) check(String.fromCharCode(n) + '1.2.3-beta+4');
  for (const v of [
    '',
    null,
    false,
    123,
    {},
    ['v1.2.3'],
    '1.2.3',
    '1'.repeat(257),
    'v1.2.3',
    ' =1.2.3',
    '\uFEFF1.2.3\n',
  ]) {
    check(v);
    check(v, { loose: true });
  }
  // A leading version core can be padded, prefixed, incomplete, followed
  // by a suffix or beyond the supported numeric range. Check all combinations.
  const baselineCases = cases;
  if (refined) {
    for (const pad of ['', ' ', '\u00a0', '\t', '\n', '\uFEFF'])
      for (const prefix of ['', 'v', 'V', '=', 'v ', '>='])
        for (const fields of [
          '0.0.0',
          '1.2.3',
          '1.22.333',
          '1',
          '1.2',
          '1.2.x',
          '1.2.',
          '01.2.3',
          '1.02.3',
          '9007199254740992.0.0',
        ])
          for (const suffix of ['', ' ', '-beta.1', '+meta', '-a+b', ' || 2'])
            check(pad + prefix + fields + suffix);
  }
  const matched = (fn, values) => values.filter((v) => fn(v) !== null).length;
  return {
    cases: baselineCases,
    ...(refined ? { coreCases: cases - baselineCases } : {}),
    resolved: resolved.length,
    requests: requests.length,
    exactRequests: matched(next.parse, requests),
    padded: matched(
      next.parse,
      resolved.map((v) => ' ' + v + ' '),
    ),
    original: hash(old.source),
    candidate: hash(next.source),
    patch: hash(readFileSync(join(area, name + '.patch'))),
  };
}
if (import.meta.main) {
  const name = process.argv[2] ?? '';
  assert.match(name, /^(?:preview|review)-[A-Za-z0-9_-]+$/);
  const area = join(lab, name);
  const plans = JSON.parse(readFileSync(join(area, 'machine.json'))).cases;
  const kinds = plans.filter((item) => item.name === 'semver' && item.kind.endsWith('repair'));
  assert.ok(kinds.length);
  for (const { kind } of kinds) {
    const refined = kind === 'refined-repair';
    const proof = compare(area, refined);
    write(area, refined ? 'refined-comparison.json' : 'comparison.json', json(proof));
    console.log(kind, proof);
  }
}
