import {
  activeBlocks, highestUsedIndex, createContentStore, createCore, defaultConfig, defaultCountTokens,
  applyRetrieve, DEFAULT_CCR_CONFIG, noteRetrieval, storeCoveredOriginals,
  hideConsumedCompressCalls, parseCompressArgs, type CoreMessage,
} from '#acp-kernel';
import type { AnthropicRequestBody, ResponsesRequestBody, BiliMessage } from '#acp-kernel/wire';
import { anthropic } from './anthropic.ts';
import { prepareImages, readOriginal } from './images.ts';
import { status } from './status.ts';
import { capture, restore, search, argumentsOf, type Write } from './restore.ts';
import { compacted, fingerprint, lateMarkers, markers } from './markers.ts';
import { defaults, type Settings } from '../settings.ts';
import { noOp, plainWarnings, receipt, recovery } from './receipt.ts';
import { isOwnTool, type Protocol } from './inject.ts';
import { adopt, branch, compact, type history } from './adoption.ts';
import { keepContent, newSession, snapshot, type Session, type Store } from './session.ts';

export type Body = AnthropicRequestBody;
export type CodexBody = ResponsesRequestBody;
export type SentParts = WeakMap<object, { block: string; summary: string } | { ref: string }> & {
  excluded?: ReadonlySet<number>;
  update?: (indices: ReadonlySet<number>) => void;
};
export interface Block { type: string; [key: string]: unknown }
export interface OwnCall { id: string; name: string; json: string }

type Outcome = { call: OwnCall; ok: boolean; text: string; image?: { type: 'image'; source: unknown } };

type Budget = Session['budget'];
type Project = Awaited<ReturnType<typeof prepareImages>>;

export interface Format<B> {
  branching?: boolean;
  history(body: B): ReturnType<typeof history>;
  sent(budget: Budget, body: B, loop?: boolean): ReturnType<Budget['sent']>;
  decode(body: B, emitted: ReadonlySet<string>): {
    msgs: BiliMessage[];
    drop: ReadonlySet<string>;
    sentParts: SentParts;
    count(budget: Budget): ReturnType<Budget['count']>;
    round(blocks: Block[], results: Outcome[]): CoreMessage[];
    first(session: Session, messages: CoreMessage[], settings: Settings, project: Project, nudge: (protocol: Protocol) => string | undefined): {
      body: B;
      nudged: boolean;
      overhead: () => number;
      next(view: CoreMessage[]): B;
    };
  };
}

// billion-context loop/core.ts: only the first line classifies a mutating failure.
function failed({ call, text }: Outcome) {
  return (call.name === 'compress' || call.name === 'decompress') && text.trimStart().split('\n', 1)[0]!.includes('FAILED');
}

function signature({ call }: Outcome) {
  let json = call.json;
  try {
    const args = JSON.parse(json) as unknown;
    if (args && typeof args === 'object' && !Array.isArray(args)) json = JSON.stringify(Object.fromEntries(Object.entries(args).sort(([a], [b]) => a < b ? -1 : 1)));
  } catch (error) { if (!(error instanceof SyntaxError)) throw error; }
  return `${call.name}:${json}`;
}

