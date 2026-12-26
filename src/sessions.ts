import { randomUUID } from 'node:crypto';
import { lstatSync, mkdirSync, readdirSync, rmdirSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, relative } from 'node:path';
import { setImmediate as yieldTurn, setTimeout as wait } from 'node:timers/promises';
import { asyncProjectRoot, projectLookups, projectRoot } from './config.ts';
import { dataRoot, directories, directory, metadata, projectName, renameAttempts, safe, stateStamp, validPrefix } from './store.ts';

const hour = 3_600_000, day = 24 * hour;
type Warn = (message: string) => void;
const inUse = new Error('Session in use.');
const missing = new Error('No matching session.');
const changed = new Error('Session directory changed.');
const recent = new Error('Used in the last hour.');
export const refusals = new Map<unknown, string>([[missing, 'missing'], [changed, 'missing'], [recent, 'recent'], [inUse, 'active']]);
type Busy = (id: string) => boolean;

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

function* files(folder: string) {
  let bytes = 0, newest = -Infinity, count = 0;
  function* visit(path: string): Generator<string> {
    if (++count % 32 === 0) yield dirname(path);
    const stat = lstatSync(path);
    if (stat.isDirectory()) {
      for (const name of readdirSync(path)) yield* visit(join(path, name));
    } else if (stat.isFile()) {
      newest = Math.max(newest, stat.mtimeMs);
      bytes += stat.size;
    }
  }
  yield* visit(folder);
  return { bytes, newest: newest === -Infinity ? lstatSync(folder).mtimeMs : newest };
}

function checkSession(folder: string) {
  const project = dirname(folder);
  const stat = directory(dirname(project)) && directory(project) && directory(folder);
  if (!stat) throw changed;
  return stat;
}

function* describe(folder: string, size = false, agentId?: string, projects?: Set<string>) {
  const id = basename(folder);
  let damaged = false;
  function info(path: string, agent?: string) {
    try {
      const m = metadata(path);
      if (m.sessionId === id && m.agentId === agent && new Date(m.lastUsed).toISOString() === m.lastUsed) {
        if (isAbsolute(m.cwd)) projects?.add(m.cwd);
        return m;
      }
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code && code !== 'ENOENT') throw error;
    }
    damaged = true;
  }
  const parent = info(folder);
  if (agentId) {
    const dir = join(folder, 'agents');
    folder = join(dir, agentId);
    if (!directories(dir).includes(folder)) throw missing;
    damaged = false;
  }
  const main = agentId ? info(folder, agentId) : parent;
  let last = main ? Date.parse(main.lastUsed) : -Infinity;
  const configCwd = main?.cwd || parent?.cwd || '';
  let cwd = configCwd, model = main?.model;
  const agents = [];
  const dir = join(folder, 'agents');
  if (!agentId && lstatSync(dir, { throwIfNoEntry: false })?.isDirectory()) {
    for (const path of directories(dir)) {
      if (size || projects) yield path;
      const id = basename(path);
      const agent = info(path, id);
      if (size && safe(id)) agents.push({ id, label: agent?.label, model: agent?.model, damaged: !agent,
        lastUse: agent ? Date.parse(agent.lastUsed) : (yield* files(path)).newest });
      if (!agent) continue;
      cwd ||= agent.cwd;
      model ||= agent.model;
      last = Math.max(last, Date.parse(agent.lastUsed));
    }
  }
  const stats = size || damaged ? yield* files(folder) : undefined;
  if (damaged) last = Math.max(last, stats!.newest);
  return { last, cwd, configCwd, model, harness: main?.harness, created: main?.created, label: main?.label, damaged, bytes: stats?.bytes ?? 0,
    agents: agents.sort((a, b) => b.lastUse - a.lastUse) };
}

// Expiry and deletion must finish the last check and rename in the same turn.
function lastUse(folder: string) {
  const scan = describe(folder);
  let step = scan.next();
  while (!step.done) step = scan.next();
  return step.value.last;
}

export function sessionIds(root: string) {
  return [...folders(root, () => {})].map(folder => basename(folder));
}

