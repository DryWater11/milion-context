import { hash, randomUUID } from 'node:crypto';
import { setImmediate } from 'node:timers/promises';
import { defaultCountTokens } from '#acp-kernel';
import { encryptedTokens, isResponses, reasoningText, responseImages } from './budget.ts';
import type { Body, CodexBody, SentParts } from './host.ts';

type Part = Exclude<Body['messages'][number]['content'], string>[number]
  | { type: 'server_tool_use'; id: string; name: string; input: unknown }
  | { type: `${string}_tool_result`; tool_use_id: string; content: unknown };
type Entry = {
  kind: 'system' | 'tools' | 'block' | 'result' | 'conversation' | 'call';
  extraTokens?: number;
  reasoningIndex?: number;
  role: string; tool?: string; block?: string; summary?: string; ref?: string; callId?: string; value: unknown;
};

function withoutBinary(value: unknown): unknown {
  if (!value || typeof value !== 'object') return value;
  if (Array.isArray(value)) {
    let copy: unknown[] | undefined;
    for (const [i, child] of (value as unknown[]).entries()) {
      const clean = withoutBinary(child);
      if (clean !== child) (copy ??= value.slice())[i] = clean;
    }
    return copy ?? value;
  }
  const block = value as Record<string, unknown>;
  if (block.type === 'input_image') return '[Image]';
  const source = block.source as Record<string, unknown> | undefined;
  let copy: Record<string, unknown> | undefined;
  if (source && typeof source === 'object' && !Array.isArray(source) && (block.type === 'image' || source.type === 'base64')) {
    const type = typeof source?.media_type === 'string' ? source.media_type : 'unknown type';
    const bytes = typeof source?.data === 'string' ? `, ${Buffer.byteLength(source.data, 'base64')} bytes` : '';
    if (block.type === 'image') return `[Image: ${type}${bytes}]`;
    const label = block.type === 'document' ? 'Document' : 'Attachment';
    copy = { ...block, source: `[${label}: ${type}${bytes}]` };
  }
  for (const [key, child] of Object.entries(copy ?? block)) {
    const clean = withoutBinary(child);
    if (clean !== child) (copy ??= { ...block })[key] = clean;
  }
  return copy ?? value;
}

function content(part: Part | string): unknown {
  if (!part || typeof part === 'string') return part;
  if (part.type === 'text') return part.text;
  if (part.type === 'thinking') return part.thinking;
  if (part.type === 'tool_result') return Array.isArray(part.content) ? part.content.map(content) : withoutBinary(part.content);
  return withoutBinary(part);
}

function capture(body: Body | CodexBody, sentParts: SentParts) {
  if (isResponses(body)) return captureResponses(body, sentParts);
  const calls = new Map<string, string>();
  const parts: Entry[] = [
    { kind: 'system', role: 'system', value: Array.isArray(body.system) ? body.system.map(content) : body.system },
    { kind: 'tools', role: 'system', value: withoutBinary(body.tools) },
  ];
  for (const message of body.messages) {
    const { role } = message;
    const blocks: (Part | string)[] = typeof message.content === 'string' ? [message.content] : message.content;
    for (const part of blocks) {
      const meta = typeof part === 'string' ? undefined : sentParts.get(part);
      if (typeof part !== 'string' && (part.type === 'tool_use' || part.type === 'server_tool_use')) {
        calls.set(part.id, part.name);
        parts.push({ role, kind: 'call', tool: part.name, callId: part.id, value: withoutBinary(part.input) });
      } else if (typeof part !== 'string' && 'tool_use_id' in part && (part.type === 'tool_result' || part.type.endsWith('_tool_result'))) {
        const value = part.type === 'tool_result' ? content(part) : withoutBinary(part.content);
        parts.push({ role, kind: 'result', ...meta, tool: calls.get(part.tool_use_id), callId: part.tool_use_id, value });
      } else {
        parts.push({ role, kind: meta && 'block' in meta ? 'block' : 'conversation', ...meta, value: content(part) });
      }
    }
  }
  return parts;
}

