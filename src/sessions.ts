import { randomUUID } from 'node:crypto';
import { lstatSync, mkdirSync, readdirSync, rmdirSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { basename, dirname, join, relative } from 'node:path';
import { setImmediate as yieldTurn, setTimeout as wait } from 'node:timers/promises';
import { projectRoot } from './config.ts';
import { dataRoot, directories, directory, metadata, projectName, renameAttempts, safe, validPrefix } from './store.ts';

const hour = 3_600_000, day = 24 * hour;
type Warn = (message: string) => void;
const inUse = new Error('Session in use.');

function reason(error: unknown) {
  if (!(error instanceof Error)) return String(error);
  const code = (error as NodeJS.ErrnoException).code;
  return code ?? error.message.replace(/^Not a directory: .*/s, 'Not a directory');
}

function* folders(root: string, warn?: Warn) {
  if (!directory(root)) return;
  for (const project of directories(join(root, 'sessions'))) {
    try {
      for (const folder of directories(project)) {
        if (safe(basename(folder))) yield folder;
      }
    } catch (error) {
      if (!warn) throw error;
      warn(`Could not scan a project for expired sessions: ${reason(error)}`);
    }
  }
}

function files(folder: string) {
  let bytes = 0, newest = -Infinity;
  function visit(path: string) {
    const stat = lstatSync(path);
    if (stat.isDirectory()) {
      for (const name of readdirSync(path)) visit(join(path, name));
    } else if (stat.isFile()) {
      newest = Math.max(newest, stat.mtimeMs);
      bytes += stat.size;
    }
  }
  visit(folder);
  return { bytes, newest: newest === -Infinity ? lstatSync(folder).mtimeMs : newest };
}

function checkSession(folder: string) {
  const project = dirname(folder);
  const stat = directory(dirname(project)) && directory(project) && directory(folder);
  if (!stat) throw new Error('Session directory changed.');
  return stat;
}

function describe(folder: string, size = false) {
  const id = basename(folder);
  let damaged = false;
  function info(path: string, agent?: string) {
    try {
      const m = metadata(path);
      if (m.sessionId === id && m.agentId === agent && new Date(m.lastUsed).toISOString() === m.lastUsed) return m;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code && code !== 'ENOENT') throw error;
    }
    damaged = true;
  }
  const main = info(folder);
  let last = main ? Date.parse(main.lastUsed) : -Infinity;
  let cwd = main?.cwd, model = main?.model;
  const agents = join(folder, 'agents');
  if (lstatSync(agents, { throwIfNoEntry: false })?.isDirectory()) {
    for (const path of directories(agents)) {
      const agent = info(path, basename(path));
      if (!agent) continue;
      cwd ||= agent.cwd;
      model ||= agent.model;
      last = Math.max(last, Date.parse(agent.lastUsed));
    }
  }
  const stats = size || damaged ? files(folder) : undefined;
  if (damaged) last = Math.max(last, stats!.newest);
  return { last, cwd, model, damaged, bytes: stats?.bytes ?? 0 };
}

