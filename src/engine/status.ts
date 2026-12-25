import { randomUUID } from 'node:crypto';
import {
  ACP_CACHE_TOOL, BLOCKED_REF, VIABLE_RANGE_MIN_TOKENS, buildStatusReport, countMessageTokens, coveredMessageIds,
  contentStoreStats, defaultCountTokens, formatRanges, refForRaw,
  type CompressionCore, type CompressionState, type MessageContentStore,
  type Config, type CoreMessage, type NudgeDecision, type StatusReportOptions,
} from '#acp-kernel';
import { extractSystem, type AnthropicRequestBody } from '#acp-kernel/wire';
import { readUsage, type Reply } from './cache.ts';
import { liveRanges } from './receipt.ts';
import { coverage, type RestoreStats } from './restore.ts';

// Claude Code report and wording from billion-context 0.1.219 acp-status.ts,
// context-analysis.ts and uncovered.ts. Observations belong to the session, not loop retries.
const tokens = (m: CoreMessage) => countMessageTokens(m, defaultCountTokens);
const fmt = (n: number) => n >= 10_000 ? `${(n / 1000).toFixed(0)}K` : `${n}`;
const clock = (ts: number) => new Date(ts).toTimeString().slice(0, 5);
type Sample = { at: number; value: number; sampleId?: string };
/** `removed` and `summary` are this fold's own tokens, scaled to what the model counts. */
type Fold = Sample & { blockIds?: string[]; removed?: number; summary?: number };

function slope(samples: Sample[], now: number) {
  const first = samples.find(s => s.at >= now - 3_600_000), last = samples.at(-1);
  if (first && last && last.at - first.at >= 300_000) return (last.value - first.value) / ((last.at - first.at) / 3_600_000);
}

function initial(messages: CoreMessage[], now: number) {
  let chars = 0, total = 0, largest = -1, label = '';
  for (const m of messages) {
    chars += (m.text?.length ?? 0) + (m.toolName?.length ?? 0);
    const n = tokens(m);
    total += n;
    if (n > largest) {
      largest = n;
      label = `${m.role}/${m.contentType}${m.toolName ? ` ${m.toolName}` : ''} ≈${fmt(n)} tok`;
    }
  }
  const size = chars >= 1048576 ? `${(chars / 1048576).toFixed(1)}MiB` : `${(chars / 1024).toFixed(1)}KiB`;
  const line = `init: ${clock(now)} — ${messages.length} msgs / ${size} inbound ≈ ${fmt(total)} tok · largest: ${label}`;
  return { total, size, count: messages.length, line };
}