function captureResponses(body: CodexBody, sentParts: SentParts) {
  const parts: Entry[] = [];
  const calls = new Map<string, string>();
  if (body.instructions) parts.push({ kind: 'system', role: 'system', value: body.instructions });
  if (body.tools?.length) parts.push({ kind: 'tools', role: 'system', value: withoutBinary(body.tools) });
  if (typeof body.input === 'string') return [...parts, { kind: 'conversation', role: 'user', value: body.input } satisfies Entry];
  for (const [index, item] of body.input.entries()) {
    const meta = sentParts.get(item);
    const callId = typeof item.call_id === 'string' ? item.call_id : '';
    if (item.type === 'additional_tools') parts.push({ kind: 'tools', role: 'system', value: withoutBinary(item.tools) });
    else if (item.type === 'reasoning') {
      const value = reasoningText({ content: item.content, summary: item.summary });
      const extraTokens = typeof item.encrypted_content === 'string' ? encryptedTokens(item.encrypted_content) : 0;
      parts.push({ role: 'assistant', kind: 'conversation', value, extraTokens, reasoningIndex: index });
    } else if (item.type === 'function_call' || item.type === 'custom_tool_call') {
      const tool = String(item.name);
      calls.set(callId, tool);
      parts.push({ kind: 'call', role: 'assistant', tool, callId, value: item.type === 'custom_tool_call' ? item.input : item.arguments });
    } else if (item.type === 'function_call_output' || item.type === 'custom_tool_call_output') {
      const extraTokens = responseImages(item.output).tokens;
      parts.push({ kind: 'result', role: 'tool', tool: calls.get(callId), callId, ...meta, extraTokens, value: withoutBinary(item.output) });
    } else if (item.content == null && item.summary == null) {
      parts.push({ kind: 'system', role: 'system', value: withoutBinary(item) });
    } else {
      const role = typeof item.role === 'string' ? item.role : 'assistant';
      const value = item.content ?? item.summary;
      const kind = meta && 'block' in meta ? 'block' : role === 'developer' || role === 'system' ? 'system' : 'conversation';
      const extraTokens = responseImages(value).tokens;
      parts.push({ kind, role, ...meta, extraTokens, value: Array.isArray(value) ? (value as { text?: string }[]).map(p => p.text ?? withoutBinary(p)) : value });
    }
  }
  return parts;
}

const format = (value: unknown) => typeof value === 'string' ? value : JSON.stringify(value) ?? '';

async function describe(parts: Entry[], excluded?: ReadonlySet<number>) {
  const entries = [], texts = [], occurrences = new Map<string, number>();
  let start = performance.now();
  for (const { value, callId, summary, reasoningIndex, extraTokens = 0, ...entry } of parts) {
    const text = Array.isArray(value) && entry.kind !== 'tools' && entry.kind !== 'call'
      ? (value as unknown[]).map(format).join('\n\n') : format(value);
    const tag = entry.kind === 'conversation' ? /^<acp [^>]*>(m\d+)<\/acp>\n/.exec(text) : null;
    const offset = tag?.[0].length ?? 0;
    const preview = text.slice(offset, offset + 160).replace(/\s+/g, ' ').trim();
    const id = entry.block ?? hash('sha256', JSON.stringify([entry, callId]) + text);
    const count = occurrences.get(id) ?? 0;
    occurrences.set(id, count + 1);
    const tokens = reasoningIndex !== undefined && excluded?.has(reasoningIndex) ? 0 : defaultCountTokens(text) + extraTokens;
    entries.push({ ...entry, key: `${id}:${count}`, ref: entry.ref ?? tag?.[1], preview, tokens });
    texts.push({ text, summary });
    if (performance.now() - start >= 3) {
      await setImmediate();
      start = performance.now();
    }
  }
  return { entries, texts };
}

type Capture = { excluded?: ReadonlySet<number>; version: string; current: () => boolean; parts: Entry[]; ready?: ReturnType<typeof describe> };

function present(check: () => boolean) {
  try { return check(); } catch { return false; }
}

export function sentContexts() {
  const latest = new Map<string, Capture>();
  // The CLI can remove and re-create a folder without going through this proxy.
  function sweep() {
    for (const [key, item] of latest) if (!present(item.current)) latest.delete(key);
  }
  function save(key: string, current: () => boolean, body: Body | CodexBody, sentParts: SentParts, first: boolean) {
    if (!first && !present(current)) return;
    latest.delete(key);
    try {
      const item = { current, version: randomUUID(), parts: capture(body, sentParts), excluded: sentParts.excluded };
      latest.set(key, item);
      if (isResponses(body)) sentParts.update = excluded => {
        if (latest.get(key) !== item || (!excluded.size && !item.excluded?.size)) return;
        latest.set(key, { current, version: randomUUID(), parts: item.parts, excluded });
      };
    } catch {
      // A malformed or unfamiliar block must not break a reply or reach the logs.
      return;
    }
    if (latest.size > 20) latest.delete(latest.keys().next().value!);
  }
  async function read(key: string, index?: string, version?: string) {
    let item = latest.get(key);
    const missing = index === undefined ? { version: '', entries: [] } : { gone: true };
    if (!item) return missing;
    if (!present(item.current)) {
      latest.delete(key);
      return missing;
    }
    if (index === undefined && version === item.version) return null;
    if (index !== undefined && version !== item.version) return missing;
    for (let attempt = 0; attempt < 2; attempt++) {
      const { entries, texts } = await (item.ready ??= describe(item.parts, item.excluded));
      const newest = latest.get(key);
      if (!newest || !present(newest.current)) return missing;
      if (index !== undefined) {
        return newest !== item ? missing : texts[Number(index)] ?? missing;
      }
      if (newest === item) return { version: item.version, entries };
      item = newest;
    }
    // Two replacements in one read: keep the page intact until its next poll.
    return null;
  }
  function drop(id: string) {
    for (const key of latest.keys()) if (key === id || key.startsWith(`${id}/`)) latest.delete(key);
  }
  return { save, read, sweep, drop };
}
