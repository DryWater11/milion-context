// Receipts and selection rules from billion-context 0.1.219, decompress-shared.ts and stream.ts.
import {
  blockById, blockDocs, collectBlockContent, indexToRef, markBlockRestoredInline, parseBoundary, searchBlocks,
  buildStoredPlaceholder, RETRIEVE_TOOL_NAME, retrieveByRef, retrievedMessageId,
  type CompressionBlock, type CompressionState, type CoreMessage, type MessageContentStore, type SearchDoc,
} from '#acp-kernel';
import { parseDataUrl, type BiliMessage } from '#acp-kernel/wire';
import { dimensions } from './budget.ts';

type View = { text: string; count: number };
type Image = { ref: string; mediaType: string; base64: string };
export type RestoreStats = {
  restores: number;
  preciseRestores?: number;
  rangeRestores?: number;
  bytesSaved?: number;
  retrieveCalls?: number;
  retrieveHits?: number;
  retrieveDelivered?: number;
};
type Archive = RestoreStats & { blocks: Record<string, { one: View | null; full: View }> };
type Result = { ok: boolean; text: string; injection?: CoreMessage };
export type Write = (id: string, body: string, target?: string, mediaType?: string) => { path: string } | { error: string };

export function createArchive(): Archive {
  return { blocks: {}, restores: 0 };
}

/** Pass the tagged pre-fold view, not the re-folded messages. Rewrites retain the first snapshot. */
export function capture(archive: Archive, before: CompressionState, after: CompressionState, msgs: CoreMessage[]) {
  const prior = new Set(before.blocks.map(b => b.blockId));
  for (const block of after.blocks) {
    if (prior.has(block.blockId)) continue;
    const full = collectBlockContent(after, block, msgs, { full: true });
    const one = collectBlockContent(after, block, msgs);
    if (full.count || one.count) {
      archive.blocks[block.blockId] = { full, one: one.count === full.count && one.text === full.text ? null : one };
    }
  }
}

function ok(text: string): Result { return { ok: true, text }; }
function fail(text: string): Result { return { ok: false, text }; }
function trim(value: unknown) { return typeof value === 'string' ? value.trim() : ''; }

export function argumentsOf(json: string): Record<string, unknown> {
  try { return (JSON.parse(json) as Record<string, unknown> | null) ?? {}; }
  catch (error) {
    if (error instanceof SyntaxError) return {};
    throw error;
  }
}

const unavailable = '[decompress FAILED: cannot export files because history was compacted meanwhile.]';

function exportBody(id: string, header: string, body: string, target: string, write: Write | undefined) {
  if (!target && body.length <= 10000) return null;
  if (!write) return fail(unavailable);
  const out = write(id, body, target || undefined);
  if ('error' in out) return fail(out.error);
  return ok(`${header}\nContent (${body.length} chars) written to: ${out.path}\nUse the read tool to access it.`);
}

// Locate unique whole records in the untouched archive, then splice from right to left.
export function expandStored(view: View, block: CompressionBlock, msgs: CoreMessage[], store: MessageContentStore) {
  if (!view.text.includes('[acp-stored #')) return view.text;
  const padded = `\n\n${view.text}\n\n`;
  const edits: { at: number; length: number; original: string }[] = [];
  const covered = new Set(block.effectiveMessageIds);
  const history = new Map(msgs.map(m => [m.id, m]));
  for (const [ref, entry] of Object.entries(store.byRef)) {
    if (!covered.has(entry.rawId)) continue;
    const label = entry.toolName ? `[tool • ${entry.toolName}]\n` : '[tool]\n';
    const placeholder = buildStoredPlaceholder({ ...entry, ref, retrieveToolName: RETRIEVE_TOOL_NAME });
    const record = `\n\n${label}${placeholder}\n\n`;
    const at = padded.indexOf(record);
    if (at < 0 || at !== padded.lastIndexOf(record)) continue;
    const original = history.get(entry.rawId)?.text ?? store.byHash[entry.hash];
    if (original !== undefined) edits.push({ at: at + label.length, length: placeholder.length, original });
  }
  return edits.sort((a, b) => b.at - a.at).reduce((text, { at, length, original }) =>
    text.slice(0, at) + original + text.slice(at + length), view.text);
}

