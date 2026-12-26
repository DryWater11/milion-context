import { execFile } from 'node:child_process';
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, rmdirSync, statSync, unlinkSync } from 'node:fs';
import { readFile, readdir } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { isDeepStrictEqual, promisify } from 'node:util';
import { createConfig, object, parseObject, projectRoot, readProblem, writeTarget } from './config.ts';
import { agentDirectory, billion, exclusion, extensions, helper, localPath, packages, pattern } from './pi-entries.ts';
import { atomic, hash } from './store.ts';

const cliPath = join(import.meta.dirname, 'cli.ts');
const hook = { hooks: [{ type: 'command', command: process.execPath, args: [cliPath, 'start'], timeout: 30 }] };
const reload = 'Open sessions update when Claude Code reloads settings; restarting them is safest.';

interface Connection {
  version: 1;
  target: string;
  settingsPath?: string;
  original: string | null;
  written: string;
  exact: boolean;
  env: Record<string, string>;
  hook?: typeof hook;
  created: { directory: boolean; env: boolean; hooks: boolean; sessionStart: boolean };
  pi?: { extension: string; created: boolean };
  pending?: Connection | null;
  beforeHash?: string | null;
}

// A new file under a linked directory needs the same record key before and after creation.
function destination(path: string): string {
  const target = writeTarget(path);
  if (existsSync(target) || path === dirname(path)) return target;
  return join(destination(dirname(path)), basename(path));
}

function localSettings() {
  return join(projectRoot(process.cwd()), '.claude', 'settings.local.json');
}

function location(global: boolean) {
  const user = join(homedir(), '.claude');
  if (global) return resolve(process.env.CLAUDE_CONFIG_DIR || user, 'settings.json');
  const path = localSettings();
  const dir = dirname(path);
  const personal = destination(user);
  if (!relative(destination(dir), personal) || !relative(dirname(destination(path)), personal)) {
    throw new Error(`${path}: personal Claude Code directory; use --global`);
  }
  return path;
}

function hasEntries(data: Record<string, unknown>, record: Connection) {
  if (record.pi) return Array.isArray(data.extensions) && data.extensions.includes(record.pi.extension);
  const url = record.env.ANTHROPIC_BASE_URL;
  if (url && object(data.env) && data.env.ANTHROPIC_BASE_URL === url) return true;
  if (isDeepStrictEqual(record.hook, record.pending?.hook)) return false;
  const starts = object(data.hooks) ? data.hooks.SessionStart : undefined;
  return !!record.hook && Array.isArray(starts) && starts.some(entry => isDeepStrictEqual(entry, record.hook));
}

function load(file: string, target: string, current: string | null, data: Record<string, unknown>) {
  if (!existsSync(file)) return {};
  const record = parseObject(file, readFileSync(file)).data as unknown as Connection;
  if (record.version !== 1 || record.target !== target || !object(record.env) || !object(record.created)) {
    throw new Error(`${file}: invalid connection record`);
  }
  if (record.pending === undefined) return { saved: record };
  // A foreign edit can hide a successful settings rename before the record is finalized.
  if (current === record.beforeHash || (current !== record.written && !hasEntries(data, record))) {
    return { saved: record.pending ?? undefined };
  }
  if (current !== record.written) record.exact = false;
  delete record.pending;
  delete record.beforeHash;
  return { saved: record, finalize: true };
}

