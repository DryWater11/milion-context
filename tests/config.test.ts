import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import fs from 'node:fs/promises';
import { createServer } from 'node:http';
import { syncBuiltinESMExports } from 'node:module';
import { dirname, join } from 'node:path';
import { text } from 'node:stream/consumers';
import { describe, test, type TestContext } from 'node:test';
import { createConfig } from '../src/config.ts';
import { createProxy } from '../src/proxy.ts';
import { requestDirectory } from '../src/store.ts';
import { createUpstream } from '../src/upstream.ts';
import { image, largeResult } from './replay-cases.ts';
import { listen } from './replay-driver.ts';
import { tempRoot } from './temp.ts';

function configHome(t: TestContext) {
  const home = tempRoot(t);
  for (let dir = dirname(home); ; dir = dirname(dir)) {
    for (const name of ['.milion-context.json', '.git']) {
      const path = join(dir, name);
      if (lstatSync(path, { throwIfNoEntry: false })) assert.fail(`Refusing to run config tests under ${path}; choose a different temp folder.`);
    }
    if (dir === dirname(dir)) return home;
  }
}

test('only absolute directory fields count, with the first primary preferred across prompt parts', t => {
  const root = configHome(t);
  const directory = (...parts: string[]) => requestDirectory('test', undefined, {
    system: parts.map(text => ({ type: 'text', text })), messages: [],
  }, root);
  assert.equal(directory('Example working directory: C:\\other\r\n - Primary working directory: C:\\actual\r\n'), 'C:\\actual');
  assert.equal(directory('Example working directory: /other\nWorking directory: /actual'), '/actual');
  assert.equal(directory('cwd: /first', '  - Primary working directory: /second', 'Primary working directory: /third'), '/second');
  assert.equal(directory('cwd: /first\nWorking directory: /second'), '/first');
  assert.equal(directory('Primary working directory: ../relative\ncwd: C:relative'), '');
});

function files(t: TestContext) {
  const home = configHome(t), cwd = join(home, 'repo'), sub = join(cwd, 'sub');
  const dir = join(home, '.config', 'milion-context');
  mkdirSync(dir, { recursive: true });
  mkdirSync(sub, { recursive: true });
  const global = join(dir, 'config.json'), project = join(cwd, '.milion-context.json');
  function cli(code: number, ...args: string[]) {
    return new Promise<string>((resolve, reject) => {
      execFile(process.execPath, [join(import.meta.dirname, '..', 'src', 'cli.ts'), 'config', ...args], {
        cwd: sub, env: { ...process.env, HOME: home, USERPROFILE: home }, timeout: 10000,
      }, (error, stdout, stderr) => {
        if ((error?.code ?? 0) !== code || (stdout + stderr).includes('planted')) reject(new Error(`Unexpected CLI result: ${error?.code ?? 0}`));
        else resolve(code ? stderr : stdout);
      });
    });
  }
  return { home, cwd, sub, project, global, cli, config: createConfig(home) };
}

