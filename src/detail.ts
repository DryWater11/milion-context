import type { createConfig } from './config.ts';
import { Worker } from 'node:worker_threads';
import type { Saved } from './detail-worker.ts';
import { readSessions } from './sessions.ts';
import { defaults, type Settings } from './settings.ts';
import { hash, safe, stateStamp } from './store.ts';

type Closed = () => boolean;
const pending = new Map<string, { callers: Closed[]; job: Promise<Saved | undefined> }>();
let tail = Promise.resolve();
function read(folder: string, stamp: string, closed: Closed, agentId?: string, blockId?: string) {
  const key = JSON.stringify([folder, stamp, agentId, blockId]);
  const existing = pending.get(key);
  if (existing) {
    existing.callers.push(closed);
    return existing.job;
  }
  const callers = [closed];
  const job = tail.then(() => {
    if (callers.every(done => done())) return;
    try { if (stateStamp(folder, agentId).stamp !== stamp) return; } catch { return; }
    // Even originals load the whole session. Release the slot on exit, not on message or error.
    return new Promise<Saved>((resolve, reject) => {
      const worker = new Worker(new URL('./detail-worker.ts', import.meta.url), { workerData: { folder, stamp, agentId, blockId } });
      let result: Saved | undefined, failure: Error | undefined;
      worker.once('message', (value: Saved) => { result = value; });
      worker.once('error', (error: Error) => { failure = error; });
      worker.once('exit', code => {
        if (failure || code || result === undefined) reject(failure ?? new Error('Session worker failed'));
        else resolve(result);
      });
    });
  }).finally(() => pending.delete(key));
  pending.set(key, { callers, job });
  tail = job.then(() => {}, () => {});
  return job;
}

type Resolver = (cwd: string, model: string) => Settings;
export type Config = Partial<Settings> | (Resolver & Partial<ReturnType<typeof createConfig>['resolve']>);

export async function detail(root: string, config: Config, closed: Closed, id: string, agentId?: string, blockId?: string, known?: string) {
  if (!safe(id) || (agentId && !safe(agentId))) return;
  for (let attempt = 0; attempt < 3; attempt++) {
    if (closed()) return;
    const [row] = await readSessions(root, id, agentId);
    if (!row?.folder || !row.stamp) return;
    const { folder, stamp, cwd, configCwd = cwd ?? '', ...meta } = row;
    let limits, error;
    try {
      const settings = typeof config === 'function' ? await (config.forPage ?? config)(configCwd, row.model ?? '') : { ...defaults, ...config };
      limits = { modelContextLimit: settings.modelContextLimit, maxContextPercent: settings.maxContextPercent };
    } catch { error = 'Could not read the context limits.'; }
    const version = hash(JSON.stringify([stamp, meta, limits]));
    try { if (stateStamp(folder, agentId).stamp !== stamp) continue; } catch { return; }
    if (closed() || (!blockId && known === version)) return null;
    const saved = await read(folder, stamp, closed, agentId, blockId);
    if (saved === undefined) continue;
    try { if (stateStamp(folder, agentId).stamp !== stamp) continue; } catch { return; }
    if (blockId) return saved instanceof Uint8Array ? saved : undefined;
    if (!saved) error = 'Could not read the saved session.';
    else if (!meta.created) error = 'Could not read the session information.';
    return { ...meta, damaged: meta.damaged || !saved, ...limits, version, error, ...(saved ?? { blocks: [], folds: [], samples: [] }) };
  }
  throw new Error('Session is still changing');
}