function inventory(root: string, warn?: Warn) {
  const entries = [...folders(root, warn)].map(folder => ({ folder, id: basename(folder) }));
  entries.sort((a, b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
  return entries.map((entry, i) => {
    const { id } = entry;
    let length = 8;
    while (length < id.length && [entries[i - 1], entries[i + 1]].some(e => e?.id.startsWith(id.slice(0, length)))) length++;
    return { ...entry, shortId: id.slice(0, length) };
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

async function scan(root: string, skipUnreadable: boolean, target?: string, agentId?: string, projects?: Set<string>) {
  const rows = [];
  for (const { folder, id, shortId } of inventory(root, skipUnreadable ? () => {} : undefined)) {
    if (target && id !== target) continue;
    await yieldTurn();
    try {
      checkSession(folder);
      const stamp = target && stateStamp(folder, agentId).stamp;
      const walk = describe(folder, !projects, agentId, projects);
      let step = walk.next();
      while (!step.done) {
        await yieldTurn();
        checkSession(folder);
        const parents = [];
        for (let dir = step.value; dir !== folder; dir = dirname(dir)) parents.push(dir);
        for (const dir of parents.reverse()) if (!directory(dir)) throw changed;
        step = walk.next();
      }
      if (projects) continue;
      const { last, cwd, model, harness, label, created, damaged, bytes, agents } = step.value;
      const project = basename(dirname(folder));
      rows.push({ id, shortId, cwd, project, model, harness, label, damaged, lastUse: last, size: bytes, agents,
        ...(target && { created, agentId, folder, stamp, configCwd: step.value.configCwd }) });
    } catch (error) {
      if (!skipUnreadable) throw error;
    }
  }
  return rows.sort((a, b) => b.lastUse - a.lastUse);
}

// A timed-out share can still occupy a filesystem thread. Keep its slot until the OS answers.
type Listener = (project?: string) => void;
const sessionRoots = new Map<string, Set<Listener>>();
const checkedRoots = new Map<string, Set<Listener>>();

export async function readSessions(root: string, target?: string, agentId?: string) {
  const rows = await scan(root, true, target, agentId);
  const projects = await projectRoots(new Set(rows.flatMap(row => row.cwd ? [row.cwd] : [])));
  for (const row of rows) if (row.cwd) row.project = projects.get(row.cwd) ?? row.project;
  return rows;
}

export async function configProjects(root: string, connected: string[]) {
  const paths = new Set(connected);
  await scan(root, true, undefined, undefined, paths);
  const count = paths.size;
  const projects = await projectRoots(paths, true);
  const roots = new Set(projects.values());
  roots.delete(''); // Confirmed absent, unlike a failed or timed-out lookup.
  return { roots, incomplete: projects.size !== count };
}

async function projectRoots(paths: Set<string>, check = false) {
  const pending = check ? checkedRoots : sessionRoots;
  const projects = new Map<string, string>();
  const waiting = new Map<string, Listener>();
  const done = Promise.withResolvers<void>();
  function schedule() {
    const queue = paths.values();
    const shared = [...pending.keys()].filter(cwd => paths.has(cwd));
    while (shared.length || (paths.size && projectLookups < 2)) {
      const cwd = shared.pop() ?? queue.next().value!;
      const listeners = pending.get(cwd) ?? new Set<Listener>();
      if (!pending.has(cwd)) {
        pending.set(cwd, listeners);
        void asyncProjectRoot(cwd, check).catch(() => undefined).then(project => {
          pending.delete(cwd);
          for (const receive of listeners) receive(project);
        });
      }
      paths.delete(cwd);
      const receive: Listener = project => {
        if (project !== undefined) projects.set(cwd, project);
        waiting.delete(cwd);
        schedule();
      };
      listeners.add(receive);
      waiting.set(cwd, receive);
    }
    if (!waiting.size) done.resolve();
  }
  schedule();
  await Promise.race([done.promise, wait(500, undefined, { ref: false })]);
  for (const [cwd, receive] of waiting) pending.get(cwd)?.delete(receive);
  return projects;
}

export async function listSessions(all: boolean) {
  const root = all ? '' : projectRoot(process.cwd());
  const known = all ? [] : [projectName(root), projectName(process.cwd())];
  const rows = await scan(dataRoot, false);
  return rows.flatMap(({ shortId, lastUse, cwd, project, model, harness, damaged, size }) => {
    if (!all) {
      try {
        if (cwd ? relative(root, projectRoot(cwd)) !== '' : !damaged || !known.includes(project)) return [];
      } catch { return []; }
    }
    const line = [shortId, local(lastUse), model || '-', readable(size)];
    if (harness) line.push(harness);
    if (damaged) line.push('(damaged)');
    if (all) line.push(cwd || '-');
    return [line.join('  ').replace(/[\r\n]/g, ' ')];
  }).join('\n') || 'No sessions.';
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

async function remove(folder: string, trash: string, check: () => void, removed?: (id: string) => void) {
  if (!directory(trash)) mkdirSync(trash, { mode: 0o700 });
  const dest = join(trash, randomUUID());
  const original = checkSession(folder);
  function beforeRename() {
    const current = checkSession(folder);
    if (!directory(trash) || current.ino !== original.ino || current.birthtimeMs !== original.birthtimeMs) {
      throw changed;
    }
    check();
  }
  for (const delay of renameAttempts(folder, dest, beforeRename)) await wait(delay);
  removed?.(basename(folder));
  try { rmdirSync(dirname(folder)); } catch { /* Other sessions may still use this project. */ }
  await erase(dest);
}

export async function deleteSession(prefix: string, force: boolean, web?: { root: string; busy: Busy; warn: Warn; removed?: (id: string) => void }) {
  if (!validPrefix(prefix)) throw new Error('Invalid session ID.');
  const root = web?.root ?? dataRoot;
  const trash = join(root, '.trash');
  await clean(trash, web?.warn ?? console.error);
  const matches = inventory(root).filter(e => web ? e.id === prefix : e.id.startsWith(prefix));
  const [entry] = matches;
  if (!entry) throw missing;
  if (matches.length > 1) throw new Error(`Ambiguous session ID: ${matches.map(e => e.shortId).join(', ')}`);
  await remove(entry.folder, trash, () => {
    if (web?.busy(entry.id)) throw inUse;
    if (force) return;
    const last = lastUse(entry.folder);
    if (last > Date.now() - hour) throw web ? recent : new Error(`Last used ${local(last)}. Use --force to delete this session.`);
  }, web?.removed);
  return `Deleted session ${entry.shortId}.`;
}

export function scheduleExpiry(root = dataRoot, days: () => number, busy: Busy, warn: Warn, removed?: (id: string) => void) {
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
      const expired = () => !stopped && !busy(id) && lastUse(folder) < cutoff;
      try {
        checkSession(folder);
        if (!expired()) continue;
        await remove(folder, trash, () => {
          if (!expired()) throw inUse;
        }, removed);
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