/** Raw history supplies this request's image index and the cache-miss fallback. */
export function restore(archive: Archive, state: CompressionState, args: Record<string, unknown>, write: Write | undefined,
  msgs: CoreMessage[], contentStore?: MessageContentStore, largeResults = false): Result {
  if (args.imageRef != null && typeof args.imageRef !== 'string') {
    return fail('[decompress FAILED: imageRef must be a string (an mNNNNN ref or "list") — omit it to restore a text block]');
  }
  const ref = trim(args.imageRef);
  // Detached histories may still be read inline, never exported into the new generation.
  if (ref) {
    const result = restoreImage(ref, images(state, msgs), write ?? (() => ({ error: unavailable })));
    return !write && result.text.length > 10000 ? fail(unavailable) : result;
  }
  if (typeof args.blockId !== 'string' || !args.blockId) return fail('[decompress FAILED: blockId is required]');
  const id = args.blockId.trim();
  const block = blockById(state, id);
  if (!block) return fail(!write && id.length > 10000 ? unavailable : `[Block ${id} not found]`);
  const start = trim(args.startId), end = trim(args.endId);
  const target = trim(args.toFile);
  if (start || end) {
    if (!start || !end) return fail('[decompress FAILED: startId and endId must be given together — pass both mNNNNN refs, or omit both to restore the whole block]');
    if (!largeResults || !contentStore) return fail('[decompress FAILED: range restore (startId/endId) requires CCR — enable compress.ccr.enabled]');
    const result = restoreRange(state, block, start, end, target, write, msgs, contentStore);
    return !write && (result.text.length > 10000 || (result.injection?.text?.length ?? 0) > 10000) ? fail(unavailable) : result;
  }

  const full = args.full === true || args.full === 'true';
  archive.restores++;
  if (largeResults && coverage(state, block).text) archive.preciseRestores = (archive.preciseRestores ?? 0) + 1;
  const cached = archive.blocks[id];
  const view = cached ? (full ? cached.full : cached.one ?? cached.full) : collectBlockContent(state, block, msgs, { full });
  let body = cached ? view.text : view.text || block.summary;
  if (cached && !largeResults && contentStore) body = expandStored(view, block, msgs, contentStore);
  const header = `[Block ${id} content — ${view.count} item(s)${full ? ', full' : ''}]`;
  const exported = exportBody(id, header, body, target, write);
  if (exported) return exported;
  if (!block.active) return ok(`${header}\n${body}`);
  const marked = markBlockRestoredInline(state, id);
  if (!block.restoredInline) state.blocks = marked.state.blocks;
  const span = marked.result;
  const how = span?.restoredStartRef && span.restoredEndRef
    ? `compress("${span.restoredStartRef}–${span.restoredEndRef}", <fresh summary>)`
    : 'compress over the restored messages with a fresh summary';
  return ok(`${header}\n${body}\n\nRe-fold: call ${how} → updates block ${id} in place (same id, new summary).`);
}

