import {
  countMessageTokens, coveredMessageIds, defaultCountTokens, formatRanges, formatTagTime, refForRaw, viableRanges, VIABLE_RANGE_MIN_TOKENS,
  type ApplyCompressionResult, type CompressionCore, type CompressionState, type Config, type CoreMessage,
  type NudgeDecision, type MessageContentStore, type parseCompressArgs,
} from '#acp-kernel';

// Model-facing fold receipt from billion-context 0.1.219 stream.ts (not the visible marker).
type Parsed = ReturnType<typeof parseCompressArgs>;
type Hint = (retry?: boolean) => string;
const num = (ref: string) => Number(ref.slice(1));
const prefix = (s: string, n: number) => s.slice(0, n).replace(/[\ud800-\udbff]$/, '');

function rejected({ kind, invalidItems: n, invalidReasons }: Parsed['diagnostics']) {
  if (!n) return kind === 'truncated'
    ? '\n[The compress arguments arrived TRUNCATED — only the complete leading entries could be salvaged; any requested range not listed above was LOST, not compressed. Check acp_status for what is still compressible and re-issue the missing range(s).]' : '';
  const why = invalidReasons?.slice(0, 3).map(s => s.length > 160 ? prefix(s, 160) + '...' : s).join(' | ')
    || `${n} entr(ies) failed validation (parse kind=${kind})`;
  return `\n[${n} of the submitted entr${n === 1 ? 'y was' : 'ies were'} REJECTED and NOT compressed: ${why}. Re-issue the rejected range${n === 1 ? '' : 's'} in a new compress call.]`;
}

// billion-context stream.ts: the five-spec repeat history and the consecutive-failure
// breaker have different reset rules. A no-op touches neither; no-net-shrink touches only history.
export function createReceipts() {
  let keys: string[] = [];
  let lastCause = '';
  let failures = 0, expires = 0, rescued = false;
  let commits = 0;
  function save() { return { keys, lastCause, failures, expires, rescued, commits }; }
  function repeat(key: string) {
    keys.push(key);
    const count = keys.filter(k => k === key).length;
    if (keys.length > 5) keys.shift();
    return count;
  }
  function strike() {
    const now = Date.now();
    if (now > expires) { failures = 0; rescued = false; }
    expires = now + 600_000;
    return ++failures;
  }
  return {
    save,
    restore(data: ReturnType<typeof save>) { ({ keys, lastCause, failures, expires, rescued, commits } = data); },
    breaker: () => Date.now() <= expires ? { failures, lastCause } : {},
    armed: () => failures >= 3 && Date.now() <= expires,
    rescued: () => rescued,
    rescue: () => { rescued = true; },
    parse(d: Parsed['diagnostics'], hint: Hint) {
      const key = `parse:${d.kind}:${d.invalidItems}:${d.invalidReasons?.slice(0, 3).join('|') ?? ''}`;
      repeat(key);
      return parseFailure(d, keys.filter(k => k === key).length, strike(), hint);
    },
    gate(parsed: Parsed, applied: ApplyCompressionResult, messages: CoreMessage[], min: number, reversed: string, hint: () => string) {
      const { ranges, diagnostics } = parsed;
      const { state, result } = applied;
      const guard = repeatGuard(repeat(specKey(ranges)));
      const n = strike();
      if (n > 3) return `[Compression refused: the compress circuit breaker is still armed (${n} consecutive failures) and this range folded nothing — while it stays armed, ranges like it keep failing identically and their diagnostics are withheld. Do not re-issue any previously refused range. If an emergency nudge has named a larger compressible range, fold that one instead: one substantial fold clears the breaker (a trivial one that saves almost nothing does not count) or 10 minutes without a failing call disarm it. Otherwise continue your task without compressing.]`;
      const errs = result.errors.join('; ');
      const cause = failureCause(errs);
      lastCause = cause;
      const rev = reversed ? ` Note: startId > endId in range(s) ${reversed} — your refs were reversed; they were normalized to ascending order before evaluation, so check your ref order.` : '';
      const { beyond, clamp, snapshot } = frontier(state, ranges, messages.length);
      const total = messages.reduce((sum, m) => sum + (m.text?.length ?? 0), 0);
      const small = total < min ? ` This conversation holds only ${total} char(s) — below the ${min}-char minimum, so NO range can succeed yet; do not retry compress or call acp_status/search_context about it — continue answering the user's task.` : '';
      const hints = n === 3 ? pause : clamp + snapshot + guard + hint() + small;
      const dropped = rejected(diagnostics).trim();
      let text = `[Compression FAILED: ${n === 3 ? scrub(errs) : errs}${cause && ` [cause: ${cause}]`}${rev}${beyond}${hints}${dropped && ` ${dropped}`} Errors: ${errorList(result.errors)}]`;
      if (beyond) for (const r of ranges) {
        for (const id of [r.startRef, r.endRef]) text = text.replaceAll(id, `[stale-ref:${id.slice(1)}]`);
      }
      return text;
    },
    noShrink(ranges: Parsed['ranges'], delta: number, reversed: string) {
      const guard = repeatGuard(repeat(specKey(ranges)));
      const rev = reversed ? ` Note: startId > endId in range(s) ${reversed} — your refs were reversed and normalized to ascending order before evaluation.` : '';
      const change = delta < 0 ? `committing it would grow the context by ${-delta} token(s)` : 'committing it leaves the context size unchanged';
      return `[Compression refused: no net shrink — the summary you supplied is not smaller than the range it replaces (${change}). Nothing was folded: no block was created and the context prefix/cache were left untouched.${rev} Do not re-issue this same range and summary; supply a much shorter summary for the range, target a larger span so the summary shrinks it, or continue your task without compressing.${guard && ` ${guard}`}]`;
    },
    commits: () => commits,
    success(saved: number) {
      commits++;
      keys.length = 0;
      if (saved >= 500) { lastCause = ''; failures = 0; rescued = false; }
    },
  };
}