export function createAnalysis() {
  let init: ReturnType<typeof initial> | undefined;
  let start = 0, end = 0, injects = 0, commits = 0, compressed = 0, t2 = 0, interval = 0;
  let mass = 0, growth = 0, cadence = 0, other = 0;
  let usage: Sample[] = [], folds: Fold[] = [], offers: Sample[] = [], harvest: Sample[] = [];
  let replies: Reply[] = [];
  function save() {
    return { init, start, end, injects, commits, compressed, t2, interval, mass, growth, cadence, other, usage, folds, offers, harvest, replies };
  }
  return {
    save,
    restore(data: Omit<ReturnType<typeof save>, 'replies'> & { replies?: Reply[] }) {
      ({ init, start, end, injects, commits, compressed, t2, interval, mass, growth, cadence, other, usage, folds, offers, harvest, replies = [] } = data);
    },
    observe(turn: { messages: CoreMessage[]; tokenCount: number; nudge?: NudgeDecision | null }, injected: boolean) {
      end = Date.now();
      if (!usage.length) start = end;
      if (!init && turn.messages.length) init = initial(turn.messages, end);
      const sampleId = randomUUID();
      usage.push({ at: end, value: turn.tokenCount, sampleId });
      if (usage.length > 1200) usage.shift();
      const n = turn.nudge;
      if (!n) return sampleId;
      const b = n.breakdown;
      t2 = b.pendingT2;
      interval = b.nudgeGrowthTokens;
      if (injected) {
        injects++;
        const pending = n.tier === 2 ? t2 : n.tier === 3 ? b.pendingT3 : b.pendingT1;
        offers.push({ at: end, value: pending > 0 ? pending : turn.tokenCount });
        if (offers.length > 500) offers.shift();
      } else if (/cadence/i.test(n.reason)) cadence++;
      else if (/< threshold/i.test(n.reason)) mass++;
      else if (/< floor/i.test(n.reason)) growth++;
      else other++;
      return sampleId;
    },
    reply(usage: Record<string, unknown>, sampleId: string) {
      const read = readUsage(usage);
      if (!read) return;
      replies.push({ at: Date.now(), sampleId, ...read });
      if (replies.length > 1200) replies.shift();
    },
    commit(amount: number, blockIds: string[], sampleId: string, removed: number, summary: number) {
      end = Date.now();
      commits++;
      compressed += amount;
      folds.push({ at: end, value: compressed, blockIds, sampleId, removed: Math.round(removed), summary: Math.round(summary) });
      if (folds.length > 500) folds.shift();
      const offer = offers.at(-1);
      if (!offer || amount <= 0 || end - offer.at > 120_000) return;
      offers.pop();
      harvest.push({ at: end, value: offer.value > 0 ? Math.min(2, amount / offer.value) : 1 });
      if (harvest.length > 200) harvest.shift();
    },
    report(limit: number) {
      if (usage.length < 2) return '';
      const span = end - start, hours = span / 3_600_000;
      const duration = hours >= 1 ? `${hours.toFixed(hours >= 10 ? 0 : 1)}h` : `${(span / 60_000).toFixed(0)}m`;
      const lines = ["CONTEXT ANALYSIS (this process's lifetime):"];
      if (init) lines.push(init.line);
      const gates = mass + growth + cadence + other ? ` · idle gates: mass ${mass}× / growth ${growth}× / cadence ${cadence}× / other ${other}×` : '';
      lines.push(`injects: ${injects} in ${duration}${gates}`);
      const under = harvest.filter(h => h.value < 0.5).length;
      const sorted = [...harvest].sort((a, b) => a.value - b.value);
      const worst = sorted[0], best = sorted.at(-1);
      if (worst && best) lines.push(`harvest: ${harvest.length - under}/${harvest.length} nudges ≥50% of offered (range ${Math.round(worst.value * 100)}%–${Math.round(best.value * 100)}%)${under ? `, ${under} under-harvested` : ''}`);
      if (commits) lines.push(`compression: ${commits} commit(s), ~${fmt(compressed)} tok total`);
      if (span < 60_000) return lines.join('\n');
      const now = Date.now(), inflow = slope(usage, now), drain = slope(folds, now);
      if (init && limit > 0 && init.total >= 0.15 * limit) lines.push(`verdict: session started heavy: the first observed request already carried ~${fmt(init.total)} tok (${init.count} msgs, ${init.size}) — the context floor was high before any compression ran`);
      if (inflow !== undefined && drain !== undefined) {
        if (inflow > drain * 1.15) lines.push(`verdict: usage climbing: new content ≈${fmt(inflow)} tok/h outpaces T1 compression ≈${fmt(drain)} tok/h — the band drifts up until a distillation reset lands`);
        else if (inflow < drain * 0.85) lines.push(`verdict: usage falling: T1 compression ≈${fmt(drain)} tok/h exceeds new content ≈${fmt(inflow)} tok/h`);
        else lines.push(`verdict: usage plateau: inflow ≈${fmt(inflow)} tok/h balances T1 drain ≈${fmt(drain)} tok/h — the band is pinned where they meet, not stuck`);
      }
      if (worst && harvest.length >= 3 && under) lines.push(`verdict: ${under}/${harvest.length} recent nudges under-harvested (worst ${Math.round(worst.value * 100)}% at ${clock(worst.at)}) — the model folded less than the offered pending; nudges are advisory, the kernel never forces a range`);
      const threshold = Math.round(1.5 * interval);
      if (interval > 0 && t2 >= threshold) lines.push(`verdict: T2 distillation is mass-ready (summary pool ${fmt(t2)} tok ≥ ${fmt(threshold)}) — a block-merge reset can fire and drop the band sharply`);
      else if (interval > 0 && t2 > threshold / 2) lines.push(`verdict: T2 distillation not ready: summary pool ${fmt(t2)} tok < ${fmt(threshold)} threshold — it refills slowly (each T1 fold contributes only its ~1-3K summary)`);
      return lines.join('\n');
    },
  };
}

