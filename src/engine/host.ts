import {
  activeBlocks, summaryMessageId, highestUsedIndex, createCore, defaultConfig, defaultCountTokens,
  applyRetrieve, DEFAULT_CCR_CONFIG, noteRetrieval, storeCoveredOriginals,
  hideConsumedCompressCalls, parseCompressArgs, type CoreMessage,
} from '#acp-kernel';
import { anthropicToCore, coreToAnthropic, type AnthropicRequestBody, type AnthropicWireMessage, type BiliMessage } from '#acp-kernel/wire';
import { prepareImages, readOriginal } from './images.ts';
import { status } from './status.ts';
import { capture, restore, search, argumentsOf, type Write } from './restore.ts';
import { compacted, fingerprint, lateMarkers, markers, strip } from './markers.ts';
import { defaults } from '../settings.ts';
import { noOp, plainWarnings, receipt, recovery } from './receipt.ts';
import { inject, isOwnTool } from './inject.ts';
import { finish, placeTools } from './marks.ts';
import { adopt, compact, history } from './adoption.ts';
import { keepContent, newSession, snapshot, type Session, type Store } from './session.ts';

export type Body = AnthropicRequestBody;
export type SentParts = WeakMap<object, { block: string; summary: string } | { ref: string }>;
export interface Block { type: string; [key: string]: unknown }
export interface OwnCall { id: string; name: string; json: string }

/** The kernel's converter cannot read a tool result without content, which the API allows. */
function withResultContent(messages: AnthropicWireMessage[]) {
  return messages.map(message => !Array.isArray(message.content) ? message : { ...message, content: message.content.map(block =>
    block.type === 'tool_result' && block.content === undefined ? { ...block, content: '' } : block) });
}

// The wire codec rebuilds known blocks from their standard fields. Keep extensions keyed by
// core id, not output position: folds remove blocks and the codec joins adjacent messages.
const fields = new Map([
  ['text', ['text']], ['tool_use', ['id', 'name', 'input']], ['tool_result', ['tool_use_id', 'content', 'is_error']],
  ['thinking', ['thinking', 'signature']],
]);

function extensions() {
  const extras = new Map<string, { block: object; message: object }>();
  function remember(source: AnthropicWireMessage[], core: CoreMessage[]) {
    let i = 0;
    for (const { role, content, ...message } of source) {
      if (role === 'system') { i++; continue; } // already carried verbatim
      for (const original of typeof content === 'string' ? [{ type: 'text', text: content }] : content) {
        const { id } = core[i++]!;
        const known = fields.get(original.type);
        const block = known ? { ...original } as Record<string, unknown> : {};
        for (const key of ['type', 'cache_control', ...known ?? []]) delete block[key];
        if (Object.keys(block).length || Object.keys(message).length) extras.set(id, { block, message });
      }
    }
  }
  const sentParts: SentParts = new WeakMap();
  function render(messages: BiliMessage[], marks: Map<string, unknown>, { blocks, messageRefs }: Session['state'], store?: Session['contentStore']) {
    if (!extras.size && !blocks.length && !store) return coreToAnthropic(messages, marks);
    const ids = new Map(blocks.map(b => [summaryMessageId(b.blockId), b]));
    const stored = new Map<string, string>();
    const owners = new Map<object, object>();
    const enriched = messages.map(m => {
      const extra = extras.get(m.id);
      const block = ids.get(m.id);
      if (store && m.contentType === 'tool-result' && m.toolCallId && !m.rawAnthropicBlock) {
        const ref = messageRefs.byRaw[m.id];
        if (ref && store.byRef[ref]?.rawId === m.id) stored.set(m.toolCallId, ref);
      }
      if (!extra && !block) return m;
      if (m.rawAnthropicBlock && typeof m.rawAnthropicBlock === 'object') {
        if (extra) owners.set(m.rawAnthropicBlock, extra.message);
        return m;
      }
      const content = coreToAnthropic([m], marks)[0]?.content;
      if (!Array.isArray(content) || !content.length) return m;
      const rawAnthropicBlock = { ...extra?.block, ...content[0] };
      if (extra) owners.set(rawAnthropicBlock, extra.message);
      if (block) sentParts.set(rawAnthropicBlock, { block: block.blockId, summary: block.summary });
      return { ...m, contentType: 'text' as const, rawAnthropicBlock };
    });
    const result = coreToAnthropic(enriched, marks);
    for (const message of result) {
      if (!Array.isArray(message.content)) continue;
      for (const block of message.content) {
        const ref = block.type === 'tool_result' && stored.get(block.tool_use_id);
        if (ref) sentParts.set(block, { ref });
        const owner = owners.get(block);
        if (owner) Object.defineProperties(message, Object.getOwnPropertyDescriptors(owner));
      }
    }
    return result;
  }
  return { remember, render, sentParts };
}

