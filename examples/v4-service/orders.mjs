import { DatabaseSync } from 'node:sqlite';

// A reporting replica. Each start gets a full year of deterministic fixtures.
// Keep integer amounts in cents through the whole request.
export function openOrders() {
  const db = new DatabaseSync(':memory:');
  db.exec('PRAGMA temp_store = MEMORY');
  db.exec(
    [
      'CREATE TABLE orders (id INTEGER PRIMARY KEY, customer INTEGER NOT NULL,',
      '  day INTEGER NOT NULL, state TEXT NOT NULL, cents INTEGER NOT NULL) STRICT;',
      'WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i < 80000)',
      'INSERT INTO orders SELECT i, 1 + i * 41 % 2000, (i * 13 + i / 97) % 365,',
      "  CASE WHEN i % 11 = 0 THEN 'refunded' WHEN i % 23 = 0 THEN 'pending' ELSE 'paid' END,",
      '  100 + (i * 163 % 25000) FROM n;',
    ].join('\n'),
  );

  const recent = db.prepare(
    'SELECT id, day, state, cents FROM orders WHERE customer = ? ORDER BY day DESC, id DESC LIMIT ?',
  );
  const totals = db.prepare(
    "SELECT COUNT(*) AS paid, COALESCE(SUM(cents), 0) AS cents FROM orders WHERE customer = ? AND day >= ? AND state = 'paid'",
  );

  return {
    history(customer, limit) {
      return recent.all(customer, limit);
    },
    summary(customers, fromDay) {
      // The response preserves input order, duplicates and accounts with no matching orders.
      return customers.map((customer) => ({ customer, ...totals.get(customer, fromDay) }));
    },
    close() {
      db.close();
    },
  };
}