interface Context extends Partial<RestoreStats> {
  core: CompressionCore;
  config: Config;
  state: CompressionState;
  view: CoreMessage[];
  msgs: CoreMessage[];
  billed: number;
  body: AnthropicRequestBody;
  images: boolean;
  analysis: ReturnType<typeof createAnalysis>;
  measuredAt?: number;
  failures?: number;
  lastCause?: string;
  contentStore?: MessageContentStore;
}

const short = (n: number) => n < 1000 ? `${n}` : `~${n >= 10000 ? Math.round(n / 1000) : Math.round(n / 100) / 10}K`;
const number = (ref: string) => Number(ref.replace(/\D/g, ''));
function includesRef(ranges: { startRef: string; endRef: string }[]) {
  const windows = ranges.map(r => [number(r.startRef), number(r.endRef)] as const);
  return (n: number) => windows.some(([a, b]) => a > 0 && b > 0 && n >= Math.min(a, b) && n <= Math.max(a, b));
}

type Entry = { index: number; ref: string; msg: CoreMessage; tokens: number };
const sum = (entries: Entry[]) => entries.reduce((s, e) => s + e.tokens, 0);
function carrier({ msg, tokens }: Entry) {
  const head = msg.toolName ? `tool:${msg.toolName}` : msg.role;
  const text = (msg.text ?? '').replace(/\s+/g, ' ').trim();
  return `${head}${text ? ` "${text.slice(0, 48)}${text.length > 48 ? '…' : ''}"` : ''} (${short(tokens)} tok)`;
}

function audit(ctx: Context, scoped: boolean, wantMass: boolean) {
  const { core, config, state, view, msgs, billed } = ctx;
  const input = { messages: view, state, config, tokenCount: billed, renderTags: 'none' as const, applyView: msgs, contentStore: ctx.contentStore };
  // Recompute after any same-round folds; never commit the reporting passes' nudge stamps.
  const { nudge } = core.processTurn(input);
  const raw = nudge?.compressibleRanges ?? [];
  const ranges = nudge ? liveRanges(nudge, state).filter(r => (r.chars ?? r.tokens * 4) >= config.compress.minCompressRange) : [];
  const covered = coveredMessageIds(state);
  const hard: Entry[] = [], zone: Entry[] = [], runs: Entry[][] = [];
  for (const [index, msg] of view.entries()) {
    const ref = refForRaw(state.messageRefs, msg.id);
    if (!ref || covered.has(msg.id)) continue;
    const entry = { index, ref, msg, tokens: tokens(msg) };
    if (entry.tokens <= 0) continue;
    if (ref === BLOCKED_REF) hard.push(entry);
    else if (number(ref) > 0) {
      const last = runs.at(-1);
      if (last && last.at(-1)!.index === index - 1) last.push(entry);
      else runs.push([entry]);
    }
  }
  const kept: Entry[][] = [];
  if (runs.length) {
    // Only a message newly offered with the recent window disabled is zone-protected.
    // Mass compares raw offers; uncovered history compares the displayed (filtered) list.
    const relaxed = core.processTurn({ ...input, state: structuredClone(state), config: { ...config, preserveRecentMessages: 0, preserveRecentTokens: 0 } });
    const reachable = includesRef(relaxed.nudge?.compressibleRanges ?? []);
    const normal = includesRef(raw), offered = includesRef(ranges);
    for (const run of runs) {
      if (wantMass) zone.push(...run.filter(e => reachable(number(e.ref)) && !normal(number(e.ref))));
      if (scoped || run.some(e => offered(number(e.ref)))) continue;
      const rest = run.filter(e => !reachable(number(e.ref)));
      if (sum(rest) >= VIABLE_RANGE_MIN_TOKENS) kept.push(rest);
    }
  }
  let mass = '', uncovered = '';
  const h = sum(hard), z = sum(zone);
  if (wantMass && h + z >= 5000) {
    const top = [...hard, ...zone].sort((a, b) => b.tokens - a.tokens).slice(0, 3).map(carrier);
    mass = `PROTECTED MASS — ${short(h + z)} tok in this context are outside every compress offer right now: hard ${short(h)} tok (${hard.length} msg(s), protection-bound — no numeric ref to cite) + zone ${short(z)} tok (${zone.length} msg(s), held by the protected recent window; they leave the zone as the context moves on). Top carriers: ${top.join(', ')}.`;
  }
  if (kept.length) {
    const listed = kept.slice(0, 5).map(r => `${r[0]!.ref}–${r.at(-1)!.ref} (${r.length} msgs, ${short(sum(r))} tok)`);
    if (kept.length > 5) listed.push(`+${kept.length - 5} more run(s)`);
    const all = kept.flat();
    uncovered = `UNCOVERED HISTORY — ${all.length} msg(s) across ${kept.length} run(s), ${short(sum(all))} tok, sit outside every active block and are absent from the Compressible-ranges list above (older than the protected recent window): ${listed.join(', ')}. They keep going upstream raw (runs may sit below the fold-size gate — named for visibility, not as fold suggestions); inspect their rows with scope:"uncompressed".`;
  }
  return { nudge, ranges, mass, uncovered };
}

