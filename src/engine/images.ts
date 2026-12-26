// Anthropic path ported from billion-context 0.1.219 image-rescale.ts.
import { createHash } from 'node:crypto';
import { setImmediate } from 'node:timers/promises';
import { parseDataUrl, type AnthropicWireMessage, type BiliMessage, type ResponsesRequestBody, type ResponseInputItem, type ResponseContentPart } from '#acp-kernel/wire';
import type { CompressionState } from '#acp-kernel';
import { dimensions } from './budget.ts';
import { images } from './restore.ts';
import type { Store } from './session.ts';

const edge = 1600, trigger = 100 * 1024, limit = 64 * 1024 * 1024;
const kb = (bytes: number) => Math.round(bytes / 1024);
const digest = (data: Buffer | string) => createHash('sha256').update(data).digest('hex');
type Mime = 'image/png' | 'image/jpeg' | 'image/bmp';

async function encode(mime: Mime, data: string, bytes: number) {
  // eslint-disable-next-line no-restricted-syntax -- load the codec only after an image passes the gate.
  const { Jimp } = await import('jimp');
  const image = await Jimp.read(Buffer.from(data, 'base64')).catch(() => undefined);
  if (!image) return;
  const { width, height } = image;
  const scale = Math.min(1, edge / Math.max(width, height));
  if (scale === 1 && bytes <= trigger) return;
  const w = Math.max(1, Math.round(width * scale)), h = Math.max(1, Math.round(height * scale));
  if (w !== width || h !== height) image.resize({ w, h });
  const out = mime === 'image/jpeg' ? await image.getBuffer(mime, { quality: 80 }) : await image.getBuffer(mime);
  if (out.length >= bytes * 0.8) return;
  const head = `[bili][resized] 本图已降采样/downsampled: now ${w}×${h} (${kb(out.length)}KB), original ${width}×${height} (${kb(bytes)}KB)`;
  const ratio = (bytes / out.length).toFixed(1);
  return { data: out.toString('base64'), note: (ref: string) => `${head}. (≈${ratio}×) Call acp_read_original_image("${ref}") to read the original when full-resolution detail matters (small text, colors, alignment). 需要原分辨率细节时调用该工具读取原图,按需读取。` };
}

type Pending = ReturnType<typeof encode>;
const cache = new Map<string, { pending: Pending; size: number }>();
let retained = 0;
function trim() {
  for (const [key, entry] of cache) {
    if (cache.size <= 512 && retained <= limit) break;
    if (cache.size <= 512 && !entry.size) continue;
    cache.delete(key);
    retained -= entry.size;
  }
}

function resize(type: unknown, data: string) {
  const name = typeof type === 'string' ? type.trim().toLowerCase() : 'image/png';
  const mime = name === 'image/jpg' ? 'image/jpeg' : name;
  if (mime !== 'image/png' && mime !== 'image/jpeg' && mime !== 'image/bmp') return;
  const bytes = Math.floor(data.length / 4) * 3 - (data.endsWith('==') ? 2 : data.endsWith('=') ? 1 : 0);
  if (bytes <= trigger && Math.max(...(dimensions(data) ?? [0])) <= edge) return;
  const key = digest(`${mime}:${edge}:${data}`);
  const hit = cache.get(key);
  if (hit) return hit.pending;
  const entry = { pending: encode(mime, data, bytes), size: 0 };
  entry.pending = entry.pending.then(result => {
    // Count only completed payloads that haven't already been evicted.
    if (result && cache.get(key) === entry) {
      if (result.data.length > limit) cache.delete(key);
      else {
        entry.size = result.data.length;
        retained += entry.size;
        trim();
      }
    }
    return result;
  }, error => {
    if (cache.get(key) === entry) cache.delete(key);
    throw error;
  });
  cache.set(key, entry);
  trim();
  return entry.pending;
}

type Part = { type: string; text?: unknown; source?: unknown; content?: unknown };
function restored(parts: Part[], data: string) {
  return parts.some(part => typeof part?.text === 'string' && part.text.split(/\r?\n/).some(line =>
    /^Billion original image receipt v1 sha256=[a-f0-9]{64}$/.test(line) && line.endsWith(digest(Buffer.from(data, 'base64')))));
}

