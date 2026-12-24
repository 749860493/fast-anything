import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const mode = process.env.FAST_ANYTHING_MODE;
const pairs =
  mode === 'replay'
    ? readFileSync(0, 'utf8')
        .trimEnd()
        .split('\n')
        .map((line) => JSON.parse(line))
    : [
        [1, 2],
        [2, 1],
        [0, 65535],
        [65535, 0],
      ];
for (const args of pairs) {
  assert.ok(
    Array.isArray(args) &&
      args.length === 2 &&
      args.every((n) => Number.isInteger(n) && n >= 0 && n <= 65535),
    'Expected two uint16 coordinates',
  );
}

// Compile only this local source and execute its runtime bytecode in memory.
const { default: solc } = await import('solc');
const { createEVM } = await import('@ethereumjs/evm');
const compiled = JSON.parse(
  solc.compile(
    JSON.stringify({
      language: 'Solidity',
      sources: { 'Tiles.sol': { content: readFileSync('Tiles.sol', 'utf8') } },
      settings: {
        evmVersion: 'shanghai',
        outputSelection: { '*': { '*': ['evm.deployedBytecode.object', 'evm.methodIdentifiers'] } },
      },
    }),
  ),
);
const failure = compiled.errors?.find((item) => item.severity === 'error');
if (failure) throw new Error(failure.formattedMessage);
const { deployedBytecode, methodIdentifiers } = compiled.contracts['Tiles.sol'].Tiles.evm;
const code = Buffer.from(deployedBytecode.object, 'hex');
const selector = methodIdentifiers['tileId(uint16,uint16)'];
assert.match(selector, /^[0-9a-f]{8}$/);
const evm = await createEVM();

async function tileId(row, column) {
  // The selector precedes two right-aligned 32-byte ABI words.
  const data = Buffer.alloc(4 + 2 * 32);
  data.write(selector, 0, 'hex');
  data.writeUInt16BE(row, 34);
  data.writeUInt16BE(column, 66);
  const { exceptionError, returnValue } = await evm.runCode({
    code,
    data,
    isStatic: true,
    gasLimit: 100000n,
  });
  if (exceptionError) throw new Error(exceptionError.error);
  assert.equal(returnValue.length, 32);
  const value = BigInt('0x' + Buffer.from(returnValue).toString('hex'));
  assert.ok(value <= 0xffffffffn);
  return Number(value);
}

if (process.argv.includes('--test')) {
  assert.equal(await tileId(0, 0), 0);
  assert.equal(await tileId(65535, 65535), 4294967295);
} else {
  let total = 0;
  for (const args of pairs) {
    const value = await tileId(...args);
    if (mode === 'record') console.log(JSON.stringify({ args, value, after: args }));
    else if (mode === 'replay') console.log(JSON.stringify({ value, after: args }));
    total += value;
  }
  if (!mode) console.log(total);
}
