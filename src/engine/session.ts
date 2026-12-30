import { buildStoredPlaceholder, createInitialState, DEFAULT_CCR_CONFIG, type MessageContentStore } from '#acp-kernel';
import { createBudget } from './budget.ts';
import { createNudge } from './inject.ts';
import { fingerprint } from './markers.ts';
import { createMarks } from './marks.ts';
import { createReceipts } from './receipt.ts';
import { createArchive, type Write } from './restore.ts';
import { createAnalysis } from './status.ts';

export function newSession(contentStore?: MessageContentStore) {
  const receipts = createReceipts();
  return { dormant: [] as ReturnType<typeof createInitialState>['blocks'], reasoningIds: new Set<string>(),
    archive: createArchive(), analysis: createAnalysis(), emitted: new Set<string>(), measuredAt: 0,
    state: createInitialState(), ...(contentStore && { contentStore }),
    budget: createBudget(), mark: createMarks(), receipts, nudge: createNudge(receipts),
    held: false, chain: { depth: 0, prefix: '', tail: '', items: [] as string[] } };
}

export type Session = ReturnType<typeof newSession>;

// billion-context store.ts: savings are cumulative, including refs later pruned by /compact.
export function keepContent(session: Session, store: MessageContentStore) {
  const previous = session.contentStore;
  if (store === previous) return;
  for (const [ref, { kind, tokens, head, chars }] of Object.entries(store.byRef)) {
    if (previous?.byRef[ref]) continue;
    const placeholder = buildStoredPlaceholder({ ref, kind, tokens, head, retrieveToolName: DEFAULT_CCR_CONFIG.toolName });
    session.archive.bytesSaved = (session.archive.bytesSaved ?? 0) + Math.max(0, chars - Buffer.byteLength(placeholder));
  }
  session.contentStore = store;
}

export function snapshot(s: Session) {
  // Dormant pi blocks live outside the kernel view, but on disk they are
  // ordinary inactive blocks. Only folded reasoning needs a type remembered.
  const state = s.dormant.length ? { ...s.state, blocks: [...s.state.blocks, ...s.dormant] } : s.state;
  const reasoningIds = s.reasoningIds.size ? [...new Set(state.blocks.flatMap(b => b.effectiveMessageIds.filter(id => s.reasoningIds.has(id))))] : [];
  return { state, measuredCuts: true, ...(reasoningIds.length && { reasoningIds }), archive: s.archive, emitted: [...s.emitted], measuredAt: s.measuredAt, held: s.held,
    chain: s.chain, budget: s.budget.save(), marks: s.mark.save(), receipts: s.receipts.save(), nudge: s.nudge.save(),
    analysis: s.analysis.save(), ...(s.contentStore && { contentStore: s.contentStore }) };
}

export type Snapshot = ReturnType<typeof snapshot>;

const record = (v: unknown) => v !== null && typeof v === 'object' && !Array.isArray(v);
const strings = (v: unknown) => Array.isArray(v) && v.every(item => typeof item === 'string');

export function hydrate(data: Snapshot) {
  const { state, archive, emitted, measuredAt, held, chain, analysis, budget, marks, receipts, nudge, contentStore } = data;
  if ((data.reasoningIds !== undefined && !strings(data.reasoningIds)) || !Array.isArray(state?.blocks) || state.blocks.some(b => typeof b?.blockId !== 'string' || !strings(b.effectiveMessageIds)) ||
      ![state.messageRefs?.byRaw, state.messageRefs?.byRef, state.tokenSnapshot, state.stats, state.nudge, archive?.blocks].every(record) ||
      (contentStore !== undefined && (contentStore?.version !== 1 || !record(contentStore.byRef) || !record(contentStore.byHash) ||
        Object.values(contentStore.byRef).some(e => typeof e?.rawId !== 'string' || typeof contentStore.byHash[e.hash] !== 'string'))) ||
      !Number.isInteger(archive.restores) || !strings(emitted) || typeof held !== 'boolean' || typeof measuredAt !== 'number' ||
      !strings(chain?.items) || !Number.isInteger(chain.depth) || typeof chain.prefix !== 'string' || typeof chain.tail !== 'string' ||
      !strings(receipts?.keys) || !Number.isInteger(receipts.failures) || !Number.isInteger(nudge?.idle) ||
      ![analysis?.usage, analysis?.folds, analysis?.offers, analysis?.harvest, budget?.ratios, marks?.pinned, marks?.ours].every(Array.isArray)) {
    throw new Error('Invalid session shape');
  }
  // Older saves can hold cuts made on an estimate. Send those results whole again; a measured full context cuts them anew.
  if (!data.measuredCuts) delete state.emergencyTruncateLatch;
  const s = newSession(contentStore);
  s.budget.restore(data.budget);
  s.mark.restore(data.marks);
  s.receipts.restore(data.receipts);
  s.nudge.restore(data.nudge);
  s.analysis.restore(data.analysis);
  return { ...s, reasoningIds: new Set(data.reasoningIds), state, archive, emitted: new Set(emitted.map(fingerprint)), measuredAt, held, chain };
}

export interface Candidate {
  chain: Session['chain'];
  load(): Session | undefined;
}

export interface Store {
  parentId?: string;
  current: Session | undefined;
  parents(): Iterable<Candidate>;
  find(id: string): Session | undefined;
  save(data: Snapshot): void;
  write: Write;
  exportDir: string;
  writeResult(ref: string, text: string): boolean;
  writeImage(ref: string, digest: string, mime: string, bytes: Buffer): string | undefined;
}
