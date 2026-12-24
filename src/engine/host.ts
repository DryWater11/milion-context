import {
  activeBlocks, createCore, createInitialState, defaultConfig, defaultCountTokens,
  hideConsumedCompressCalls, parseCompressArgs, type CoreMessage,
} from '#acp-kernel';
import { anthropicToCore, coreToAnthropic, type AnthropicRequestBody, type AnthropicWireMessage, type BiliMessage } from '#acp-kernel/wire';
import { settings } from '../settings.ts';
import { createReceipts, noOp, receipt, recovery } from './receipt.ts';
import { createBudget } from './budget.ts';
import { inject, createNudge } from './inject.ts';
import { createMarks, finish, dedupeAdjacentOutputConfig } from './marks.ts';
export { isOwnTool } from './inject.ts';

export type Body = AnthropicRequestBody;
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
  function render(messages: BiliMessage[], marks: Map<string, unknown>) {
    if (!extras.size) return coreToAnthropic(messages, marks);
    const owners = new Map<object, object>();
    const enriched = messages.map(m => {
      const extra = extras.get(m.id);
      if (!extra) return m;
      if (m.rawAnthropicBlock && typeof m.rawAnthropicBlock === 'object') {
        owners.set(m.rawAnthropicBlock, extra.message);
        return m;
      }
      const content = coreToAnthropic([m], marks)[0]?.content;
      if (!Array.isArray(content) || !content.length) return m;
      const rawAnthropicBlock = { ...extra.block, ...content[0] };
      owners.set(rawAnthropicBlock, extra.message);
      return { ...m, contentType: 'text' as const, rawAnthropicBlock };
    });
    const result = coreToAnthropic(enriched, marks);
    for (const message of result) {
      if (!Array.isArray(message.content)) continue;
      for (const block of message.content) {
        const owner = owners.get(block);
        if (owner) Object.defineProperties(message, Object.getOwnPropertyDescriptors(owner));
      }
    }
    return result;
  }
  return { remember, render };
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

function newSession() {
  const receipts = createReceipts();
  return { state: createInitialState(), budget: createBudget(), mark: createMarks(), receipts, nudge: createNudge(receipts), held: false };
}

