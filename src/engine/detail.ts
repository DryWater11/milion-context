import { defaultCountTokens, resolveBlockSpan } from '#acp-kernel';
import { cacheReport } from './cache.ts';
import { coverage, expandStored } from './restore.ts';
import type { Session } from './session.ts';

export function savedDetail({ state, analysis, archive, budget, contentStore }: Session, blockId?: string) {
  if (blockId) {
    const blocks = new Map(state.blocks.map(b => [b.blockId, b]));
    const root = blocks.get(blockId);
    if (!root) return null;
    const messages = new Map<string, string>();
    const seen = new Set<string>();
    function collect(id: string) {
      const block = blocks.get(id);
      if (!block || seen.has(id)) return;
      seen.add(id);
      // Capture sees only messages still visible at the fold. A pure merge has no archive of its own.
      const view = archive.blocks[id]?.full;
      if (view?.count && view.text) {
        const full = view.count === block.effectiveMessageIds.length;
        const ids = full ? block.effectiveMessageIds : block.directMessageIds;
        const text = contentStore ? expandStored(view, block, [], contentStore) : view.text;
        // Interleave records from different archives. Role labels can also occur inside message text.
        let parts = [text];
        if ((!full || id !== blockId) && view.count > 1) {
          parts = text.split(/\n\n(?=\[(?:user|assistant|system|tool)(?: • [^\n]+)?\]\n)/);
          if (parts.length !== view.count) parts = text.split(/\n\n(?=\[[^\n]+\]\n<acp [^\n]*>m\d+<\/acp>)/);
          if (parts.length !== view.count) parts = [text];
        }
        ids.slice(0, view.count).forEach((raw, i) => messages.set(raw, parts[i] ?? ''));
        if (full) return;
      }
      for (const child of block.directBlockIds) collect(child);
    }
    collect(blockId);
    const { ids } = coverage(state, root);
    const order = [...new Set(ids.length === root.effectiveMessageIds.length ? ids.map(id => id.raw) : root.effectiveMessageIds)];
    const parts = order.map(id => messages.get(id)).filter(Boolean);
    if (!parts.length) return null;
    if (order.some(id => !messages.has(id))) parts.unshift('Some original messages are missing.');
    return new TextEncoder().encode(parts.join('\n\n'));
  }
  const { usage: samples, folds, replies } = analysis.save();
  const ids = new Set(state.blocks.map(b => b.blockId));
  const events = folds.map(({ at, value, sampleId, blockIds }) => ({ at, value, sampleId, blocks: blockIds?.filter(id => ids.has(id)) ?? [] }));
  const legacy = folds.some(f => !f.blockIds);
  // A fork inherits blocks but not samples. Older folds may also have fallen off the saved chart.
  const first = samples.findLast(s => s.at <= (events[0]?.at ?? 0))?.at ?? 0;
  const blocks = state.blocks.toSorted((a, b) => a.createdAt - b.createdAt).map(b => {
    // Older saves only have creation times, which stay unchanged on a rewrite.
    if (legacy && b.createdAt >= first) {
      const i = folds.findIndex(f => f.at >= b.createdAt);
      if (i >= 0 && !folds[i]!.blockIds) events[i]!.blocks.push(b.blockId);
    }
    return { id: b.blockId, topic: b.topic, summary: b.summary, active: b.active, before: b.compressedTokens,
      after: defaultCountTokens(b.summary), at: b.createdAt, tier: b.tier, merged: b.directBlockIds,
      ...resolveBlockSpan(b, state.messageRefs.byRaw) };
  });
  const report = cacheReport(replies, events.map((e, i) => ({ ...e, removed: folds[i]!.removed, summary: folds[i]!.summary })),
    typeof budget.save().model === 'string' ? budget.save().model as string : '');
  // Match the initial upstream round, before a fold can shrink later rounds.
  // This also corrects historical retry estimates without rewriting session files.
  const inputs = new Map<string, number>();
  for (const r of replies) if (!inputs.has(r.sampleId)) inputs.set(r.sampleId, r.input);
  const chart = samples.map(s => {
    const id = s.sampleId ?? '';
    const input = inputs.get(id);
    return { ...s, value: input ?? s.value, ...(input === undefined && { estimated: true }), hit: report?.hits.get(id) };
  });
  return { samples: chart, blocks, cache: report?.totals, scale: budget.factor(),
    folds: events.map((e, i) => ({ ...e, priced: !!folds[i]!.removed && !!e.blocks.length, payback: report?.paybacks[i] })) };
}
