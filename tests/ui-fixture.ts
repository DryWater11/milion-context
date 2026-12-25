import { newSession, snapshot } from '../src/engine/session.ts';
import { openStore } from '../src/store.ts';

export function mergedSession(root: string) {
  const body = { model: 'test', system: `cwd: ${root}`, messages: [{ role: 'user' as const, content: 'Review changes' }] };
  const store = openStore('review', undefined, body, () => {}, root);
  const data = snapshot(newSession());
  const at = Date.now() - 4000;
  data.analysis.usage = [8000, 5000, 3000].map((value, i) => ({ at: at + i * 2000, value }));
  data.analysis.folds = [{ at: at + 1000, value: 4000 }, { at: at + 3000, value: 6000 }];
  for (const id of ['b1', 'b2', 'b3']) {
    const merged = id === 'b3';
    const ids = merged ? ['first', 'second'] : [id === 'b1' ? 'first' : 'second'];
    data.state.blocks.push({ blockId: id, runId: merged ? 'r2' : 'r1', tier: merged ? 2 : 1,
      topic: `Topic ${id}`, summary: merged ? '<em>Combined</em>' : `Summary ${id}`, active: merged,
      directMessageIds: merged ? [] : ids, effectiveMessageIds: ids, directBlockIds: merged ? ['b1', 'b2'] : [],
      startRef: id === 'b2' ? 'm00002' : 'm00001', endRef: id === 'b1' ? 'm00001' : 'm00002',
      compressedTokens: merged ? 4000 : 2000, createdAt: at + (merged ? 3000 : 1000), survivedCount: 0, generation: 'young' });
    if (!merged) data.archive.blocks[id] = { one: null, full: { text: `Original ${ids[0]}`, count: 1 } };
  }
  store.save(data);
  openStore('review', 'worker', { ...body, messages: [{ role: 'user', content: 'Inspect files' }] },
    () => {}, root).save(snapshot(newSession()));
  return { store, data };
}
