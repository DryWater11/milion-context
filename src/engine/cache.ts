import { buildCacheReport } from '#acp-kernel';

/** What one reply cost: all input tokens, those read from the cache, and the price paid for the rest in input tokens. */
export type Reply = { at: number; sampleId: string; input: number; cached: number; paid: number };
type Fold = { at: number; blocks: string[]; removed?: number; summary?: number };

const count = (value: unknown) => typeof value === 'number' ? value : 0;

/** Undefined when upstream reports no cache use: that is unknown, not a miss. */
export function readUsage(usage: Record<string, unknown>) {
  const details = usage.input_tokens_details as Record<string, unknown> | undefined;
  const read = details?.cached_tokens;
  if (typeof read === 'number' && typeof usage.input_tokens === 'number' && usage.input_tokens > 0) {
    // pi's Responses reader includes writes in input_tokens. Only add the 1.25× price premium.
    return { input: usage.input_tokens, cached: read, paid: usage.input_tokens - read + 0.25 * count(details?.cache_write_tokens) };
  }
  if (typeof usage.cache_read_input_tokens !== 'number') return;
  const cached = usage.cache_read_input_tokens, fresh = count(usage.input_tokens), written = count(usage.cache_creation_input_tokens);
  const input = cached + fresh + written;
  if (!input) return;
  const hour = count((usage.cache_creation as Record<string, unknown> | null | undefined)?.ephemeral_1h_input_tokens);
  return { input, cached, paid: fresh + 1.25 * (written - hour) + 2 * hour };
}

/** Prices relative to input: Anthropic 2026-12-26 and pi-ai 1.11.0 dist/providers/data/openai-codex.json.
 * Codex uses base rates only, not the tier above 272000 input tokens. */
function readPrice(model: string) {
  if (/gpt-6\.[123](?!\d)/.test(model)) return 0.05;
  if (/(fable|mythos)-5-[12](?!\d)/.test(model)) return 0.025;
  if (/(opus|sonnet)-5-[56](?!\d)/.test(model)) return 0.05;
  return 0.1;
}

function outputPrice(model: string) {
  return /gpt-5\.6-(luna|terra)\b/.test(model) ? 6 : 5;
}

/** Splits the misses and prices each fold with the kernel's own report. `paybacks` follows the order of `folds`. */
export function cacheReport(replies: Reply[], folds: Fold[], model: string) {
  if (!replies.length) return;
  const sum = (key: 'input' | 'cached' | 'paid', of = replies) => of.reduce((n, r) => n + r[key], 0);
  const input = sum('input'), missed = input - sum('cached');
  const priced = folds.filter(f => f.removed && f.blocks.length);
  // The empty first sample makes the first prompt new content. The half millisecond keeps
  // a fold behind the reply that asked for it.
  const report = buildCacheReport([{ at: 0, input: 0, cached: 0 }, ...replies],
    priced.map(f => ({ at: f.at + 0.5, tokensCompressed: f.removed!, summaryTokens: f.summary })),
    { priceProfile: { w: missed ? sum('paid') / missed : 1.25, r: readPrice(model), q: outputPrice(model) } });
  // The kernel sorts folds of the same time by size.
  const order = priced.toSorted((a, b) => a.at - b.at || a.removed! - b.removed!);
  const economics = new Map(order.map((f, i) => [f, report.folds[i]!]));
  const paybacks = folds.map(f => {
    const e = economics.get(f);
    // Before a reply has used the fold, the kernel would call it paid back.
    if (!e || e.hPct === null || e.breakevenTurns === null) return;
    return { cost: Math.max(0, Math.round(e.oneTimeCostUnits)), saving: Math.round(e.perTurnSavingUnits),
      needed: Math.ceil(e.breakevenTurns), after: e.requestsAfter };
  });
  const share = (tokens: number) => tokens / input * 100;
  const { totals } = report;
  const rounds = Map.groupBy(replies, r => r.sampleId);
  return { paybacks, hits: new Map([...rounds].map(([id, of]) => [id, sum('cached', of) / sum('input', of) * 100])),
    totals: { hit: share(totals.cached), fresh: share(totals.newContent), folds: share(totals.compRepay), other: share(totals.ttlRepay) } };
}