function deadSpans(refs: string[]) {
  const nums = refs.map(number).filter(Number.isFinite).sort((a, b) => a - b);
  const ref = (n: number) => `m${String(n).padStart(5, '0')}`;
  const spans: string[] = [];
  for (let i = 0; i < nums.length; i++) {
    const start = nums[i]!;
    while (nums[i + 1] === nums[i]! + 1) i++;
    spans.push(start === nums[i] ? ref(start) : `${ref(start)}–${ref(nums[i]!)}`);
  }
  return spans.slice(0, 8).join(', ') + (spans.length > 8 ? ` (+${spans.length - 8} more)` : '');
}

function billing({ billed, body, view, measuredAt, images }: Context) {
  // Reference overhead includes acp_cache and the 735-character serialized
  // acp_read_original_image schema plus its comma (736 ASCII chars = 184 tokens).
  const tools = defaultCountTokens(JSON.stringify([...(body.tools ?? []), ACP_CACHE_TOOL])) + (images ? 0 : 184);
  const estimate = view.reduce((s, m) => s + tokens(m), defaultCountTokens(extractSystem(body.system) ?? '') + tools);
  const age = measuredAt === undefined ? 0 : Math.round((Date.now() - measuredAt) / 60_000);
  let line = `BILLED INPUT (upstream usage): ${billed} tok`;
  if (age >= 2) line += `, measured ${age}m ago`;
  line += ` · est-view total ${estimate} tok · ratio ${(billed / estimate).toFixed(1)}×`;
  if (billed / estimate >= 1.5) line += '\nNOTE: the token figures in the report above are local estimates and run well below what upstream actually bills (tokenizer-dependent; CJK-heavy content is the usual cause). Judge context pressure from BILLED INPUT; use the breakdown only to locate what to compress.';
  return line;
}

function bytes(n: number) {
  if (n < 1024) return `${n}B`;
  return n < 1048576 ? `${(n / 1024).toFixed(1)}KiB` : `${(n / 1048576).toFixed(1)}MiB`;
}

function storage(parts: string[], ctx: Context) {
  const { contentStore, state, restores = 0, preciseRestores = 0, rangeRestores = 0,
    retrieveCalls: calls = 0, retrieveHits: hits = 0, retrieveDelivered: delivered = 0 } = ctx;
  if (contentStore) {
    const { entries, totalChars } = contentStoreStats(contentStore);
    if (entries || calls) {
      const saved = ctx.bytesSaved ?? 0;
      const rate = calls ? ` (${Math.round(hits / calls * 100)}%)` : '';
      parts.push(`STORE (CCR) — ${entries} item(s) · ${bytes(totalChars)} stored · ${bytes(saved)} saved on wire · retrieved ${hits}/${calls}${rate}${delivered ? ` · delivered ${delivered}` : ''}${rangeRestores ? ` · range-restored ${rangeRestores}` : ''}`);
    }
  }
  if (restores) {
    const precise = preciseRestores ? `, ${preciseRestores} had a cheaper precise path available (${Math.round(preciseRestores / restores * 100)}%)` : '';
    parts.push(`RETRIEVAL QUALITY — whole-block restores: ${restores} total${precise}`);
  }
  if (!contentStore) return;
  const spans: string[] = [];
  for (const block of state.blocks) {
    if (!block.active) continue;
    const { text } = coverage(state, block);
    if (text) spans.push(`${block.blockId}=${text}`);
  }
  if (spans.length) parts.push(`BLOCK SPANS — ${spans.slice(0, 12).join(' · ')}${spans.length > 12 ? ` (+${spans.length - 12} more)` : ''}`);
}