describe('scoped files', { concurrency: true }, () => {
  test('edits update the linked file and refuse a dangling link without replacing it', t => {
    const { home, project, sub, config } = files(t);
    const target = join(home, 'dotfiles.json');
    writeFileSync(target, '{"images":false}');
    try {
      symlinkSync(target, project, 'file');
    } catch (error) {
      if (process.platform === 'win32' && (error as NodeJS.ErrnoException).code === 'EPERM') {
        return t.skip('Windows denied permission to create a file symlink');
      }
      throw error;
    }
    config.edit(sub, 'images', 'true', false);
    assert.ok(lstatSync(project).isSymbolicLink());
    assert.deepEqual(JSON.parse(readFileSync(target, 'utf8')), { images: true });
    unlinkSync(target);
    assert.throws(() => config.edit(sub, 'images', 'false', false), (e: Error) => e.message.includes(project));
    assert.ok(lstatSync(project).isSymbolicLink());
    assert.ok(!existsSync(target));
    assert.ok(!existsSync(join(sub, '.milion-context.json')));
  });

  test('each key selects its longest substring match within the higher priority scope', t => {
    const { global, project, sub, config } = files(t);
    writeFileSync(global, JSON.stringify({ modelContextLimit: 1000, emergencyPercent: 90, models: {
      'test-v2': { modelContextLimit: 2000, maxContextPercent: 72, nudgeGrowthTokens: 800 },
      test: { maxContextPercent: 65, emergencyPercent: 94 },
    } }));
    writeFileSync(project, JSON.stringify({ modelContextLimit: 3000, models: {
      test: { maxContextPercent: 77, nudgeGrowthTokens: 900 }, 'test-v2': { maxContextPercent: 81 },
    } }));
    const model = 'provider/test-v2-123';
    assert.equal(config.resolve('', model).maxContextPercent, 72);
    assert.deepEqual(config.resolve(sub, model), { ...config.global(), modelContextLimit: 3000,
      maxContextPercent: 81, emergencyPercent: 94, nudgeGrowthTokens: 900 });
    assert.equal(config.resolve(sub, 'other').maxContextPercent, 85);
    writeFileSync(join(sub, '.milion-context.json'), '{}');
    assert.equal(config.resolve(sub, model).modelContextLimit, 2000);
  });

  test('strict validation includes unused models and never echoes credentials', t => {
    const { global, project, cwd, config } = files(t);
    for (const [key, value] of Object.entries({ port: [0, 65536, 1.1, '80'], upstreamProxy: [false, 'ftp://planted@host', 'http://planted@[bad'],
      sessionExpiryDays: [0, -1, 1.5], modelContextLimit: [false, 0, 1.1], nudgeGrowthTokens: [-1, '3'],
      emergencyPercent: [0, 101], maxContextPercent: [-2, '80'], images: [1], largeResults: ['true'], typo: [1], models: [null, [], { x: 1 }] })) {
      for (const bad of value) {
        writeFileSync(global, JSON.stringify({ [key]: bad }));
        assert.throws(config.global, (e: Error) => e.message.includes(global) && e.message.includes(key) && !e.message.includes('planted'));
      }
    }
    for (const raw of ['[]', 'null', '42', '{"upstreamProxy":"planted",}']) {
      writeFileSync(global, raw);
      assert.throws(config.global, (e: Error) => e.message.includes(global) && !e.message.includes('planted'));
    }
    writeFileSync(global, '{}');
    for (const key of ['port', 'upstreamProxy', 'sessionExpiryDays', 'unknown', 'models']) {
      writeFileSync(project, JSON.stringify({ [key]: 123 }));
      assert.throws(() => config.resolve(cwd, ''), (e: Error) => e.message.includes(project) && e.message.includes(key));
    }
    for (const key of ['images', 'largeResults', 'models', 'other', 'port']) {
      writeFileSync(project, JSON.stringify({ models: { unused: { [key]: true } } }));
      assert.throws(() => config.resolve(cwd, 'test'), new RegExp(`models.unused.${key}`));
    }
  });

  test('UTF-8 BOM is accepted but malformed bytes stop reads and edits without rewriting the file', t => {
    const { config, project, sub } = files(t);
    writeFileSync(project, '\uFEFF{"images":true}');
    assert.equal(config.resolve(sub, '').images, true);
    const bytes = Buffer.concat([Buffer.from('{"models":{"'), Buffer.from([0xff]), Buffer.from('":{}}}')]);
    writeFileSync(project, bytes);
    const invalid = (e: Error) => e.message.includes(project) && e.message.includes('UTF-8');
    assert.throws(() => config.resolve(sub, ''), invalid);
    assert.throws(() => config.edit(sub, 'images', 'false', false), invalid);
    assert.deepEqual(readFileSync(project), bytes);
  });

  test('a bare repository has no main checkout: create config at the worktree root', t => {
    const { home, cwd, sub, project, config } = files(t);
    const repos = join(home, 'repos'), git = join(repos, 'example.git', 'worktrees', 'repo');
    mkdirSync(git, { recursive: true });
    writeFileSync(join(cwd, '.git'), `gitdir: ${git}\n`);
    writeFileSync(join(git, 'commondir'), '../..\n');
    config.edit(sub, 'images', 'true', false);
    assert.deepEqual(JSON.parse(readFileSync(project, 'utf8')), { images: true });
    assert.deepEqual(readdirSync(repos), ['example.git']);
  });

  test('worktree search continues above the main checkout, not above the linked checkout', t => {
    const { home, cwd, sub, config } = files(t);
    const worktree = join(sub, 'linked'), main = join(home, 'checkouts', 'main');
    const git = join(main, '.git', 'worktrees', 'linked');
    mkdirSync(worktree);
    mkdirSync(git, { recursive: true });
    writeFileSync(join(worktree, '.git'), `gitdir: ${git}\n`);
    const outside = join(cwd, '.milion-context.json'), parent = join(dirname(main), '.milion-context.json');
    const local = join(main, '.milion-context.json');
    writeFileSync(outside, '{"images":false}');
    // A submodule-style git file alone does not redirect the search.
    assert.ok(config.show(worktree).includes(outside));
    writeFileSync(join(git, 'commondir'), '../..\n');
    config.edit(worktree, 'images', 'true', false);
    assert.ok(existsSync(local));
    assert.equal(config.resolve(worktree, '').images, true);
    config.edit(worktree, 'largeResults', 'true', false);
    assert.equal(config.resolve(main, '').largeResults, true);
    unlinkSync(local);
    writeFileSync(parent, '{"images":true}');
    assert.equal(config.resolve(worktree, '').images, true);
    config.edit(worktree, 'largeResults', 'true', false);
    assert.ok(!existsSync(local));
    assert.deepEqual(JSON.parse(readFileSync(parent, 'utf8')), { images: true, largeResults: true });
    assert.equal(readFileSync(outside, 'utf8'), '{"images":false}');
  });

  test('linked worktrees fall back to the main checkout for reads and writes unless locally configured', t => {
    const { home, cwd, sub, config } = files(t);
    const main = join(home, 'main'), git = join(main, '.git', 'worktrees', 'repo');
    mkdirSync(git, { recursive: true });
    writeFileSync(join(cwd, '.git'), 'gitdir: ../main/.git/worktrees/repo\n');
    writeFileSync(join(git, 'commondir'), '../..\n');
    config.edit(sub, 'images', 'true', false);
    assert.equal(config.resolve(main, '').images, true);
    assert.equal(config.resolve(sub, '').images, true);
    writeFileSync(join(cwd, '.milion-context.json'), '{}');
    config.edit(sub, 'largeResults', 'true', false);
    assert.equal(config.resolve(sub, '').images, false);
    assert.equal(config.resolve(main, '').largeResults, false);
    assert.equal(config.resolve(sub, '').largeResults, true);
  });

  test('CLI shows sources and redacts passwords; edits preserve order and prune empty model maps', async t => {
    const { cli, global, project, cwd } = files(t);
    mkdirSync(join(cwd, '.git'));
    await Promise.all([cli(0, 'set', 'upstreamProxy', 'http://user:planted@localhost:8080', '--global'),
      cli(0, 'set', 'modelContextLimit', '31000', '--model', 'test')]);
    const output = await cli(0, '--model', 'test-v2');
    assert.ok(output.includes(global) && output.includes(project));
    assert.match(output, /upstreamProxy: .*localhost:8080/);
    assert.match(output, /modelContextLimit: 31000 .*model test/);
    assert.match(output, /images: false .*default/);
    await cli(0, 'unset', 'modelContextLimit', '--model', 'test');
    assert.equal(readFileSync(project, 'utf8').trim(), '{}');
    writeFileSync(project, '{"images":true,"maxContextPercent":90,"largeResults":false}');
    await cli(0, 'set', 'maxContextPercent', '75');
    assert.equal(JSON.stringify(JSON.parse(readFileSync(project, 'utf8'))), '{"images":true,"maxContextPercent":75,"largeResults":false}');
  });

  test('CLI rejects bad usage and invalid files without changing them', async t => {
    const { cli, project, sub } = files(t);
    await cli(0, 'set', 'images', 'true');
    assert.ok(existsSync(join(sub, '.milion-context.json')) && !existsSync(project));
    const path = join(sub, '.milion-context.json'), raw = '{"bad":true}';
    writeFileSync(path, raw);
    const [hint, problem] = await Promise.all([cli(2, 'set', 'port', '3000'), cli(1, 'set', 'images', 'false'),
      cli(2, 'unset', 'images', '--model', 'test'), cli(2, 'set', 'images'), cli(2, '--unknown')]);
    assert.match(hint, /--global/);
    assert.match(problem, /bad/);
    assert.equal(readFileSync(path, 'utf8'), raw);
  });
});

