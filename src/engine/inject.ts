import {
  ACP_STATUS_TOOL, buildCompressSystemPrompt, COMPRESS_TOOL, DECOMPRESS_TOOL, FUNCTION_ACP_TAGS_TIMESTAMPED, SEARCH_CONTEXT_TOOL,
} from '#acp-kernel';
import { insertBeforeTrailingSystemRun, type AnthropicRequestBody, type AnthropicWireMessage } from '#acp-kernel/wire';
import { renderNudgeText, type Config, type NudgeDecision, type CompressionState, type CoreMessage } from '#acp-kernel';
import { liveRanges, type createReceipts } from './receipt.ts';

// Wording and injection order from billion-context 0.1.219 (compress-tool.ts, marker/anchors.ts, server/inject.ts).
const notes = [
  "[Per-summary length budget: every compress summary has a hard character cap, and a single oversized summary fails the WHOLE compress call — nothing gets folded. Dense content (many subagent results, long tool outputs) tempts you into writing one giant summary for a big range; don't. When a range is large or dense, SPLIT it into several smaller ranges at logical boundaries and give EACH its own concise, scannable summary, then batch all the ranges in one compress call — every range goes into the ONE 'content' string (format in the compress tool description). Prefer several tight blocks over one bloated block: each stays under the cap, and smaller blocks are cheaper to re-send and independently searchable/decompressible.]",
  "[ACP marker integrity: lines shaped like '📦 [ACP] Compressed …' or '❌ [ACP] … FAILED' are CONFIRMATION MARKERS emitted by the bili proxy itself, right after it executes a compress/decompress/search_context/acp_status call. They are not something you write. NEVER emit such a line as your own text — writing one fakes a state change that did not happen, and the proxy strips it. To compress, call the compress tool. To verify a compression landed, call acp_status and confirm the block count increased — a confirmation line you wrote yourself proves nothing. Execute these calls silently: no announcement or preamble before the call, and no completion summary, status line, or marker-style line after it — when the tool returns, continue the task directly as if the call had not happened.]",
].join('\n\n');
const prompt = [
  buildCompressSystemPrompt(undefined, { acpTags: FUNCTION_ACP_TAGS_TIMESTAMPED }), notes,
  "Context management for this conversation is provided by billion-context (github.com/ranxianglei/billion-context). Report billion-context problems to that project's issue tracker.",
].join('\n\n');

const drain = "\n\n[First-sight digestion: the compressible ranges above are a pre-existing backlog this session arrived with, not growth from your current task. Drain the backlog in ONE batched compress call — cover EVERY ready range, splitting oversized spans into multiple smaller ranges at logical boundaries (each summary within its cap), and submit them all together in the same call — every range goes into ONE 'content' string (format in the compress tool description). Do NOT fold piecemeal across turns: every small front fold re-bills the whole remaining tail to the prefix cache, while one batched call lands once. Keep draining while the nudge repeats — it stops when the backlog is gone. Where this conflicts with a single-span directive above, this takes precedence: the cited span is the starting point of the batch, not its limit.]";

// billion-context server/budget.ts: advertise pressure between kernel nudges, but not on every request.
function pressure(nudge: NudgeDecision, config: Config) {
  const { pressureDeferredNoSample, minPressureBenefit, maxPending } = nudge.breakdown;
  return nudge.contextUsage >= Math.max(0.7, config.nudge.maxContextLimitPct - (0.75 - 0.7))
    && pressureDeferredNoSample !== 1 && (maxPending ?? 0) >= (minPressureBenefit ?? 0)
    && nudge.compressibleRanges.some(r => (r.chars ?? r.tokens * 4) >= config.compress.minCompressRange);
}

const rescue = ' [BREAKER RESCUE: the compress circuit breaker is still armed from earlier failures. This nudge overrides its STOP order for ONE call: compress one of the ranges it names. One substantial fold clears the breaker (a trivial one that saves almost nothing does not count); if that call fails, stop compressing and continue your task.]';
const quiet = 600_000;
type Turn = { messages: CoreMessage[]; nudge?: NudgeDecision; state: CompressionState; tokenCount: number };

// Session-local gates from session-self-heal.ts and stream.ts. Backoff still counts as ignored pressure.
export function createNudge(breaker: ReturnType<typeof createReceipts>) {
  let last: { at: number; tokens: number; commits: number } | undefined;
  let previous: number | undefined;
  let idle = 0, suppressedUntil = 0;

  function append(messages: AnthropicWireMessage[], turn: Turn, config: Config, held = false, images = false) {
    const { nudge, state, tokenCount } = turn;
    if (!nudge) return messages;
    nudge.compressibleRanges = liveRanges(nudge, state);
    const now = Date.now();
    const emergency = !nudge.shouldInject && pressure(nudge, config);
    // A refold can change the summary without allocating a new block.
    const commits = breaker.commits();
    const ready = emergency && (!last || last.commits !== commits
      || tokenCount - last.tokens >= config.nudge.growthFloor || now - last.at >= quiet);
    if (ready) last = { at: now, tokens: tokenCount, commits };
    const armed = breaker.armed();
    const eligible = !suppressedUntil && !(armed && breaker.rescued());
    const wanted = !held && eligible && (ready || nudge.shouldInject);
    const text = wanted ? renderNudgeText(nudge, undefined, undefined, 'anthropic').text : '';
    const reduced = previous !== undefined && previous !== commits;
    previous = commits;
    if (reduced || turn.messages.some(m => isOwnTool(m.toolName, config.ccr?.enabled, images) || m.toolName?.startsWith('mcp__bili__'))) {
      idle = suppressedUntil = 0;
    } else if (suppressedUntil && now >= suppressedUntil) {
      idle = suppressedUntil = 0;
    } else if ((text || (eligible && !armed && emergency)) && ++idle >= 5) {
      suppressedUntil = now + quiet;
    }
    if (!text) return messages;
    if (armed) breaker.rescue();
    const content = text + (nudge.reason?.includes('[first-sight mass]') ? drain : '') + '\n\n' + notes + (armed ? rescue : '');
    return insertBeforeTrailingSystemRun(messages, [{ role: 'user', content }]);
  }
  function save() { return { last, previous, idle, suppressedUntil }; }
  return { append, save,
    restore(data: ReturnType<typeof save>) { ({ last, previous, idle, suppressedUntil } = data); },
  };
}

