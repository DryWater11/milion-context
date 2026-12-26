import { homedir } from 'node:os';
import { basename, dirname, join, posix, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { object } from './config.ts';

export const helper = join(import.meta.dirname, 'pi-extension.ts');
export const pattern = (entry: string) => /^[!+-]|[*?]/.test(entry);
export const billion = (entry: string) => /(?:^|[/:\\])billion-context(?:-pi)?(?:$|[./@#?\\]|-\d)/i.test(entry);

function normalize(path: string) {
  if (process.platform === 'win32' && !path.includes('\\')) {
    path = path.replace(/^\/(?:mnt\/|cygdrive\/)?([a-z])(?:\/|$)/i, (_, drive: string) => `${drive.toUpperCase()}:/`);
  }
  if (path === '~') return homedir();
  if (path.startsWith('~/') || (process.platform === 'win32' && path.startsWith('~\\'))) return join(homedir(), path.slice(2));
  if (!path.startsWith('file://')) return path;
  try { return fileURLToPath(path); }
  catch (cause) { throw new Error('Invalid file URL in pi configuration.', { cause }); }
}

export function agentDirectory() {
  return resolve(normalize(process.env.PI_CODING_AGENT_DIR || '~/.pi/agent'));
}

export function localPath(file: string, entry: string) {
  return resolve(dirname(file), normalize(entry.trim()));
}

export function extensions(file: string, data: Record<string, unknown>): string[] {
  const entries = data.extensions === undefined ? [] : data.extensions;
  if (!Array.isArray(entries) || !entries.every(e => typeof e === 'string')) {
    throw new Error(`${file}: extensions: expected an array of paths`);
  }
  return entries;
}

// pi applies globs to relative path, basename and absolute path. Exact +/- overrides win, minus last.
export function exclusion(file: string, entries: string[], path: string, auto = false) {
  const slash = (s: string) => s.replaceAll('\\', '/');
  const paths = [slash(relative(dirname(file), path)), slash(path)];
  const exact = (s: string) => paths.includes(slash(normalize(s.slice(1).replace(/^\.[/\\]/, ''))));
  const matches = (s: string) => [...paths, basename(path)].some(p => posix.matchesGlob(p, slash(normalize(s))));
  const label = (s: string) => `extensions[${entries.indexOf(s)}]`;
  const minus = entries.find(s => s.startsWith('-') && exact(s));
  if (minus) return label(minus);
  if (entries.some(s => s.startsWith('+') && exact(s))) return;
  const includes = entries.filter(s => pattern(s) && !/^[!+-]/.test(s));
  if (!auto && includes.length && !includes.some(matches)) return includes.map(label).join(', ');
  const excluded = entries.find(s => s.startsWith('!') && matches(s.slice(1)));
  if (excluded) return label(excluded);
}

export function packages(file: string, data: Record<string, unknown>, project: boolean) {
  if (data.packages === undefined) return [];
  if (!Array.isArray(data.packages)) throw new Error(`${file}: packages: expected an array`);
  // A project delta can keep multiple personal declarations active. Check each one.
  return data.packages.map((value: unknown, i) => {
    const entry = `${file}: packages[${i}]`;
    const options = object(value) ? value : {};
    const raw = typeof value === 'string' ? value : options.source;
    if (typeof raw !== 'string' || !raw.trim()) throw new Error(`${entry}: cannot identify package source`);
    const source = raw.trim().replace(/^(npm:|git:)\s*/, '$1');
    const npm = raw.startsWith('npm:') ? source.slice(4).replace(/(?<=.)@.*$/, '') : undefined;
    const delta = options.autoload === false;
    const filters = options.extensions;
    // Without the installed manifest a nonempty filter might select an extension.
    let enabled = filters !== undefined || !delta;
    if (Array.isArray(filters) && filters.every(s => typeof s === 'string')) {
      enabled = delta ? filters.some(s => !/^[!-]/.test(s)) : filters.length > 0;
    }
    // Sources can contain credentials. pi remove takes local paths relative to cwd, not the settings file.
    const path = npm !== undefined || /^(git:|(?:https?|ssh):\/\/)/i.test(source) ? undefined : localPath(file, source);
    const known = npm === 'billion-context' || npm === 'billion-context-pi';
    const label = known ? `npm:${npm}` : path ? '<absolute-path>' : '<source>';
    const command = `pi remove ${label}${project ? ' --local' : ''}`;
    return { path, source, enabled, entry, problem: `${entry}: ${known ? npm : 'billion-context'}; run ${command}.` };
  });
}
