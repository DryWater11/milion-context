import { parentPort, workerData } from 'node:worker_threads';
import { savedDetail } from './engine/detail.ts';
import { load, stateStamp } from './store.ts';

export type Saved = ReturnType<typeof savedDetail>;
const { folder, stamp, agentId, blockId } = workerData as { folder: string; stamp: string; agentId?: string; blockId?: string };
try {
  const { path } = stateStamp(folder, agentId);
  const result = savedDetail(load(path, stamp).session, blockId);
  parentPort!.postMessage(result, result instanceof Uint8Array ? [result.buffer] : []);
} catch {
  parentPort!.postMessage(null);
}