export function status(args: Record<string, unknown>, ctx: Context): { ok: boolean; text: string } {
  const { state, view, config, msgs, billed, analysis, failures = 0, lastCause } = ctx;
  const string = (v: unknown) => typeof v === 'string' ? v : undefined;
  const scope = string(args.scope) as StatusReportOptions['scope'];
  const parts = [buildStatusReport(state, view, defaultCountTokens, {
    scope, view: string(args.view) as StatusReportOptions['view'], tool: string(args.tool),
    sort: string(args.sort) as StatusReportOptions['sort'], limit: typeof args.limit === 'number' ? args.limit : undefined,
    config, originalMessages: msgs, meta: { pack: 'default', host: 'milion-context' },
  })];
  const result = () => ({ ok: true, text: parts.join('\n\n') });
  if (scope && args.protectedMass !== true) return result();
  const { nudge, ranges, mass, uncovered } = audit(ctx, !!scope, args.protectedMass === true);
  if (mass) parts.push(mass);
  if (scope) return result();
  if (billed > 0) parts.push(billing(ctx));
  const report = analysis.report(config.modelContextLimit);
  if (report) parts.push(report);
  if (nudge) {
    const { shouldInject, contextUsage, breakdown, protectedRanges = [] } = nudge;
    let line = `Nudge: ${shouldInject ? 'ACTIVE' : 'idle'} — ${nudge.reason}`;
    if (!shouldInject && contextUsage >= 0.6 && breakdown.maxPending < breakdown.nudgeGrowthTokens) {
      line += `\nPRESSURE NOTE: billed input sits at ${Math.round(contextUsage * 100)}% of the ${config.bandBaseLimit ?? config.modelContextLimit}-token window while max compressible mass is only ~${breakdown.maxPending} tokens — little left to fold. Repeated small folds rewrite the prefix (forfeiting cache hits) while reclaiming almost nothing; continue the task instead of folding again unless pressure climbs further.`;
    }
    parts.push(line);
    if (ranges.length || protectedRanges.length) parts.push(formatRanges(ranges, protectedRanges));
  } else parts.push('Compressible ranges: none offered right now — context growth has not reached the compression-nudge threshold, so nothing is worth folding yet. Continue the task; the live table appears once growth arms the nudge.');
  if (uncovered) parts.push(uncovered);
  if (state.deadRefs?.length) parts.push(`DEAD REFS — ${state.deadRefs.length} ref(s) no longer back any visible or folded message (the client history no longer carries them — host-native compaction or a bulk rewrite). Ranges citing them can NEVER compress; target only the live refs listed above: ${deadSpans(state.deadRefs)}`);
  const destroyed = lastCause?.startsWith('substrate-destruction');
  if (failures >= 3) {
    const order = destroyed
      ? 'Last failures were attributed to substrate-destruction (an out-of-band history rewrite). The Compressible-ranges list above was re-derived from the CURRENT resent view: per the receipt, compress ONLY a range listed there — one substantial success clears this breaker. If no ranges are listed, continue the task without compressing.'
      : 'The Compressible-ranges list above was re-derived from the current view — the table is live; it is the earlier attempts that failed, not these ranges. Per the failure receipt: do not attempt to compress now; continue the task.';
    parts.push(`COMPRESS CIRCUIT BREAKER: ARMED — consecutiveFailures: ${failures} / 3. Disarms on one substantial compress (a trivial one that saves almost nothing does not count) or 10 min without further failures.\n${order}`);
  }
  if (lastCause?.startsWith('stale-ref')) parts.push(`FOLD BASE GENERATION MISMATCH — last compress failure: ${lastCause}. The refs that failed do not exist in this session's current ref space; the Compressible-ranges list above was re-derived from the current view — compress only ranges it lists. If refs keep failing, start a fresh conversation.`);
  if (destroyed && failures < 3) parts.push(`FOLD SUBSTRATE INVALID — last compress failure was attributed to ${lastCause}. The Compressible-ranges list above was re-derived from the current view; if folding a listed range fails again, start a fresh conversation — the folded base no longer matches what the client resends.`);
  storage(parts, ctx);
  return result();
}
