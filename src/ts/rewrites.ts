import { readFileSync, statSync } from 'node:fs';
import { protectedSource } from '../languages.js';
import { safe } from '../workspace.js';
import { symbolId, type Rewrite, type Scan, type SymbolRef } from '../model.js';
import { findFunction, parseUnit, scriptFile, type Unit } from './syntax.js';
import { parsePairs } from './pairs.js';
import { splitRemainder } from './split.js';
import { lookupJoin } from './lookup.js';
import { membership } from './membership.js';
import { readonlyMembership, reuseConstructor } from './loop.js';
import { advanced } from './advanced.js';
import { memory } from './memory.js';
import { stringScan } from './string-scan.js';
import { literalSplits, prefix } from './prefix.js';
import { splitResults } from './split-results.js';
import { tokenPass } from './token-pass.js';

function suggestions(unit: Unit, target: SymbolRef, root?: string) {
  const fn = findFunction(unit, target);
  if (!fn) return [];
  const splits = literalSplits(unit, fn);
  const edits = [
    ...membership(unit, fn),
    ...readonlyMembership(unit, fn),
    ...lookupJoin(unit, fn),
    ...parsePairs(unit, fn),
    ...splitRemainder(unit, fn),
    ...reuseConstructor(unit, fn),
    ...advanced(unit, fn),
    ...memory(unit, fn),
    ...stringScan(unit, fn),
    ...prefix(unit, fn, splits),
    ...splitResults(unit, fn, splits),
    ...tokenPass(unit, fn, root),
  ];
  // Saved edits use (rule id, line) as their address. Do not select one
  // arbitrarily when several expressions on the same line have that address.
  if (edits.length < 2) return edits;
  const keys = edits.map((e) => e.rule.id + '@' + e.rule.line);
  const unique = new Map<string, boolean>();
  for (const key of keys) unique.set(key, !unique.has(key));
  return edits.filter((_, i) => unique.get(keys[i]!));
}

// Parse a measured source at most once per scan. Syntax outside the parser's
// grammar still gets profiled and remains available to a human or agent.
export function catalog(scan: Scan, root: string) {
  const groups = new Map<string, typeof scan.hot>();
  for (const h of scan.hot) {
    if (!h.known || !scriptFile.test(h.symbol.file) || protectedSource(h.symbol.file)) continue;
    if (
      !h.self &&
      !h.calls &&
      !scan.issues.some((f) => f.targets.some((t) => symbolId(t) === symbolId(h.symbol)))
    )
      continue;
    const list = groups.get(h.symbol.file) ?? [];
    list.push(h);
    groups.set(h.symbol.file, list);
  }
  let budget = 8_000_000;
  for (const [file, list] of groups) {
    try {
      const path = safe(root, file),
        size = statSync(path).size;
      if (size > Math.min(1_000_000, budget)) continue;
      budget -= size;
      const unit = parseUnit(file, readFileSync(path, 'utf8'));
      for (const h of list) {
        const matches = suggestions(unit, h.symbol, root).map((m) => m.rule);
        if (matches.length) h.rewrites = matches;
      }
    } catch {
      continue;
    }
  }
}

export function transform(text: string, target: SymbolRef, rule?: Rewrite, root?: string) {
  try {
    const unit = parseUnit(target.file, text);
    const result = suggestions(unit, target, root).find(
      (item) => !rule || (item.rule.id === rule.id && item.rule.line === rule.line),
    );
    if (result) {
      parseUnit(target.file, result.source);
      return result;
    }
  } catch {
    /* no automatic edit on incomplete or unsupported syntax */
  }
}
