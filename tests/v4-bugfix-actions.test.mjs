import assert from 'node:assert/strict';
import test from 'node:test';
import { catalog } from './actions.mjs';

test('recovery after an interrupted apply suggests an undo the tool accepts', async (t) => {
  const check = await catalog(t);
  const view = check({
    action: 'status',
    session: 's1',
    delivery: { attempt: 'a1', patch: 'abc', operation: 'apply' },
  });
  assert.equal(view.actions[0].command, 'undo');
  assert.equal(view.actions[0].tool, 'fast_undo');
});