function restoreRange(state: CompressionState, block: CompressionBlock, start: string, end: string, target: string,
  write: Write | undefined, msgs: CoreMessage[], store: MessageContentStore): Result {
  const a = parseBoundary(start), b = parseBoundary(end);
  if (a?.kind !== 'message' || b?.kind !== 'message') {
    return fail(`[decompress FAILED: startId/endId must be mNNNNN message refs (got "${start}", "${end}") — block ids (bN) are not valid here]`);
  }
  if (a.numericId > b.numericId) return fail(`[decompress FAILED: startId ${start} is after endId ${end} — swap them]`);
  const { blockId: id } = block;
  const { ids, text } = coverage(state, block);
  if (!ids.length) return fail(`[decompress FAILED: ${id} has no per-message coverage recorded (older block) — use plain decompress {blockId} for the whole block]`);
  const picked = ids.filter(({ num }) => num >= a.numericId && num <= b.numericId);
  if (!picked.length) return fail(`[decompress FAILED: ${id} covers no messages in ${start}–${end} (its coverage is ${text})]`);
  const history = new Map(msgs.map(m => [m.id, m]));
  const parts: string[] = [];
  for (const { raw, num } of picked) {
    const r = retrieveByRef(store, indexToRef(num));
    // A frozen store ref can name a different message after renumbering.
    if (r.ok && r.entry.rawId === raw) {
      parts.push(`[${r.entry.toolName || r.entry.kind} • stored]\n${r.text}`);
    } else {
      const m = history.get(raw);
      if (m) parts.push(`[${m.role}${m.toolName && m.contentType !== 'text' ? ` • ${m.toolName}` : ''}]\n${m.text ?? ''}`);
    }
  }
  if (!parts.length) return fail(`[decompress FAILED: originals for ${start}–${end} are neither in this request's view nor in the content store (pre-CCR fold) — whole-block decompress may still work from cache]`);
  const header = `[Block ${id} content — ${start}–${end} — ${parts.length} item(s)]`;
  const body = parts.join('\n\n');
  const exported = exportBody(`${id}-${start}-${end}`, header, body, target, write);
  if (exported && !exported.ok) return exported;
  return {
    ok: true, text: `[decompress ${id} ${start}–${end}: restored ${parts.length} item(s) — full content follows]`,
    injection: { id: retrievedMessageId(`range_${id}_${start}-${end}`), role: 'user', contentType: 'text', text: exported?.text ?? `${header}\n${body}` },
  };
}

// image-restore.ts: Anthropic carries image blocks both directly and inside tool results.
export function images(state: CompressionState, msgs: BiliMessage[]) {
  const result: Image[] = [];
  for (const m of msgs) {
    const ref = state.messageRefs.byRaw[m.id];
    const raw = m.rawAnthropicBlock as { type: string; content?: unknown } | undefined;
    if (!ref) continue;
    const item = m.rawResponsesItem as { output?: unknown; content?: unknown } | undefined;
    const inputs = m.rawResponseImagePart ? [m.rawResponseImagePart] : item?.output ?? item?.content;
    if (Array.isArray(inputs)) for (const part of inputs as { type: string; image_url?: string }[]) {
      if (part.type !== 'input_image' || !part.image_url) continue;
      const data = parseDataUrl(part.image_url);
      if (data) result.push({ ref, ...data });
    }
    if (!raw) continue;
    const parts: unknown[] = raw.type === 'tool_result' && Array.isArray(raw.content) ? raw.content : [raw];
    for (const part of parts) {
      const b = part as { type: string; source?: { type: string; data?: unknown; media_type?: unknown; url?: unknown } };
      if (b?.type !== 'image') continue;
      const s = b.source;
      if (s?.type === 'base64' && typeof s.data === 'string') {
        result.push({ ref, mediaType: typeof s.media_type === 'string' ? s.media_type : 'image/png', base64: s.data });
      } else if (s?.type === 'url' && typeof s.url === 'string') {
        const data = parseDataUrl(s.url);
        if (data) result.push({ ref, ...data });
      }
    }
  }
  return result;
}

function restoreImage(ref: string, all: Image[], write: Write) {
  if (ref.toLowerCase() === 'list') {
    if (!all.length) return ok('[No restorable images right now — this request carries no indexed historical images (the client must resend history bytes for them to be indexed).]');
    const sorted = all.toSorted((a, b) => Number(a.ref.slice(1)) - Number(b.ref.slice(1)));
    let index = 0;
    const lines = sorted.slice(0, 50).map(({ ref, mediaType, base64 }, i) => {
      index = sorted[i - 1]?.ref === ref ? index + 1 : 0;
      const size = Math.max(1, Math.round(Buffer.byteLength(base64, 'base64') / 1024));
      const [w, h] = dimensions(base64) ?? [0, 0];
      return `${ref}${index ? `[-${index}]` : ''} [${mediaType.split('/').at(-1)}${w > 0 && h > 0 ? ` ${w}x${h}` : ''} · ${size}KB]`;
    });
    return ok(`[Restorable images (${lines.length}):]\n${lines.join('\n')}\nRestore one with decompress({ imageRef: "<ref>" }); it is written to a file you open with the read tool.`);
  }
  const paths: string[] = [];
  for (const image of all) {
    if (image.ref !== ref) continue;
    const out = write(ref, image.base64, undefined, image.mediaType);
    if ('error' in out) return fail(out.error);
    paths.push(out.path);
  }
  if (!paths.length) return fail(`[decompress FAILED: no restorable image for ref "${ref}" (it carries no image, is URL-sourced with no stored bytes, or is not in this request's history). Call decompress({ imageRef: "list" }) to see what is available.]`);
  return ok(`[Restored ${paths.length} image(s) for ${ref}:\n${paths.map(p => `  ${p}`).join('\n')}\nOpen them with the read tool to view the pixels.]`);
}

