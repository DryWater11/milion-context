import { createHash, randomUUID } from 'node:crypto';
import { closeSync, fstatSync, lstatSync, mkdirSync, openSync, readFileSync, readSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join, resolve, win32 } from 'node:path';
import { hydrate, type Snapshot, type Store } from './engine/session.ts';
import { sessionLabel } from './claude-code.ts';
import type { Body } from './engine/host.ts';
import type { Write } from './engine/restore.ts';

export const hash = (value: string | Buffer) => createHash('sha256').update(value).digest('hex');
export const validPrefix = (id: string) => /^[a-zA-Z0-9_-]{1,128}$/.test(id);
export const safe = (id: string) => validPrefix(id) && !/^(con|prn|aux|nul|com\d|lpt\d)$/i.test(id);

// A pi --session path need not contain the session id. Bound the read even
// for a corrupt JSONL file with no newline, and never parse the history.
export function piHeaderId(path: string) {
  if (!statSync(path).isFile()) return;
  const fd = openSync(path, 'r');
  try {
    const bytes = Buffer.alloc(64 * 1024);
    let end = 0;
    while (end < bytes.length) {
      const n = readSync(fd, bytes, end, Math.min(512, bytes.length - end), null);
      const newline = bytes.subarray(end, end + n).indexOf(10);
      if (!n || newline >= 0) {
        const line = bytes.subarray(0, end + Math.max(0, newline));
        const header = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(line)) as { type?: unknown; id?: unknown };
        if (header?.type === 'session' && typeof header.id === 'string' && safe(header.id)) return header.id;
        return;
      }
      end += n;
    }
  } finally { closeSync(fd); }
}

function projectOf(body: Body) {
  const prompts = [body.system, ...body.messages.filter(m => m.role === 'system').map(m => m.content)];
  const field = /^[ \t]*(?:-[ \t]*)?(?:(primary[ \t]+)?working directory|cwd):[ \t]*([^\r\n<]+)$/gim;
  let cwd = '';
  promptsLoop: for (const prompt of prompts) {
    for (const part of Array.isArray(prompt) ? prompt : [prompt]) {
      const text = typeof part === 'string' ? part : part?.type === 'text' ? part.text : '';
      for (const [, primary, value] of text.matchAll(field)) {
        const path = value!.trim();
        // win32 also recognizes absolute POSIX paths.
        if (!win32.isAbsolute(path)) continue;
        if (primary) {
          cwd = path;
          break promptsLoop;
        }
        cwd ||= path;
      }
    }
  }
  return { project: projectName(cwd), cwd };
}

export function projectName(cwd: string) {
  if (!cwd) return 'unknown-project';
  const label = win32.basename(cwd).replace(/[^a-zA-Z0-9_-]+/g, '-').slice(0, 48) || 'root';
  return `${label}-${hash(cwd).slice(0, 16)}`;
}

export function directory(path: string) {
  const stat = lstatSync(path, { throwIfNoEntry: false });
  if (stat && !stat.isDirectory()) throw new Error(`Not a directory: ${path}`);
  return stat;
}

export function directories(path: string) {
  return directory(path) ? readdirSync(path, { withFileTypes: true }).filter(e => e.isDirectory()).map(e => join(path, e.name)) : [];
}

const temporary = /^\.(?:initial|state|meta)-[\da-f-]{36}\.tmp$/;

// Saves must finish synchronously, but expiry can yield between retries.
export function* renameAttempts(from: string, to: string, beforeRename?: () => void) {
  for (let attempt = 0; ; attempt++) {
    beforeRename?.();
    try { renameSync(from, to); return; } catch (error) {
      if (attempt >= 4 || !['EPERM', 'EACCES', 'EBUSY'].includes((error as NodeJS.ErrnoException).code ?? '')) throw error;
      yield 10 << attempt;
    }
  }
}

export function atomic(path: string, body: string | Buffer, kind = 'meta', beforeRename?: () => void) {
  const tmp = join(dirname(path), `.${kind}-${randomUUID()}.tmp`);
  try {
    writeFileSync(tmp, body, { mode: 0o600, flag: 'wx', flush: true });
    for (const delay of renameAttempts(tmp, path, beforeRename)) {
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, delay);
    }
  } catch (error) {
    rmSync(tmp, { force: true });
    throw error;
  }
}

interface Meta {
  sessionId: string; agentId?: string; project: string; cwd: string; created: string; lastUsed: string; model: string;
  label?: string;
  harness?: string;
  chain: Snapshot['chain'];
}

function read(folder: string, file: string, expected?: string) {
  const path = join(folder, file);
  if (!lstatSync(path).isFile()) throw new Error(`Not a regular file: ${path}`);
  if (!expected) return readFileSync(path);
  // The path may have been replaced between the proxy's check and the worker opening it.
  const fd = openSync(path, 'r');
  try {
    const stat = fstatSync(fd, { bigint: true });
    if (!stat.isFile() || stamp(stat) !== expected) throw new Error('Session changed');
    return readFileSync(fd);
  } finally { closeSync(fd); }
}