const pause = ' [COMPRESS CIRCUIT BREAKER: 3 consecutive compress failures in this session — every attempt has failed and further attempts will keep failing. STOP calling compress now: do not try other ranges, do not re-issue any previous range, and do not poll acp_status. Continue your actual task without compressing — compression happens again only when there is genuinely new content to fold.]';
const resume = ' This failure only concerns the compress call. Return to the original task now and continue it (visible output or a tool call).';
const specKey = (ranges: Parsed['ranges']) => ranges.map(r => `${r.startRef}..${r.endRef}`).sort().join(',');
const errorList = (errors: string[]) => errors.slice(0, 3).map(s => s.length > 200 ? prefix(s, 200) + '…' : s).join(' | ');
function repeatGuard(n: number) {
  return n < 2 ? '' : ` [Repeat-failure guard: you have now requested this exact spec ${n} time(s) in this session and it keeps failing with the same error. Repeating it deterministically fails the same way until the visible context changes — do NOT re-issue it. Call acp_status and follow its current eligibility advice; continue the task if no eligible ranges remain.]`;
}

function parseFailure(d: Parsed['diagnostics'], count: number, n: number, hint: Hint) {
  const { kind, invalidReasons = [], length } = d;
  const stop = n === 3 ? pause : '';
  if (n > 3) return `[Compression refused: this call carried no usable ranges and the compress circuit breaker is still armed (${n} consecutive failures) — while it stays armed, repeat parse-failure lectures are withheld. Format reminder: 'content' is ONE string holding every range — each block starts with its 'mNNNNN–mNNNNN optional topic' header line followed by its summary markdown, using refs from your visible history. The breaker disarms on one substantial fold (a trivial one that saves almost nothing does not count) or 10 minutes without a failing call. Continue your task without compressing.]`;
  if (count >= 2) return `[Compression FAILED again — this exact call has now failed ${count} time(s) the same way (kind=${kind}); nothing was compressed. The full format guide and eligible ranges are in the FIRST failed receipt above — do not re-send this call verbatim.${stop}]`;
  if (!invalidReasons.length && (kind === 'empty-input' || (kind === 'missing-content' && !d.keys?.includes('ranges')))) {
    return `[Compression FAILED: the call carried no content at all (kind=${kind}) — an empty compress() compresses nothing and can never succeed. Do NOT re-issue an empty call; if you meant to compress, put content as ONE non-empty string in that SAME single call — each block headed by a 'mNNNNN–mNNNNN optional topic' line followed by its summary markdown.${stop}${resume}]`;
  }
  if (length !== undefined && (kind === 'malformed-json' || kind === 'truncated')) {
    return `[Compression FAILED: the call's arguments (${length} chars) were not parseable JSON${kind === 'truncated' ? ' (looks truncated)' : ''} — the intended content was lost and nothing was compressed. Re-issue ONE compress call whose arguments parse as a single object with a STRING 'content' field: {"content": "<each block headed 'mNNNNN–mNNNNN optional topic', its summary on the following lines>"}. Never send 'content' as an actual JSON array or nested object — it is one plain string.${stop}${resume}]`;
  }
  const reasons = invalidReasons.slice(0, 3).map(s => s.length > 160 ? prefix(s, 160) + '...' : s).join(' | ');
  const shape = kind === 'content-not-array' ? " Your 'content' was not plain line-form text: do not JSON-encode anything — each range starts with a header line 'mNNNNN–mNNNNN optional topic' and its summary markdown on the following lines." : '';
  const advice = stop ? '' : hint(true);
  return `[Compression FAILED: no valid ranges parsed (kind=${kind}, dropped=${d.invalidItems}).${reasons && ` Rejected entries: ${reasons}.`}${shape} compress takes ONE 'content' STRING holding every range: each block starts with its header line 'mNNNNN–mNNNNN optional topic' followed by that block's summary markdown. startId/endId are mNNNNN message refs from the conversation (call acp_status to see current refs).${advice}${stop}${resume}]`;
}