function format(data: Record<string, unknown>, raw: string, bytes?: Buffer) {
  const bom = bytes?.subarray(0, 3).toString() === '\uFEFF' ? '\uFEFF' : '';
  const newline = raw.match(/\r\n|\r|\n/)?.[0] ?? '\n';
  const indent = raw.match(/[\r\n]([\t ]*)(?=")/)?.[1] ?? (bytes && !/[\r\n]/.test(raw.trim()) ? '' : '  ');
  const end = !bytes || /[\r\n]$/.test(raw) ? newline : '';
  return bom + JSON.stringify(data, null, indent).replaceAll('\n', newline) + end;
}

function shown(key: string, value: unknown) {
  const url = typeof value === 'string' ? URL.parse(value) : null;
  if (url?.host) return `${url.protocol}//${url.host}`;
  if (key === 'ANTHROPIC_BASE_URL') return '[hidden]';
  if (typeof value !== 'string') return object(value) || Array.isArray(value) ? '[non-string]' : String(value);
  return /[@?#]/.test(value) ? '[hidden]' : JSON.stringify(value);
}

const flags = { CLAUDE_CODE_GATEWAY_HINT_HEADERS: '1', DISABLE_AUTO_COMPACT: '1' };
const address = (port: number) => `http://127.0.0.1:${port}`;

function enable(path: string, data: Record<string, unknown>, record: Connection) {
  const { port } = createConfig().global();
  const wanted = { ANTHROPIC_BASE_URL: address(port), ...flags };
  if (data.env === undefined) data.env = {};
  if (!object(data.env)) throw new Error(`${path}: env: expected an object`);
  if (data.hooks === undefined) data.hooks = {};
  if (!object(data.hooks)) throw new Error(`${path}: hooks: expected an object`);
  if (data.hooks.SessionStart === undefined) data.hooks.SessionStart = [];
  const starts = data.hooks.SessionStart;
  if (!Array.isArray(starts)) throw new Error(`${path}: hooks.SessionStart: expected an array`);
  for (const [key, value] of Object.entries(wanted)) {
    const current = data.env[key];
    if (current === value) continue;
    if (current !== undefined && current !== record.env[key]) {
      throw new Error(`${path}: env.${key} is ${shown(key, current)}; remove it first`);
    }
    data.env[key] = record.env[key] = value;
  }
  const previous = record.hook && starts.findIndex(entry => isDeepStrictEqual(entry, record.hook));
  if (previous !== undefined && previous >= 0) starts[previous] = hook;
  else if (!starts.some(entry => isDeepStrictEqual(entry, hook))) starts.push(hook);
  else return;
  record.hook = hook;
}

function disable(data: Record<string, unknown>, record: Connection) {
  const kept = [];
  for (const [key, value] of Object.entries(record.env)) {
    if (object(data.env) && data.env[key] === value) delete data.env[key];
    else kept.push(key);
  }
  if (record.created.env && object(data.env) && !Object.keys(data.env).length) delete data.env;
  const hooks = data.hooks;
  if (record.hook) {
    const starts = object(hooks) ? hooks.SessionStart : undefined;
    const index = Array.isArray(starts) ? starts.findIndex(entry => isDeepStrictEqual(entry, record.hook)) : -1;
    if (Array.isArray(starts) && index >= 0) starts.splice(index, 1);
    else kept.push('SessionStart');
  }
  if (object(hooks)) {
    if (record.created.sessionStart && Array.isArray(hooks.SessionStart) && !hooks.SessionStart.length) delete hooks.SessionStart;
    if (record.created.hooks && !Object.keys(hooks).length) delete data.hooks;
  }
  return kept.length ? ` Left changed entries alone: ${kept.join(', ')}.` : '';
}

function remove(target: string, directory: boolean) {
  unlinkSync(target);
  if (!directory) return;
  try { rmdirSync(dirname(target)); } catch (error) {
    if (!['ENOTEMPTY', 'EEXIST'].includes((error as NodeJS.ErrnoException).code ?? '')) throw error;
  }
}

async function warnIfTracked(path: string) {
  try {
    await promisify(execFile)('git', ['check-ignore', '-q', '--', path], { cwd: dirname(dirname(path)) });
  } catch (error) {
    if (object(error) && error.code === 1) console.warn('Warning: git does not ignore this settings file.');
  }
}

function startHooks(starts: unknown[], paths: Set<string>) {
  const hooks = [];
  for (const group of starts) {
    if (!object(group) || !Array.isArray(group.hooks)) continue;
    for (const entry of group.hooks) {
      if (!object(entry) || entry.type !== 'command' || !Array.isArray(entry.args)) continue;
      const [cli, action] = entry.args as unknown[];
      if (typeof cli !== 'string' || !paths.has(cli) || action !== 'start' || entry.args.length !== 2) continue;
      hooks.push({ node: entry.command, cli, group });
    }
  }
  return hooks;
}

export function connectionStatus(port: number | undefined, problems: string[]) {
  const global = location(true);
  const env: Record<string, unknown> = {};
  let shared: string | undefined = join(process.cwd(), '.claude', 'settings.json');
  const starts = new Map<string, unknown[]>();
  const paths = new Set([cliPath]);
  const sources = new Map<string, string>();
  let projectRecord: Connection | undefined, globalRecord: Connection | undefined;
  let local: string | undefined;

  function inspect(path: string, scope: 'global' | 'shared' | 'local') {
    let bytes, data: Record<string, unknown> = {};
    try {
      if (lstatSync(path, { throwIfNoEntry: false })) {
        bytes = readFileSync(path);
        data = parseObject(path, bytes).data;
      }
      if (object(data.env)) {
        for (const key of ['ANTHROPIC_BASE_URL', ...Object.keys(flags)]) {
          if (!Object.hasOwn(data.env, key)) continue;
          sources.set(key, path);
          env[key] = data.env[key];
        }
      } else if (data.env !== undefined) throw new Error(`${path}: env: expected an object`);
      const hooks = data.hooks;
      if (hooks !== undefined && !object(hooks)) throw new Error(`${path}: hooks: expected an object`);
      if (hooks?.SessionStart !== undefined) {
        if (!Array.isArray(hooks.SessionStart)) throw new Error(`${path}: hooks.SessionStart: expected an array`);
        starts.set(path, hooks.SessionStart);
      }
    } catch (error) {
      problems.push(readProblem(path, error));
    }
    if (scope === 'shared') return;
    let file = path;
    try {
      const target = destination(path);
      file = recordPath(target);
      // Resolve interrupted writes in memory only, even when load suggests finalizing.
      const { saved } = load(file, target, bytes ? hash(bytes) : null, data);
      const previous = saved?.hook?.hooks[0]?.args[0];
      if (previous) paths.add(previous);
      if (scope === 'global') globalRecord = saved;
      else projectRecord = saved;
    } catch (error) {
      problems.push(readProblem(file, error));
    }
  }

  inspect(global, 'global');
  try {
    if (!relative(destination(global), destination(shared))) shared = undefined;
  } catch { /* Inspect independently when a path cannot be resolved. */ }
  if (shared) inspect(shared, 'shared');
  try {
    local = localSettings();
    inspect(local, 'local');
  } catch (error) { problems.push(readProblem(process.cwd(), error)); }

  const source = sources.get('ANTHROPIC_BASE_URL');
  const base = env.ANTHROPIC_BASE_URL;
  const connected = port !== undefined && (base === address(port) || base === `${address(port)}/`);
  if (connected) {
    const target = source === global && !projectRecord ? global : local;
    let trailingSlash = base !== address(port);
    function command(file = target) {
      const name = file === global ? 'mc on --global' : 'mc on';
      if (trailingSlash && file === source) {
        problems.push(`Remove the trailing slash from ANTHROPIC_BASE_URL in ${source} before running ${name}.`);
        trailingSlash = false;
      }
      return name;
    }
    for (const [key, value] of Object.entries(flags)) {
      if (env[key] === value) continue;
      const file = sources.get(key);
      if (!file) problems.push(`Missing ${key}; run ${command()} again.`);
      else if (file === local || file === target) {
        problems.push(`Set ${key} in ${file} to "1" or remove it before running ${command(file)}.`);
      } else {
        problems.push(`${key} is inherited from ${file}; run ${command(local)} to override it for this project.`);
      }
    }
    const hooks = [...starts].flatMap(([file, groups]) => {
      const record = file === global ? globalRecord : file === local ? projectRecord : undefined;
      // enable replaces only the first matching group in its own file.
      const owned = groups.find(group => isDeepStrictEqual(group, record?.hook));
      return startHooks(groups, paths).map(hook => ({ ...hook, file, owned: hook.group === owned }));
    });
    const broken = hooks.filter(({ node, cli }) => typeof node !== 'string' || !existsSync(node) || !existsSync(cli));
    if (!hooks.length) problems.push(`Missing SessionStart hook for cli.ts; run ${command()} again.`);
    for (const { file, owned } of broken) {
      let repair = 'remove it from that file';
      if (owned) repair = `run ${command(file)} again`;
      else if (broken.length === hooks.length) {
        repair += ` and run ${command(file === global && source === global ? global : local)}`;
      }
      problems.push(`SessionStart hook in ${file} cannot find Node or cli.ts; ${repair}.`);
    }
  } else if (port !== undefined && (projectRecord || globalRecord)) {
    const command = projectRecord ? 'mc on' : 'mc on --global';
    const record = projectRecord ?? globalRecord;
    const target = projectRecord ? local : global;
    if (shared && source === shared && globalRecord) {
      problems.push(`${shared} overrides the global connection. Run mc on to connect this project without changing that file.`);
    } else if (!source || (projectRecord && source !== target)) {
      problems.push(`Missing ANTHROPIC_BASE_URL in ${target}; run ${command} again.`);
    } else if (source === target && record?.env?.ANTHROPIC_BASE_URL === base) {
      problems.push(`Proxy port changed to ${port}; run ${command} again.`);
    } else {
      problems.push(`Remove ANTHROPIC_BASE_URL from ${source} before running ${command}.`);
    }
  }
  if (connected) return { connected, text: `yes (${source})` };
  if (!source) return { connected, text: 'no (no base URL is set)' };
  const state = port === undefined ? 'unknown' : 'no';
  return { connected, text: `${state} (${source} sends traffic to ${shown('ANTHROPIC_BASE_URL', base)})` };
}

export async function connectedProjects(root: string) {
  const directory = join(root, 'connections');
  const projects: string[] = [];
  for (const file of await readdir(directory).catch(() => [])) {
    if (!/^[0-9a-f]{64}\.json$/.test(file)) continue;
    const path = join(directory, file);
    try {
      const { target, version, settingsPath = target } = parseObject(path, await readFile(path)).data;
      if (version !== 1 || typeof target !== 'string' || !isAbsolute(target) || file !== `${hash(target)}.json`) continue;
      if (typeof settingsPath !== 'string' || !isAbsolute(settingsPath)) continue;
      if (basename(settingsPath) === 'settings.local.json' && basename(dirname(settingsPath)) === '.claude') {
        projects.push(dirname(dirname(settingsPath)));
      }
    } catch { /* Ignore unreadable records. */ }
  }
  return projects;
}

function enablePi(path: string, data: Record<string, unknown>, record: Connection) {
  if (pattern(helper)) throw new Error(`${helper}: pi would read this path as a pattern; move the repo first.`);
  if (!statSync(helper, { throwIfNoEntry: false })?.isFile()) throw new Error(`Missing pi extension: ${helper}`);
  const entries = extensions(path, data);
  const old = record.pi ? entries.indexOf(record.pi.extension) : -1;
  const present = entries.findIndex(s => !pattern(s) && !relative(localPath(path, s), helper));
  if (present >= 0 && present !== old) {
    if (old >= 0) entries.splice(old, 1);
    delete record.pi;
    return;
  }
  record.pi = { extension: helper, created: old >= 0 ? record.pi!.created : data.extensions === undefined };
  entries[old < 0 ? entries.length : old] = helper;
  data.extensions = entries;
}

function disablePi(data: Record<string, unknown>, record: Connection) {
  const entries = data.extensions;
  if (!record.pi || !Array.isArray(entries) || !entries.includes(record.pi.extension)) {
    return ' Extension entry gone or changed; left settings alone.';
  }
  entries.splice(entries.indexOf(record.pi.extension), 1);
  if (record.pi.created && !entries.length) delete data.extensions;
  return '';
}

function readSettings(path: string) {
  return lstatSync(path, { throwIfNoEntry: false }) ? parseObject(path, readFileSync(path)).data : {};
}

// pi checks the directory itself first, then only its direct children.
function discovered(dir: string, children = true): { path: string; owner: string }[] {
  if (!statSync(dir, { throwIfNoEntry: false })?.isDirectory()) return [];
  const manifest = readSettings(join(dir, 'package.json')).pi;
  if (object(manifest) && Array.isArray(manifest.extensions) && manifest.extensions.every(e => typeof e === 'string')) {
    const files = manifest.extensions.map(e => resolve(dir, e)).filter(existsSync);
    if (files.length) return files.map(path => ({ path, owner: dir }));
  }
  for (const name of ['index.ts', 'index.js']) if (existsSync(join(dir, name))) return [{ path: join(dir, name), owner: dir }];
  if (!children) return [];
  return readdirSync(dir).flatMap(name => {
    if (name.startsWith('.') || name === 'node_modules') return [];
    const file = join(dir, name);
    if (!statSync(file, { throwIfNoEntry: false })?.isFile()) return discovered(file, false);
    return /\.[jt]s$/.test(name) ? [{ path: file, owner: file }] : [];
  });
}

function billionExtension({ path, owner }: { path: string; owner: string }) {
  return isBillion(path) || (owner !== path && isBillion(owner));
}

function isBillion(path: string) {
  if (billion(path)) return true;
  const info = statSync(path, { throwIfNoEntry: false });
  if (!info) return false;
  const target = writeTarget(path);
  if (billion(target)) return true;
  for (let dir = info.isDirectory() ? target : dirname(target); ; dir = dirname(dir)) {
    const manifest = join(dir, 'package.json');
    if (lstatSync(manifest, { throwIfNoEntry: false })) {
      const name = readSettings(manifest).name;
      return typeof name === 'string' && billion(name);
    }
    if (dir === dirname(dir)) return false;
  }
}

function localPackageProblem(dir: string, entry: string, problem: string) {
  if (isBillion(dir)) return problem;
  if (!statSync(dir, { throwIfNoEntry: false })?.isDirectory()) return;
  if (discovered(join(dir, 'extensions')).some(billionExtension)) return problem;
  const manifest = readSettings(join(dir, 'package.json')).pi;
  if (!object(manifest) || manifest.extensions === undefined) return;
  const entries = manifest.extensions;
  if (!Array.isArray(entries) || !entries.every(e => typeof e === 'string')) {
    return `${entry}: cannot check for billion-context; fix pi.extensions in the package manifest.`;
  }
  for (const source of entries) {
    // pi expands package globs before discovery. Don't try to reproduce its resolver.
    if (/^[!+-]/.test(source)) continue;
    if (pattern(source)) return `${entry}: cannot rule out billion-context in a manifest glob; use explicit extension paths.`;
    const path = resolve(dir, source);
    if (isBillion(path) || discovered(path).some(billionExtension)) return problem;
  }
}

// Filesystem errors can quote a credential-bearing settings value, even when the file doesn't exist.
function inspectPi<T>(label: string, inspect: () => T): T {
  try { return inspect(); }
  catch (cause) { throw new Error(`${label}: cannot check for billion-context; verify the paths.`, { cause }); }
}

const piProject = () => join(process.cwd(), '.pi', 'settings.json');

function piProblems(path: string, data: Record<string, unknown>, active?: string) {
  const project = piProject();
  const local = readSettings(project);
  const problems: string[] = [];
  // The connection is global. A project may add a conflict, never hide a personal one.
  // For explicit extension paths pi resolves the project first, with each scope's own patterns.
  for (const [file, settings] of [[project, local], [path, data]] as const) {
    for (const pkg of packages(file, settings, file === project)) {
      const conflict = inspectPi(pkg.entry, () => {
        // A local file is loaded directly by pi, bypassing package filters.
        if (!pkg.enabled && !(pkg.path && statSync(pkg.path, { throwIfNoEntry: false })?.isFile())) return;
        if (billion(pkg.source)) return pkg.problem;
        if (pkg.path) return localPackageProblem(pkg.path, pkg.entry, pkg.problem);
      });
      if (conflict) problems.push(conflict);
    }
    const entries = extensions(file, settings);
    for (const [i, entry] of entries.entries()) {
      if (pattern(entry)) continue;
      const label = `${file}: extensions[${i}]`;
      inspectPi(label, () => {
        const source = localPath(file, entry);
        const files = discovered(source);
        if (!files.length) files.push({ path: source, owner: source });
        const helperPath = active;
        if (helperPath && files.some(f => !relative(f.path, helperPath))) {
          const override = exclusion(file, entries, helperPath);
          if (override) problems.push(`${file}: remove the pi extension override at ${override} and reload pi.`);
          active = undefined;
        }
        if (files.some(f => !exclusion(file, entries, f.path) && billionExtension(f))) {
          problems.push(`${label} points to billion-context; remove that entry.`);
        }
      });
    }
    const dir = join(dirname(file), 'extensions');
    inspectPi(dir, () => {
      for (const extension of discovered(dir)) {
        if (!exclusion(file, entries, extension.path, true) && billionExtension(extension)) {
          problems.push(`Move billion-context out of pi's extensions directory: ${extension.owner}.`);
        }
      }
    });
  }
  return problems;
}

export function piStatus(problems: string[]) {
  let path = 'PI_CODING_AGENT_DIR', connected = false;
  try {
    const dir = agentDirectory();
    path = join(dir, 'settings.json');
    if (!statSync(dir, { throwIfNoEntry: false })?.isDirectory()) return { connected, text: `no (pi not found in ${dir})` };
    const target = destination(path);
    const bytes = existsSync(target) ? readFileSync(target) : undefined;
    const data = bytes ? parseObject(path, bytes).data : {};
    const { saved } = load(recordPath(target, true), target, bytes ? hash(bytes) : null, data);
    const entry = saved?.pi?.extension ?? helper;
    connected = extensions(path, data).some(s => !pattern(s) && !relative(localPath(path, s), entry));
    if (saved && !connected) problems.push(`Missing pi extension entry in ${path}; run mc on pi again.`);
    if (connected) {
      if (!statSync(entry, { throwIfNoEntry: false })?.isFile()) {
        problems.push(`Missing pi extension referenced by ${path}; run mc on pi from the new repo location.`);
      }
      problems.push(...piProblems(path, data, entry));
    }
  } catch (error) {
    const file = error instanceof Error && error.message.startsWith(piProject()) ? piProject() : path;
    problems.push(`${readProblem(file, error)}; repair the file and retry mc status.`);
  }
  return { connected, text: `${connected ? 'yes' : 'no'} (${path})` };
}

export function connectPi(action: 'on' | 'off') {
  const dir = agentDirectory(), path = join(dir, 'settings.json');
  if (!statSync(dir, { throwIfNoEntry: false })?.isDirectory()) throw new Error(`pi not found in ${dir}.`);
  // Like pi's proper-lockfile with realpath:false. Never break a lock, even an old one.
  const lock = `${path}.lock`;
  for (let attempt = 1; ; attempt++) {
    try { mkdirSync(lock); break; } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
      if (attempt === 10) throw new Error(`${path} is locked; wait for pi to finish and try again.`, { cause: error });
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);
    }
  }
  const owner = lstatSync(lock, { bigint: true });
  function check() {
    const now = lstatSync(lock, { bigint: true });
    if (now.ino !== owner.ino || now.birthtimeNs !== owner.birthtimeNs) throw new Error(`Lost lock on ${path}`);
  }
  try { change(action, path, check); }
  finally { check(); rmdirSync(lock); }
}

function recordPath(target: string, pi = false) {
  const key = pi ? `pi\0${target}` : target;
  return join(homedir(), '.local', 'share', 'milion-context', 'connections', `${hash(key)}.json`);
}

export async function connect(action: 'on' | 'off', global: boolean) {
  const path = location(global);
  change(action, path);
  if (!global && action === 'on') await warnIfTracked(path);
}

function change(action: 'on' | 'off', path: string, checkLock?: () => void) {
  const pi = !!checkLock;
  const notice = !pi ? reload : action === 'on' ? 'Run /reload or restart open pi sessions.'
    : 'Restart open pi sessions; they still send requests to the proxy until then.';
  const target = destination(path);
  const file = recordPath(target, pi);
  if (action === 'off' && !existsSync(file)) {
    console.log(`${path}: not connected through mc on.`);
    return;
  }
  const bytes = existsSync(target) ? readFileSync(target) : undefined;
  const { data, raw } = parseObject(path, bytes ?? Buffer.from('{}'));
  const current = bytes ? hash(bytes) : null;
  const { saved, finalize } = load(file, target, current, data);
  if (pi && action === 'on') {
    const problems = piProblems(path, data);
    if (problems.length) throw new Error(problems.join('\n'));
  }
  checkLock?.();
  if (action === 'off' && (!saved || !bytes)) {
    unlinkSync(file);
    console.log(saved ? `${path} is gone; removed the record.${pi ? ` ${notice}` : ''}` : `${path}: not connected through mc on.`);
    return;
  }
  const before = JSON.stringify(data);
  const unchanged = saved?.written === current;
  if (action === 'off' && saved) {
    let note = '';
    if (unchanged && saved.exact) {
      if (saved.original === null) remove(target, saved.created.directory);
      else atomic(target, Buffer.from(saved.original, 'base64'), 'settings', checkLock);
    } else if (pi || bytes?.toString('base64') !== saved.original) {
      note = pi ? disablePi(data, saved) : disable(data, saved);
      if (!pi && saved.original === null && !Object.keys(data).length) remove(target, saved.created.directory);
      else if (JSON.stringify(data) !== before) atomic(target, format(data, raw, bytes), 'settings', checkLock);
    }
    unlinkSync(file);
    console.log(`Disconnected ${path}.${note} ${notice}`);
    return;
  }
  const record: Connection = saved && bytes ? structuredClone(saved) : {
    version: 1, target, original: bytes?.toString('base64') ?? null, written: '', exact: true, env: {},
    created: { directory: !existsSync(dirname(target)), env: data.env === undefined, hooks: data.hooks === undefined,
      sessionStart: !object(data.hooks) || data.hooks.SessionStart === undefined },
  };
  // A resolved link target need not identify the project that owns the settings.
  if (path !== target) record.settingsPath = path;
  if (pi) enablePi(path, data, record);
  else enable(path, data, record);
  const changed = JSON.stringify(data) !== before;
  if (changed) {
    const body = format(data, raw, bytes);
    // A refresh after a foreign edit must never make it safe to roll that edit back.
    if (saved && bytes && !unchanged && bytes.toString('base64') !== record.original) record.exact = false;
    record.written = hash(body);
    mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
    atomic(file, JSON.stringify({ ...record, pending: saved ?? null, beforeHash: current }), 'meta', checkLock);
    if (!pi) mkdirSync(dirname(target), { recursive: true, mode: 0o700 });
    atomic(target, body, 'settings', checkLock);
  }
  if (changed || finalize || ((!pi || saved) && saved?.settingsPath !== record.settingsPath)) {
    atomic(file, JSON.stringify(record), 'meta', checkLock);
  }
  console.log(`Connected ${path}. ${notice}`);
}