export function coverage(state: CompressionState, block: CompressionBlock) {
  const ids: { raw: string; num: number }[] = [];
  for (const raw of block.effectiveMessageIds) {
    const ref = parseBoundary(state.messageRefs.byRaw[raw] ?? '');
    if (ref?.kind === 'message') ids.push({ raw, num: ref.numericId });
  }
  ids.sort((a, b) => a.num - b.num);
  const runs: string[] = [];
  let i = 0;
  while (i < ids.length && runs.length < 5) {
    const first = ids[i++]!.num;
    let last = first;
    while (ids[i]?.num === last + 1) { last++; i++; }
    runs.push(first === last ? indexToRef(first) : `${indexToRef(first)}–${indexToRef(last)}`);
  }
  const rest = i < ids.length ? ` …+${ids.length - i} more` : '';
  return { ids, text: runs.join(', ') + rest };
}

function span(state: CompressionState, block: CompressionBlock) {
  const { ids, text } = coverage(state, block);
  return text ? ` [${text} · ${ids.length} msgs]` : '';
}

// Lowercasing can expand a character (İ); translate match offsets back to the original.
function offsets(text: string, index: number, term: string) {
  let start = 0, end = 0, lower = 0;
  for (const char of text) {
    lower += char.toLowerCase().length;
    end += char.length;
    if (lower <= index) start = end;
    if (lower >= index + term.length) break;
  }
  return { start, end };
}

function snippet(text: string, frequency: Map<string, number>) {
  const lower = text.toLowerCase();
  let term = '', best = Infinity, index = Infinity;
  for (const [word, count] of frequency) {
    const i = lower.indexOf(word);
    if (i >= 0 && (count < best || (count === best && i < index))) {
      term = word; best = count; index = i;
    }
  }
  const left = term ? Math.max(0, offsets(text, index, term).start - 80) : 0;
  const right = Math.min(left + 200, text.length);
  const start = left && /[\uDC00-\uDFFF]/.test(text[left]!) ? left + 1 : left;
  const end = right < text.length && /[\uD800-\uDBFF]/.test(text[right - 1]!) ? right - 1 : right;
  let part = text.slice(start, end);
  if (!term) return part + (right < text.length ? '...' : '');
  const match = part.toLowerCase().indexOf(term);
  if (match >= 0) {
    const range = offsets(part, match, term);
    part = `${part.slice(0, range.start)}【${part.slice(range.start, range.end)}】${part.slice(range.end)}`;
  }
  return (left ? '... ' : '') + part + (right < text.length ? ' ...' : '');
}