// billion-context reasoning-drop.ts: plan against the original call/result pairs, before folding removes them.
function reasoningToDrop(msgs: ReturnType<typeof anthropicToCore>['msgs']) {
  const drop = new Set<string>();
  if (msgs.some(m => m.thinkingSignature || (m.rawAnthropicBlock as Block | undefined)?.type === 'redacted_thinking')) return drop;
  const results = new Map<string, number>();
  for (const [i, m] of msgs.entries()) {
    if (m.contentType === 'tool-result' && m.toolCallId && !results.has(m.toolCallId)) results.set(m.toolCallId, i);
  }
  for (const [i, m] of msgs.entries()) {
    if (m.contentType !== 'tool-call' || (m.toolName !== 'compress' && m.toolName !== 'mcp__bili__compress')) continue;
    const result = results.get(m.toolCallId ?? '');
    if (result === undefined || result <= i || result === msgs.length - 1) continue;
    let end = i;
    while (msgs[end - 1]?.role === 'assistant' && msgs[end - 1]?.contentType === 'text') end--;
    let start = end;
    while (msgs[start - 1]?.contentType === 'reasoning') start--;
    const run = msgs.slice(start, end);
    if (run.reduce((sum, part) => sum + (part.text?.length ?? 0), 0) > 2048) {
      for (const part of run) drop.add(part.id);
    }
  }
  return drop;
}

