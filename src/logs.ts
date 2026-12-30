import { appendFileSync, closeSync, lstatSync, mkdirSync, openSync, readdirSync, readSync, unlinkSync } from 'node:fs';
import { open, readdir } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import type { Completion } from './proxy.ts';

const methods = new Set(['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS']);
const paths = new Set(['/v1/messages', '/v1/messages/count_tokens', '/v1/models']);
const classes = new Set(['main', 'subagent', 'workflow', 'auxiliary', 'compaction', 'side_reply']);

function warning(message: string) {
  function shorten(_: string, prefix: string, id: string, separator = '', agent = '') {
    return prefix + id.slice(0, 8) + separator + agent.slice(0, 8);
  }
  // V8 quotes an excerpt (including embedded quotes and newlines) and the offending token.
  return message
    .replace(/(Forwarded unchanged: request body is )[^\r\n]*-encoded/g, '$1encoded')
    .replace(/(?:Unexpected token .{0,100}|"[^"\n]{0,32}") is not valid JSON/gs, 'Invalid JSON')
    .replace(/(\bsessions[\\/][^\\/]+[\\/])([\w-]+)(?:([\\/]agents[\\/])([\w-]+))?/g, shorten)
    .replace(/(Cannot read session )([\w-]+)(?:(\/)([\w-]+))?/g, shorten)
    .replace(/(https?:\/\/)[^/\s@]+@/gi, '$1[redacted]@')
    .replace(/((?:authorization|x-api-key):\s*)[^\r\n]+/gi, '$1[redacted]')
    .slice(0, 1500);
}

function localDay(date: Date) {
  return new Date(date.getTime() - date.getTimezoneOffset() * 60_000).toISOString().slice(0, 10);
}

function oldestDay(date: Date) {
  const cutoff = new Date(date);
  cutoff.setDate(cutoff.getDate() - 7);
  return localDay(cutoff);
}

function logFile(name: string) {
  const day = name.slice(0, 10);
  return /^\d{4}-\d\d-\d\d\.log$/.test(name) && Number.isFinite(Date.parse(day)) && new Date(day).toISOString().startsWith(day);
}

function clean(root: string, date: Date) {
  const oldest = oldestDay(date);
  try {
    for (const entry of readdirSync(root, { withFileTypes: true })) {
      if (!entry.isFile() || !logFile(entry.name) || entry.name.slice(0, 10) >= oldest) continue;
      try { unlinkSync(join(root, entry.name)); } catch { /* One locked file needn't prevent the rest. */ }
    }
  } catch { /* The directory may not exist yet. */ }
}

export async function readLogs(root: string, query: URLSearchParams, closed: () => boolean) {
  const dir = join(root, 'logs');
  const now = new Date(), oldest = oldestDay(now), today = localDay(now);
  const files = await readdir(dir, { withFileTypes: true }).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return [];
    throw error;
  });
  const days = files.filter(f => f.isFile() && logFile(f.name)).map(f => f.name.slice(0, 10))
    .filter(day => day >= oldest && day <= today).sort().reverse();
  const cursor = /^(\d{4}-\d\d-\d\d):(\d{1,15})$/;
  const [, before, end] = cursor.exec(query.get('before') ?? '') ?? [];
  const [, after, start] = cursor.exec(query.get('after') ?? '') ?? [];
  const session = query.get('session')?.slice(0, 8);
  const problems = query.has('problems');
  const rows = [];
  let head = '', older = '';
  for (const day of days) {
    if (closed()) break;
    if ((before && day > before) || (after && day < after)) continue;
    await using file = await open(join(dir, `${day}.log`), 'r');
    const stat = await file.stat();
    if (!stat.isFile()) continue;
    let pos = day === before ? Math.min(Number(end), stat.size) : stat.size;
    const floor = day === after ? Number(start) : 0;
    head ||= `${day}:${pos}`;
    // Byte offsets stay fixed across appends. Join split lines before decoding UTF-8.
    let tail = Buffer.alloc(0);
    while (pos > floor && !closed()) {
      const length = Math.min(pos - floor, 65536);
      pos -= length;
      const chunk = Buffer.alloc(length);
      await file.read(chunk, 0, length, pos);
      const data = Buffer.concat([chunk, tail]);
      let right = data.length;
      while (right > 0) {
        const left = data.lastIndexOf(10, right - 1) + 1;
        if (!left && pos > floor) break;
        const text = data.toString('utf8', left, right);
        right = Math.max(0, left - 1);
        if (!text) continue;
        let line: Partial<Completion> & { warning?: string };
        try { line = JSON.parse(text) as typeof line; } catch { continue; }
        if (!line || typeof line.time !== 'string') continue;
        if (session && (typeof line.session !== 'string' || !line.session.startsWith(session))) continue;
        const problem = typeof line.warning === 'string' || (line.status ?? 0) >= 400 ||
          (line.outcome !== 'complete' && line.outcome !== 'client-abort');
        if (problems && !problem) continue;
        if (rows.length === 100) return { rows, head, older };
        rows.push({ ...line, problem });
        older = `${day}:${pos + left}`;
      }
      // Even an escaped warning fits in one chunk. Don't accumulate a damaged file without newlines.
      tail = data.subarray(0, Math.min(right, 65536));
    }
  }
  return { rows, head, older: '' };
}

export function createLogs(root = join(homedir(), '.local', 'share', 'milion-context', 'logs'), now = () => new Date()) {
  const written = new Set<string>();
  const start = now();
  let day = localDay(start);
  clean(root, start);

  function scheduleCleanup(date: Date) {
    const midnight = new Date(date);
    midnight.setHours(24, 0, 0, 0);
    setTimeout(() => {
      const next = now();
      clean(root, next);
      scheduleCleanup(next);
    }, midnight.getTime() - date.getTime()).unref();
  }
  scheduleCleanup(start);

  function write(record: object) {
    try {
      const date = now();
      const today = localDay(date);
      if (day !== today) {
        day = today;
        clean(root, date);
      }
      mkdirSync(root, { recursive: true });
      const file = join(root, `${day}.log`);
      const existing = lstatSync(file, { throwIfNoEntry: false });
      if (existing && !existing.isFile()) return;
      let prefix = '';
      if (!written.has(day) && existing?.size) {
        const last = Buffer.alloc(1);
        const fd = openSync(file, 'r');
        try {
          readSync(fd, last, 0, 1, existing.size - 1);
          if (last[0] !== 10) prefix = '\n';
        } finally { closeSync(fd); }
      }
      appendFileSync(file, prefix + JSON.stringify({ time: date.toISOString(), ...record }) + '\n', { mode: 0o600 });
      written.add(day);
    } catch { /* Logging must not interrupt a request. */ }
  }

  return {
    complete(this: void, info: Completion) {
      const { method, path, requestClass, status, durationMs, bytesIn, bytesOut, outcome, rounds, blocks } = info;
      write({
        method: methods.has(method) ? method : 'other',
        path: paths.has(path) ? path : 'other',
        requestClass: requestClass !== null && classes.has(requestClass) ? requestClass : null,
        session: info.session, status, durationMs, bytesIn, bytesOut, outcome, rounds, blocks, connection: info.connection, network: info.network,
      });
    },
    warn(this: void, message: string) { write({ warning: warning(message) }); },
  };
}
