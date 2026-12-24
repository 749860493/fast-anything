// Exercise the actual node-semver parser on both kinds of version fields in VS Code's npm lock.
const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const parse = require('./functions/parse');
const SemVer = require('./classes/semver');
const packages = Object.values(require('./field-lock.json').packages);
const mode = process.argv[2];
if (mode === 'test') {
  const tests = require('./test/fixtures/invalid-versions');
  for (const [value, , options] of tests) assert.equal(parse(value, options), null);
  const known = new SemVer('1.2.3-beta+4');
  assert.equal(parse(known), known);
  assert.deepEqual(parse('1.2.3-beta+4'), known);
  assert.deepEqual(parse('4.2.0', true), new SemVer('4.2.0', { loose: true }));
  assert.deepEqual(parse('4.2.0', { loose: true }), new SemVer('4.2.0', { loose: true }));
  console.log(JSON.stringify({ cases: tests.length + 4 }));
} else {
  assert.ok(['resolved', 'requests', 'whitespace'].includes(mode));
  const resolved = packages.map((p) => p.version);
  const requests = packages.flatMap((p) => Object.values(p.dependencies ?? {}));
  assert.equal(resolved.length, 1670);
  assert.equal(requests.length, 2874);
  const inputs =
    mode === 'resolved' ? resolved : mode === 'requests' ? requests : resolved.map((v) => ' ' + v + ' ');
  const inspect = (v) => v && [v.raw, v.version, v.major, v.minor, v.patch, v.prerelease, v.build];
  const output = inputs.map((v) => inspect(parse(v)));
  const digest = createHash('sha256').update(JSON.stringify(output)).digest('hex');
  const repeats = mode === 'resolved' ? 1000 : mode === 'requests' ? 180 : 1;
  let parsed = 0,
    signature = 0;
  for (let run = 0; run < repeats; run++) {
    for (const v of inputs) {
      const match = parse(v);
      if (match) {
        parsed++;
        signature =
          (Math.imul(signature, 31) + match.version.length + match.major + match.minor + match.patch) >>> 0;
      }
    }
  }
  assert.equal(parsed, repeats * output.filter(Boolean).length);
  console.log(
    JSON.stringify({ requested: inputs.length, matched: parsed / repeats, repeats, signature, digest }),
  );
}
