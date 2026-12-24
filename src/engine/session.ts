import { createInitialState } from '#acp-kernel';
import { createBudget } from './budget.ts';
import { createNudge } from './inject.ts';
import { createMarks } from './marks.ts';
import { createReceipts } from './receipt.ts';
import { createArchive, type Write } from './restore.ts';
import { createAnalysis } from './status.ts';

export function newSession() {
  const receipts = createReceipts();
  return { archive: createArchive(), analysis: createAnalysis(), emitted: new Set<string>(), measuredAt: 0,
    state: createInitialState(), budget: createBudget(), mark: createMarks(), receipts, nudge: createNudge(receipts),
    held: false, chain: { depth: 0, prefix: '', tail: '', items: [] as string[] } };
}

export type Session = ReturnType<typeof newSession>;

export function snapshot(s: Session) {
  return { state: s.state, archive: s.archive, emitted: [...s.emitted], measuredAt: s.measuredAt, held: s.held,
    chain: s.chain, budget: s.budget.save(), marks: s.mark.save(), receipts: s.receipts.save(), nudge: s.nudge.save(),
    analysis: s.analysis.save() };
}

export type Snapshot = ReturnType<typeof snapshot>;

const record = (v: unknown) => v !== null && typeof v === 'object' && !Array.isArray(v);
const strings = (v: unknown) => Array.isArray(v) && v.every(item => typeof item === 'string');

export function hydrate(data: Snapshot) {
  const { state, archive, emitted, measuredAt, held, chain, analysis, budget, marks, receipts, nudge } = data;
  if (!Array.isArray(state?.blocks) || state.blocks.some(b => typeof b?.blockId !== 'string' || !strings(b.effectiveMessageIds)) ||
      ![state.messageRefs?.byRaw, state.messageRefs?.byRef, state.tokenSnapshot, state.stats, state.nudge, archive?.blocks].every(record) ||
      !Number.isInteger(archive.restores) || !strings(emitted) || typeof held !== 'boolean' || typeof measuredAt !== 'number' ||
      !strings(chain?.items) || !Number.isInteger(chain.depth) || typeof chain.prefix !== 'string' || typeof chain.tail !== 'string' ||
      !strings(receipts?.keys) || !Number.isInteger(receipts.failures) || !Number.isInteger(nudge?.idle) ||
      ![analysis?.usage, analysis?.folds, analysis?.offers, analysis?.harvest, budget?.ratios, marks?.pinned, marks?.ours].every(Array.isArray)) {
    throw new Error('Invalid session shape');
  }
  const s = newSession();
  s.budget.restore(data.budget);
  s.mark.restore(data.marks);
  s.receipts.restore(data.receipts);
  s.nudge.restore(data.nudge);
  s.analysis.restore(data.analysis);
  return { ...s, state, archive, emitted: new Set(emitted), measuredAt, held, chain };
}

export interface Candidate {
  chain: Session['chain'];
  load(): Session | undefined;
}

export interface Store {
  current: Session | undefined;
  parents(): Iterable<Candidate>;
  find(id: string): Session | undefined;
  save(data: Snapshot): void;
  write: Write;
}
