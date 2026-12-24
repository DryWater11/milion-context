import { execFile } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, rmdirSync, unlinkSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join, relative, resolve } from 'node:path';
import { isDeepStrictEqual, promisify } from 'node:util';
import { createConfig, object, parseObject, projectRoot, writeTarget } from './config.ts';
import { atomic, hash } from './store.ts';

const hook = { hooks: [{ type: 'command', command: process.execPath, args: [join(import.meta.dirname, 'cli.ts'), 'start'], timeout: 30 }] };
const reload = 'Open sessions update when Claude Code reloads settings; restarting them is safest.';

interface Connection {
  version: 1;
  target: string;
  original: string | null;
  written: string;
  exact: boolean;
  env: Record<string, string>;
  hook?: typeof hook;
  created: { directory: boolean; env: boolean; hooks: boolean; sessionStart: boolean };
  pending?: Connection | null;
  beforeHash?: string | null;
}

// A new file under a linked directory needs the same record key before and after creation.
function destination(path: string): string {
  const target = writeTarget(path);
  if (existsSync(target) || path === dirname(path)) return target;
  return join(destination(dirname(path)), basename(path));
}

function location(global: boolean) {
  const user = join(homedir(), '.claude');
  if (global) return resolve(process.env.CLAUDE_CONFIG_DIR || user, 'settings.json');
  const root = projectRoot(process.cwd());
  const dir = join(root, '.claude');
  const path = join(dir, 'settings.local.json');
  const personal = destination(user);
  if (!relative(destination(dir), personal) || !relative(dirname(destination(path)), personal)) {
    throw new Error(`${path}: personal Claude Code directory; use --global`);
  }
  return path;
}

function hasEntries(data: Record<string, unknown>, record: Connection) {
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

function enable(path: string, data: Record<string, unknown>, record: Connection) {
  const { port } = createConfig().global();
  const wanted = {
    ANTHROPIC_BASE_URL: `http://127.0.0.1:${port}`,
    CLAUDE_CODE_GATEWAY_HINT_HEADERS: '1', DISABLE_AUTO_COMPACT: '1',
  };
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

export async function connect(action: 'on' | 'off', global: boolean) {
  const path = location(global);
  const target = destination(path);
  const file = join(homedir(), '.local', 'share', 'milion-context', 'connections', `${hash(target)}.json`);
  if (action === 'off' && !existsSync(file)) {
    console.log(`${path}: not connected through mc on.`);
    return;
  }
  const bytes = existsSync(target) ? readFileSync(target) : undefined;
  const { data, raw } = parseObject(path, bytes ?? Buffer.from('{}'));
  const current = bytes ? hash(bytes) : null;
  const { saved, finalize } = load(file, target, current, data);
  if (action === 'off' && (!saved || !bytes)) {
    unlinkSync(file);
    console.log(saved ? `${path} is gone; removed the record.` : `${path}: not connected through mc on.`);
    return;
  }
  const before = JSON.stringify(data);
  const unchanged = saved?.written === current;
  if (action === 'off' && saved) {
    let note = '';
    if (unchanged && saved.exact) {
      if (saved.original === null) remove(target, saved.created.directory);
      else atomic(target, Buffer.from(saved.original, 'base64'), 'settings');
    } else if (bytes?.toString('base64') !== saved.original) {
      note = disable(data, saved);
      if (saved.original === null && !Object.keys(data).length) remove(target, saved.created.directory);
      else if (JSON.stringify(data) !== before) atomic(target, format(data, raw, bytes), 'settings');
    }
    unlinkSync(file);
    console.log(`Disconnected ${path}.${note} ${reload}`);
    return;
  }
  const record: Connection = saved && bytes ? structuredClone(saved) : {
    version: 1, target, original: bytes?.toString('base64') ?? null, written: '', exact: true, env: {},
    created: { directory: !existsSync(dirname(target)), env: data.env === undefined, hooks: data.hooks === undefined,
      sessionStart: !object(data.hooks) || data.hooks.SessionStart === undefined },
  };
  enable(path, data, record);
  const changed = JSON.stringify(data) !== before;
  if (changed) {
    const body = format(data, raw, bytes);
    // A refresh after a foreign edit must never make it safe to roll that edit back.
    if (saved && bytes && !unchanged && bytes.toString('base64') !== record.original) record.exact = false;
    record.written = hash(body);
    mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
    atomic(file, JSON.stringify({ ...record, pending: saved ?? null, beforeHash: current }));
    mkdirSync(dirname(target), { recursive: true, mode: 0o700 });
    atomic(target, body, 'settings');
  }
  if (changed || finalize) atomic(file, JSON.stringify(record));
  console.log(`Connected ${path}. ${reload}`);
  if (!global) await warnIfTracked(path);
}
