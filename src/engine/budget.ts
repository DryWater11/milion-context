import { createHash } from 'node:crypto';
import { countMessageTokens, defaultCountTokens } from '#acp-kernel';
import { anthropicToCore, extractSystem, hashId, responsesToCore, type AnthropicRequestBody, type ResponsesRequestBody } from '#acp-kernel/wire';

// Pixel reserve from billion-context 0.1.219, src/image-tokens.ts. Only read headers, never decode pixels.
export function dimensions(data: string): [number, number] | undefined {
  const b = Buffer.from(data.slice(0, 64), 'base64');
  if (b.length >= 24 && b.readUInt32BE() === 0x89504e47) return [b.readUInt32BE(16), b.readUInt32BE(20)];
  if (b.length >= 10 && b.toString('ascii', 0, 3) === 'GIF') return [b.readUInt16LE(6), b.readUInt16LE(8)];
  if (b.length >= 26 && b.toString('ascii', 0, 2) === 'BM') {
    const size = b.readUInt32LE(14);
    if (size === 12) return [b.readUInt16LE(18), b.readUInt16LE(20)];
    if (size >= 40) return [b.readInt32LE(18), Math.abs(b.readInt32LE(22))];
  }
  if (b.length >= 30 && b.toString('ascii', 0, 4) === 'RIFF' && b.toString('ascii', 8, 12) === 'WEBP') {
    const format = b.toString('ascii', 12, 16);
    if (format === 'VP8X') return [1 + b.readUIntLE(24, 3), 1 + b.readUIntLE(27, 3)];
    if (format === 'VP8L' && b[20] === 0x2f) return [1 + (b.readUInt16LE(21) & 16383), 1 + ((b.readUInt32LE(21) >>> 14) & 16383)];
    if (format === 'VP8 ' && b.readUIntBE(23, 3) === 0x9d012a) return [b.readUInt16LE(26) & 16383, b.readUInt16LE(28) & 16383];
  }
  if (b[0] !== 0xff || b[1] !== 0xd8) return;
  const jpeg = Buffer.from(data.slice(0, 350_000), 'base64');
  for (let i = 2; i + 4 <= jpeg.length;) {
    const marker = jpeg.readUInt8(i + 1);
    if (jpeg[i] !== 0xff || marker === 0xff) { i++; continue; }
    if (marker === 1 || (marker >= 0xd0 && marker <= 0xd9)) { i += 2; continue; }
    const size = jpeg.readUInt16BE(i + 2);
    if (marker === 0xda || size < 2) return;
    if (marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker)) {
      if (i + 9 <= jpeg.length) return [jpeg.readUInt16BE(i + 7), jpeg.readUInt16BE(i + 5)];
      return;
    }
    i += 2 + size;
  }
}

function imageCost(source: unknown): number | undefined {
  const src = source as { type?: string; data?: unknown; url?: unknown } | null;
  let data: string;
  if (src?.type === 'base64' && typeof src.data === 'string') data = src.data;
  else if (src?.type === 'url' && typeof src.url === 'string') {
    const start = src.url.indexOf('base64,');
    if (!src.url.startsWith('data:') || start < 0) return 4096;
    data = src.url.slice(start + 7);
  } else return;
  const [width, height] = dimensions(data) ?? [0, 0];
  if (width <= 0 || height <= 0) return 16_384;
  const scale = Math.max(1, 768 / Math.min(width, height));
  const cap = Math.min(1, 2048 / (Math.max(width, height) * scale));
  return 85 + 170 * Math.ceil(width * scale * cap / 512) * Math.ceil(height * scale * cap / 512);
}

type Messages = ReturnType<typeof anthropicToCore>['msgs'];

type Request = AnthropicRequestBody | ResponsesRequestBody;
export function isResponses(body: Request): body is ResponsesRequestBody {
  return !Array.isArray(body.messages);
}

export function encryptedTokens(data: string) {
  return Math.ceil(data.length / 4);
}

export function reasoningText(item: { content?: unknown; summary?: unknown }) {
  const readable = (parts: unknown, type: string) => Array.isArray(parts)
    ? (parts as { type: string; text?: string }[]).filter(p => p.type === type && p.text).map(p => p.text).join('\n') : '';
  return readable(item.content, 'reasoning_text') || readable(item.summary, 'summary_text');
}

