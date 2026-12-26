import { BLOCKED_REF, createContentStore, highestUsedIndex, indexToRef, type CoreMessage } from '#acp-kernel';
import { canonicalToolArgs, hashId, type AnthropicWireMessage } from '#acp-kernel/wire';
import { hydrate, keepContent, newSession, snapshot, type Candidate, type Session } from './session.ts';

const canonical = (value: unknown) => canonicalToolArgs(typeof value === 'string' ? value : JSON.stringify(value ?? {}));
function textOf(value: unknown) {
  const b = value as { type?: string; text?: string; thinking?: string };
  if (b?.type === 'text' || b?.type === 'input_text' || b?.type === 'output_text') return b.text ?? '';
  if (b?.type === 'thinking' || b?.type === 'redacted_thinking') return b.thinking ?? '';
}

// billion-context 0.1.219 affinity-neutral.ts: merge adjacent assistant messages,
// ignore transport IDs, and count each tool result as a turn, not each text block.
function turns(messages: AnthropicWireMessage[]) {
  const items: string[] = [];
  for (let i = 0; i < messages.length;) {
    const { role } = messages[i]!;
    const texts: string[] = [], calls: string[] = [], results: string[] = [];
    do {
      const { content } = messages[i++]!;
      if (typeof content === 'string') { texts.push(content); continue; }
      let foreign = false;
      for (const b of content) {
        if (b.type === 'tool_use') calls.push(`${b.name}\0${canonical(b.input)}`);
        else if (b.type === 'tool_result') {
          results.push(Array.isArray(b.content) ? b.content.map(p => textOf(p) ?? canonical(p)).join('') : b.content ?? '');
        } else {
          const text = textOf(b);
          if (text === undefined) foreign = true;
          else if (text !== '(image omitted: model does not support images)') texts.push(text);
        }
      }
      if (foreign && role === 'assistant') texts.push(`\0foreign:${canonical(content)}`);
      if (foreign && role === 'user' && !texts.length && !results.length) texts.push(canonical(content));
    } while (role === 'assistant' && messages[i]?.role === role);
    if (!items.length && role === 'system') continue;
    if (role !== 'assistant') for (const result of results) items.push(hashId(`tool:${result}`));
    const text = texts.join('');
    if (role === 'assistant' && calls.length) items.push(hashId(JSON.stringify(calls)));
    else if (role === 'user' && /^\[model changed: [^\]]*\]$/.test(text)) continue;
    else if (texts.length || role === 'assistant') items.push(hashId(`${role}:${text}`));
  }
  return items;
}

// prefix-affinity.ts: whole-chain equality for strong matches. Only a capped
// tail is retained for diagnosing drift. The store orders ties newest first.
export function history(messages: AnthropicWireMessage[]) {
  return affinity(turns(messages), messages.some(m => m.role === 'user'));
}

export function historyResponses(messages: CoreMessage[]) {
  const items = messages.map(m => hashId(JSON.stringify([m.role, m.contentType, m.toolName, m.id])));
  return affinity(items, messages.some(m => m.role === 'user'));
}

function affinity(items: string[], hasUser: boolean) {
  let tail = '';
  const hashes = items.map(item => (tail = hashId(tail + item)));
  const window = items.slice(-128);
  const chain = { depth: items.length, prefix: hashes[items.length - window.length - 1] ?? '', tail, items: window };
  function match(parents: Iterable<Candidate>) {
    if (items.length < 8 || !hasUser) return;
    const matches: { candidate: Candidate; length: number; weak: boolean }[] = [];
    for (const candidate of parents) {
      const { depth, tail, prefix, items: retained } = candidate.chain;
      if (depth < 8 || depth > items.length) continue;
      if (hashes[depth - 1] === tail) {
        if (depth === items.length) return;
        matches.push({ candidate, length: depth, weak: false });
        continue;
      }
      // server/handle.ts #5608, but verify and rank every disk candidate,
      // not just the deepest one. Stable sort preserves newest-first ties.
      const start = depth - retained.length;
      if ((hashes[start - 1] ?? '') !== prefix) continue;
      const mismatch = retained.findIndex((item, i) => item !== items[start + i]);
      if (mismatch >= 0 && start + mismatch >= 0.8 * depth) {
        matches.push({ candidate, length: start + mismatch, weak: true });
      }
    }
    matches.sort((a, b) => b.length - a.length || Number(a.weak) - Number(b.weak));
    for (const { candidate, weak } of matches) {
      const parent = candidate.load();
      if (parent) return { parent, weak };
    }
  }
  return { chain, match };
}

const floor = 'bili:ref-floor';
function reserve(session: Session, highest: number) {
  const refs = session.state.messageRefs;
  if (highest > highestUsedIndex(refs)) refs.byRaw[floor] = indexToRef(highest);
}

// Copy only live aliases and the originals they still reference. Several refs can share one hash.
function inheritContent(session: Session, source: Session) {
  if (!source.contentStore) return;
  const store = createContentStore();
  for (const [ref, entry] of Object.entries(source.contentStore.byRef)) {
    if (session.state.messageRefs.byRaw[entry.rawId] !== ref) continue;
    store.byRef[ref] = { ...entry };
    store.byHash[entry.hash] = source.contentStore.byHash[entry.hash]!;
  }
  keepContent(session, store);
}