function failureCause(errors: string) {
  if (errors.includes('cannot be anchored')) return 'content-changed — the messages behind those refs changed and carry new refs now';
  if (errors.includes('every ref is unknown to this session')) return 'stale-ref — the refs do not exist in this session\'s ref space (another generation, a typo, or pruned gaps)';
  if (errors.includes('covered by active block')) return 'covered-by-block — nothing new to fold in that window';
  return '';
}

function scrub(errors: string) {
  return errors.replaceAll('Run acp_status, then call the compress tool again using only the refs it reports.', '')
    .replaceAll('Continue the task, or run acp_status and target one of the CURRENT compressible ranges it reports.', '')
    .replaceAll('Do not retry this range in any form — run acp_status and target only the live refs it reports.', '');
}

function frontier(state: CompressionState, ranges: Parsed['ranges'], visible: number) {
  const refs = Object.keys(state.messageRefs.byRef).filter(r => /^m\d+$/i.test(r)).sort((a, b) => num(a) - num(b));
  const lo = refs[0], hi = refs.at(-1);
  if (!lo || !hi) return { beyond: '', clamp: '', snapshot: '' };
  const over = (id: string) => /^m\d+$/i.test(id) && num(id) > num(hi);
  const beyond = ranges.every(r => over(r.startRef) && over(r.endRef))
    ? ` All requested refs are above this session's highest ref (${hi}) — they cannot exist here (this session allocates no future refs). They are stale artifacts from an earlier session generation left in your visible history; NO superset of them can ever compress. Request only refs ≤ ${hi}, or call acp_status for the live ranges.` : '';
  const list = ranges.filter(r => over(r.startRef) || over(r.endRef)).map(r => `${r.startRef}–${r.endRef}`).join(', ');
  const clamp = !beyond && list ? ` Range(s) ${list} extend past this session's highest stored ref (${hi}) — refs are minted as messages are stored, so numbers you can already see rendered may not be ingestible yet. Retry with endId ≤ ${hi}, or call acp_status for the live compressible span.` : '';
  const blocks = state.blocks.filter(b => b.active).length;
  const snapshot = ` [Context snapshot at the moment of THIS receipt — point-in-time only: refs are minted continuously, so every earlier copy of this line in the transcript is stale, and the newest copy is the current frontier. Refs minted so far: ${lo}–${hi}; the newest message is ${hi} — refs are minted in order and never pre-allocated, so NOTHING numbered above ${hi} exists. Currently visible: ${visible} message(s)${blocks ? ` and ${blocks} active block(s) (their folded refs sit inside the same range)` : ''} — every visible ref is a SUBSET of ${lo}–${hi}, not a tail beyond it. Refs restart at m00001 after a session-generation change — request only refs inside the newest such snapshot, or call acp_status for exact compressible ranges.]`;
  return { beyond, clamp, snapshot };
}