export function responseImages(parts: unknown) {
  let tokens = 0, count = 0;
  if (Array.isArray(parts)) for (const part of parts as { type: string; image_url?: string }[]) {
    if (part.type !== 'input_image') continue;
    tokens += imageCost({ type: 'url', url: part.image_url }) ?? 4096;
    count++;
  }
  return { tokens, count };
}

// The converter uses JSON for array results. Pixel costs are reserved separately;
// base64 must not also count as text or trigger large-result storage.
export function responseWire(body: ResponsesRequestBody, counts = new Map<string, number>()) {
  const wire = responsesToCore(body);
  for (const m of wire.msgs) {
    const raw = m.rawResponsesItem as { encrypted_content?: string; content?: unknown; summary?: unknown } | undefined;
    const item = Array.isArray(body.input) && m.wireIndex !== undefined ? body.input[m.wireIndex] : undefined;
    // Recount duplicates across hidden rounds too. pi normalizes the call part
    // on a model switch; the separate Responses item id can disappear entirely.
    let base = m.id.replace(/^(h_[a-f0-9]{16})_\d+$/, '$1');
    const callId = item?.call_id;
    const paired = typeof callId === 'string';
    if (paired) {
      const call = callId.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 64).replace(/_+$/, '');
      base += `:${hashId(call)}`;
    }
    const n = counts.get(base) ?? 0;
    counts.set(base, n + 1);
    m.id = n ? `${base}${paired ? ':' : '_'}${n}` : base;
    if (m.contentType === 'reasoning' && raw?.encrypted_content) {
      if (!reasoningText(raw)) {
        // Keep the converter's opaque id, not its hash as visible reasoning text.
        m.text = '';
      }
      m.thinkingSignature = raw.encrypted_content;
      m.thinkingTokens = encryptedTokens(raw.encrypted_content);
    }
    if (m.contentType !== 'tool-result') continue;
    const parts = (m.rawResponsesItem as { output?: unknown })?.output;
    if (Array.isArray(parts)) m.text = (parts as { type: string; text?: string }[])
      .map(p => p.type === 'input_image' ? '[image]' : p.text ?? JSON.stringify(p)).join('\n');
  }
  return wire;
}

// Bounds use wire estimates, never the measured shares they are used to check.
function upperCost(m: Messages[number]) {
  return (m.text?.length ?? 0) + (m.rawResponsesItem && m.thinkingSignature ? encryptedTokens(m.thinkingSignature) : 0);
}

function measure(body: Request, learned: number | undefined, msgs?: Messages) {
  let reserve = 0;
  let images = 0;
  if (isResponses(body)) {
    if (Array.isArray(body.input)) for (const item of body.input) {
      const parts = item.type === 'function_call_output' || item.type === 'custom_tool_call_output' ? item.output : item.content;
      const cost = responseImages(parts);
      reserve += cost.tokens;
      images += cost.count;
    }
    msgs ??= responseWire(body).msgs;
  } else {
    msgs ??= anthropicToCore(body).msgs;
    for (const { content } of body.messages) {
      if (!Array.isArray(content)) continue;
      for (const block of content) {
        if (block.type === 'image') {
          reserve += imageCost(block.source) ?? 0;
          images++;
        } else if (block.type === 'redacted_thinking') {
          reserve += Math.ceil(block.data.length / 4);
          images++;
        } else if (block.type === 'tool_result' && Array.isArray(block.content)) {
          for (const part of block.content) {
            if (part.type === 'text') continue;
            reserve += imageCost(part.source) ?? Math.ceil(JSON.stringify(part).length / 4);
            images++;
          }
        }
      }
    }
  }
  const chars = msgs.reduce((sum, msg) => sum + upperCost(msg), 0);
  if (learned !== undefined && images) reserve = Math.min(learned * images, 15 * reserve);
  return { upper: chars + reserve, images, reserve, msgs };
}

function textTokens(msgs: Messages, overhead: number) {
  return msgs.reduce((sum, msg) => sum + countMessageTokens(msg, defaultCountTokens), overhead);
}

// server/budget.ts projectThinkingMass: attribute unexplained billed input only to opaque thinking.
function projectThinking(msgs: Messages, tokens: number, overhead: number, reserve: number, factor: number) {
  const hidden = msgs.filter(m => m.contentType === 'reasoning' && m.thinkingSignature && !m.text?.trim());
  if (!hidden.length) return;
  const gap = Math.round((tokens - reserve) / factor - textTokens(msgs, overhead));
  if (gap <= 0) return;
  const length = hidden.reduce((total, m) => total + m.thinkingSignature!.length, 0);
  let remaining = gap;
  for (const m of hidden) {
    m.thinkingTokens = m === hidden.at(-1) ? remaining : Math.floor(gap * m.thinkingSignature!.length / length);
    remaining -= m.thinkingTokens;
  }
}

