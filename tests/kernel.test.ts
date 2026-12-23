import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createCore, createInitialState } from '#acp-kernel';
import { formatCompactTokens } from '#acp-kernel/panel';
import { flatFileNameFor } from '#acp-kernel/persist';
import { extractSystem } from '#acp-kernel/wire';

test('the four built kernel entry points work on Node', () => {
  const core = createCore();
  assert.deepEqual(core.search('hello', createInitialState()), []);
  assert.equal(extractSystem('hello'), 'hello');
  assert.equal(formatCompactTokens(1500), '1.5k');
  assert.match(flatFileNameFor('session'), /^[a-f0-9]{24}\.json$/);
});
