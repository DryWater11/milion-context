import {
  activeBlocks, buildCompressSystemPrompt, COMPRESS_TOOL, createCore, createInitialState, defaultConfig,
  hideConsumedCompressCalls, parseCompressArgs, type CompressionState,
} from '#acp-kernel';
import { anthropicToCore, coreToAnthropic, type AnthropicRequestBody, type AnthropicWireMessage } from '#acp-kernel/wire';
import { settings } from '../settings.ts';

export type Body = AnthropicRequestBody;
export interface Block { type: string; [key: string]: unknown }
export interface OwnCall { id: string; name: string; json: string }

// Prompt attribution, wording and order are ported from billion-context 0.1.219 (src/compress-tool.ts, src/server/inject.ts).
const attribution = 'Context management for this conversation is provided by billion-context (github.com/ranxianglei/billion-context). '
  + "Report billion-context problems to that project's issue tracker.";
const systemPrompt = `${buildCompressSystemPrompt()}\n\n${attribution}`;
const tools = [COMPRESS_TOOL];
const toolNames = new Set<string>(tools.map(tool => tool.name));

export const isOwnTool = (name: unknown) => typeof name === 'string' && toolNames.has(name);

/** The kernel's converter cannot read a tool result without content, which the API allows. */
function withResultContent(messages: AnthropicWireMessage[]) {
  return messages.map(message => !Array.isArray(message.content) ? message : { ...message, content: message.content.map(block =>
    block.type === 'tool_result' && block.content === undefined ? { ...block, content: '' } : block) });
}

function withPrompt(system: Body['system']): Body['system'] {
  if (Array.isArray(system) && system.length) return [...system, { type: 'text', text: systemPrompt }];
  return typeof system === 'string' && system ? `${system}\n\n---\n\n${systemPrompt}` : systemPrompt;
}

export function createEngine() {
  const core = createCore({ warn: message => console.error(message) });
  const config = defaultConfig(settings.modelContextLimit, {
    nudge: {
      ...defaultConfig(settings.modelContextLimit).nudge,
      maxContextLimitPct: settings.maxContextPct,
      emergencyThresholdPct: settings.emergencyPct,
      growthFloor: settings.nudgeGrowthTokens,
      growthCap: settings.nudgeGrowthTokens,
    },
  });
  const sessions = new Map<string, { state: CompressionState; tokens: number }>();

  /** One harness request: its first upstream body, then one more for each round of our own tool calls. */
  function begin(key: string, original: Body) {
    let session = sessions.get(key);
    if (!session) sessions.set(key, session = { state: createInitialState(), tokens: 0 });
    const current = session;
    const { msgs, cacheControls } = anthropicToCore({ ...original, messages: withResultContent(original.messages) });
    let records: typeof msgs = [];
    const { system, tools: theirs } = original;
    const common = {
      system: withPrompt(system),
      tools: [...(theirs ?? []).filter(tool => !isOwnTool((tool as { name?: unknown } | null)?.name)), ...tools],
    };

    function render(): Body {
      const turn = core.processTurn({
        messages: msgs, state: current.state, config, tokenCount: current.tokens, tokenCountSource: 'usage', renderTags: 'text-only',
      });
      current.state = turn.state;
      return { ...original, ...common, messages: coreToAnthropic([...turn.messages, ...records], cacheControls) };
    }

    function compress(call: OwnCall) {
      const { ranges, diagnostics } = parseCompressArgs(call.json, { callId: call.id });
      if (!ranges.length) {
        const reasons = diagnostics.invalidReasons?.slice(0, 3).join(' | ');
        return { ok: false, text: `[Compression FAILED: no valid ranges (${diagnostics.kind}).${reasons ? ` Rejected entries: ${reasons}.` : ''}]` };
      }
      const { state, result } = core.applyCompression({ ranges, messages: msgs, state: current.state, config });
      if (!result.blocksCreated) {
        return { ok: false, text: `[Compression FAILED: ${[...result.errors, ...result.warnings].join('; ') || 'nothing was compressed'}]` };
      }
      current.state = state;
      const notes = [...result.warnings, ...result.errors].join('; ');
      const refs = ranges.map(range => `${range.startRef}–${range.endRef}`).join(', ');
      return { ok: true, text: `[Compressed ${refs} → ${result.blocksCreated} block(s), ~${result.tokensCompressed} tokens saved.${notes && ` ${notes}`}]` };
    }

    return {
      body: render(),
      /** Runs our calls from one reply. */
      run: (calls: OwnCall[]) => calls.map(call => ({ call, ...compress(call) })),
      /** The next body: the re-folded history, then every round so far with its results. */
      next(blocks: Block[], results: { call: OwnCall; ok: boolean; text: string }[]) {
        const round = anthropicToCore({ messages: [
          { role: 'assistant', content: blocks },
          { role: 'user', content: results.map(({ call, ok, text }) => ({
            type: 'tool_result', tool_use_id: call.id, content: text, ...(ok ? {} : { is_error: true }),
          })) },
        ] as AnthropicWireMessage[] }).msgs;
        const offset = records.length;
        records.push(...round.map((message, i) => ({ ...message, id: `mc_loop_${offset + i}` })));
        records = hideConsumedCompressCalls(current.state, records).messages;
        return render();
      },
      usage(tokens: number) { if (tokens > 0) current.tokens = tokens; },
      blocks: () => activeBlocks(current.state).length,
    };
  }
  return { begin };
}

export type Engine = ReturnType<typeof createEngine>;
export type Turn = ReturnType<Engine['begin']>;