// Lexical search shows coverage even with storage off; repeat hints require plan-aware ranking.
export function search(archive: Archive, state: CompressionState, args: Record<string, unknown>, session: string, activeTree = false) {
  // A different pi session was loaded from disk, where dormant branches and
  // consumed children are both inactive. Only the latter have a live root.
  if (activeTree) {
    const all = new Map(state.blocks.map(b => [b.blockId, b]));
    const visible = new Set(state.blocks.filter(b => b.active).map(b => b.blockId));
    for (const id of visible) for (const child of all.get(id)?.directBlockIds ?? []) visible.add(child);
    state = { ...state, blocks: state.blocks.filter(b => visible.has(b.blockId)) };
  }
  const scope = session ? ` in session ${session}` : '';
  const query = args.query;
  if (typeof query !== 'string' || !query) return fail('[search_context FAILED: query is required]');
  if (!state.blocks.length) return ok(`[No compressed blocks exist yet${scope} — nothing to search.]`);
  const raw = typeof args.limit === 'number' ? args.limit : /^\d+$/.test(trim(args.limit)) ? Number(args.limit) : NaN;
  const limit = Number.isFinite(raw) && raw > 0 ? Math.floor(raw) : 5;
  const terms = query.toLowerCase().split(/\s+/).filter(Boolean);
  const byId = new Map(state.blocks.map(b => [b.blockId, b]));
  const rank = (docs: SearchDoc[]) => searchBlocks(docs, query, { limit: docs.length, algorithm: 'substring', minScore: 1e-9 });
  const pool = rank(blockDocs(state)).map(r => byId.get(r.ref)!);
  const blocks = pool.slice(0, limit);
  const frequency = new Map<string, number>();
  let tip = '', rare = Infinity;
  for (const term of terms) {
    const contains = (b: CompressionBlock) => (b.topic ?? '').toLowerCase().includes(term) || b.summary.toLowerCase().includes(term);
    const count = pool.filter(contains).length;
    frequency.set(term, (frequency.get(term) ?? 0) + count);
    if (terms.length >= 3 && count && !blocks.some(contains) && (count < rare || (count === rare && term.length > tip.length))) {
      tip = term; rare = count;
    }
  }
  const lines = blocks.map(b => {
    const inactive = b.active ? '' : ` [inactive — folded away; decompress ${b.blockId} restores it]`;
    return `${b.blockId} (T${b.tier}) "${b.topic ?? '(no topic)'}"${span(state, b)}${inactive}\n  ${snippet(b.summary, frequency)}`;
  });

  // Search a second corpus without protocol chrome, but keep the message refs.
  const docs: SearchDoc[] = [];
  for (const [blockId, { full }] of Object.entries(archive.blocks)) {
    const block = byId.get(blockId);
    if (!block || !full.text) continue;
    const text = full.text.replace(/<acp\s[^>]*>([^<]*)<\/acp>/g, '$1');
    if (text) docs.push({ kind: 'block', ref: `${blockId}!orig`, text, title: `original content of ${blockId}`, blockId, tier: block.tier });
  }
  const originals: string[] = [];
  for (const hit of rank(docs)) {
    const block = byId.get(hit.blockId!)!;
    if (blocks.includes(block)) continue;
    originals.push(`${block.blockId} (original text, not in any summary)${span(state, block)}\n  ${hit.preview}`);
    if (originals.length >= limit) break;
  }
  if (!blocks.length && !originals.length) {
    return ok(`[No blocks matched "${query}" among ${state.blocks.length} block(s)${scope}. Scope = compressed topics/summaries (active + folded-away) + the folded original text — NOT visible messages or other sessions; absence here ≠ never-discussed.]`);
  }
  const header = blocks.length ? `Found ${blocks.length} block(s) for "${query}"${scope}:`
    : `Found 0 summary block(s) for "${query}"${scope} — but ${originals.length} folded original(s) match:`;
  let text = `${header}\n\n${lines.join('\n\n')}`;
  if (pool.length > blocks.length) text += `\n\n[truncated: showing ${blocks.length} of ${pool.length} candidates by relevance — pass limit:${pool.length} to see the rest]`;
  if (tip) text += `\n\n[tip: none of the top ${blocks.length} results contain "${tip}" but ${rare} lower-ranked candidate(s) do — try searching "${tip}" alone to surface its block directly]`;
  if (originals.length) text += `\n\nOriginal-text hit(s) — verbatim folded content that no summary mentions; decompress the block for the full record:\n${originals.join('\n')}`;
  if (session) text += `\n\n[Read-only search of historical session ${session}. Block ids are per-session namespaces — decompress acts on the current session only.]`;
  return ok(text);
}