async function setupProxy(t: TestContext, { mockTimers = false } = {}) {
  const { home, global: globalFile, cli, sub } = files(t);
  const root = join(home, '.local', 'share', 'milion-context');
  const warnings: string[] = [];
  function project(name: string, settings: object) {
    const cwd = join(home, name);
    mkdirSync(cwd, { recursive: true });
    writeFileSync(join(cwd, '.milion-context.json'), JSON.stringify(settings));
    return cwd;
  }
  const scripts: { seen: string[]; pause?: () => Promise<void> }[] = [];
  const fake = createServer((req, res) => void text(req).then(async raw => {
    const { trace } = JSON.parse(raw) as { trace: number };
    const script = scripts[trace]!;
    const call = script.seen.push(raw) === 1 && req.headers['x-claude-code-request-class'] !== 'auxiliary';
    if (call) await script.pause?.();
    const block = call ? { type: 'tool_use', name: 'acp_status', id: 'status', input: {} } : { type: 'text', text: 'ok' };
    res.setHeader('content-type', 'application/json');
    // At 24K billed tokens each test window is above 60%, so status names its exact size.
    res.end(JSON.stringify({ content: [block], stop_reason: call ? 'tool_use' : 'end_turn', usage: { input_tokens: 24000 } }));
  }));
  const upstream = createUpstream(await listen(fake));
  const proxy = createProxy(upstream, () => {}, m => warnings.push(m), root, createConfig(home).resolve);
  t.after(() => { proxy.close(); proxy.closeAllConnections(); upstream.destroy(); fake.close(); fake.closeAllConnections(); });
  // On reuse, undici would try to cancel a real parser idle timer with the mocked clearTimeout.
  if (mockTimers) proxy.maxRequestsPerSocket = 1;
  const url = new URL('/v1/messages', await listen(proxy));
  async function send(id: string, cwd?: string, lane = 'main', pause?: () => Promise<void>) {
    const seen: string[] = [];
    const trace = scripts.push({ seen, pause }) - 1;
    const body = JSON.stringify({ trace, model: 'test', max_tokens: 1000, system: cwd && `Working directory: ${cwd}`, messages: [
      { role: 'user', content: [{ type: 'text', text: id }, { type: 'image', source: { type: 'base64', media_type: 'image/png', data: image } }] },
      { role: 'assistant', content: [{ type: 'tool_use', id: 'list', name: 'Bash', input: { command: 'list-crates' } }] },
      { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'list', content: largeResult }] },
    ] });
    const response = await fetch(url, { method: 'POST', body, headers: {
      'x-claude-code-session-id': id, 'x-claude-code-request-class': lane,
      ...(lane === 'subagent' && { 'x-claude-code-agent-id': 'worker' }),
    } });
    const reply = await response.text();
    function check(limit: number, largeResults = false, images = false) {
      assert.equal(response.status, 200, reply);
      assert.equal(seen.length, 2, reply);
      assert.ok(seen[1]!.includes(`${limit}-token window`), reply);
      for (const raw of seen) {
        const { messages, tools } = JSON.parse(raw) as { messages: object[]; tools: { name: string }[] };
        const history = JSON.stringify(messages);
        assert.equal(tools.some(tool => tool.name === 'acp_retrieve'), largeResults);
        assert.equal(tools.some(tool => tool.name === 'acp_read_original_image'), images);
        assert.equal(history.includes('[acp-stored'), largeResults);
        assert.equal(history.includes('[bili][resized]'), images);
      }
    }
    return { check, seen, response, reply, body };
  }
  async function page(status = 200, query = '', change?: object, origin = url.origin) {
    const response = await fetch(new URL(`/_mc/api/config${query}`, url), {
      method: change ? 'POST' : 'GET', body: change && JSON.stringify(change),
      headers: { 'X-MC-Control': '1', 'Sec-Fetch-Site': 'same-origin', ...(origin && { Origin: origin }) },
    });
    const raw = await response.text();
    assert.doesNotMatch(raw, /planted|pl%61nted/);
    assert.equal(response.status, status, raw);
    return JSON.parse(raw) as { version: string; incomplete: boolean; error?: string; path: string; exists: boolean; scopes: {id: string; name: string}[];
      rows: { key: string; value: string; inherited: string; source: string; reason?: string }[] };
  }
  return { globalFile, root, project, send, warnings, page, cli, sub, home, port: Number(url.port) };
}

