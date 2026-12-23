import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';

const repository = 'https://github.com/ranxianglei/billion-context';
const { values: { tag, proxy } } = parseArgs({
  options: { tag: { type: 'string' }, proxy: { type: 'string' } },
});
if (!tag || !/^v\d+\.\d+\.\d+$/.test(tag)) {
  throw new Error('Usage: node scripts/update-kernel.ts --tag vX.Y.Z [--proxy URL]');
}

// Keep the checkout and backups on the same volume as the destination for rename.
const vendor = resolve(import.meta.dirname, '../vendor');
mkdirSync(vendor, { recursive: true });
const temp = mkdtempSync(join(vendor, '.update-'));
const checkout = join(temp, 'repo');
const kernel = join(checkout, 'kernel');
const destination = join(vendor, 'acp-kernel');
const backup = join(temp, 'previous');
const metadata = join(temp, 'origin.json');

let installed = false;

function git(...args: string[]) {
  const env = proxy ? {
    ...process.env,
    GIT_CONFIG_COUNT: '1',
    GIT_CONFIG_KEY_0: 'http.proxy',
    GIT_CONFIG_VALUE_0: proxy,
  } : process.env;
  // Git diagnostics can echo proxy credentials. Report only the operation and status.
  const result = spawnSync('git', args, { env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
  if (result.status !== 0) {
    const operation = args[0] === '-C' ? args[2] : args[0];
    throw new Error(`git ${operation} failed (${result.status ?? result.signal ?? 'could not start Git'})`);
  }
  return result.stdout.trim();
}

try {
  git('clone', '--config', 'core.autocrlf=false', '--depth=1', '--filter=blob:none',
    '--no-checkout', '--branch', tag, repository, checkout);
  git('-C', checkout, 'sparse-checkout', 'set', '--no-cone', '/kernel/');
  git('-C', checkout, 'checkout', '--detach', `refs/tags/${tag}`);
  const commit = git('-C', checkout, 'rev-parse', 'HEAD');
  const tree = git('-C', checkout, 'rev-parse', 'HEAD:kernel');
  const { version } = JSON.parse(readFileSync(join(kernel, 'package.json'), 'utf8')) as { version: string };
  writeFileSync(metadata, JSON.stringify({ repository, tag, commit, version, tree }, null, 2) + '\n');

  if (existsSync(destination)) renameSync(destination, backup);
  try {
    renameSync(kernel, destination);
    renameSync(metadata, `${destination}.json`);
    installed = true;
  } catch (error) {
    if (!existsSync(kernel)) renameSync(destination, kernel);
    if (existsSync(backup)) renameSync(backup, destination);
    throw error;
  }
} finally {
  if (!installed && existsSync(backup)) {
    console.warn(`Rollback incomplete; previous kernel retained in ${backup}`);
  } else {
    try {
      rmSync(temp, { recursive: true, force: true, maxRetries: 3 });
    } catch {
      console.warn(`Could not remove temporary directory: ${temp}`);
    }
  }
}
