import { countMessageTokens, defaultCountTokens } from '#acp-kernel';
import { anthropicToCore, extractSystem, type AnthropicRequestBody } from '#acp-kernel/wire';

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

function measure(body: AnthropicRequestBody, learned: number | undefined, msgs = anthropicToCore(body).msgs) {
  let reserve = 0;
  let images = 0;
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
  const chars = msgs.reduce((sum, msg) => sum + (msg.text?.length ?? 0), 0);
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

// Claude Code path of billion-context 0.1.219 effectiveTokenCount (server.ts) and cache-ledger.ts.
export function createBudget() {
  // Send order is local to a live group; the membership probe follows the history across reloads.
  let cycle = 0;
  let needle: string | undefined, needleUpper = 0;
  let measured = 0;
  let lastUsage = 0;
  let usageUpper = 0;
  let stale = false;
  let credited = false;
  let outbound = 0;
  let overhead = 0;
  let model: unknown;
  const ratios: number[] = [];
  let factor = 1;
  let sample: { images: number; text: number } | undefined;
  let learned: { cost: number; at: number } | undefined;
  function save() {
    return { measured, lastUsage, usageUpper, stale, credited, outbound, overhead, model, ratios, factor, sample, learned,
      ...(needle && { needle, needleUpper }) };
  }
  function imageRate() {
    if (learned && Date.now() - learned.at <= 86_400_000) return learned.cost;
  }

  return {
    save,
    restore(data: ReturnType<typeof save>) {
      ({ measured, lastUsage, usageUpper, stale, credited, outbound, overhead, model, factor, sample, learned, needle, needleUpper = 0 } = data);
      ratios.push(...data.ratios);
    },
    /** A new send makes the usage anchor stale without erasing it (session.ts usageAnchorCycleStale). */
    sent(body: AnthropicRequestBody, loop = false) {
      const { upper, images, msgs } = measure(body, imageRate());
      const system = Array.isArray(body.system) ? body.system.map(b => b.text).join('\n') : body.system;
      if (body.model !== model) {
        model = body.model;
        ratios.length = 0;
        factor = 1;
      }
      // Wire estimates use one newline between blocks; thinking projection uses extractSystem.
      const tools = defaultCountTokens(JSON.stringify(body.tools ?? []));
      overhead = defaultCountTokens(extractSystem(body.system) ?? '') + tools;
      const wireOverhead = defaultCountTokens(system ?? '') + tools;
      const send = { cycle: ++cycle, outbound: upper + wireOverhead, sample: { images, text: textTokens(msgs, wireOverhead) } };
      // Only the initial relay stamps an estimate. A loop round with no
      // usage must not demote the previous reading (loop/core.ts).
      if (!loop) {
        outbound = send.outbound;
        stale = lastUsage > 0 && outbound > 0;
        credited = false;
        sample = send.sample;
      }
      return send;
    },
    // billion-context request-membership.ts: side_reply itself is not a
    // passthrough. When tool IDs exist, look for the latest remembered ID.
    resetMembership() {
      needle = undefined;
      needleUpper = 0;
    },
    member(ids: string[]) {
      if (!ids.length) return true;
      const member = !needle || ids.includes(needle);
      if (member || outbound >= (measured || needleUpper) / 4) {
        needle = ids.at(-1);
        needleUpper = outbound;
      }
      return member;
    },
    usage(tokens: number, send = { cycle, outbound, sample }) {
      if (!(tokens > 0) || send.cycle !== cycle) return false;
      ({ outbound, sample } = send);
      measured = lastUsage = tokens;
      usageUpper = outbound;
      stale = credited = false;
      if (!sample) return true;
      const { images, text } = sample;
      sample = undefined;
      if (images) {
        const per = (tokens - text) / images;
        if (per >= 1 && per <= 100_000) learned = { cost: learned ? (learned.cost + per) / 2 : per, at: Date.now() };
        return true;
      }
      const ratio = tokens / text;
      if (text < 2000 || ratio < 0.2 || ratio > 5) return true;
      ratios.push(ratio);
      if (ratios.length > 3) ratios.shift();
      if (ratios.length >= 2 && Math.max(...ratios) <= 2 * Math.min(...ratios)) {
        factor = Math.min(4, Math.max(0.25, ratios.reduce((a, b) => a + b) / ratios.length));
      }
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
    materialized() { credited = false; },
    /** Real tokens per locally counted one; 1 until measured. */
    factor: () => factor,
    baseline: () => measured,
    status: () => stale ? outbound : measured,
    count(body: AnthropicRequestBody, msgs = anthropicToCore(body).msgs) {
      const { upper, reserve } = measure(body, imageRate(), msgs);
      if (measured) projectThinking(msgs, measured, overhead, reserve, body.model === model ? factor : 1);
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
      const tokenCount = outbound ? Math.min(outbound, upper) : 0;
      return { tokenCount, tokenCountSource: 'estimate' as const };
    },
  };
}