test('incomplete project discovery keeps known scopes usable and refuses a missing scope temporarily', async t => {
  const { page, send, project } = await setupProxy(t);
  const cwd = project('offline', { modelContextLimit: 32000 });
  (await send('offline', cwd)).check(32000);
  const { scopes } = await page();
  const scope = scopes.find(s => s.name === cwd)!.id;
  const original = await page(200, `?scope=${scope}`);
  const stat = fs.stat;
  const probe = t.mock.method(fs, 'stat', (path: string) => {
    if (path === join(cwd, '.git')) throw Object.assign(new Error('Offline'), { code: 'EIO' });
    return stat(path);
  });
  syncBuiltinESMExports();
  try {
    const partial = await page();
    assert.equal(partial.incomplete, true);
    assert.deepEqual(partial.scopes.map(s => s.name), ['Global']);
    const unavailable = await page(503, `?scope=${scope}`);
    assert.deepEqual(unavailable.scopes, partial.scopes);
    assert.equal(unavailable.incomplete, true);
    assert.deepEqual(await page(503, '', { scope, version: original.version, key: 'images', value: 'true' }), unavailable);
  } finally {
    probe.mock.restore();
    syncBuiltinESMExports();
  }
  assert.deepEqual(await page(200, `?scope=${scope}`), original);
});

