import { readFileSync, statSync } from 'node:fs';
import { basename, join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { parse } from 'smol-toml';

const locks = new Set([
  'package-lock.json',
  'npm-shrinkwrap.json',
  'yarn.lock',
  'pnpm-lock.yaml',
  'bun.lock',
  'bun.lockb',
  'deno.lock',
  'uv.lock',
  'poetry.lock',
  'pdm.lock',
  'pipfile.lock',
  'pylock.toml',
  'pipfile',
  'cargo.lock',
  'go.mod',
  'go.sum',
  'gemfile.lock',
  'composer.lock',
]);
const sections: Record<string, string[]> = {
  'package.json': [
    'dependencies',
    'devDependencies',
    'peerDependencies',
    'optionalDependencies',
    'bundledDependencies',
    'bundleDependencies',
    'peerDependenciesMeta',
    'overrides',
    'resolutions',
    'workspaces',
    'packageManager',
    'pnpm',
  ],
  'pyproject.toml': [
    'project.dependencies',
    'project.optional-dependencies',
    'project.requires-python',
    'build-system.requires',
    'dependency-groups',
    'tool.poetry.dependencies',
    'tool.poetry.dev-dependencies',
    'tool.poetry.group',
    'tool.uv',
    'tool.pdm.dev-dependencies',
  ],
  'cargo.toml': [
    'dependencies',
    'dev-dependencies',
    'build-dependencies',
    'workspace.dependencies',
    'target',
    'patch',
  ],
};

export function dependencyFile(path: string) {
  const name = basename(path).toLowerCase();
  return (
    locks.has(name) || Object.hasOwn(sections, name) || /^(requirements|constraints).*\.txt$/.test(name)
  );
}

function readSections(file: string, keys: string[]) {
  if (statSync(file).size > 2 * 1024 * 1024) throw new Error('Oversized manifest');
  const text = readFileSync(file, 'utf8').replace(/^\uFEFF/, '');
  const data = file.toLowerCase().endsWith('.toml') ? parse(text) : JSON.parse(text);
  return keys.map((key) => key.split('.').reduce((value, k) => value?.[k], data));
}

// Inspect the frozen inventories before mounting packages or running any
// project code. A changed declaration cannot establish the historical install.
export function dependencyDrift(
  base: string,
  trial: string,
  left: Map<string, string>,
  right: Map<string, string>,
) {
  for (const path of new Set([...left.keys(), ...right.keys()])) {
    if (left.get(path) === right.get(path)) continue;
    const name = basename(path).toLowerCase();
    if (locks.has(name) || /^(requirements|constraints).*\.txt$/.test(name)) return true;
    if (!Object.hasOwn(sections, name)) continue;
    const keys = sections[name]!;
    try {
      const before = left.has(path) ? readSections(join(base, path), keys) : keys.map(() => undefined);
      const after = right.has(path) ? readSections(join(trial, path), keys) : keys.map(() => undefined);
      if (!isDeepStrictEqual(before, after)) return true;
    } catch {
      return true;
    }
  }
  return false;
}

// A skipped comparison never reaches the worker. Preserve the selected
// workload and its displayed limit without executing checks against drift.
export function skippedPolicy(config: string, workload?: string) {
  const cfg = parse(config) as {
    workload?: { name: string }[];
    budget?: { workload: string; max_regression?: string | number }[];
  };
  const name = workload ?? cfg.workload?.[0]?.name;
  if (!name || !/^[\w.-]+$/.test(name) || !cfg.workload?.some((w) => w.name === name))
    throw new Error('Expected a named workload in fast.toml.');
  const value = cfg.budget?.find((b) => b.workload === name)?.max_regression;
  const text = String(value).trim();
  const limit = Number(text.replace(/[%x]$/i, '').replaceAll('_', '')) / (text.endsWith('%') ? 100 : 1);
  return { workload: name, maxRegression: Number.isFinite(limit) && limit >= 0 ? limit : null };
}
