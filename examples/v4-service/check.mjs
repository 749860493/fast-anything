import assert from 'node:assert/strict';
import { openOrders } from './orders.mjs';

const orders = openOrders();
try {
  assert.deepEqual(orders.summary([104, 2999, 104], 345), [
    { customer: 104, paid: 2, cents: 40458 },
    { customer: 2999, paid: 0, cents: 0 },
    { customer: 104, paid: 2, cents: 40458 },
  ]);
  assert.deepEqual(orders.summary([], 0), []);
  for (const id of [1, 17, 104, 257, 1128, 1517, 1999, 2001]) {
    const history = orders.history(id, 100);
    assert.deepEqual(orders.history(id, 1), history.slice(0, 1));
    for (const day of [0, 180, 364]) {
      const paid = history.filter((row) => row.day >= day && row.state === 'paid');
      const cents = paid.reduce((sum, row) => sum + row.cents, 0);
      assert.deepEqual(orders.summary([id], day), [{ customer: id, paid: paid.length, cents }]);
    }
  }
} finally {
  orders.close();
}