for (const rootCheck of [false, true]) test(rootCheck ? 'stalled root checks do not block global config'
  : 'two stalled lookups cannot turn an undiscovered config scope into a 404', { timeout: 5000 }, async t => {
  const { page, send, project } = await setupProxy(t, { mockTimers: true });
  const paths = new Set<string>();
  for (const id of ['one', 'two', 'three']) {
    const cwd = project(id, { modelContextLimit: 32000 });
    paths.add(rootCheck ? cwd : join(cwd, '.git'));
    (await send(id, cwd)).check(32000);
  }
  const scope = (await page()).scopes[1]!.id;
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const blocked = Promise.withResolvers<void>(), resume = Promise.withResolvers<void>();
  const stat = fs.stat;
  let started = 0;
  const probe = t.mock.method(fs, 'stat', async (path: string) => {
    if (!paths.has(path)) return stat(path);
    if (++started === 2) blocked.resolve();
    await resume.promise;
    throw new Error('Offline');
  });
  syncBuiltinESMExports();
  try {
    const request = rootCheck ? page() : page(503, `?scope=${scope}`);
    await blocked.promise;
    t.mock.timers.tick(500);
    const result = await request;
    if (rootCheck) {
      assert.equal(result.incomplete, true);
      assert.deepEqual(result.scopes.map(s => s.name), ['Global']);
      assert.ok(result.rows.length);
    }
    assert.equal(started, 2);
  } finally {
    resume.resolve();
    probe.mock.restore();
    syncBuiltinESMExports();
  }
});

test('a project search error replaces editable config with a safe read-only view', async t => {
  const { page, send, project } = await setupProxy(t);
  const cwd = project('denied', { modelContextLimit: 32000 });
  (await send('denied', cwd)).check(32000);
  const scope = (await page()).scopes[1]!.id;
  const query = `?scope=${scope}`;
  const { path, version } = await page(200, query);
  const lstat = fs.lstat;
  const probe = t.mock.method(fs, 'lstat', async (file: string) => {
    if (file === path) throw Object.assign(new Error('planted'), { code: 'EACCES', path });
    return lstat(file);
  });
  syncBuiltinESMExports();
  try {
    const denied = await page(200, query);
    assert.equal(denied.path, path);
    assert.equal(denied.error, `${path}: EACCES`);
    assert.deepEqual(denied.rows, []);
    assert.deepEqual(await page(409, '', { scope, version, key: 'images', value: 'true' }), denied);
  } finally {
    probe.mock.restore();
    syncBuiltinESMExports();
  }
  assert.equal((await page(200, query)).version, version);
});

