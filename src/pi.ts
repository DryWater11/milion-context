import type { IncomingHttpHeaders } from 'node:http';
import { isAbsolute } from 'node:path';
import { zstdDecompressSync } from 'node:zlib';
import { safe } from './store.ts';

export function labels(headers: IncomingHttpHeaders) {
  const session = headers['x-mc-session'];
  const encoded = headers['x-mc-cwd'];
  if (typeof session === 'string' && safe(session) && typeof encoded === 'string' && !encoded.includes(',')) {
    let cwd = '';
    try { cwd = decodeURIComponent(encoded); } catch { /* invalid label */ }
    if (isAbsolute(cwd) && !cwd.includes('\0')) return { session, cwd };
  }
  throw new Error('The pi helper extension did not label this Codex request correctly.');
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
      return { summary: false, bytes: json };
    }
    if (headers['session-id'] === undefined) return { summary: true, bytes: raw };
  } catch { /* Do not quote the request or trigger pi's retry and overflow checks. */ }
  throw new Error('Invalid or oversized Codex request body');
}
