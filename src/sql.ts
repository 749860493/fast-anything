import type { Rewrite } from './model.js';

// Small positive grammar for a single COUNT statement. The outer operand
// stays on the left of the comparison. A NULL predicate discards the row
// just as a failed EXISTS does in this positive WHERE conjunction.
const shape =
  /^\s*SELECT\s+COUNT\s*\(\s*\*\s*\)(?:\s+AS\s+[a-z_]\w*)?\s+FROM\s+[a-z_]\w*\s+(?:AS\s+)?(?<outer>[a-z_]\w*)\s+WHERE\s+(?<predicate>EXISTS\s*\(\s*SELECT\s+1\s+FROM\s+(?<innerSource>[a-z_]\w*\s+(?:AS\s+)?(?<inner>[a-z_]\w*))\s+WHERE\s+(?<left>\k<outer>\.[a-z_]\w*)\s*=\s*(?<right>\k<inner>\.[a-z_]\w*)\s*\))\s*(?:AND\s+\k<outer>\.[a-z_]\w*\s*=\s*\?)?\s*;?\s*$/i;

export function sqlMembership(text: string): { source: string; rule: Rewrite } | undefined {
  if (text.length > 16_384 || !/exists/i.test(text)) return;
  const match = shape.exec(text);
  if (!match?.groups) return;
  const { outer, inner, innerSource, left, right, predicate } = match.groups;
  if (
    !outer ||
    !inner ||
    !left ||
    !right ||
    !predicate ||
    !innerSource ||
    outer.toLowerCase() === inner.toLowerCase()
  )
    return;
  const at = text.indexOf(predicate);
  return {
    source:
      text.slice(0, at) +
      left +
      ' IN (SELECT ' +
      right +
      ' FROM ' +
      innerSource +
      ')' +
      text.slice(at + predicate.length),
    rule: {
      id: 'sql-membership',
      strategy: 'sql-membership',
      title: 'Test a set lookup for a correlated count',
      line: text.slice(0, at).split('\n').length,
      reason:
        'A correlated EXISTS can repeatedly scan the inner table. Compare a single-column IN subquery using the same operands, bound inputs, checks and workload.',
    },
  };
}
