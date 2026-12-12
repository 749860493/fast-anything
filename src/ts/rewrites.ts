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

function suggestions(unit: Unit, target: SymbolRef) {
  const fn = findFunction(unit, target);
  if (!fn) return [];
  return [
    ...membership(unit, fn),
    ...readonlyMembership(unit, fn),
    ...lookupJoin(unit, fn),
    ...parsePairs(unit, fn),
    ...splitRemainder(unit, fn),
    ...reuseConstructor(unit, fn),
  ];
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
        const matches = suggestions(unit, h.symbol).map((m) => m.rule);
        if (matches.length) h.rewrites = matches;
      }
    } catch {
      continue;
    }
  }
}

export function transform(text: string, target: SymbolRef, rule?: Rewrite) {
  try {
    const unit = parseUnit(target.file, text);
    const result = suggestions(unit, target).find(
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