export function createEngine(write: Write = () => { throw new Error('No export writer'); }) {
  const core = createCore({ timestamps: true });
  const sessions = new Map<string, ReturnType<typeof newSession>>();
  // The store reopens between requests. Keep only recent wire measurements in
  // memory; a restart or an unfamiliar snapshot falls back to estimates.
  const thinking = new Map<string, { at: number; shares: NonNullable<Budget['thinking']> }>();

  /** One harness request: its first upstream body, then one more for each round of our own tool calls. */
  function beginWith<B>(format: Format<B>, key: string, original: B, store?: Store, lane?: 'side_reply' | 'compaction',
    project?: Project, settings = defaults) {
    const { largeResults, images, modelContextLimit, nudgeGrowthTokens } = settings;
    const config = defaultConfig(modelContextLimit, {
      ccr: { ...DEFAULT_CCR_CONFIG, enabled: largeResults },
      nudge: {
        ...defaultConfig(modelContextLimit).nudge,
        maxContextLimitPct: settings.maxContextPercent / 100,
        emergencyThresholdPct: settings.emergencyPercent / 100,
        growthFloor: nudgeGrowthTokens,
        growthCap: nudgeGrowthTokens,
      },
    });
    const saved = store ? store.current : sessions.get(key);
    const affinity = format.branching || (store && (!saved || !lane)) ? format.history(original) : undefined;
    function inherit() {
      if (!store || saved) return;
      // A named fork can start before the parent's retained affinity window.
      const parent = store.parentId && store.find(store.parentId);
      if (parent) {
        const wire = format.decode(original, parent.emitted);
        if (wire.msgs.some(m => m.id in parent.state.messageRefs.byRaw)) return { parent, weak: false, wire };
      }
      return affinity?.match(store.parents());
    }
    const match = inherit();
    const seen = new Set<string>(), failures = new Set<string>();
    const emitted = saved?.emitted ?? match?.parent.emitted ?? new Set<string>();
    const wire = match && 'wire' in match ? match.wire : format.decode(original, emitted);
    const { msgs, drop } = wire;
    const previous = saved ?? (match ? adopt(msgs, match.parent, match.weak, format.branching) : newSession());
    const current = format.branching ? branch(previous, msgs, affinity!)
      : compact(previous, msgs, lane === undefined);
    if (current !== previous) {
      for (const [name, line] of lateMarkers) if (isOwnTool(name, largeResults, images)) current.emitted.add(fingerprint(line));
    }
    if (store) store.current = current;
    else sessions.set(key, current);
    if (affinity && !lane) current.chain = affinity.chain;
    const stale = () => current !== (store ? store.current : sessions.get(key));
    const save = () => {
      if (store && !stale()) store.save(snapshot(current));
    };
    const { budget, nudge, receipts } = current;
    const last = thinking.get(key);
    if (store && last?.at === current.measuredAt) budget.thinking = last.shares;
    let records: CoreMessage[] = [];
    const injections = new Map<string, CoreMessage>();
    const content = () => largeResults ? current.contentStore : undefined;

    // Kernel views can be tagged copies. Meter them from this turn's current
    // reasoning projection, keeping the original text for replay and restores.
    const reasoning = new Map(msgs.filter(m => m.rawResponsesItem && m.contentType === 'reasoning').map(m => [m.id, m]));
    const metered = (messages: CoreMessage[]) => budget.forCompression(messages, reasoning);
    function fold(first: boolean) {
      const count: Partial<ReturnType<Budget['count']>> & { tokenCount: number } = first ? wire.count(budget) : { tokenCount: budget.baseline() };
      // The kernel cuts large results near the limit whatever the count is based on, and keeps them cut.
      // An estimate can be several times too high after a lost reply, so keep it just below that threshold.
      const tokenCount = count.tokenCountSource === 'estimate'
        ? Math.min(count.tokenCount, Math.ceil(config.truncate.threshold * modelContextLimit) - 1) : count.tokenCount;
      const turn = core.processTurn({
        messages: metered(msgs), state: current.state, config, renderTags: 'text-only',
        ...count, tokenCount, contentStore: content(),
      });
      if (largeResults && !stale()) keepContent(current, turn.contentStore);
      current.state = turn.state;
      const messages = turn.messages.filter(m => !drop.has(m.id));
      if (reasoning.size) for (const [i, m] of messages.entries()) {
        const original = reasoning.get(m.id);
        if (original && budget.isRemoved(original)) messages[i] = original;
      }
      return { ...turn, messages, tokenCount: count.tokenCount };
    }

    // billion-context session.ts: roll back only the two delivery stamps, not
    // pressure backoff, breaker rescue, or the ignored-nudge streak.
    const { lastNudgeShownTokens, lastShownByTier } = current.state.nudge;
    function restoreStamps() {
      Object.assign(current.state.nudge, { lastNudgeShownTokens, lastShownByTier });
    }
    // The reference's first post-fold ledger alignment freezes the old timestamp seats.
    if (current.state.blocks.length && !current.state.refLedgerAligned) {
      current.state.timestampsHighWaterRefSeq = highestUsedIndex(current.state.messageRefs);
      current.state.refLedgerAligned = true;
    }
    const turn = fold(true);
    if (current.held) restoreStamps();
    let view = turn.messages.length ? turn.messages : msgs;
    const outgoing = wire.first(current, turn.messages, settings, project,
      protocol => nudge.decide(protocol, turn, config, current.held, images));
    const { body, nudged } = outgoing;
    let send = format.sent(budget, body);
    wire.sentParts.excluded = budget.excludedIndices;
    const member = budget.member([...new Set(msgs.flatMap(m => m.toolCallId ? [m.toolCallId] : []))]);
    // After branch navigation there is no matching prior bill. Use the new
    // folded send for the chart, not the last branch or the raw history.
    const tokenCount = format.branching && current !== previous ? budget.status() : turn.tokenCount;
    const sampleId = current.analysis.observe({ ...turn, tokenCount, messages: metered(turn.messages) }, nudged);
    save();

    // billion-context store.ts executeRetrieve: delivery is the tool result itself, never a system message.
    function retrieve(args: Record<string, unknown>) {
      const { archive } = current;
      const ref = typeof args.ref === 'string' ? args.ref.trim() : '';
      const late = stale();
      if (!late) archive.retrieveCalls = (archive.retrieveCalls ?? 0) + 1;
      if (!ref) return { ok: false, text: '[acp_retrieve FAILED: ref (an mNNNNN id) is required]' };
      const stored = current.contentStore!;
      const raw = stored.byRef[ref]?.rawId;
      const hidden = format.branching && raw && !msgs.some(m => m.id === raw) &&
        !activeBlocks(current.state).some(b => b.effectiveMessageIds.includes(raw));
      const result = applyRetrieve({ ref, store: hidden ? createContentStore() : stored, exportDir: store?.exportDir });
      if (late && result.ok && result.export) {
        return { ok: false, text: '[acp_retrieve FAILED: result too large and history was compacted meanwhile.]' };
      }
      if (result.ok && !late) {
        archive.retrieveHits = (archive.retrieveHits ?? 0) + 1;
        current.state = noteRetrieval(current.state);
        if (result.export && !store!.writeResult(ref, result.export.text)) {
          return { ok: false, text: `[acp_retrieve FAILED: could not write ${result.export.path} — head preview follows]\n${result.entry.head}` };
        }
        archive.retrieveDelivered = (archive.retrieveDelivered ?? 0) + 1;
      }
      return { ok: result.ok, text: result.toolResultText };
    }

    function execute(call: OwnCall) {
      if (call.name === 'compress') return compress(call);
      const args = argumentsOf(call.json);
      if (images && call.name === 'acp_read_original_image') {
        if (stale()) return { ok: false, text: '[acp_read_original_image FAILED: history was compacted meanwhile.]' };
        return readOriginal(args, current.state, msgs, store);
      }
      if (largeResults && call.name === 'acp_retrieve') return retrieve(args);
      if (call.name === 'acp_status') return status(args, {
        core, config, state: current.state, view: metered(view), msgs: metered(msgs), billed: budget.status(), overhead: outgoing.overhead, analysis: current.analysis,
        measuredAt: current.measuredAt || undefined, ...current.archive, contentStore: content(), ...receipts.breaker(),
      });
      if (call.name === 'search_context') {
        const id = typeof args.conversation_id === 'string' ? args.conversation_id.trim() : '';
        const target = !id || id === key || id.toLowerCase() === 'current' ? current : store ? store.find(id) : sessions.get(id);
        return target ? search(target.archive, target.state, args, target === current ? '' : id, format.branching && target !== current)
          : { ok: false, text: `[search_context FAILED: unknown session "${id}"]` };
      }
      const result = restore(current.archive, current.state, args, stale() ? undefined : store?.write ?? write, msgs, current.contentStore, largeResults);
      const { injection } = result;
      if (injection && !injections.has(injection.id)) {
        injections.set(injection.id, injection);
        current.archive.rangeRestores = (current.archive.rangeRestores ?? 0) + 1;
      }
      return result;
    }

    function compress(call: OwnCall) {
      if (stale()) return { ok: false, text: compacted };
      const parsed = parseCompressArgs(call.json, { callId: call.id });
      const { ranges } = parsed;
      const visible = view;
      const hint = (retry = false) => recovery(core, config, metered(visible), metered(msgs), current.state, budget.status(), retry, content());
      if (!ranges.length) return { ok: false, text: receipts.parse(parsed.diagnostics, hint) };
      const reversed: string[] = [];
      for (const r of ranges) {
        if (/^m\d+$/i.test(r.startRef) && /^m\d+$/i.test(r.endRef) && Number(r.startRef.slice(1)) > Number(r.endRef.slice(1))) {
          reversed.push(`${r.startRef}→${r.endRef}`);
          [r.startRef, r.endRef] = [r.endRef, r.startRef];
        }
      }
      const before = current.state;
      const applied = core.applyCompression({ ranges, messages: metered(msgs), state: before, config });
      const { state, result } = applied;
      result.warnings = plainWarnings(result.warnings);
      if (!result.blocksCreated) {
        current.state = state; // Even a rejected range can tombstone a dead ref.
        if (!result.errors.length) return { ok: true, text: noOp(result.warnings, hint()) };
        return { ok: false, text: receipts.gate(parsed, applied, visible, config.compress.minCompressRange, reversed.join(', '), hint) };
      }

      // billion-context stream.ts: a rewrite replaces the previous summary, not the original history.
      const prior = new Map(before.blocks.map(b => [b.blockId, b.summary]));
      const touched: string[] = [];
      let replaced = 0, cost = 0;
      for (const block of state.blocks) {
        const old = prior.get(block.blockId);
        if (old === block.summary) continue;
        touched.push(block.blockId);
        cost += defaultCountTokens(block.summary);
        replaced += old === undefined ? block.compressedTokens : defaultCountTokens(old);
      }
      if (touched.length && replaced <= cost) return { ok: false, text: receipts.noShrink(ranges, replaced - cost, reversed.join(', ')) };
      capture(current.archive, before, state, visible);
      if (largeResults) {
        const created = state.blocks.filter(b => !prior.has(b.blockId)).map(b => b.blockId);
        keepContent(current, storeCoveredOriginals(current.contentStore!, msgs, state, created, defaultCountTokens));
      }
      current.analysis.commit(result.tokensCompressed, touched, sampleId, replaced * budget.factor(), cost * budget.factor());
      current.state = state;
      receipts.success(result.tokensCompressed - cost);
      budget.credit(result.tokensCompressed);
      return { ok: true, text: receipt(core, config, turn, before, applied, parsed, budget.baseline()) };
    }

    return {
      body, sentParts: wire.sentParts,
      isOwnTool: (name: unknown) => isOwnTool(name, largeResults, images),
      /** Only the initial request can carry the nudge, never a loop retry. */
      response(status: number) {
        if (status >= 400 && status < 500 && nudged) {
          restoreStamps();
          current.held = true;
          save();
        }
      },
      /** Runs our calls from one reply. */
      run: (calls: OwnCall[]) => calls.map(call => {
        const result = execute(call);
        if ((largeResults || call.name === 'search_context') && stale() && result.text.length > 10000) {
          return { call, ok: false, text: `[${call.name} FAILED: result too large and history was compacted meanwhile.]` };
        }
        return { call, ...result };
      }),
      feedback(results: Outcome[]) {
        const lines = stale() ? [...new Set(results.map(r => lateMarkers.get(r.call.name)!))] : markers(results, seen);
        for (const line of lines) current.emitted.add(fingerprint(line));
        const sigs = results.every(failed) ? results.map(signature) : [];
        const stuck = sigs.length > 0 && sigs.every(sig => failures.has(sig));
        for (const sig of sigs) failures.add(sig);
        save(); // The loop may publish a successful fold as soon as feedback returns.
        return { lines, stuck };
      },
      /** The next body: the re-folded history, then every round so far with its results. */
      next(blocks: Block[], results: Outcome[]) {
        // Range restores follow all call/receipt pairs and never take a message ref.
        records.push(...wire.round(blocks, results), ...injections.values());
        injections.clear();
        if (!results.some(failed)) records = hideConsumedCompressCalls(current.state, records).messages;
        // loop/core.ts checks the receipt's first line only. refreshFolded commits
        // the entire kernel state (including stamps), but never appends a nudge.
        if (results.some(r => r.call.name === 'compress' && !failed(r))) {
          view = fold(false).messages;
          budget.materialized();
          save();
        }
        const next = outgoing.next([...view, ...records]);
        send = format.sent(budget, next, true);
        wire.sentParts.excluded = budget.excludedIndices;
        return next;
      },
      usage(tokens: number, usage: Record<string, unknown> = {}, transformations?: unknown) {
        current.held = false; // A successful reply need not report usage.
        // A side reply or a foreign history would look like a fold or an expired cache.
        if (member && !lane) current.analysis.reply(usage, sampleId);
        if (member && budget.usage(tokens, send, transformations)) {
          if (reasoning.size) budget.refreshThinking(msgs);
          const excluded = budget.excludedIndices;
          if (excluded) wire.sentParts.update?.(excluded);
          if (tokens > 0) current.measuredAt = Date.now();
          if (store && !stale()) {
            thinking.delete(key);
            if (budget.thinking) thinking.set(key, { at: current.measuredAt, shares: budget.thinking });
            if (thinking.size > 20) thinking.delete(thinking.keys().next().value!);
          }
        }
      },
      blocks: () => activeBlocks(current.state).length,
    };
  }
  const begin = (beginWith<Body>).bind(null, anthropic);
  return { begin, beginWith, prepareImages };
}

export type Engine = ReturnType<typeof createEngine>;
export type Turn = ReturnType<Engine['begin']>;