// Prepare before touching live session state. The wire codec carries raw blocks by
// identity, so each round can project only surviving images with their current refs.
export async function prepareImages(messages: AnthropicWireMessage[], disconnected: () => boolean) {
  const readers = new Set<string>();
  const copies = new Map<Part, { block: Part; note: (ref: string) => string }>();
  for (const message of messages) {
    if (!Array.isArray(message.content)) continue;
    for (const block of message.content) {
      if (block.type === 'tool_use' && block.name === 'acp_read_original_image') readers.add(block.id);
      if (message.role !== 'user' || (block.type === 'tool_result' && readers.has(block.tool_use_id))) continue;
      const nested = block.type === 'tool_result' && Array.isArray(block.content);
      const parts = (nested ? block.content : [block]) as Part[];
      for (const part of parts) {
        if (part?.type !== 'image') continue;
        const src = part.source as { type?: unknown; data?: unknown; media_type?: unknown } | undefined;
        if (src?.type !== 'base64' || typeof src.data !== 'string' || (nested && restored(parts, src.data))) continue;
        const pending = resize(src.media_type, src.data);
        if (!pending) continue;
        const small = await pending;
        // Let queued socket closes run between CPU-bound encodes.
        await setImmediate();
        if (disconnected()) return;
        if (small) copies.set(part, { block: { ...part, source: { ...src, data: small.data } }, note: small.note });
      }
    }
  }
  return (view: BiliMessage[], refs: Record<string, string>) => view.flatMap((m): BiliMessage[] => {
    const raw = m.rawAnthropicBlock as Part | undefined;
    if (!raw || m.toolName === 'acp_read_original_image') return [m];
    const ref = refs[m.id];
    if (!ref || !/^m\d{5,}$/.test(ref)) return [m];
    if (raw.type === 'tool_result' && Array.isArray(raw.content)) {
      const content = (raw.content as Part[]).flatMap(part => {
        const copy = copies.get(part);
        return copy ? [copy.block, { type: 'text', text: copy.note(ref) }] : [part];
      });
      if (content.length !== raw.content.length) return [{ ...m, rawAnthropicBlock: { ...raw, content } }];
    }
    const copy = copies.get(raw);
    if (!copy) return [m];
    return [{ ...m, rawAnthropicBlock: copy.block }, { id: `acp_imgnote_${m.id}`, role: m.role, contentType: 'text', text: copy.note(ref) }];
  });
}

// Only notes produced by projection may accompany a rewritten result.
export const resizeNotes = new WeakSet<ResponseContentPart>();

export async function prepareResponseImages(input: ResponsesRequestBody['input'], disconnected: () => boolean) {
  const copies = new Map<ResponseContentPart, NonNullable<Awaited<Pending>>>();
  if (typeof input === 'string') return;
  for (const item of input) {
    const parts = item.type === 'function_call_output' || item.type === 'custom_tool_call_output' ? item.output
      : item.role === 'user' ? item.content : undefined;
    if (!Array.isArray(parts)) continue;
    for (const part of parts as ResponseContentPart[]) {
      if (part.type !== 'input_image' || typeof part.image_url !== 'string') continue;
      const data = parseDataUrl(part.image_url);
      if (!data || restored(parts as Part[], data.base64)) continue;
      const pending = resize(data.mediaType, data.base64);
      if (!pending) continue;
      const small = await pending;
      await setImmediate();
      if (disconnected()) return;
      if (small) copies.set(part, small);
    }
  }
  return (view: BiliMessage[], refs: Record<string, string>) => view.map(m => {
    const raw = m.rawResponsesItem as ResponseInputItem | undefined;
    const ref = refs[m.id];
    if (!raw || !ref || m.toolName === 'acp_read_original_image') return m;
    const field = raw.type === 'function_call_output' || raw.type === 'custom_tool_call_output' ? 'output' : 'content';
    const parts = m.rawResponseImagePart ? [m.rawResponseImagePart] : raw[field];
    if (!Array.isArray(parts)) return m;
    const projected = (parts as ResponseContentPart[]).flatMap(part => {
      if (part.type !== 'input_image' || typeof part.image_url !== 'string') return [part];
      const copy = copies.get(part);
      if (!copy) return [part];
      const image_url = part.image_url.slice(0, part.image_url.indexOf(',') + 1) + copy.data;
      const note = { type: 'input_text', text: copy.note(ref) };
      resizeNotes.add(note);
      return [{ ...part, image_url }, note];
    });
    return projected.length === parts.length ? m : { ...m, rawResponsesItem: { ...raw, [field]: projected } };
  });
}

export function readOriginal(args: Record<string, unknown>, state: CompressionState, msgs: BiliMessage[], store?: Store) {
  const ref = typeof args.ref === 'string' ? args.ref.trim() : '';
  if (!/^m\d{5,}$/.test(ref)) return { ok: false, text: `acp_read_original_image: invalid ref "${ref}" — pass the mNNNNN message ref quoted in the [bili] note beside the shrunken image.` };
  const original = images(state, msgs).find(im => im.ref === ref);
  if (!original) return { ok: false, text: `acp_read_original_image: no original image stored for ${ref} (it may no longer ride the conversation history). Work from the downscaled version you already have.` };
  const { base64, mediaType } = original;
  const bytes = Buffer.from(base64, 'base64'), hash = digest(bytes);
  const path = store?.writeImage(ref, hash, mediaType, bytes);
  if (!path) return { ok: false, text: `[acp_read_original_image FAILED: could not write original for ${ref}]` };
  const size = dimensions(base64)?.join('x') ?? '?x?';
  const text = `Original image for ${ref} restored (${size}, ${kb(bytes.length)}KB${mediaType ? `, ${mediaType}` : ''}). Local copy: ${path}. It is larger than the downscaled copy you saw — use it for fine detail (small text, colors, alignment).\nBillion original image receipt v1 sha256=${hash}`;
  return { ok: true, text, image: { type: 'image' as const, source: { type: 'base64', media_type: mediaType, data: bytes.toString('base64') } } };
}