export function liveRanges(nudge: NudgeDecision, state: CompressionState) {
  const dead = state.deadRefs?.map(num) ?? [];
  return viableRanges(nudge.compressibleRanges).filter(r => !dead.some(n => n >= num(r.startRef) && n <= num(r.endRef)));
}

export function recovery(core: CompressionCore, config: Config, messages: CoreMessage[], applyView: CoreMessage[],
  state: CompressionState, tokenCount: number, retry = false, contentStore?: MessageContentStore) {
  const { nudge } = core.processTurn({ messages, state, config, tokenCount, renderTags: 'none', applyView, contentStore });
  if (!nudge) return ' Current compression eligibility could not be determined. Call acp_status before retrying; do not repeat the rejected range blindly.';
  const ranges = liveRanges(nudge, state).filter(r => (r.chars ?? r.tokens * 4) >= config.compress.minCompressRange);
  if (ranges.length) return ` Current compressible ranges (use these refs exactly as listed): ${formatRanges(ranges, []).replace(/\s*\n\s*/g, ' ')} Do not repeat the rejected call unchanged; use only the eligible ranges listed here.${retry ? ' Re-issue the compress call using those eligible refs.' : ''}`;
  if (nudge.tier !== null && nudge.tier >= 2) return ' No eligible raw-message ranges remain. A block-distillation nudge is active; call acp_status to inspect its target blocks before requesting a block merge. Do not repeat the rejected message range.';
  return ' No eligible message ranges are available now; continue the task without compressing. Recheck acp_status after the context changes.';
}

// The kernel calls everything it cannot fold "unrecoverable media" and cites upstream issues. In Claude Code
// it is usually the system message that declares tools.
export function plainWarnings(warnings: string[]) {
  return warnings.map(w => w.replace(/^Excluded (\d+) message\(s\) carrying unrecoverable media .*$/s,
    'Kept $1 message(s) visible: folding would lose content that cannot be restored (tool definitions or an attachment).'));
}

export function noOp(warnings: string[], hint: string) {
  const why = warnings.join(' ') || 'every requested range was already folded or protected.';
  return `[Compression no-op: nothing was folded and nothing failed — ${why}${hint} Continue your current task.]`;
}

function fingerprints(before: CompressionState, state: CompressionState) {
  let text = '';
  const previous = new Map(before.blocks.map(b => [b.blockId, b.summary]));
  for (const b of state.blocks) {
    if (previous.get(b.blockId) === b.summary) continue;
    const ids = new Set(b.effectiveMessageIds);
    for (const ref of [b.startRef, b.endRef]) {
      const id = ref && state.messageRefs.byRef[ref];
      if (id) ids.add(id);
    }
    const times = [...ids].map(id => state.tsStamps?.[id]);
    const span = times.length && times.every(t => t !== undefined)
      ? ` [${formatTagTime(Math.min(...times))} – ${formatTagTime(Math.max(...times))}]` : '';
    const tail = b.summary.slice(-100).replace(/^[\udc00-\udfff]/, '');
    const preview = `${prefix(b.summary, 30)} … ${tail}`.toWellFormed().replace(/\r?\n/g, ' ');
    text += `\n · ${b.blockId} full summary ${b.summary.length}ch${span} "${preview}"`;
  }
  if (text) text += "\nEvery summary is stored in full — to retrieve a specific detail from a new block, call search_context({ query }) first; decompress only if that doesn't answer it.";
  return text;
}

