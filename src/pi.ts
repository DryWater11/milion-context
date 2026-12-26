import type { IncomingHttpHeaders } from 'node:http';
import { isAbsolute } from 'node:path';
import { zstdDecompressSync } from 'node:zlib';
import type { CodexBody } from './engine/host.ts';
import { safe } from './store.ts';

export function labels(headers: IncomingHttpHeaders) {
  const session = headers['x-mc-session'];
  const encoded = headers['x-mc-cwd'];
  const parent = headers['x-mc-parent'];
  if (typeof session === 'string' && safe(session) && typeof encoded === 'string' && !encoded.includes(',')) {
    let cwd = '';
    try { cwd = decodeURIComponent(encoded); } catch { /* invalid label */ }
    if (isAbsolute(cwd) && !cwd.includes('\0')) return { session, cwd, parent: typeof parent === 'string' && safe(parent) ? parent : undefined };
  }
  throw new Error('The pi helper extension did not label this Codex request correctly.');
}

export function piSession(body: CodexBody, cwd: string, parent?: string) {
  const first = typeof body.input === 'string' ? body.input : body.input.find(item => item.role === 'user')?.content;
  const text = Array.isArray(first) ? (first as { text?: string }[]).map(p => p.text).join(' ') : first;
  const label = typeof text === 'string' ? text.trim().replace(/\s+/g, ' ').slice(0, 80) || undefined : undefined;
  return { cwd, model: body.model, label, harness: 'pi' as const, parent };
}

// Leave room for a long history with inline images, but bound expansion before parsing JSON.
const maxOutputLength = 128 * 1024 * 1024;

export function codexBody(raw: Buffer, headers: IncomingHttpHeaders) {
  const encoding = headers['content-encoding']?.toLowerCase() ?? 'identity';
  if (encoding !== 'identity' && encoding !== 'zstd') throw new Error('Unsupported Codex request encoding');
  try {
    const json = encoding === 'zstd' ? zstdDecompressSync(raw, { maxOutputLength }) : raw;
    if (json.length > maxOutputLength) throw new Error();
    const body: unknown = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(json));
    if (!body || typeof body !== 'object' || Array.isArray(body)) throw new Error();
    if ('prompt_cache_key' in body) {
      if (typeof body.prompt_cache_key !== 'string' || !body.prompt_cache_key) throw new Error();
      if (!('input' in body) || (typeof body.input !== 'string' && !Array.isArray(body.input)) || 'messages' in body) throw new Error();
      return { summary: false as const, body: body as CodexBody };
    }
    if (headers['session-id'] === undefined) return { summary: true as const, bytes: raw };
  } catch { /* Do not quote the request or trigger pi's retry and overflow checks. */ }
  throw new Error('Invalid or oversized Codex request body');
}
