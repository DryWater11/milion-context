import { randomUUID } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, win32 } from 'node:path';
import type { Write } from './engine/restore.ts';

// Image suffixes follow billion-context image-restore.ts so Read recognizes the bytes.
function extension(mediaType?: string) {
  if (mediaType === undefined) return 'txt';
  const sub = mediaType.split('/')[1]?.toLowerCase();
  if (sub === 'jpeg') return 'jpg';
  return sub && ['png', 'jpg', 'gif', 'webp', 'svg'].includes(sub) ? sub : 'img';
}

export const write: Write = (id, body, target, mediaType) => {
  // Model paths bypass harness permissions. Keep only a label, never a destination.
  // win32.basename understands both separators and drive-relative names on every OS.
  const label = target && (win32.basename(target).replace(/[^A-Za-z0-9._-]/g, '').slice(0, 80).replace(/\.+$/, '') || 'export');
  const ref = id.replace(/[^A-Za-z0-9_-]/g, '-');
  const dir = join(tmpdir(), 'milion-context');
  const suffix = label ? `-${label}` : `.${extension(mediaType)}`;
  const path = join(dir, `${ref}-${randomUUID()}${suffix}`);
  try {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    writeFileSync(path, body, { mode: 0o600, flag: 'wx', encoding: mediaType === undefined ? 'utf8' : 'base64' });
  } catch (error) {
    const reason = `[decompress FAILED: could not write export to ${path}: ${String(error)}]`;
    if (mediaType !== undefined) return { error: reason };
    const end = body.length > 4000 && /[\uD800-\uDBFF]/.test(body[3999]!) ? 3999 : 4000;
    const preview = body.slice(0, end);
    const scope = preview.length < body.length ? `partial content follows (${preview.length} of ${body.length} chars)` : 'full content follows';
    return { error: `${reason}\nThe export did NOT complete — ${scope}.\n${preview}` };
  }
  return { path };
};