test('project read timeouts hold their slots and cannot cause a late save', { timeout: 5000 }, async t => {
  const { page, send, project } = await setupProxy(t, { mockTimers: true });
  const cwd = project('slow', { modelContextLimit: 32000 });
  (await send('slow', cwd)).check(32000);
  const scope = (await page()).scopes[1]!.id;
  const query = `?scope=${scope}`;
  const { path, version } = await page(200, query);
  const change = { scope, version, key: 'images', value: 'true' };
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const search = Promise.withResolvers<void>(), read = Promise.withResolvers<void>(), resume = Promise.withResolvers<void>();
  const { lstat, readFile } = fs;
  let searches = 0, reads = 0;
  const find = t.mock.method(fs, 'lstat', async (file: string) => {
    if (file === path && ++searches === 1) {
      search.resolve();
      await resume.promise;
    }
    return lstat(file);
  });
  const load = t.mock.method(fs, 'readFile', async (file: string) => {
    const bytes = await readFile(file);
    if (file === path) {
      reads++;
      read.resolve();
      await resume.promise;
    }
    return bytes;
  });
  syncBuiltinESMExports();
  try {
    const first = page(503, query);
    await search.promise;
    t.mock.timers.tick(500);
    const unavailable = await first;
    assert.equal(unavailable.incomplete, false);
    assert.deepEqual(unavailable.scopes.map(s => s.name), ['Global', cwd]);
    const second = page(503, '', change);
    await read.promise;
    t.mock.timers.tick(500);
    assert.deepEqual(await second, unavailable);
    assert.equal((await page()).incomplete, true);
    await page(503, '', change);
    assert.equal(reads, 1);
  } finally {
    find.mock.restore();
    load.mock.restore();
    syncBuiltinESMExports();
    resume.resolve();
  }
  await new Promise<void>(done => setImmediate(done));
  assert.equal((await page(200, query)).version, version);
});

test('a committed save returns the new view even if the project goes offline immediately', async t => {
  const { page, send, project } = await setupProxy(t);
  const cwd = project('gone', { modelContextLimit: 32000 });
  (await send('gone', cwd)).check(32000);
  const scope = (await page()).scopes[1]!.id;
  const query = `?scope=${scope}`;
  const { path, version } = await page(200, query);
  const { readFile } = fs;
  let online = true;
  const probe = t.mock.method(fs, 'readFile', async (file: string) => {
    if (file === path) {
      if (!online) throw new Error('Offline');
      online = false;
    }
    return readFile(file);
  });
  syncBuiltinESMExports();
  try {
    const saved = await page(200, '', { scope, version, key: 'images', value: 'true' });
    assert.equal(saved.rows.find(row => row.key === 'images')?.value, 'true');
    assert.notEqual(saved.version, version);
    assert.ok((await page(200, query)).error);
  } finally {
    probe.mock.restore();
    syncBuiltinESMExports();
  }
});

