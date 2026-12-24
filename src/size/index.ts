import { mkdir, unlink, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import type { Options, Progress } from '../model.js';
import { safe, type Vault } from '../workspace.js';
import { inspect, overview, duplicates, recheck, compareBuilds } from './inventory.js';
import { codec, Encoder, packAsset, type Change } from './pack.js';
import { checkRates, estimate } from './cost.js';

type Totals = ReturnType<typeof overview>;
export type SizeReport = Totals & {
  goal: 'audit' | 'size' | 'cost';
  delivery?: 'brotli' | 'gzip';
  transferBaseline?: { codec: 'gzip'; bytes: number; encodedFiles: number };
  baseline?: ReturnType<typeof compareBuilds>;
  formats?: { web: number; repack: number };
  duplicates: Awaited<ReturnType<typeof duplicates>>;
  eligible: number;
  changed: number;
  changes: Change[];
  after: number;
  storedAfter: number;
  savedBytes: number;
  output?: string;
  manifest?: string;
  budget?: { limit: number; actual: number; passed: boolean };
  cost?: ReturnType<typeof estimate>;
  notes: string[];
};

function signed(path: string) {
  return ['.sig', '.asc', '.p7s', '.minisig', '.sigstore', '.sigstore.json'].some((ext) =>
    existsSync(path + ext),
  );
}

export async function analyzeSize(
  v: Vault,
  o: Options,
  progress: Progress,
  signal?: AbortSignal,
): Promise<SizeReport> {
  if (!o.artifact)
    throw new Error('Choose a build output with --artifact PATH, for example --artifact dist.');
  const goal = o.goal === 'size' || o.goal === 'cost' ? o.goal : 'audit';
  if (o.compare && goal !== 'audit')
    throw new Error('Use size --compare PREVIOUS for a read-only comparison.');
  if (o.delivery && goal === 'audit')
    throw new Error('Choose optimize --goal size or cost to create compressed delivery files.');
  if (o.baselineDelivery && o.delivery !== 'brotli')
    throw new Error('Use --baseline-delivery gzip with --delivery brotli and an uncompressed web build.');
  checkRates(o);
  progress('Indexing build files');
  const current = await inspect(v.root, o.artifact, progress, signal);
  if (o.baselineDelivery && current.entries.some((e) => /\.(br|gz)$/i.test(e.file)))
    throw new Error(
      'Use an uncompressed web build for this comparison. Existing .gz or .br files could count the same download twice.',
    );
  const old = o.compare ? await inspect(v.root, o.compare, progress, signal) : undefined;
  progress('Checking equal-size files by SHA-256');
  const same = await duplicates(current.entries, signal);
  const notes: string[] = [];
  if (same.groups)
    notes.push(
      'Identical files can be required at different paths. The duplicate total is informational only.',
    );
  const changes: Change[] = [];
  let transferBytes = current.total,
    encodedFiles = 0;
  const files = new Set(current.entries.map((e) => e.file.normalize('NFC').toLowerCase()));
  let id: string | undefined,
    eligible = 0;
  const encoder = new Encoder();
  try {
    if (goal !== 'audit') {
      for (const entry of current.entries) {
        signal?.throwIfAborted();
        const kind = codec(entry, o.delivery);
        if (!kind || signed(entry.path)) continue;
        if (o.delivery) {
          // Do not propose a sidecar that would collide with a deployed asset.
          const side = entry.file + (kind === 'brotli' ? '.br' : '.gz');
          if (files.has(side.normalize('NFC').toLowerCase()) || existsSync(join(v.root, side))) continue;
        }
        if (!id) {
          id = v.reserve();
          await mkdir(join(v.dir(id), 'copies'), { mode: 0o700 });
        }
        if (eligible++ % 10 === 0)
          progress('Checking lossless compression · ' + eligible + ' of ' + current.entries.length);
        const dir = join(v.dir(id), 'copies');
        let before = entry.bytes;
        if (o.baselineDelivery) {
          // Use the same round-trip verifier for both sides. A server with
          // on-demand gzip need not store the gzip stream after transfer.
          const temp = join(v.dir(id), 'reference');
          await mkdir(temp, { recursive: true, mode: 0o700 });
          const reference = await packAsset(encoder, 'gzip', entry, temp, signal);
          if (reference) {
            before = reference.after;
            transferBytes -= entry.bytes - before;
            encodedFiles++;
            await unlink(safe(temp, reference.output));
          }
        }
        const change: Change | undefined = await packAsset(encoder, kind, entry, dir, signal);
        if (!change) continue;
        if (o.baselineDelivery) {
          if (change.after >= before) {
            await unlink(safe(dir, change.output));
            continue;
          }
          change.transferBefore = before;
        }
        if (goal === 'cost') {
          const cost = estimate(
            o,
            before,
            change.after,
            o.delivery ? change.before + change.after : change.after,
            change.before,
          );
          if (!cost || cost.saving <= 0) {
            await unlink(safe(dir, change.output));
            continue;
          }
        }
        changes.push(change);
      }
    }
    await recheck(v.root, current, signal);
    if (old) await recheck(v.root, old, signal);
    const total = current.total,
      savedBytes = changes.reduce((sum, c) => sum + (c.transferBefore ?? c.before) - c.after, 0);
    const after = transferBytes - savedBytes;
    const storedAfter = o.delivery ? total + changes.reduce((sum, c) => sum + c.after, 0) : after;
    if (!Number.isSafeInteger(storedAfter))
      throw new Error('Stored byte count exceeds the supported range.');
    const report: SizeReport = {
      ...overview(current),
      goal,
      delivery: o.delivery,
      transferBaseline: o.baselineDelivery
        ? { codec: o.baselineDelivery, bytes: transferBytes, encodedFiles }
        : undefined,
      duplicates: same,
      eligible,
      changed: changes.length,
      after,
      storedAfter,
      savedBytes,
      notes,
      baseline: old ? compareBuilds(old, current) : undefined,
      formats:
        goal === 'audit'
          ? current.entries.reduce(
              (n, e) => {
                if (codec(e, 'brotli')) n.web++;
                if (codec(e)) n.repack++;
                return n;
              },
              { web: 0, repack: 0 },
            )
          : undefined,
      changes: changes
        .toSorted(
          (a, b) => (b.transferBefore ?? b.before) - b.after - ((a.transferBefore ?? a.before) - a.after),
        )
        .slice(0, 20),
      budget:
        o.maxBytes !== undefined
          ? { limit: o.maxBytes, actual: after, passed: after <= o.maxBytes }
          : undefined,
      cost: estimate(o, old?.total ?? transferBytes, after, storedAfter, old?.total ?? total),
    };
    if (old)
      notes.push(
        'Only logical file sizes are compared. Equal sizes do not prove equal content or behavior.',
      );
    if (o.baselineDelivery)
      notes.push(
        'Reference delivery uses on-demand gzip level 9 where smaller. Clients must accept Brotli. Other files retain their reference sizes. Storage includes originals and staged Brotli copies.',
      );
    else if (o.delivery)
      notes.push(
        'Transfer assumes an uncompressed baseline and a server that negotiates the encoded files. The originals stay available. Storage includes both copies.',
      );
    if (goal !== 'audit' && !changes.length)
      notes.push(
        goal === 'cost'
          ? 'No verified net cost reduction with these rates.'
          : 'No smaller verified copy was found for the supported formats.',
      );
    if (changes.length && id) {
      const base = v.dir(id);
      report.output = join(base, 'copies');
      report.manifest = join(base, 'manifest.json');
      notes.push(
        'Only the improved files are staged. Review before deploying. Existing releases, signatures and checksums are unchanged.',
      );
      if (!o.delivery)
        notes.push(
          'Repacked files have new hashes. Check references, signatures and package requirements before using them.',
        );
      signal?.throwIfAborted();
      await writeFile(report.manifest, JSON.stringify({ schema: 1, ...report, changes }, null, 2) + '\n', {
        flag: 'wx',
        mode: 0o600,
        signal,
      });
    } else if (id) await v.discardPending(id);
    return report;
  } catch (error) {
    if (id) await v.discardPending(id);
    signal?.throwIfAborted();
    throw error;
  } finally {
    await encoder.close();
  }
}
