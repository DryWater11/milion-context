import { lstatSync, mkdirSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { lstat, readFile, stat } from 'node:fs/promises';
import { setTimeout as wait } from 'node:timers/promises';
import { homedir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { defaults, type Settings } from './settings.ts';
import { atomic } from './store.ts';

export class UsageError extends Error {}

const globalOnly = ['port', 'upstreamProxy', 'sessionExpiryDays'];
const perModel = ['modelContextLimit', 'maxContextPercent', 'emergencyPercent', 'nudgeGrowthTokens'];
const projectName = '.milion-context.json';
type Fields = Record<string, unknown>;
type FileConfig = Partial<Settings> & { models?: Record<string, Partial<Settings>> };

// The CLI and config resolver walk synchronously. The page makes the same probes asynchronously.
type Search<T> = Generator<{ path: string; read?: boolean; link?: boolean }, T, string | boolean | undefined>;

function* mainCheckout(gitFile: string): Search<string | undefined> {
  const file = yield { path: gitFile, read: true };
  if (typeof file !== 'string') return;
  const target = /^gitdir:\s*(.+)$/i.exec(file.trim())?.[1];
  if (!target) return;
  const git = resolve(dirname(gitFile), target), common = join(git, 'commondir');
  if ((yield { path: common }) === undefined) return;
  const contents = yield { path: common, read: true };
  if (typeof contents !== 'string') return;
  const directory = resolve(git, contents.trim());
  if (basename(directory) === '.git') return dirname(directory);
}

export function projectRoot(cwd: string) {
  return search(cwd, false);
}

function projectFile(cwd: string) {
  return search(cwd, true);
}

function search(cwd: string, config: boolean) {
  const walk = projectSearch(cwd, config);
  let step = walk.next();
  while (!step.done) {
    const { path, read, link } = step.value;
    step = walk.next(read ? readFileSync(path, 'utf8') : (link ? lstatSync : statSync)(path, { throwIfNoEntry: false })?.isFile());
  }
  return step.value;
}

// A disconnected share can occupy a filesystem thread long after the page has given up.
export let projectLookups = 0;
async function lookup<T>(read: () => Promise<T>) {
  if (projectLookups >= 2) throw new Error('Project lookups busy');
  projectLookups++;
  try { return await read(); } finally { projectLookups--; }
}

export function asyncProjectRoot(cwd: string) {
  return lookup(() => asyncSearch(cwd, false));
}

async function asyncSearch(cwd: string, config: boolean) {
  const walk = projectSearch(cwd, config);
  let step = walk.next();
  while (!step.done) {
    const { path, read } = step.value;
    if (read) step = walk.next(await readFile(path, 'utf8'));
    else {
      const info = await (step.value.link ? lstat : stat)(path).catch((error: NodeJS.ErrnoException) => {
        if (error.code !== 'ENOENT') throw error;
      });
      step = walk.next(info?.isFile());
    }
  }
  return resolve(step.value);
}

function* projectSearch(cwd: string, config: boolean): Search<string> {
  let root: string | undefined;
  let dir = resolve(cwd);
  for (;;) {
    const path = join(dir, projectName);
    if (config && (yield { path, link: true }) !== undefined) return path;
    if (!root) {
      const git = join(dir, '.git');
      const file = yield { path: git };
      if (file !== undefined) {
        const main = file ? yield* mainCheckout(git) : undefined;
        if (!config) return main ?? dir;
        if (main) {
          root = main;
          dir = main;
          continue;
        }
        root = dir;
      }
    }
    if (dir === dirname(dir)) return config ? join(root ?? cwd, projectName) : cwd;
    dir = dirname(dir);
  }
}

export function object(value: unknown): value is Fields {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function scope(key: string, global: boolean, model: boolean) {
  if (!Object.hasOwn(defaults, key)) return 'unknown key';
  if (!global && globalOnly.includes(key)) return 'global only; use --global';
  if (model && !perModel.includes(key)) return 'not a per-model setting';
}

function invalid(key: string, value: unknown) {
  if (key === 'upstreamProxy') {
    const url = typeof value === 'string' && URL.parse(value);
    if (url && ['http:', 'https:'].includes(url.protocol)) {
      try {
        decodeURIComponent(url.username);
        decodeURIComponent(url.password);
        return;
      } catch { /* Invalid escaped credentials. */ }
    }
    return 'expected an HTTP or HTTPS URL';
  }
  if (key === 'images' || key === 'largeResults') return typeof value === 'boolean' ? undefined : 'expected a boolean';
  if (key.endsWith('Percent')) return typeof value === 'number' && value >= 1 && value <= 100 ? undefined : 'expected 1 to 100';
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value <= 0) return 'expected a positive integer';
  if (key === 'port' && value > 65535) return 'expected a port from 1 to 65535';
}

function validate(path: string, data: Fields, global: boolean): FileConfig {
  function check(fields: Fields, prefix = '') {
    for (const [key, value] of Object.entries(fields)) {
      if (!prefix && key === 'models') {
        if (!object(value)) throw new Error(`${path}: models: expected an object`);
        for (const [model, settings] of Object.entries(value)) {
          if (!model || !object(settings)) throw new Error(`${path}: models.${model}: expected a model key and object`);
          check(settings, `models.${model}.`);
        }
      } else {
        const problem = scope(key, global, !!prefix) ?? invalid(key, value);
        if (problem) throw new Error(`${path}: ${prefix}${key}: ${problem}`);
      }
    }
  }
  check(data);
  return data;
}

function read(path: string): Fields {
  return lstatSync(path, { throwIfNoEntry: false }) ? parseObject(path, readFileSync(path)).data : {};
}

// Rename beside the target, not over a link to a dotfiles checkout.
export function writeTarget(path: string) {
  return lstatSync(path, { throwIfNoEntry: false }) ? realpathSync(path) : path;
}

export function readProblem(path: string, error: unknown) {
  if (object(error) && typeof error.code === 'string') {
    return `${typeof error.path === 'string' ? error.path : path}: ${error.code}`;
  }
  // Only our validation errors carry the file prefix. Never quote a raw parser error.
  if (error instanceof Error && error.message.startsWith(`${path}: `)) return error.message;
  return `${path}: cannot read file`;
}

export function parseObject(path: string, bytes: Buffer) {
  let raw: string;
  try { raw = new TextDecoder('utf-8', { fatal: true }).decode(bytes); }
  catch { throw new Error(`${path}: root: invalid UTF-8`); }
  let data: unknown;
  // JSON.parse errors can quote credentials from the file.
  try { data = JSON.parse(raw); } catch { throw new Error(`${path}: root: invalid JSON`); }
  if (!object(data)) throw new Error(`${path}: root: expected an object`);
  return { data, raw };
}

function display(value: Settings[keyof Settings]) {
  if (typeof value !== 'string') return String(value ?? 'none');
  const url = new URL(value);
  if (url.password) url.password = '***';
  return url.href;
}

export function createConfig(home = homedir()) {
  const globalPath = join(home, '.config', 'milion-context', 'config.json');
  function effective(project?: string, model = '', files?: Map<string, Fields>) {
    const settings = { ...defaults };
    const sources = new Map<string, string>();
    const rules = new Map<string, FileConfig['models']>();
    function apply(path: string, global: boolean) {
      const { models, ...base } = validate(path, files?.get(path) ?? read(path), global);
      Object.assign(settings, base);
      for (const key of Object.keys(base)) sources.set(key, path);
      if (!models) return;
      rules.set(path, models);
      // Overlay shortest first so a longer match overrides only the keys it sets.
      const matches = Object.keys(models).filter(key => model.includes(key)).sort((a, b) => a.length - b.length);
      for (const match of matches) {
        const values = models[match]!;
        Object.assign(settings, values);
        for (const key of Object.keys(values)) sources.set(key, `${path} (model ${match})`);
      }
    }
    apply(globalPath, true);
    if (project) apply(project, false);
    return { settings, sources, rules };
  }
  function edit(cwd: string, key: string, value: string | undefined, global: boolean, model?: string) {
    const path = global ? globalPath : projectFile(cwd);
    const problem = key === 'models' && model === undefined ? undefined : scope(key, global, model !== undefined);
    if (problem) throw new UsageError(`${path}: ${key}: ${problem}`);
    const data = read(path);
    function change(fields: Fields) {
      if (value === undefined) delete fields[key];
      else if (key === 'upstreamProxy') fields[key] = value;
      else {
        try { fields[key] = JSON.parse(value) as unknown; } catch { throw new UsageError(`${path}: ${key}: invalid value`); }
      }
      if (value !== undefined && key !== 'models') {
        const problem = invalid(key, fields[key]);
        if (problem) throw new UsageError(`${path}: ${key}: ${problem}`);
      }
    }
    if (model === undefined) change(data);
    else {
      const models = data.models === undefined ? {} : data.models;
      if (!object(models)) throw new Error(`${path}: models: expected an object`);
      const entry = Object.hasOwn(models, model) ? models[model] : {};
      if (!object(entry)) throw new Error(`${path}: models.${model}: expected an object`);
      change(entry);
      if (Object.keys(entry).length) data.models = { ...models, [model]: entry };
      else {
        delete models[model];
        if (!Object.keys(models).length) delete data.models;
      }
    }
    validate(path, data, global);
    try {
      const target = writeTarget(path);
      mkdirSync(dirname(target), { recursive: true, mode: 0o700 });
      atomic(target, JSON.stringify(data, null, 2) + '\n', 'config');
    } catch (error) {
      throw new Error(`${path}: cannot write config (${(error as NodeJS.ErrnoException).code ?? 'unknown error'})`, { cause: error });
    }
  }
  return {
    global: () => effective().settings,
    inspect(cwd: string, problems: string[]) {
      const files: string[] = [];
      function inspectFile(global: boolean) {
        let path = global ? globalPath : join(cwd, projectName);
        try {
          if (!global) path = projectFile(cwd);
          if (!lstatSync(path, { throwIfNoEntry: false })) return {};
          files.push(path);
          return validate(path, read(path), global);
        } catch (error) {
          problems.push(readProblem(path, error));
        }
      }
      const global = inspectFile(true);
      inspectFile(false);
      return { files, port: global && (global.port ?? defaults.port) };
    },
    resolve: Object.assign((cwd: string, model: string) => effective(cwd && projectFile(cwd), model).settings, {
      forPage: (cwd: string, model: string) => Promise.race([lookup(async () => {
        const project = cwd && await asyncSearch(cwd, true);
        const files = new Map<string, Fields>();
        for (const path of project ? [globalPath, project] : [globalPath]) {
          const exists = await lstat(path).catch((error: NodeJS.ErrnoException) => {
            if (error.code !== 'ENOENT') throw error;
          });
          files.set(path, exists ? parseObject(path, await readFile(path)).data : {});
        }
        return effective(project, model, files).settings;
      }), wait(500, undefined, { ref: false }).then(() => { throw new Error('Project lookup timed out'); })]),
    }),
    show(cwd: string, model?: string) {
      const { settings, sources, rules } = effective(cwd && projectFile(cwd), model);
      const lines = Object.entries(settings).map(([key, value]) => `${key}: ${display(value)}  [${sources.get(key) ?? 'default'}]`);
      if (!rules.size) lines.push('models: none  [default]');
      for (const [path, models] of rules) lines.push(`models: ${JSON.stringify(models)}  [${path}]`);
      return lines.join('\n');
    },
    edit,
  };
}