// Independent test proxies share the same two project lookup slots.
describe('config page', () => {
  test('the page only writes listed scopes, with our Origin and the version shown, and reloads on the next request', async t => {
    const { page, send, cli, sub, globalFile, home } = await setupProxy(t);
    writeFileSync(globalFile, JSON.stringify({ modelContextLimit: 32000, upstreamProxy: 'http://me:pl%61nted@localhost',
      models: { t: { modelContextLimit: 33000 } } }));
    (await send('session', sub)).check(33000);
    const first = await page();
    assert.equal(first.scopes.length, 2);
    assert.match(first.rows.find(r => r.key === 'upstreamProxy')!.value, /me:\*\*\*@/);
    assert.match(first.rows.find(r => r.key === 'port')!.reason!, /mc stop.*mc config set port .* --global.*mc start.*mc on .*mc on --global/);
    const scope = first.scopes.find(s => s.name === sub)!.id;
    const query = `?scope=${scope}&model=test`;
    const a = await page(200, query), b = await page(200, query);
    assert.equal(a.exists, false);
    assert.equal(a.path, join(sub, '.milion-context.json'));
    const save = { scope, version: a.version, model: 'test', key: 'modelContextLimit', value: '35000' };
    for (const origin of ['', 'https://foreign.invalid']) await page(403, '', save, origin);
    await page(404, '', { ...save, scope: home });
    assert.match((await page(422, '', { ...save, value: '0' })).error!, /expected a positive integer/);
    assert.equal(existsSync(a.path), false);
    const saved = await page(200, '', save);
    assert.equal(saved.exists, true);
    assert.deepEqual(saved.rows.find(r => r.key === save.key), {
      key: save.key, value: '35000', source: 'project (model test)', inherited: '33000',
    });
    (await send('session', sub)).check(35000);
    const stale = await page(409, '', { ...save, version: b.version, value: '37000' });
    assert.deepEqual(stale, saved);
    await cli(0, 'set', save.key, '34000', '--model', 'test');
    const changed = await page(409, '', { ...save, version: saved.version });
    assert.equal(changed.rows.find(r => r.key === save.key)?.value, '34000');
    const reset = await page(200, '', { scope, key: save.key, model: 'test', unset: true, version: changed.version });
    assert.equal(reset.rows.find(r => r.key === save.key)?.source, 'global (model t)');
    writeFileSync(a.path, '{"images":"yes"}');
    const broken = await page(409, '', { ...save, version: reset.version });
    assert.match(broken.error!, /images: expected a boolean/);
    assert.deepEqual(broken.rows, []);
    await page(422, '', { scope, key: 'images', unset: true, version: broken.version });
    assert.equal(readFileSync(a.path, 'utf8'), '{"images":"yes"}');
    unlinkSync(a.path);
    mkdirSync(a.path);
    const unreadable = await page(409, '', { ...save, version: reset.version });
    assert.ok(unreadable.error?.includes(a.path));
    assert.deepEqual(unreadable.rows, []);
    assert.deepEqual(unreadable, await page(200, query));
    assert.deepEqual(await page(), first);
  });

  test('connected projects appear once with or without sessions, until their folder disappears', async t => {
    const { page, send, sub, home, globalFile, port } = await setupProxy(t);
    writeFileSync(globalFile, JSON.stringify({ port, modelContextLimit: 32000 }));
    execFileSync(process.execPath, [join(import.meta.dirname, '..', 'src', 'cli.ts'), 'on'], {
      cwd: sub, env: { ...process.env, HOME: home, USERPROFILE: home }, stdio: 'pipe',
    });
    const { scopes } = await page();
    assert.deepEqual(scopes.map(s => s.name), ['Global', sub]);
    (await send('connected', sub)).check(32000);
    assert.deepEqual((await page()).scopes, scopes);
    rmSync(sub, { recursive: true });
    assert.deepEqual((await page()).scopes.map(s => s.name), ['Global']);
  });

  test('an agent can add a different project, and a broken global file does not hide project settings', async t => {
    const { page, send, project, globalFile } = await setupProxy(t);
    const parent = project('parent', { modelContextLimit: 32000 });
    const agent = project('agent', { modelContextLimit: 34000 });
    (await send('parent', parent)).check(32000);
    (await send('parent', agent, 'subagent')).check(34000);
    writeFileSync(globalFile, '{');
    const { scopes } = await page();
    assert.deepEqual(scopes.map(s => s.name), ['Global', agent, parent]);
    const { rows } = await page(200, `?scope=${scopes[1]!.id}`);
    const limit = rows.find(r => r.key === 'modelContextLimit')!;
    assert.equal(limit.value, '34000');
    assert.equal(limit.inherited, 'unavailable');
  });

  test('the page and CLI hide proxy tokens, query and fragment but keep a paired username', async t => {
    const { page, cli, globalFile } = await setupProxy(t);
    for (const [credentials, masked] of [['planted@', '***@'], ['me:planted@', 'me:***@'], ['', '']] as const) {
      writeFileSync(globalFile, JSON.stringify({ upstreamProxy: `http://${credentials}localhost/path?token=planted#planted` }));
      const current = await page();
      const value = `http://${masked}localhost/path`;
      assert.equal(current.rows.find(r => r.key === 'upstreamProxy')!.value, value);
      assert.ok((await cli(0)).includes(`upstreamProxy: ${value}  [`));
      if (masked) await page(422, '', { scope: 'global', version: current.version, key: 'upstreamProxy', value });
    }
  });

  test('the page never returns a proxy password, including on invalid files, conflicts and rejected saves', async t => {
    const { page, globalFile, warnings } = await setupProxy(t);
    const initial = await page();
    const save = { scope: 'global', version: initial.version, key: 'upstreamProxy', value: 'http://me:planted@localhost' };
    const current = await page(200, '', save);
    await page(409, '', save);
    for (const value of ['planted', 'http://me:***@localhost', 'http://me:%2A%2A%2A@localhost']) {
      await page(422, '', { ...save, version: current.version, value });
    }
    await page(422, '', { ...save, version: current.version, key: 'port', value: '12345' });
    assert.deepEqual(await page(), current);
    writeFileSync(globalFile, '{"upstreamProxy":"http://me:planted@localhost",');
    assert.match((await page()).error!, /invalid JSON/);
    assert.doesNotMatch(warnings.join(' '), /planted/);
  });

});