// A child agent can arrive first. An interrupted first save can also leave
// metadata but no committed state. Never treat a missing state alone as new.
function inspect(folder: string) {
  const names = readdirSync(folder);
  const pending = names.filter(name => temporary.test(name));
  const initial = pending.some(name => name.startsWith('.initial-'));
  const empty = names.every(name => name === 'agents' || pending.includes(name) || (initial && name === 'meta.json'));
  return { empty, pending };
}

export function metadata(folder: string): Meta {
  const raw = read(folder, 'meta.json').toString();
  let m: Meta;
  // JSON.parse errors can quote part of the label.
  try { m = JSON.parse(raw) as Meta; }
  catch { throw new Error('Invalid meta.json'); }
  if (!m || (m.agentId ?? m.sessionId) !== basename(folder) || !Number.isSafeInteger(m.chain?.depth) || m.chain.depth < 0 ||
      !Array.isArray(m.chain.items) || m.chain.items.length !== Math.min(128, m.chain.depth) ||
      m.chain.items.some(item => typeof item !== 'string') ||
      [m.sessionId, m.project, m.cwd, m.created, m.lastUsed, m.model, m.chain.prefix, m.chain.tail].some(v => typeof v !== 'string')) {
    throw new Error('Invalid meta.json');
  }
  if (typeof m.label !== 'string') delete m.label;
  if (typeof m.harness !== 'string') delete m.harness;
  return m;
}

function stamp(s: import('node:fs').BigIntStats) {
  return `${s.dev}:${s.ino}:${s.size}:${s.mtimeNs}:${s.ctimeNs}`;
}

export function stateStamp(folder: string, agentId?: string) {
  const project = dirname(folder), sessions = dirname(project);
  const path = agentId ? join(folder, 'agents', agentId) : folder;
  for (const dir of [dirname(sessions), sessions, project, folder, ...(agentId ? [join(folder, 'agents'), path] : [])]) {
    if (!directory(dir)) throw new Error('Missing folder');
  }
  const s = lstatSync(join(path, 'state.json'), { bigint: true, throwIfNoEntry: false });
  return { path, stamp: s ? stamp(s) : '-' };
}

export function load(folder: string, expected?: string) {
  const raw = read(folder, 'state.json', expected);
  let parsed: Snapshot & { version: number; digest: string };
  try { parsed = JSON.parse(raw.toString()) as typeof parsed; }
  catch (error) { throw new Error(`Unreadable state.json: ${String(error)}`, { cause: error }); }
  if (!parsed || typeof parsed !== 'object') throw new Error('Invalid state.json');
  const { version, digest, ...data } = parsed;
  if (version !== 1) throw new Error(`Unknown state.json version: ${version}`);
  // Detect damage even inside opaque kernel records, before any of them reach processTurn.
  if (hash(JSON.stringify(data)) !== digest) throw new Error('Invalid state.json (checksum mismatch)');
  return { session: hydrate(data), digest, raw };
}

function failure(folder: string, error: unknown) {
  return new Error(`${String(error)} in ${folder}. Retry, or delete the session folder.`);
}

export const dataRoot = join(homedir(), '.local', 'share', 'milion-context');

function locate(projects: string[], id: string) {
  for (const p of projects) {
    const path = join(p, id);
    if (directory(path)) return path;
  }
}

export function requestDirectory(sessionId: string, agentId: string | undefined, body: Body, root = dataRoot) {
  const { cwd } = projectOf(body);
  if (cwd) return cwd;
  if (!safe(sessionId) || (agentId !== undefined && !safe(agentId))) throw new Error('Invalid session or agent ID');
  const parent = locate(directories(join(root, 'sessions')), sessionId);
  if (!parent) return '';
  if (agentId && directory(join(parent, 'agents'))) {
    const folder = join(parent, 'agents', agentId);
    if (directory(folder) && !inspect(folder).empty) {
      const saved = metadata(folder).cwd;
      if (saved) return saved;
    }
  }
  return inspect(parent).empty ? '' : metadata(parent).cwd;
}

// Keep only the folder identity, not the live store or its conversation, in the page cache.
function folderCheck(folder: string, identity: ReturnType<typeof directory>) {
  return () => {
    const found = directory(folder);
    return !!identity && found?.ino === identity.ino && found.birthtimeMs === identity.birthtimeMs;
  };
}

type StoreRequest = Body | { cwd: string; model?: string; label?: string; harness?: string; parent?: string };
const harnessOf = (body: StoreRequest) => 'messages' in body ? undefined : body.harness;
function details(body: StoreRequest) {
  return 'messages' in body ? { ...projectOf(body), label: sessionLabel(body) } : { ...body, project: projectName(body.cwd) };
}

