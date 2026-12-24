import { strict as assert } from 'node:assert';
import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';

// All data is local. Include null keys, duplicates and customers without orders.
const db = new DatabaseSync(':memory:');
db.exec(`
CREATE TABLE customer (id INTEGER PRIMARY KEY, region INTEGER);
CREATE TABLE purchase (customer_id INTEGER);
WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i<6000)
INSERT INTO customer SELECT i, i%8 FROM n;
WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i<9000)
INSERT INTO purchase SELECT (i*37)%3600+1 FROM n;
INSERT INTO purchase VALUES (NULL);
`);
const statement = db.prepare(readFileSync('count.sql', 'utf8'));
const count = (region) => statement.get(region).customers;

const mode = process.env.FAST_ANYTHING_MODE;
if (mode === 'replay') {
  // The verifier sends one JSON array per line. Write only this response.
  for (const line of readFileSync(0, 'utf8').trimEnd().split('\n')) {
    const args = JSON.parse(line);
    console.log(JSON.stringify({ value: count(...args), after: args }));
  }
} else if (process.argv.includes('--test')) {
  assert.equal(count(3), 450);
  assert.equal(count(-1), 0);
} else {
  const counts = [];
  // A report across 12 storefronts, with repeated regions in each batch.
  for (let batch = 0; batch < 12; batch++) {
    for (const region of [3, 7, 3, 12]) {
      const args = [region];
      const value = count(...args);
      if (mode === 'record' && batch === 0) console.log(JSON.stringify({ args, value, after: args }));
      counts.push(value);
    }
  }
  if (mode !== 'record') console.log(JSON.stringify(counts));
}
db.close();
