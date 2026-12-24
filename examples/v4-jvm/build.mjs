import { execFileSync } from 'node:child_process';
import { isAbsolute } from 'node:path';
import { rmSync, statSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const jar = process.env.JASMIN_JAR;
if (!jar || !isAbsolute(jar))
  throw new Error('Set JASMIN_JAR to an absolute path to the Jasmin assembly jar');
const options = { cwd: fileURLToPath(new URL('.', import.meta.url)), stdio: 'inherit' };
const generated = new URL('Stock.class', import.meta.url);
// Jasmin can report a syntax error without failing its process. Never reuse an old class.
rmSync(generated, { force: true });
execFileSync('java', ['-jar', jar, 'Stock.j'], options);
if (!statSync(generated, { throwIfNoEntry: false })?.isFile())
  throw new Error('Jasmin did not assemble Stock.j');
execFileSync('javac', ['-proc:none', '-cp', '.', 'StockDriver.java'], options);