// fork-adoption.ts: a rewind can reactivate an absent block, but never an
// expanded or consumed one. Carry tier descendants as inactive records.
export function adopt(msgs: CoreMessage[], parent: Session, weak: boolean) {
  const ids = new Set(msgs.map(m => m.id));
  const child = newSession(), state = child.state, source = parent.state;
  child.emitted = new Set(parent.emitted);
  const blocks = new Map(source.blocks.map(b => [b.blockId, b]));
  const consumed = new Set(source.blocks.flatMap(b => b.directBlockIds));
  const roots = source.blocks.filter(b => !b.expanded && !consumed.has(b.blockId) && b.effectiveMessageIds.length &&
    b.effectiveMessageIds.every(id => ids.has(id)));
  const stack = roots.map(b => b.blockId), seen = new Set<string>();
  while (stack.length) {
    const id = stack.pop()!, block = blocks.get(id);
    if (!block || seen.has(id)) continue;
    seen.add(id);
    state.blocks.push({ ...structuredClone(block), active: !consumed.has(id) });
    stack.push(...block.directBlockIds);
    const content = parent.archive.blocks[id];
    if (content) child.archive.blocks[id] = structuredClone(content);
  }
  for (const id of ids) {
    const ref = source.messageRefs.byRaw[id];
    if (!ref) continue;
    state.messageRefs.byRaw[id] = ref;
    if (ref === BLOCKED_REF) continue;
    state.messageRefs.byRef[ref] = id;
    const tokens = source.tokenSnapshot[ref];
    if (tokens !== undefined) state.tokenSnapshot[ref] = tokens;
  }
  inheritContent(child, parent);
  const seeded = Object.keys(state.messageRefs.byRaw).length;
  if (weak && seeded < msgs.length) state.suppressMintingOnce = true;
  if (!seeded && !roots.length) {
    state.suppressMintingOnce = true;
    return child;
  }
  reserve(child, highestUsedIndex(source.messageRefs));
  for (const key of ['nextBlockId', 'nextRunId', 'hiddenOrphanRefs', 'sweptOrphanCallIds', 'emergencyTruncateLatch',
    'renderDeferredRefs', 'viewLatches', 'viewLatchConfigDigest', 'tsStamps', 'timestampsHighWaterRefSeq'] as const) {
    if (source[key] !== undefined) Object.assign(state, { [key]: structuredClone(source[key]) });
  }
  return child;
}

// session.ts detectUnannouncedHistoryRewrite / pruneRefsToLiveIds. Length
// alone is never a boundary: syncBlocks can revive a fold after a rewind.
export function compact(previous: Session, msgs: CoreMessage[], main: boolean): Session {
  const refs = previous.state.messageRefs.byRaw;
  const known = Object.keys(refs).length - Number(floor in refs);
  const overlap = msgs.filter(m => m.id in refs).length;
  const rewrite = main && known >= 20 && msgs.length >= 10 && overlap > 0 && overlap * 2 < Math.min(known, msgs.length);
  // Claude Code can also replace the entire history with just its summary.
  const first = msgs.find(m => m.role !== 'system');
  const summary = first?.role === 'user' && !(first.id in refs) && first.text?.trimStart().startsWith(
    'This session is being continued from a previous conversation that ran out of context.');
  if (!summary && !rewrite) return previous;
  const live = new Set(msgs.map(m => m.id));
  const blocks = previous.state.blocks;
  if (!summary && blocks.length && blocks.every(b => b.effectiveMessageIds.every(id => live.has(id)))) return previous;
  // Session identity is the live history generation. Leave in-flight turns
  // their old view, including the old archive and closure-backed ledgers.
  const session = hydrate(structuredClone(snapshot(previous)));
  session.budget.resetMembership();
  const { state, archive } = session;
  const { byRaw, byRef } = state.messageRefs;
  state.blocks = state.blocks.filter(b => {
    // Effective coverage includes nested blocks. Check each child separately:
    // a fully retained child can become a root when its parent is dropped.
    // For a heuristic rewrite keep syncBlocks' weaker presence signal.
    const ids = b.effectiveMessageIds;
    if (summary ? ids.length && ids.every(id => live.has(id)) : ids.some(id => live.has(id))) return true;
    delete archive.blocks[b.blockId];
    return false;
  });
  const highest = highestUsedIndex(state.messageRefs);
  const dead = new Set(state.deadRefs);
  for (const [id, ref] of Object.entries(byRaw)) {
    if (live.has(id)) continue;
    delete byRaw[id];
    if (ref === BLOCKED_REF || id === floor) continue;
    delete byRef[ref];
    delete state.tokenSnapshot[ref];
    dead.add(ref);
  }
  if (dead.size) state.deadRefs = [...dead].sort((a, b) => Number(a.slice(1)) - Number(b.slice(1)));
  inheritContent(session, previous);
  reserve(session, highest);
  return session;
}
