import assert from 'node:assert/strict';
import { test } from 'node:test';
import { hydrate, newSession, snapshot } from '../src/engine/session.ts';

function clipped() {
  const session = newSession();
  session.state.emergencyTruncateLatch = [{ ref: 'm00002', text: 'cut' }];
  return structuredClone(snapshot(session));
}

test('cuts from a measured context survive a reload', () => {
  assert.equal(hydrate(clipped()).state.emergencyTruncateLatch?.length, 1);
});

test('cuts saved before cutting required a measured context are dropped once', () => {
  const old = clipped() as Partial<ReturnType<typeof clipped>>;
  delete old.measuredCuts;
  const session = hydrate(old as ReturnType<typeof clipped>);
  assert.equal(session.state.emergencyTruncateLatch, undefined);
  assert.equal(snapshot(session).measuredCuts, true);
});
