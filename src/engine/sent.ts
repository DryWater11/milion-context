import { hash, randomUUID } from 'node:crypto';
import { setImmediate } from 'node:timers/promises';
import { defaultCountTokens } from '#acp-kernel';
import type { Body, SentParts } from './host.ts';

type Part = Exclude<Body['messages'][number]['content'], string>[number]
  | { type: 'server_tool_use'; id: string; name: string; input: unknown }
  | { type: `${string}_tool_result`; tool_use_id: string; content: unknown };
type Entry = {
  kind: 'system' | 'tools' | 'block' | 'result' | 'conversation' | 'call';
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

function capture(body: Body, sentParts: SentParts) {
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

const format = (value: unknown) => typeof value === 'string' ? value : JSON.stringify(value) ?? '';

async function describe(parts: Entry[]) {
  const entries = [], texts = [], occurrences = new Map<string, number>();
  let start = performance.now();
  for (const { value, callId, summary, ...entry } of parts) {
    const text = Array.isArray(value) && entry.kind !== 'tools' && entry.kind !== 'call'
      ? (value as unknown[]).map(format).join('\n\n') : format(value);
    const tag = entry.kind === 'conversation' ? /^<acp [^>]*>(m\d+)<\/acp>\n/.exec(text) : null;
    const offset = tag?.[0].length ?? 0;
    const preview = text.slice(offset, offset + 160).replace(/\s+/g, ' ').trim();
    const id = entry.block ?? hash('sha256', JSON.stringify([entry, callId]) + text);
    const count = occurrences.get(id) ?? 0;
    occurrences.set(id, count + 1);
    entries.push({ ...entry, key: `${id}:${count}`, ref: entry.ref ?? tag?.[1], preview, tokens: defaultCountTokens(text) });
    texts.push({ text, summary });
    if (performance.now() - start >= 3) {
      await setImmediate();
      start = performance.now();
    }
  }
  return { entries, texts };
}

type Capture = { version: string; current: () => boolean; parts: Entry[]; ready?: ReturnType<typeof describe> };

function present(check: () => boolean) {
  try { return check(); } catch { return false; }
}

export function sentContexts() {
  const latest = new Map<string, Capture>();
  // The CLI can remove and re-create a folder without going through this proxy.
  function sweep() {
    for (const [key, item] of latest) if (!present(item.current)) latest.delete(key);
  }
  function save(key: string, current: () => boolean, body: Body, sentParts: SentParts, first: boolean) {
    if (!first && !present(current)) return;
    latest.delete(key);
    try {
      latest.set(key, { current, version: randomUUID(), parts: capture(body, sentParts) });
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
      const { entries, texts } = await (item.ready ??= describe(item.parts));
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
