import { createReadStream, existsSync, lstatSync } from 'node:fs';
import { open } from 'node:fs/promises';
import { dirname, join } from 'node:path';

const block = 256 * 1024;
const batch = 12;
const newline = Buffer.from('\n');
type File = { full: string; path: string; size: number };
const header = (file: File) =>
  Buffer.from('M 100644 inline ' + JSON.stringify(file.path) + '\ndata ' + file.size + '\n');
const changed = () => new Error('Source changed during snapshot. Retry the scan.');

// Keep at most one small group of files in memory. An extra byte catches a
// growing file without an unbounded allocation if a writer appends to it.
async function small(file: File) {
  const fd = await open(file.full, 'r');
  try {
    const input = Buffer.allocUnsafe(file.size + 1);
    let at = 0;
    while (at <= file.size) {
      const { bytesRead } = await fd.read(input, at, input.length - at, null);
      if (!bytesRead) break;
      at += bytesRead;
    }
    if (at !== file.size) throw changed();
    input[at] = 10;
    return [header(file), input];
  } finally {
    await fd.close();
  }
}

async function* large(file: File) {
  yield header(file);
  let remaining = file.size;
  for await (const chunk of createReadStream(file.full, { highWaterMark: block })) {
    remaining -= chunk.length;
    if (remaining < 0) throw changed();
    yield chunk as Buffer;
  }
  if (remaining) throw changed();
  yield newline;
}

// Git reads the stream while the next files are opened. Writing the ordered
// batches through a pipeline honors backpressure. The only persisted copy of
// the input stream is Git's own pack in the freshly initialized private tree.
export async function* packedSnapshot(
  root: string,
  source: string,
  progress: (message: string) => void,
): AsyncGenerator<Buffer> {
  const inventory = [...new Set(source.split('\0').filter(Boolean))];
  const parents = new Set([root]);
  function checkParent(dir: string): boolean {
    if (parents.has(dir)) return true;
    if (dir === dirname(dir) || !checkParent(dirname(dir))) return false;
    const stat = lstatSync(dir, { throwIfNoEntry: false });
    if (!stat) return false;
    if (!stat.isDirectory() || stat.isSymbolicLink() || existsSync(join(dir, '.git')))
      throw new Error('Linked sources or submodules require a narrower project root. ' + dir);
    parents.add(dir);
    return true;
  }
  yield Buffer.from(
    'commit refs/heads/baseline\ncommitter Fast Anything <local@fast.invalid> ' +
      Math.floor(Date.now() / 1000) +
      ' +0000\ndata 9\nSnapshot\n\n',
  );
  let included = 0;
  let scanned = 0;
  const pending: File[] = [];
  async function flush() {
    // All reads start together, and Promise.all preserves Git's original order.
    return Buffer.concat((await Promise.all(pending.splice(0).map(small))).flat());
  }
  for (const path of inventory) {
    if (++scanned % 256 === 0 || scanned === inventory.length)
      progress('Reading project files · ' + scanned + ' / ' + inventory.length);
    if (
      /[\\:\x00-\x1f]/.test(path) ||
      path.split('/').some((part) => ['', '.', '..', '.git'].includes(part.toLowerCase()))
    )
      throw new Error('Invalid snapshot path');
    const full = join(root, path);
    if (!checkParent(dirname(full))) continue;
    const stat = lstatSync(full, { throwIfNoEntry: false });
    if (!stat) continue;
    if (stat.isSymbolicLink() || !stat.isFile())
      throw new Error('Linked sources or submodules require a narrower project root. ' + path);
    const file = { full, path, size: stat.size };
    if (file.size > block) {
      if (pending.length) yield await flush();
      yield* large(file);
    } else {
      pending.push(file);
      if (pending.length === batch) yield await flush();
    }
    included++;
  }
  if (pending.length) yield await flush();
  if (!included) throw new Error('No source files found in ' + root);
  progress('Saving the working tree');
  yield Buffer.from('\ndone\n');
}