export function createEngine() {
  const core = createCore({ timestamps: true });
  const config = defaultConfig(settings.modelContextLimit, {
    nudge: {
      ...defaultConfig(settings.modelContextLimit).nudge,
      maxContextLimitPct: settings.maxContextPct,
      emergencyThresholdPct: settings.emergencyPct,
      growthFloor: settings.nudgeGrowthTokens,
      growthCap: settings.nudgeGrowthTokens,
    },
  });
  const sessions = new Map<string, ReturnType<typeof newSession>>();

  /** One harness request: its first upstream body, then one more for each round of our own tool calls. */
  function begin(key: string, original: Body) {
    let session = sessions.get(key);
    if (!session) sessions.set(key, session = newSession());
    const current = session;
    const inbound = { ...original, messages: withResultContent(original.messages) };
    const { msgs, cacheControls } = anthropicToCore(inbound);
    const wire = extensions();
    wire.remember(inbound.messages, msgs);
    const drop = reasoningToDrop(msgs);
    const { budget, nudge, receipts } = current;
    let records: CoreMessage[] = [];

    function fold(first: boolean) {
      const count = first ? budget.count(inbound, msgs) : { tokenCount: budget.baseline() };
      const turn = core.processTurn({
        messages: msgs, state: current.state, config, renderTags: 'text-only',
        ...count,
      });
      current.state = turn.state;
      return { ...turn, messages: turn.messages.filter(m => !drop.has(m.id)), tokenCount: count.tokenCount };
    }

    // billion-context session.ts: roll back only the two delivery stamps, not
    // pressure backoff, breaker rescue, or the ignored-nudge streak.
    const { lastNudgeShownTokens, lastShownByTier } = current.state.nudge;
    function restoreStamps() {
      Object.assign(current.state.nudge, { lastNudgeShownTokens, lastShownByTier });
    }
    const turn = fold(true);
    if (current.held) restoreStamps();
    let view = turn.messages.length ? turn.messages : msgs;
    const common = inject(original);
    const marks = current.mark(original, turn.messages, cacheControls, common.system);
    const messages = wire.render(turn.messages, marks.cacheControls);
    const outbound = nudge.append(messages, turn, config, current.held);
    const body = finish({ ...common, system: marks.system, messages: outbound }, original.messages);
    budget.sent(body);

    function compress(call: OwnCall) {
      if (call.name !== 'compress') return { ok: false, text: `${call.name} is not available yet.` };
      const parsed = parseCompressArgs(call.json, { callId: call.id });
      const { ranges } = parsed;
      const visible = view;
      const hint = (retry = false) => recovery(core, config, visible, msgs, current.state, budget.status(), retry);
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
      if (!result.blocksCreated) {
        current.state = state; // Even a rejected range can tombstone a dead ref.
        if (!result.errors.length) return { ok: true, text: noOp(result.warnings, hint()) };
        return { ok: false, text: receipts.gate(parsed, applied, visible, config.compress.minCompressRange, reversed.join(', '), hint) };
      }

      // billion-context stream.ts: a rewrite replaces the previous summary, not the original history.
      const prior = new Map(before.blocks.map(b => [b.blockId, b.summary]));
      let touched = 0, replaced = 0, cost = 0;
      for (const block of state.blocks) {
        const old = prior.get(block.blockId);
        if (old === block.summary) continue;
        touched++;
        cost += defaultCountTokens(block.summary);
        replaced += old === undefined ? block.compressedTokens : defaultCountTokens(old);
      }
      if (touched && replaced <= cost) return { ok: false, text: receipts.noShrink(ranges, replaced - cost, reversed.join(', ')) };
      current.state = state;
      receipts.success(result.tokensCompressed - cost);
      budget.credit(result.tokensCompressed);
      return { ok: true, text: receipt(core, config, turn, before, applied, parsed, budget.baseline()) };
    }

    return {
      body,
      /** Only the initial request can carry the nudge, never a loop retry. */
      response(status: number) {
        if (status >= 400 && status < 500 && outbound !== messages) {
          restoreStamps();
          current.held = true;
        }
      },
      /** Runs our calls from one reply. */
      run: (calls: OwnCall[]) => calls.map(call => ({ call, ...compress(call) })),
      /** The next body: the re-folded history, then every round so far with its results. */
      next(blocks: Block[], results: { call: OwnCall; ok: boolean; text: string }[]) {
        // Only a signed attempt rules out unsigned thinking on the next round (billion-context loop/core.ts).
        const signed = blocks.some(b => b.type === 'thinking' && b.signature);
        const content = signed ? blocks.filter(b => b.type !== 'thinking' || b.signature) : blocks;
        const source = [
          { role: 'assistant', content },
          { role: 'user', content: results.map(({ call, ok, text }) => ({
            type: 'tool_result', tool_use_id: call.id, content: text, ...(ok ? {} : { is_error: true }),
          })) },
        ] as AnthropicWireMessage[];
        const round = anthropicToCore({ messages: source }).msgs.map((message, i) => ({ ...message, id: `mc_loop_${records.length + i}` }));
        wire.remember(source, round);
        records.push(...round);
        records = hideConsumedCompressCalls(current.state, records).messages;
        // loop/core.ts checks the receipt's first line only. refreshFolded commits
        // the entire kernel state (including stamps), but never appends a nudge.
        if (results.some(r => r.call.name === 'compress' && !r.text.trimStart().split('\n', 1)[0]!.includes('FAILED'))) {
          view = fold(false).messages;
          budget.materialized();
        }
        const rebuilt = wire.render([...view, ...records], marks.cacheControls);
        return { ...body, messages: dedupeAdjacentOutputConfig(rebuilt) };
      },
      usage(tokens: number) {
        current.held = false; // A successful reply need not report usage.
        budget.usage(tokens);
      },
      blocks: () => activeBlocks(current.state).length,
    };
  }
  return { begin };
}

export type Engine = ReturnType<typeof createEngine>;
export type Turn = ReturnType<Engine['begin']>;