// uncovered.ts: don't claim minimum context if 10K tokens remain outside both folds and the recent window.
function uncovered(core: CompressionCore, messages: CoreMessage[], state: CompressionState, config: Config, tokenCount: number) {
  const covered = coveredMessageIds(state);
  const runs: { ref: number; tokens: number }[][] = [];
  let previous = -2;
  for (const [i, m] of messages.entries()) {
    const ref = refForRaw(state.messageRefs, m.id);
    if (!ref || !(num(ref) > 0) || covered.has(m.id)) continue;
    const tokens = countMessageTokens(m, defaultCountTokens);
    if (!tokens) continue;
    if (previous !== i - 1) runs.push([]);
    runs.at(-1)!.push({ ref: num(ref), tokens });
    previous = i;
  }
  if (runs.flat().reduce((sum, m) => sum + m.tokens, 0) < 10_000) return false;
  function window(cfg: Config) {
    const turn = core.processTurn({ messages, state: structuredClone(state), config: cfg, tokenCount, renderTags: 'none' });
    return (ref: number) => turn.nudge?.compressibleRanges.some(r => num(r.startRef) <= ref && ref <= num(r.endRef));
  }
  const normal = window(config);
  const relaxed = window({ ...config, preserveRecentMessages: 0, preserveRecentTokens: 0 });
  let total = 0;
  for (const run of runs) {
    const tokens = run.reduce((sum, m) => sum + (relaxed(m.ref) && !normal(m.ref) ? 0 : m.tokens), 0);
    if (tokens >= VIABLE_RANGE_MIN_TOKENS) total += tokens;
  }
  return total >= 10_000;
}

export function receipt(core: CompressionCore, config: Config, turn: { messages: CoreMessage[]; nudge?: NudgeDecision },
  before: CompressionState, { state, result }: ApplyCompressionResult, { ranges, diagnostics }: Parsed, tokens: number) {
  const highest = Object.keys(state.messageRefs.byRef).reduce((hi, ref) => Math.max(hi, num(ref) || 0), 0);
  const refs = ranges.map(({ startRef, endRef }) => {
    const clamp = highest && num(startRef) <= highest && num(endRef) > highest && result.warnings.some(w => w.includes(`endId="${endRef}"`));
    return `${startRef}–${clamp ? `m${String(highest).padStart(5, '0')}` : endRef}`;
  }).join(', ');
  const warn = result.warnings.length ? ` ${result.warnings.join('; ')}` : '';
  const errors = errorList(result.errors);
  let text = `[Compressed ${refs} → ${result.blocksCreated} block(s), ~${result.tokensCompressed} tokens saved.${warn}${errors && ` Errors: ${errors}`}]`;
  text += ` folded at ${formatTagTime(Date.now())}` + rejected(diagnostics) + fingerprints(before, state);
  const remaining = turn.nudge?.compressibleRanges.some(r => (r.chars ?? r.tokens * 4) >= config.compress.minCompressRange
    && !ranges.some(s => num(s.startRef) <= num(r.endRef) && num(s.endRef) >= num(r.startRef)));
  if (!errors && turn.nudge?.tier === null && !remaining && !uncovered(core, turn.messages, state, config, tokens)) {
    text += '\n\nNo compressible ranges remain — the context is already at its minimum; continue the task without compressing.';
  }
  return text;
}