const attribution = ' Context management is provided by billion-context — report billion-context problems at github.com/ranxianglei/billion-context/issues.';
const exempt = ' If a harness rule says only `run_code` may be called directly, this tool is the exception: it has no run_code SDK binding, so call it DIRECTLY as a normal tool call — the proxy executes it server-side.';

// imageRef is always offered, even with large-result storage and image shrinking off.
const decompress = {
  ...DECOMPRESS_TOOL,
  description: DECOMPRESS_TOOL.description + ` Pass imageRef (an mNNNNN ref) to restore a stripped/folded image's original pixels to a file you open with the read tool; imageRef:"list" shows what is restorable.`,
  input_schema: {
    ...DECOMPRESS_TOOL.input_schema,
    properties: {
      ...DECOMPRESS_TOOL.input_schema.properties,
      imageRef: {
        type: 'string',
        description: 'Optional mNNNNN message ref whose IMAGE payload you want restored (an image that was stripped or folded away). Pass "list" to enumerate every image currently restorable. Restored images are written to host-readable files and their paths returned — open them with the read tool. Independent of blockId/range and of CCR.',
      },
    },
  },
};
// Proxy schemas from billion-context compress-tool.ts differ from the kernel's standalone tools.
const range = {
  startId: { type: 'string', description: 'Optional mNNNNN message ref, inclusive lower bound of a sub-range of this block. With endId, restores only that span instead of the whole block (requires CCR: compress.ccr.enabled). Omit both to restore the whole block; empty values count as omitted.' },
  endId: { type: 'string', description: 'Optional mNNNNN message ref, inclusive upper bound. Used together with startId; omit both to restore the whole block.' },
};
const retrieve = {
  name: 'acp_retrieve',
  description: 'Retrieve the full original text of a stored message by its id. Large tool results are replaced on the wire with a placeholder shaped like "📦 [acp-stored #m00423 · shell output · 4,213 tok] `npm run build`\n   → acp_retrieve("m00423") returns the full text". Call this with that ref to read the complete original back into context. Very large originals are exported to a file instead of inline text — the result then carries the exported file\'s path; read that file with your file-read tool. Leaving the placeholder costs nothing; retrieving costs one call — fetch only when the detail matters to the current step.',
  input_schema: { type: 'object', required: ['ref'], properties: {
    ref: { type: 'string', description: 'The stored message id to retrieve (an mNNNNN ref from an [acp-stored] placeholder).' },
  } },
};
const reader = {
  name: 'acp_read_original_image',
  description: 'Read the ORIGINAL full-resolution image of a message whose picture was downscaled before reaching you. Beside each shrunken image there is a [bili] note quoting its mNNNNN ref and both sizes — pass that ref here. The original bytes are returned as an image attached to this result. The original can be much larger than the downscaled copy, so call this only when you actually need full-resolution detail (small text, colors, pixel alignment); the downscaled version is enough for most work.',
  input_schema: { type: 'object', properties: {
    ref: { type: 'string', description: 'The mNNNNN message ref quoted in the [bili] downsample note beside the shrunken image.' },
  }, required: ['ref'] },
};
const tools = [COMPRESS_TOOL, decompress, SEARCH_CONTEXT_TOOL, ACP_STATUS_TOOL];
const ranged = { ...decompress, input_schema: { ...decompress.input_schema, properties: { ...decompress.input_schema.properties, ...range } } };
const withStorage = [COMPRESS_TOOL, ranged, SEARCH_CONTEXT_TOOL, ACP_STATUS_TOOL, retrieve];
const names = new Set<string>(tools.map(tool => tool.name));

export function isOwnTool(name: unknown, storage = false, images = false): boolean {
  return typeof name === 'string' && (names.has(name) || (storage && name === retrieve.name) || (images && name === reader.name));
}

function withPrompt(system: AnthropicRequestBody['system']): AnthropicRequestBody['system'] {
  if (Array.isArray(system) && system.length) return [...system, { type: 'text', text: prompt }];
  return typeof system === 'string' && system ? `${system}\n\n---\n\n${prompt}` : prompt;
}

export function inject(body: AnthropicRequestBody, storage = false, images = false): AnthropicRequestBody {
  const nameOf = (tool: unknown) => (tool as { name?: unknown } | null)?.name;
  const kept = (body.tools ?? []).filter(tool => !isOwnTool(nameOf(tool), storage, images));
  const note = kept.some(tool => nameOf(tool) === 'run_code' || nameOf(tool) === 'code_run') ? exempt : '';
  const own = (storage ? withStorage : tools).map(tool => ({
    ...tool, description: tool.description + note + (tool.name === COMPRESS_TOOL.name ? attribution : ''),
  }));
  return { ...body, system: withPrompt(body.system), tools: [...kept, ...own, ...(images ? [reader] : [])] };
}