export function openStore(sessionId: string, agentId: string | undefined, body: StoreRequest, warn: (message: string) => void,
  root = dataRoot, side = false): Store & { reuse(body: StoreRequest, side: boolean): boolean; folderCheck(): () => boolean } {
  if (!safe(sessionId) || (agentId !== undefined && !safe(agentId))) throw new Error('Invalid session or agent ID');
  const base = join(root, 'sessions');
  const { project, cwd, label: initialLabel } = details(body);
  const harness = harnessOf(body);
  let folder = join(base, project, sessionId);
  try {
    const projects = directories(base);
    directory(join(base, project));
    const parent = locate(projects, sessionId);
    if (parent) folder = parent;
    if (agentId) {
      if (parent && !inspect(parent).empty && metadata(parent).harness !== harness) throw new Error('Session identity mismatch');
      directory(join(folder, 'agents'));
      folder = join(folder, 'agents', agentId);
    }
    let identity = directory(folder);
    let present = folderCheck(folder, identity);
    const { empty, pending } = identity ? inspect(folder) : { empty: true, pending: [] };
    // Claude Code can create the session folder through a subagent before its first main turn.
    if (empty && identity && harness === 'pi' && directory(join(folder, 'agents'))) throw new Error('Session identity mismatch');
    const existing = !empty;
    const meta = existing ? metadata(folder) : undefined;
    if (meta && (meta.sessionId !== sessionId || meta.agentId !== agentId || meta.harness !== harness)) throw new Error('Session identity mismatch');
    const saved = existing ? load(folder) : undefined;
    const statePath = join(folder, 'state.json');
    let digest = saved?.digest, committed = saved?.raw;
    // Size and last-write time can both survive an in-place edit. Compare the
    // actual bytes, including the envelope, before joining and before rename.
    function checkState() {
      const stat = lstatSync(statePath, { throwIfNoEntry: false });
      if (!committed && !stat) return;
      if (committed && stat?.isFile() && stat.size === committed.length && readFileSync(statePath).equals(committed)) return;
      throw new Error('state.json changed or went missing during this request');
    }
    const created = meta?.created ?? new Date().toISOString();
    let lastMeta = meta;
    let label = meta?.label ?? (side ? undefined : initialLabel);
    let model = String(body.model ?? ''), workingDirectory = cwd || meta?.cwd || '';
    // A failed save or deletion retires this entire group of overlapping
    // requests. Late replies must never publish its in-memory changes.
    let retired = false;
    function stillCurrent() {
      if (retired) return false;
      retired = !present();
      return !retired;
    }
    function checkFolder() {
      if (!stillCurrent()) throw new Error('Session folder removed, replaced or invalidated');
    }
    function other(path: string) {
      try { return load(path).session; } catch (error) { warn(failure(path, error).message); }
    }
    function writeOnce(name: string, bytes: Buffer) {
      const dir = resolve(folder, 'exports'), path = join(dir, name);
      checkFolder();
      try {
        const parent = lstatSync(dir, { throwIfNoEntry: false });
        if (parent && !parent.isDirectory()) return;
        if (!parent) mkdirSync(dir, { mode: 0o700 });
        const file = lstatSync(path, { throwIfNoEntry: false });
        if (file) return file.isFile() && readFileSync(path).equals(bytes) ? path : undefined;
        writeFileSync(path, bytes, { mode: 0o600, flag: 'wx' });
        return path;
      } catch (error) {
        if (!(error as NodeJS.ErrnoException).syscall) throw error;
      }
    }

    return {
      current: saved?.session,
      parentId: 'messages' in body ? undefined : body.parent,
      folderCheck: () => present,
      exportDir: resolve(folder, 'exports'),
      reuse(next, side) {
        try {
          if (!stillCurrent()) return false;
          checkState();
          if (harnessOf(next) !== harness) return false;
          if (!side) {
            const info = details(next);
            label ??= info.label;
            model = String(next.model ?? '');
            workingDirectory = info.cwd || workingDirectory;
          }
          return true;
        } catch (error) {
          retired = true;
          throw failure(folder, error);
        }
      },
      *parents() {
        const paths = agentId ? (parent ? [parent] : []) : projects.flatMap(directories);
        const candidates: { path: string; meta: Meta }[] = [];
        for (const path of paths) {
          try {
            const info = inspect(path);
            if (info.empty) continue;
            const m = metadata(path);
            if (m.harness !== harness) continue;
            // A kill between the two renames leaves the staged state beside
            // the old committed one. Its chain, not the newer meta, wins.
            if (info.pending.length) m.chain = load(path).session.chain;
            if (m.chain.depth >= 8) candidates.push({ path, meta: m });
          } catch (error) { warn(failure(path, error).message); }
        }
        for (const { path, meta } of candidates.sort((a, b) => b.meta.lastUsed.localeCompare(a.meta.lastUsed))) {
          yield { chain: meta.chain, load: () => other(path) };
        }
      },
      find(id) {
        const [session, agent, extra] = id.split('/');
        if (!session || !safe(session) || (agent !== undefined && !safe(agent)) || extra !== undefined) return;
        try {
          let path = locate(projects, session);
          if (!path) return;
          if (agent) {
            const agents = join(path, 'agents');
            path = join(agents, agent);
            if (!directory(agents) || !directory(path)) return;
          }
          if (inspect(path).empty) return;
          const info = metadata(path);
          if (info.sessionId !== session || info.agentId !== agent || info.harness !== harness) return;
          return other(path);
        } catch (error) { warn(`Cannot read session ${id}: ${String(error)}`); }
      },
      write(...args) {
        try {
          checkFolder();
          return writer(join(folder, 'exports'))(...args);
        } catch (error) { throw failure(folder, error); }
      },
      writeResult(ref, text) {
        if (!/^m\d+$/.test(ref)) throw new Error('Invalid message reference');
        return !!writeOnce(`${ref}.txt`, Buffer.from(text));
      },
      writeImage(ref, digest, mime, bytes) {
        if (!/^m\d+$/.test(ref) || !/^[a-f0-9]{64}$/.test(digest)) throw new Error('Invalid image name');
        return writeOnce(`${ref}-${digest.slice(0, 8)}.${extension(mime)}`, bytes);
      },
      save(data) {
        try {
          if (retired) throw new Error('Session invalidated by an earlier failure');
          const payload = JSON.stringify(data);
          const next = hash(payload);
          if (!identity) {
            mkdirSync(folder, { mode: 0o700, recursive: true });
            identity = directory(folder);
            present = folderCheck(folder, identity);
          } else checkFolder();
          const metaPath = join(folder, 'meta.json');
          function checkCommit() {
            checkFolder();
            checkState();
          }
          if (next === digest && lastMeta && lastMeta.label === label && Date.now() - Date.parse(lastMeta.lastUsed) < 60_000) return checkState();
          const info: Meta = { sessionId, agentId, project: parent ? basename(dirname(parent)) : project,
            cwd: workingDirectory, created, lastUsed: new Date().toISOString(), model,
            label, harness, chain: data.chain };
          if (next === digest) {
            atomic(metaPath, JSON.stringify(info, null, 2), 'meta', checkCommit);
            lastMeta = info;
            return;
          }
          // Reuse the serialized snapshot rather than stringifying the archive twice.
          const raw = Buffer.from(`{"version":1,"digest":"${next}",${payload.slice(1)}`);
          if (digest && !(lstatSync(statePath).mode & 0o222)) throw new Error('Read-only state.json');
          // Stage state first; its rename is the commit point.
          let published = false;
          try {
            atomic(statePath, raw, digest ? 'state' : 'initial', () => {
              if (!published) {
                atomic(metaPath, JSON.stringify(info, null, 2), 'meta', checkFolder);
                published = true;
                for (const name of pending.splice(0)) rmSync(join(folder, name), { force: true });
              }
              checkCommit();
            });
          } catch (error) {
            if (published && stillCurrent()) {
              if (lastMeta) atomic(metaPath, JSON.stringify(lastMeta, null, 2), 'meta', checkFolder);
              else rmSync(metaPath);
            }
            throw error;
          }
          digest = next;
          committed = raw;
          lastMeta = info;
        } catch (error) {
          retired = true;
          throw failure(folder, error);
        }
      },
    };
  } catch (error) { throw failure(folder, error); }
}

// Image suffixes follow billion-context image-restore.ts so Read recognizes the bytes.
function extension(mediaType?: string) {
  if (mediaType === undefined) return 'txt';
  const sub = mediaType.split('/')[1]?.toLowerCase();
  if (sub === 'jpeg') return 'jpg';
  return sub && ['png', 'jpg', 'gif', 'webp', 'svg'].includes(sub) ? sub : 'img';
}

export const writer = (dir: string): Write => (id, body, target, mediaType) => {
  // Model paths bypass harness permissions. Keep only a label, never a destination.
  // win32.basename understands both separators and drive-relative names on every OS.
  const label = target && (win32.basename(target).replace(/[^A-Za-z0-9._-]/g, '').slice(0, 80).replace(/\.+$/, '') || 'export');
  const ref = id.replace(/[^A-Za-z0-9_-]/g, '-');
  const exists = directory(dir);
  const suffix = label ? `-${label}` : `.${extension(mediaType)}`;
  const path = join(dir, `${ref}-${randomUUID()}${suffix}`);
  try {
    if (!exists) mkdirSync(dir, { mode: 0o700 });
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