// A readable summary can repeat across different encrypted items. Match the
// ciphertext, not its summary-derived core id, without retaining the payload.
function* reasoningItems(msgs: Messages) {
  const occurrences = new Map<string, number>();
  for (const m of msgs) {
    const item = m.rawResponsesItem as { id?: string; type?: string } | undefined;
    if (item?.type !== 'reasoning') continue;
    const hash = createHash('sha256').update(item.id ?? '').update('\0').update(m.thinkingSignature ?? m.text ?? '').digest('hex');
    const index = occurrences.get(hash) ?? 0;
    occurrences.set(hash, index + 1);
    yield { m, id: item.id, key: `${hash}:${index}`, length: m.thinkingSignature?.length ?? 0 };
  }
}

function removedReasoning(report: unknown) {
  const ids = new Set<string>();
  if (Array.isArray(report)) for (const entry of report as Record<string, unknown>[]) {
    if (entry?.type === 'reasoning' && entry.action === 'removed' && typeof entry.id === 'string' && entry.id
      && typeof entry.reason === 'string') ids.add(entry.id);
  }
  return ids;
}

type Shares = ReadonlyMap<string, number | null>;

function responseThinking(msgs: Messages, overhead: number, reserve: number) {
  const items = Array.from(reasoningItems(msgs), ({ id, key, length, m }) => ({ id, key, length, index: m.wireIndex!,
    text: defaultCountTokens(m.text ?? ''), upper: upperCost(m), estimate: countMessageTokens(m) }));
  if (!items.length) return;
  const visible = msgs.reduce((sum, m) => sum + defaultCountTokens(m.text ?? ''), overhead);
  function excluded(shares?: Shares) {
    const indices = new Set<number>();
    let upper = 0, text = 0;
    for (const item of items) if (shares?.get(item.key) === null) {
      indices.add(item.index);
      upper += item.upper;
      text += item.estimate;
    }
    return { indices, upper, text };
  }
  function allocate(tokens: number, factor: number, removed: Set<string>, previous?: Shares) {
    const shares = new Map<string, number | null>();
    let billedText = visible;
    const kept = items.filter(item => {
      if (!item.id || !removed.has(item.id)) return item.length > 0;
      shares.set(item.key, null); // Distinguish a removed summary from a kept item with zero encrypted overhead.
      billedText -= item.text;
      return false;
    });
    if (!(tokens > 0)) {
      for (const item of kept) {
        const prior = previous?.get(item.key);
        if (prior != null) shares.set(item.key, prior);
      }
      return shares.size ? shares : undefined;
    }
    const length = kept.reduce((sum, item) => sum + item.length, 0);
    const gap = Math.max(0, Math.round((tokens - reserve) / factor - billedText));
    let remaining = gap;
    for (const item of kept) {
      const share = item === kept.at(-1) ? remaining : Math.floor(gap * item.length / length);
      shares.set(item.key, share);
      remaining -= share;
    }
    return shares.size ? shares : undefined;
  }
  function estimate(text: number, factor: number, shares?: Shares) {
    // The sample already excludes removed items. Replace only the opaque part
    // of retained items for which the last reply supplied a better size.
    for (const item of items) {
      const share = shares?.get(item.key);
      if (share != null) text += share - (item.estimate - item.text);
    }
    return Math.round(text * factor + reserve);
  }
  return { allocate, excluded, estimate };
}

