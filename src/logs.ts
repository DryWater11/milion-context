import { appendFileSync, lstatSync, mkdirSync, readdirSync, unlinkSync } from 'node:fs';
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

function clean(root: string, date: Date) {
  const cutoff = new Date(date);
  cutoff.setDate(cutoff.getDate() - 7);
  const oldest = localDay(cutoff);
  try {
    for (const entry of readdirSync(root, { withFileTypes: true })) {
      if (!entry.isFile() || !/^\d{4}-\d\d-\d\d\.log$/.test(entry.name)) continue;
      const day = entry.name.slice(0, 10);
      if (day >= oldest || !Number.isFinite(Date.parse(day)) || !new Date(day).toISOString().startsWith(day)) continue;
      try { unlinkSync(join(root, entry.name)); } catch { /* One locked file needn't prevent the rest. */ }
    }
  } catch { /* The directory may not exist yet. */ }
}

export function createLogs(root = join(homedir(), '.local', 'share', 'milion-context', 'logs'), now = () => new Date()) {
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
      appendFileSync(file, JSON.stringify({ time: date.toISOString(), ...record }) + '\n', { mode: 0o600 });
    } catch { /* Logging must not interrupt a request. */ }
  }

  return {
    complete(this: void, info: Completion) {
      const { method, path, requestClass, status, durationMs, bytesIn, bytesOut, outcome, rounds, blocks } = info;
      write({
        method: methods.has(method) ? method : 'other',
        path: paths.has(path) ? path : 'other',
        requestClass: requestClass !== null && classes.has(requestClass) ? requestClass : null,
        status, durationMs, bytesIn, bytesOut, outcome, rounds, blocks,
      });
    },
    warn(this: void, message: string) { write({ warning: warning(message) }); },
  };
}