type Outcome = { call: OwnCall; ok: boolean; text: string; image?: { type: 'image'; source: unknown } };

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

  /** One harness request: its first upstream body, then one more for each round of our own tool calls. */
  function begin(key: string, original: Body, store?: Store, lane?: 'side_reply' | 'compaction',
    project?: Awaited<ReturnType<typeof prepareImages>>, settings = defaults) {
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
    const affinity = store && (!saved || !lane) ? history(original.messages) : undefined;
    const match = store && !saved ? affinity?.match(store.parents()) : undefined;
    const seen = new Set<string>(), failures = new Set<string>();
    const emitted = saved?.emitted ?? match?.parent.emitted ?? new Set<string>();
    const inbound = { ...original, messages: withResultContent(strip(original.messages, emitted)) };
    const { msgs, cacheControls } = anthropicToCore(inbound);
    const previous = saved ?? (match ? adopt(msgs, match.parent, match.weak) : newSession());
    const current = compact(previous, msgs, lane === undefined);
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
    const wire = extensions();
    wire.remember(inbound.messages, msgs);
    const drop = reasoningToDrop(msgs);
    const { budget, nudge, receipts } = current;
    let records: CoreMessage[] = [];
    let nextRecord = 0;
    const injections = new Map<string, CoreMessage>();
    const content = () => largeResults ? current.contentStore : undefined;

    function fold(first: boolean) {
      const count = first ? budget.count(inbound, msgs) : { tokenCount: budget.baseline() };
      const turn = core.processTurn({
        messages: msgs, state: current.state, config, renderTags: 'text-only',
        ...count, contentStore: content(),
      });
      if (largeResults && !stale()) keepContent(current, turn.contentStore);
      current.state = turn.state;
      return { ...turn, messages: turn.messages.filter(m => !drop.has(m.id)), tokenCount: count.tokenCount };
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
    const common = inject(original, largeResults, images);
    const marks = current.mark(original, turn.messages, cacheControls, common.system);
    const added = new Set<unknown>();
    for (const [id, mark] of marks.cacheControls) if (!cacheControls.has(id)) added.add(mark);
    const render = (view: BiliMessage[]) => wire.render(placeTools(project ? project(view, current.state.messageRefs.byRaw) : view), marks.cacheControls, current.state, content());
    const messages = render(turn.messages);
    const outbound = nudge.append(messages, turn, config, current.held, images);
    const body = finish({ ...common, system: marks.system, messages: outbound }, original.messages, added);
    let send = budget.sent(body);
    const member = budget.member([...new Set(msgs.flatMap(m => m.toolCallId ? [m.toolCallId] : []))]);
    const sampleId = current.analysis.observe(turn, outbound !== messages);
    save();

    // billion-context store.ts executeRetrieve: delivery is the tool result itself, never a system message.
    function retrieve(args: Record<string, unknown>) {
      const { archive } = current;
      const ref = typeof args.ref === 'string' ? args.ref.trim() : '';
      const late = stale();
      if (!late) archive.retrieveCalls = (archive.retrieveCalls ?? 0) + 1;
      if (!ref) return { ok: false, text: '[acp_retrieve FAILED: ref (an mNNNNN id) is required]' };
      const result = applyRetrieve({ ref, store: current.contentStore!, exportDir: store?.exportDir });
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
        core, config, state: current.state, view, msgs, billed: budget.status(), body, images, analysis: current.analysis,
        measuredAt: current.measuredAt || undefined, ...current.archive, contentStore: content(), ...receipts.breaker(),
      });
      if (call.name === 'search_context') {
        const id = typeof args.conversation_id === 'string' ? args.conversation_id.trim() : '';
        const target = !id || id === key || id.toLowerCase() === 'current' ? current : store ? store.find(id) : sessions.get(id);
        return target ? search(target.archive, target.state, args, target === current ? '' : id)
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
      const hint = (retry = false) => recovery(core, config, visible, msgs, current.state, budget.status(), retry, content());
      if (!ranges.length) return { ok: false, text: receipts.parse(parsed.diagnostics, hint) };
      const reversed: string[] = [];
      for (const r of ranges) {
        if (/^m\d+$/i.test(r.startRef) && /^m\d+$/i.test(r.endRef) && Number(r.startRef.slice(1)) > Number(r.endRef.slice(1))) {
          reversed.push(`${r.startRef}→${r.endRef}`);
          [r.startRef, r.endRef] = [r.endRef, r.startRef];
        }
      }
      const before = current.state;
      const applied = core.applyCompression({ ranges, messages: msgs, state: before, config });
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
        if (status >= 400 && status < 500 && outbound !== messages) {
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
        // Only a signed attempt rules out unsigned thinking on the next round (billion-context loop/core.ts).
        const signed = blocks.some(b => b.type === 'thinking' && b.signature);
        const content = signed ? blocks.filter(b => b.type !== 'thinking' || b.signature) : blocks;
        const prose = content.filter(b => b.type !== 'tool_use' && (b.type !== 'text' || b.text !== ''));
        // Even failures need a user-role tool result: an assistant receipt is a rejected prefill.
        const source: AnthropicWireMessage[] = [];
        if (prose.length) source.push({ role: 'assistant', content: prose } as AnthropicWireMessage);
        for (const { call, text, image } of results) {
          const tool = content.find(b => b.type === 'tool_use' && b.id === call.id);
          if (!tool) throw new Error(`Missing tool call ${call.id}`);
          source.push({ role: 'assistant', content: [tool] } as AnthropicWireMessage,
            { role: 'user', content: [{ type: 'tool_result', tool_use_id: call.id, content: text }, ...(image ? [image] : [])] });
        }
        const round = anthropicToCore({ messages: source }).msgs.map(message => ({ ...message, id: `mc_loop_${nextRecord++}` }));
        wire.remember(source, round);
        // Range restores follow all call/receipt pairs and never take a message ref.
        records.push(...round, ...injections.values());
        injections.clear();
        if (!results.some(failed)) records = hideConsumedCompressCalls(current.state, records).messages;
        // loop/core.ts checks the receipt's first line only. refreshFolded commits
        // the entire kernel state (including stamps), but never appends a nudge.
        if (results.some(r => r.call.name === 'compress' && !failed(r))) {
          view = fold(false).messages;
          budget.materialized();
          save();
        }
        const rebuilt = render([...view, ...records]);
        const next = finish({ ...body, messages: rebuilt }, original.messages, added);
        send = budget.sent(next, true);
        return next;
      },
      usage(tokens: number, usage: Record<string, unknown> = {}) {
        current.held = false; // A successful reply need not report usage.
        // A side reply or a foreign history would look like a fold or an expired cache.
        if (member && !lane) current.analysis.reply(usage, sampleId);
        if (member && budget.usage(tokens, send)) current.measuredAt = Date.now();
      },
      blocks: () => activeBlocks(current.state).length,
    };
  }
  return { begin, prepareImages };
}

export type Engine = ReturnType<typeof createEngine>;
export type Turn = ReturnType<Engine['begin']>;