// Claude Code path of billion-context 0.1.219 effectiveTokenCount (server.ts) and cache-ledger.ts.
export function createBudget() {
  // Send order is local to a live group; the membership probe follows the history across reloads.
  let cycle = 0;
  let pending: ReturnType<typeof responseThinking>;
  let shares: Shares | undefined;
  let membership: { full: number; projection: NonNullable<typeof pending> } | undefined;
  const removed = new WeakSet<Messages[number]>();
  let needle: string | undefined, needleUpper = 0;
  let measured = 0;
  let lastUsage = 0;
  let usageUpper = 0;
  let stale = false;
  let credited = false;
  let outbound = 0;
  let codexEstimate: number | undefined;
  let overhead = 0;
  let model: unknown;
  const ratios: number[] = [];
  let factor = 1;
  let sample: { images: number; text: number } | undefined;
  let learned: { cost: number; at: number } | undefined;
  function save() {
    return { measured, lastUsage, usageUpper, stale, credited, outbound, codexEstimate, overhead, model, ratios, factor, sample, learned,
      ...(needle && { needle, needleUpper }) };
  }
  function learn(tokens: number, { images, text }: { images: number; text: number }) {
    if (images) {
      const per = (tokens - text) / images;
      if (per >= 1 && per <= 100_000) learned = { cost: learned ? (learned.cost + per) / 2 : per, at: Date.now() };
      return;
    }
    const ratio = tokens / text;
    if (text < 2000 || ratio < 0.2 || ratio > 5) return;
    ratios.push(ratio);
    if (ratios.length > 3) ratios.shift();
    if (ratios.length >= 2 && Math.max(...ratios) <= 2 * Math.min(...ratios)) {
      factor = Math.min(4, Math.max(0.25, ratios.reduce((a, b) => a + b) / ratios.length));
    }
  }
  function imageRate() {
    if (learned && Date.now() - learned.at <= 86_400_000) return learned.cost;
  }

  function refreshThinking(msgs: Messages) {
    let excluded = 0;
    for (const { m, key } of reasoningItems(msgs)) {
      const share = shares?.get(key);
      if (share === null) {
        removed.add(m);
        excluded += upperCost(m);
      } else removed.delete(m);
      if (m.thinkingSignature) m.thinkingTokens = share === null ? 0 : share ?? encryptedTokens(m.thinkingSignature);
    }
    return excluded;
  }

  return {
    save, refreshThinking,
    get excludedIndices() { return pending?.excluded(shares).indices; },
    get thinking() { return shares; },
    set thinking(value: typeof shares) { shares = value; },
    isRemoved: (m: Messages[number]) => removed.has(m),
    // A tagged view may still have the pre-reply estimate. Never alter the replay copy.
    forCompression(msgs: Messages, sources?: ReadonlyMap<string, Messages[number]>) {
      if (sources?.size === 0) return msgs;
      return msgs.map(m => {
        const source = sources ? sources.get(m.id) : m;
        if (!source) return m;
        if (removed.has(source)) return { ...m, text: '', thinkingTokens: 0 };
        return source.thinkingTokens === m.thinkingTokens ? m : { ...m, thinkingTokens: source.thinkingTokens };
      });
    },
    restore(data: ReturnType<typeof save>) {
      membership = pending = shares = undefined;
      ({ measured, lastUsage, usageUpper, stale, credited, outbound, codexEstimate, overhead, model, factor, sample, learned, needle, needleUpper = 0 } = data);
      ratios.push(...data.ratios);
    },
    /** A new send makes the usage anchor stale without erasing it (session.ts usageAnchorCycleStale). */
    sent(body: Request, loop = false) {
      const wire = isResponses(body) ? responseWire(body) : undefined;
      const { upper, images, msgs, reserve } = measure(body, imageRate(), wire?.msgs);
      const systemParts = isResponses(body) ? wire!.systemParts.join('\n\n') : body.system;
      const system = Array.isArray(systemParts) ? systemParts.map(b => b.text).join('\n') : systemParts;
      if (body.model !== model) {
        model = body.model;
        ratios.length = 0;
        factor = 1;
      }
      // Wire estimates use one newline between blocks; thinking projection uses extractSystem.
      const extra = isResponses(body) && Array.isArray(body.input)
        ? body.input.flatMap(item => item.type === 'additional_tools' && Array.isArray(item.tools) ? item.tools as unknown[] : []) : [];
      const tools = defaultCountTokens(JSON.stringify([...(body.tools ?? []), ...extra]));
      overhead = defaultCountTokens(extractSystem(systemParts) ?? '') + tools;
      const wireOverhead = defaultCountTokens(system ?? '') + tools;
      pending = wire ? responseThinking(msgs, overhead, reserve) : undefined;
      const excluded = pending?.excluded(shares);
      const send = { cycle: ++cycle, outbound: upper + wireOverhead - (excluded?.upper ?? 0),
        sample: { images, text: textTokens(msgs, wireOverhead) - (excluded?.text ?? 0) } };
      // Only the initial relay stamps an estimate. A loop round with no
      // usage must not demote the previous reading (loop/core.ts).
      if (!loop) {
        membership = undefined;
        outbound = send.outbound;
        stale = lastUsage > 0 && outbound > 0;
        // A retry may never get a bill. Count the folded wire copy, not one token
        // per character; reuse known reasoning shares without training on estimates.
        codexEstimate = wire ? Math.min(outbound, pending?.estimate(send.sample.text, factor, shares)
          ?? Math.round(send.sample.text * factor + reserve)) : undefined;
        credited = false;
        sample = send.sample;
      }
      return send;
    },
    resetUsage() {
      // The previous branch's bill is not an anchor for this branch.
      measured = lastUsage = usageUpper = outbound = 0;
      codexEstimate = undefined;
      credited = stale = false;
      sample = undefined;
    },
    // billion-context request-membership.ts: side_reply itself is not a
    // passthrough. When tool IDs exist, look for the latest remembered ID.
    resetMembership() {
      membership = undefined;
      needle = undefined;
      needleUpper = 0;
    },
    member(ids: string[]) {
      if (!ids.length) return true;
      const member = !needle || ids.includes(needle);
      if (member || outbound >= (measured || needleUpper) / 4) {
        needle = ids.at(-1);
        needleUpper = outbound;
        if (pending) membership = { full: outbound + pending.excluded(shares).upper, projection: pending };
      }
      return member;
    },
    usage(tokens: number, send = { cycle, outbound, sample }, transformations?: unknown) {
      if (send.cycle !== cycle) return false;
      const report = removedReasoning(transformations);
      if (!(tokens > 0) && !(pending && report.size)) return false;
      const previous = pending?.excluded(shares);
      shares = pending?.allocate(tokens, factor, report, shares);
      if (pending && previous) {
        const excluded = pending.excluded(shares);
        send.outbound += previous.upper - excluded.upper;
        if (send.sample) send.sample.text += previous.text - excluded.text;
        if (membership) needleUpper = membership.full - membership.projection.excluded(shares).upper;
        if (!(tokens > 0)) {
          if (!lastUsage || stale || send.sample === sample) {
            ({ outbound, sample } = send);
            if (sample) codexEstimate = Math.min(outbound, pending.estimate(sample.text, factor, shares));
          }
          return true;
        }
      }
      ({ outbound, sample } = send);
      codexEstimate = undefined;
      measured = lastUsage = tokens;
      usageUpper = outbound;
      stale = credited = false;
      // The unexplained input already goes to encrypted thinking. It cannot
      // independently calibrate either pixels or visible text on this send.
      if (sample && !shares) learn(tokens, sample);
      sample = undefined;
      return true;
    },
    /** Until the fold reaches the wire, the last report still includes the removed text. */
    credit(tokens: number) {
      if (!(tokens > 0)) return;
      cycle++;
      sample = undefined;
      if (measured > 0) {
        measured = Math.max(0, measured - tokens);
        credited = true;
      }
    },
    materialized() {
      // Later rounds no longer carry the history used for the membership probe.
      membership = undefined;
      credited = false;
    },
    /** Real tokens per locally counted one; 1 until measured. */
    factor: () => factor,
    baseline: () => measured,
    status: () => credited ? measured : codexEstimate ?? (stale ? outbound : measured),
    count(body: Request, messages?: Messages) {
      const { upper: estimate, reserve, msgs } = measure(body, imageRate(), messages);
      let upper = estimate;
      if (isResponses(body)) upper -= refreshThinking(msgs);
      else if (measured) projectThinking(msgs, measured, overhead, reserve, body.model === model ? factor : 1);
      if (credited) return { tokenCount: measured, tokenCountSource: 'usage' as const };
      const impossible = measured > 0 && usageUpper > 0 && upper >= measured * 8
        && upper >= usageUpper * 8 && upper - measured > 25_000;
      const clipped = measured > 0 && outbound >= 500_000 && outbound >= 16 * measured;
      // An impossible anchor excludes only the primary reading. A stale cycle or
      // clipped report excludes both. Estimate-only sends have no usage grade.
      if (!stale && !clipped) {
        if (!impossible && measured > 0) return { tokenCount: measured, tokenCountSource: 'usage' as const };
        if (lastUsage > 0) return { tokenCount: lastUsage, tokenCountSource: 'usage' as const };
      }
      // Without a usable report, cap the previous send by the current history.
      const tokenCount = Math.min(codexEstimate ?? outbound, upper);
      return { tokenCount, tokenCountSource: 'estimate' as const };
    },
  };
}