function inventory() {
  const entries = [...folders(dataRoot)].map(folder => ({ folder, id: basename(folder) }));
  entries.sort((a, b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
  return entries.map(({ folder, id }, i) => {
    let length = 8;
    while (length < id.length && [entries[i - 1], entries[i + 1]].some(e => e?.id.startsWith(id.slice(0, length)))) length++;
    return { folder, id, short: id.slice(0, length) };
  });
}

function local(time: number) {
  const d = new Date(time);
  return new Date(time - d.getTimezoneOffset() * 60_000).toISOString().slice(0, 19).replace('T', ' ');
}

function readable(bytes: number) {
  for (const unit of ['B', 'KiB', 'MiB', 'GiB']) {
    if (bytes < 1024) return `${bytes.toFixed(unit === 'B' ? 0 : 1)} ${unit}`;
    bytes /= 1024;
  }
  return `${bytes.toFixed(1)} TiB`;
}

export function listSessions(all: boolean) {
  const root = all ? '' : projectRoot(process.cwd());
  const known = all ? [] : [projectName(root), projectName(process.cwd())];
  const rows = inventory().flatMap(({ folder, short }) => {
    const { last, cwd, model, damaged, bytes } = describe(folder, true);
    if (!all) {
      try {
        if (cwd ? relative(root, projectRoot(cwd)) !== '' : !damaged || !known.includes(basename(dirname(folder)))) return [];
      } catch { return []; }
    }
    const line = [short, local(last), model || '-', readable(bytes)];
    if (damaged) line.push('(damaged)');
    if (all) line.push(cwd || '-');
    return [{ last, line: line.join('  ').replace(/[\r\n]/g, ' ') }];
  });
  return rows.sort((a, b) => b.last - a.last).map(r => r.line).join('\n') || 'No sessions.';
}

const erase = (path: string) => rm(path, { force: true, recursive: true, maxRetries: 3 });

async function clean(trash: string, warn: Warn) {
  if (!directory(dirname(trash))) return;
  for (const path of directories(trash)) {
    if (!/^[\da-f-]{36}$/.test(basename(path))) continue;
    try { await erase(path); }
    catch (error) { warn(`Could not finish removing a deleted session: ${reason(error)}`); }
  }
}

async function remove(folder: string, trash: string, check: () => void) {
  if (!directory(trash)) mkdirSync(trash, { mode: 0o700 });
  const dest = join(trash, randomUUID());
  const original = checkSession(folder);
  function beforeRename() {
    const current = checkSession(folder);
    if (!directory(trash) || current.ino !== original.ino || current.birthtimeMs !== original.birthtimeMs) {
      throw new Error('Session directory changed.');
    }
    check();
  }
  for (const delay of renameAttempts(folder, dest, beforeRename)) await wait(delay);
  try { rmdirSync(dirname(folder)); } catch { /* Other sessions may still use this project. */ }
  await erase(dest);
}

export async function deleteSession(prefix: string, force: boolean) {
  if (!validPrefix(prefix)) throw new Error('Invalid session ID.');
  const trash = join(dataRoot, '.trash');
  await clean(trash, message => console.error(message));
  const matches = inventory().filter(e => e.id.startsWith(prefix));
  const [entry] = matches;
  if (!entry) throw new Error('No matching session.');
  if (matches.length > 1) throw new Error(`Ambiguous session ID: ${matches.map(e => e.short).join(', ')}`);
  await remove(entry.folder, trash, () => {
    if (force) return;
    const { last } = describe(entry.folder);
    if (last > Date.now() - hour) throw new Error(`Last used ${local(last)}. Use --force to delete this session.`);
  });
  return `Deleted session ${entry.short}.`;
}

export function scheduleExpiry(root = dataRoot, days: () => number, busy: (id: string) => boolean, warn: Warn) {
  let stopped = false;
  async function expire() {
    await yieldTurn();
    if (stopped) return;
    const cutoff = Date.now() - days() * day;
    const trash = join(root, '.trash');
    await clean(trash, warn);
    for (const folder of folders(root, warn)) {
      await yieldTurn();
      if (stopped) return;
      const id = basename(folder);
      const expired = () => !stopped && !busy(id) && describe(folder).last < cutoff;
      try {
        checkSession(folder);
        if (!expired()) continue;
        await remove(folder, trash, () => {
          if (!expired()) throw inUse;
        });
      } catch (error) {
        if (error !== inUse) warn(`Could not expire session ${id.slice(0, 8)}: ${reason(error)}`);
      }
    }
  }
  function run() {
    void expire().catch(error => warn(`Skipping session expiry: ${reason(error)}`));
  }
  run();
  const timer = setInterval(run, day).unref();
  return () => { stopped = true; clearInterval(timer); };
}