describe('proxy config', { concurrency: true }, () => {
  test('overlapping projects keep their own limits and switches through every round, then reload', async t => {
    const { project, send } = await setupProxy(t);
    const a = project('a', { models: { test: { modelContextLimit: 31000 } }, largeResults: true });
    const b = project('b', { modelContextLimit: 34000, images: true });
    const started = Promise.withResolvers<void>(), resume = Promise.withResolvers<void>();
    const first = send('one', a, 'main', () => { started.resolve(); return resume.promise; });
    try {
      assert.equal(await Promise.race([started.promise, first]), undefined, 'first request ended before acp_status');
      project('a', { modelContextLimit: 37000, images: true });
      (await send('two', b)).check(34000, false, true);
    } finally {
      resume.resolve();
    }
    (await first).check(31000, true);
    (await send('one')).check(37000, false, true);
  });

  test('broken config stops before upstream or session changes, not other projects or auxiliary requests', async t => {
    const { globalFile, root, project, send } = await setupProxy(t);
    const a = project('a', { modelContextLimit: 32000 });
    (await send('one', a)).check(32000);
    const sessions = join(root, 'sessions');
    const snapshot = () => readdirSync(sessions, { recursive: true, encoding: 'utf8' }).filter(f => f.endsWith('.json'))
      .map(f => [f, readFileSync(join(sessions, f), 'utf8')]);
    const before = snapshot();
    assert.equal(before.length, 2);
    project('a', { images: 'yes' });
    const { response, reply, seen } = await send('one', a);
    assert.equal(response.status, 409);
    assert.equal(response.headers.get('x-should-retry'), 'false');
    const { error } = JSON.parse(reply) as { error: { type: string; message: string } };
    assert.equal(error.type, 'invalid_request_error');
    assert.ok(error.message.includes(join(a, '.milion-context.json')));
    assert.match(error.message, /images/);
    assert.deepEqual(seen, []);
    assert.deepEqual(snapshot(), before);
    (await send('two', project('b', { modelContextLimit: 35000 }))).check(35000);
    writeFileSync(globalFile, '{');
    const aux = await send('one', a, 'auxiliary');
    assert.equal(aux.response.status, 200);
    assert.deepEqual(aux.seen, [aux.body]);
  });

  test('a missing directory uses the session or parent, then global config with one warning', async t => {
    const { globalFile, project, send, warnings } = await setupProxy(t);
    writeFileSync(globalFile, JSON.stringify({ modelContextLimit: 33000 }));
    const a = project('a', { modelContextLimit: 36000 });
    (await send('parent', a)).check(36000);
    (await send('parent')).check(36000);
    (await send('parent', undefined, 'subagent')).check(36000);
    assert.deepEqual(warnings, []);
    (await send('missing')).check(33000);
    writeFileSync(globalFile, JSON.stringify({ modelContextLimit: 38000 }));
    (await send('missing')).check(38000);
    assert.equal(warnings.length, 1);
  });
});
