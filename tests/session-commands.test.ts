import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import disk, { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, statSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import fs from 'node:fs/promises';
import { createServer } from 'node:http';
import { syncBuiltinESMExports } from 'node:module';
import { basename, dirname, join } from 'node:path';
import { text } from 'node:stream/consumers';
import { describe, test, type TestContext } from 'node:test';
import { createConfig } from '../src/config.ts';
import { newSession, snapshot } from '../src/engine/session.ts';
import { createLogs } from '../src/logs.ts';
import { createProxy } from '../src/proxy.ts';
import { openStore } from '../src/store.ts';
import { createUpstream } from '../src/upstream.ts';
import { listen } from './replay-driver.ts';
import { tempRoot } from './temp.ts';

const cli = join(import.meta.dirname, '..', 'src', 'cli.ts');
const hour = 3_600_000, day = 24 * hour;
const ago = (ms: number) => new Date(Date.now() - ms);
const clock = (date: Date) => date.toTimeString().slice(0, 5);
const meta = (dir: string) => join(dir, 'meta.json');
const state = (dir: string) => join(dir, 'state.json');
function put(path: string, value: string | Buffer) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, value);
}
function used(dir: string, date: Date) {
  const info = JSON.parse(readFileSync(meta(dir), 'utf8')) as { lastUsed: string };
  info.lastUsed = date.toISOString();
  writeFileSync(meta(dir), JSON.stringify(info));
}

function setup(t: TestContext) {
  const home = tempRoot(t), root = join(home, 'project');
  mkdirSync(join(root, '.git'), { recursive: true });
  const data = join(home, '.local', 'share', 'milion-context');
  const config = join(home, '.config', 'milion-context', 'config.json');
  const env = { ...process.env, HOME: home, USERPROFILE: home };
  async function run(args: string[], code = 0, cwd = root, nodeArgs: string[] = []) {
    const child = spawn(process.execPath, [...nodeArgs, cli, 'sessions', ...args], { cwd, env, timeout: 20000 });
    const closed = once(child, 'close') as Promise<[number | null]>;
    const [[exit], out, err] = await Promise.all([closed, text(child.stdout), text(child.stderr)]);
    assert.equal(exit, code, `${args.join(' ')}: ${out}${err}`);
    return (out + err).trim();
  }
  function store(id: string, cwd = root, agent?: string) {
    return openStore(id, agent, { model: 'test-model', max_tokens: 1000, system: `cwd: ${cwd}`, messages: [] }, assert.fail, data);
  }
  function seed(id: string, date: Date, cwd = root, agent?: string) {
    const session = store(id, cwd, agent);
    session.save(snapshot(newSession()));
    const dir = dirname(session.exportDir);
    used(dir, date);
    return dir;
  }
  return { home, root, data, config, run, seed, store };
}

type Fixture = ReturnType<typeof setup>;
const history = Array.from({ length: 11 }, (_, i) => ({ role: i % 2 ? 'assistant' : 'user',
  content: i === 0 ? 'start' : `${i === 1 ? 'needle' : 'entry'} ${i} ${'inventory '.repeat(1150)}` }));
const tool = (name: string, input: object) => ({ type: 'tool_use', id: 'call', name, input });
const fold = tool('compress', { content: 'm00002–m00003 Record\nThe inventory was checked and the first two entries were recorded.' });

async function start(t: TestContext, { home, root, data }: Fixture) {
  const seen: string[] = [], warnings: string[] = [];
  const replies: (ReturnType<typeof tool> | 'hold')[] = [];
  const held = Promise.withResolvers<void>(), resume = Promise.withResolvers<void>();
  const fake = createServer((req, res) => void (async () => {
    seen.push(await text(req));
    const reply = replies.shift();
    if (reply === 'hold') {
      held.resolve();
      await resume.promise;
    }
    const call = reply === 'hold' ? undefined : reply;
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({ content: call ? [call] : [{ type: 'text', text: 'ok' }],
      stop_reason: call ? 'tool_use' : 'end_turn', usage: { input_tokens: 24000 } }));
  })());
  const upstream = createUpstream(await listen(fake));
  const logs = createLogs(join(data, 'logs'));
  const proxy = createProxy(upstream, logs.complete, message => { warnings.push(message); logs.warn(message); },
    data, createConfig(home).resolve);
  t.after(() => {
    resume.resolve();
    proxy.close(); proxy.closeAllConnections(); upstream.destroy();
    fake.close(); fake.closeAllConnections();
  });
  const url = await listen(proxy);
  async function request(id: string, messages: typeof history, agent?: string) {
    const response = await fetch(new URL('/v1/messages', url), { method: 'POST', headers: {
      'x-claude-code-session-id': id, 'x-claude-code-request-class': agent ? 'subagent' : 'main',
      ...(agent && { 'x-claude-code-agent-id': agent }),
    }, body: JSON.stringify({ model: 'test-model', max_tokens: 1000, system: `cwd: ${root}`, messages }) });
    return { status: response.status, body: await response.text() };
  }
  async function send(id: string, messages = history) {
    const { status, body } = await request(id, messages);
    assert.equal(status, 200, body);
  }
  async function hold(id: string, agent?: string) {
    replies.push('hold');
    const pending = request(id, history, agent);
    await Promise.race([held.promise, pending.then(r => assert.fail(`request was not held: ${r.body}`))]);
    return () => { resume.resolve(); return pending; };
  }
  async function api(path = '', origin = true) {
    const target = new URL(`/_mc/api/sessions${path}`, url);
    return fetch(target, { method: path ? 'DELETE' : 'GET', headers: {
      'X-MC-Control': '1', 'Sec-Fetch-Site': 'same-origin', ...(origin && { Origin: target.origin }),
    } });
  }
  return { seen, warnings, replies, send, hold, api };
}

function noTrace(data: string, id: string) {
  const entries = readdirSync(data, { recursive: true, withFileTypes: true });
  assert.ok(entries.some(e => e.parentPath === join(data, 'logs') && e.isFile() && statSync(join(e.parentPath, e.name)).size));
  for (const e of entries) {
    const path = join(e.parentPath, e.name);
    assert.ok(!e.name.includes(id), path);
    if (e.isFile()) assert.ok(!readFileSync(path).includes(id), path);
  }
}

describe('mc sessions', { concurrency: true }, () => {
  test('harness identity separates saved and live sessions and both kinds of parent lookup', t => {
    const { root: cwd, data, store } = setup(t);
    const pi = (id: string) => openStore(id, undefined, { cwd, harness: 'pi' }, assert.fail, data);
    const saved = snapshot(newSession());
    saved.chain.depth = 8;
    saved.chain.items = history.slice(0, 8).map((_, i) => String(i));
    const claude = store('legacy'), live = pi('codex');
    claude.save(saved);
    live.save(saved);
    assert.ok(!readFileSync(meta(dirname(claude.exportDir)), 'utf8').includes('"harness"'));
    assert.equal(live.reuse({ cwd }, true), false);
    assert.equal(claude.reuse({ cwd, harness: 'pi' }, false), false);
    assert.throws(() => store('codex'), /Session identity mismatch/);
    assert.throws(() => pi('legacy'), /Session identity mismatch/);
    assert.throws(() => store('codex', cwd, 'worker'), /Session identity mismatch/);
    store('early', cwd, 'worker').save(saved);
    assert.throws(() => pi('early'), /Session identity mismatch/);
    for (const [child, own, other] of [[pi('fork'), 'codex', 'legacy'], [store('copy'), 'legacy', 'codex']] as const) {
      assert.ok(child.find(own));
      assert.equal(child.find(other), undefined);
      assert.equal([...child.parents()].length, 1);
    }
  });

  test('sessions shows pi and preserves unfamiliar harness names without marking damage', async t => {
    const { root: cwd, data, run, seed } = setup(t);
    seed('legacy', ago(hour));
    const save = (id: string, harness: string, label?: string) =>
      openStore(id, undefined, { cwd, harness, label }, assert.fail, data).save(snapshot(newSession()));
    save('codex', 'pi');
    save('future', 'other-cli');
    save('future', 'other-cli', 'new label');
    const out = await run([]);
    assert.match(out, /^codex .* {2}pi$/m);
    assert.match(out, /^future .* {2}other-cli$/m);
    assert.match(out, /^legacy .* {2}test-model {2}[\d.]+ [KMGT]?i?B$/m);
    assert.doesNotMatch(out, /damaged/);
  });

  test('lists this project from a subfolder or linked worktree, and all projects with directories', async t => {
    const { home, root, run, seed } = setup(t);
    const sub = join(root, 'src'), linked = join(home, 'linked'), git = join(root, '.git', 'worktrees', 'linked');
    mkdirSync(sub);
    put(join(linked, '.git'), `gitdir: ${git}\n`);
    put(join(git, 'commondir'), '../..\n');
    assert.match(await run([]), /no sessions/i);
    const main = process.platform === 'win32' ? root.toUpperCase() : root;
    seed('main0000more', ago(4 * hour), main);
    seed('sub00000more', ago(2 * hour), sub);
    seed('tree0000more', ago(3 * hour), linked);
    const gone = join(home, 'deleted') + '/';
    seed('gone0000more', ago(hour), gone);
    for (const cwd of [sub, linked]) {
      const out = await run([], 0, cwd);
      assert.deepEqual(out.match(/(?:sub00000|tree0000|main0000|gone0000)\w*/g), ['sub00000', 'tree0000', 'main0000']);
      assert.ok(!out.toLowerCase().includes(home.toLowerCase()));
    }
    const all = await run(['--all']);
    for (const [id, dir] of [['main0000', main], ['tree0000', linked], ['sub00000', sub], ['gone0000', gone]] as const) {
      assert.ok(all.split('\n').some(line => line.includes(id) && line.includes(dir) && line.includes('test-model')), all);
    }
  });

  test('agent use determines order and protects the parent; size includes agents and exports', async t => {
    const { seed, run, root } = setup(t);
    const id = 'parent00more', recent = ago(55 * 60000);
    const dir = seed(id, ago(2 * day));
    const agent = seed(id, recent, root, 'worker');
    seed('between0more', ago(day));
    put(join(dir, 'exports', 'one'), Buffer.alloc(1024 ** 2));
    put(join(agent, 'exports', 'two'), Buffer.alloc(2 * 1024 ** 2));
    const out = await run([]);
    assert.deepEqual(out.match(/parent00|between0|worker/g), ['parent00', 'between0']);
    const row = out.split('\n').find(line => line.includes('parent00'))!;
    assert.ok(row.includes(clock(recent)), row);
    assert.match(row, /\b3(?:\.\d+)?\s*Mi?B\b/i);
    const refused = await run(['delete', id], 1);
    assert.match(refused, /--force/);
    assert.ok(refused.includes(clock(recent)), refused);
    assert.ok(existsSync(state(agent)));
    await run(['delete', id, '--force']);
    assert.ok(!existsSync(dir));
  });

  test('even a save with unchanged state counts as use, without rewriting state', async t => {
    const { seed, store, run } = setup(t);
    const id = randomUUID(), old = ago(2 * hour), dir = seed(id, old);
    utimesSync(state(dir), old, old);
    const before = statSync(state(dir)).mtimeMs;
    const session = store(id);
    session.save(snapshot(session.current!));
    assert.equal(statSync(state(dir)).mtimeMs, before);
    const touched = statSync(meta(dir)).ino;
    session.save(snapshot(session.current!));
    assert.equal(statSync(meta(dir)).ino, touched);
    assert.match(await run(['delete', id], 1), /--force/);
    assert.ok(existsSync(dir));
  });

  test('prefixes distinguish candidates across projects; deleting the only session removes its project folder', async t => {
    const { home, seed, run } = setup(t);
    const a = seed('12345678aaaa', ago(65 * 60000));
    const b = seed('12345678bbbb', ago(65 * 60000), join(home, 'other'));
    for (const out of [await run(['--all']), await run(['delete', '12345678', '--force'], 1)]) {
      assert.match(out, /12345678a/);
      assert.match(out, /12345678b/);
    }
    assert.ok(existsSync(a) && existsSync(b));
    const deleted = await run(['delete', '12345678b']);
    assert.match(deleted, /^.*12345678b.*$/);
    assert.ok(!deleted.includes('12345678bbbb'));
    assert.ok(!existsSync(dirname(b)) && existsSync(state(a)));
    await run(['delete', '12345678b'], 1);
  });

  test('invalid IDs cannot select a folder, even with force', async t => {
    const { seed, run } = setup(t);
    const dir = seed('victim00more', ago(day));
    await Promise.all(['..', '../victim00more', dir, ''].map(id => run(['delete', id, '--force'], 1)));
    assert.ok(existsSync(state(dir)));
  });

  test('damaged and missing metadata are listed and deletable by ID', async t => {
    const { seed, run } = setup(t);
    const broken = seed('broken00more', ago(day));
    writeFileSync(meta(broken), '{');
    const missing = join(dirname(broken), 'missing0more');
    put(state(missing), 'orphan');
    const lists = await Promise.all([run([]), run(['--all'])]);
    for (const id of ['broken00', 'missing0']) {
      for (const out of lists) assert.match(out.split('\n').find(line => line.includes(id))!, /damaged/i);
      await run(['delete', id, '--force']);
    }
    assert.ok(!existsSync(broken) && !existsSync(missing));
  });

  test('delete finishes interrupted removal and never follows junctions', async t => {
    const { home, data, seed, run } = setup(t);
    const target = join(home, 'keep'), trash = join(data, '.trash', randomUUID());
    put(join(target, 'file'), 'safe');
    const old = seed(randomUUID(), ago(day));
    mkdirSync(dirname(trash), { recursive: true });
    renameSync(old, trash);
    const dir = seed('remove00more', ago(day));
    for (const folder of [dir, trash]) symlinkSync(target, join(folder, 'exports'), 'junction');
    await run(['delete', 'remove00']);
    assert.ok(!existsSync(dir) && !existsSync(trash));
    assert.equal(readFileSync(join(target, 'file'), 'utf8'), 'safe');
  });

  test('the page lists agent activity and deletes only by full ID, with confirmation for recent use', async t => {
    const f = setup(t), id = randomUUID(), label = 'Private task ' + randomUUID();
    const { send, hold, api } = await start(t, f);
    await send(id, [{ role: 'user', content: label }]);
    const finish = await hold(id, 'worker');
    const list = await api();
    assert.equal(list.status, 200);
    const [row] = await list.json() as Record<string, unknown>[];
    assert.equal(row?.id, id);
    assert.equal(row?.shortId, id.slice(0, 8));
    assert.equal(row?.project, f.root);
    assert.equal(row?.label, label);
    assert.equal(row?.active, true);
    assert.equal((row?.agents as { label: string }[])[0]?.label, 'start');
    const path = `/${id}`, confirmed = `${path}?confirm=1`;
    assert.equal((await api(confirmed, false)).status, 403);
    assert.equal((await api(`/${id.slice(0, 8)}?confirm=1`)).status, 404);
    const active = await api(confirmed);
    assert.equal(active.status, 409);
    assert.deepEqual(await active.json(), { reason: 'active' });
    assert.equal((await finish()).status, 200);
    const recent = await api(path);
    assert.equal(recent.status, 409);
    assert.deepEqual(await recent.json(), { reason: 'recent' });
    assert.equal((await api(confirmed)).status, 200);
    assert.equal((await api(confirmed)).status, 404);
    assert.deepEqual(await (await api()).json(), []);
    noTrace(f.data, id);
    noTrace(f.data, label);
  });

  test('a late reply cannot recreate a forced deletion; the next request starts uncompressed', async t => {
    const f = setup(t), id = randomUUID();
    const { send, seen, replies, hold } = await start(t, f);
    replies.push(fold);
    await send(id);
    const dir = dirname(f.store(id).exportDir);
    const finish = await hold(id);
    assert.doesNotMatch(seen.at(-1)!, /needle/);
    await f.run(['delete', id, '--force']);
    assert.ok(!existsSync(dir));
    const late = await finish();
    assert.ok(late.status === 200 || late.status === 409, late.body);
    assert.ok(!existsSync(dir));
    noTrace(f.data, id);
    await send(id);
    assert.match(seen.at(-1)!, /needle/);
    assert.ok(existsSync(state(dir)));
  });

  test('no full ID remains anywhere in data, including logs, forks and historical search readers', async t => {
    const f = setup(t), id = randomUUID();
    const { send, seen, replies } = await start(t, f);
    replies.push(fold);
    await send(id);
    replies.push(tool('decompress', { blockId: 'b1', toFile: id }));
    await send(id);
    assert.ok(readdirSync(f.store(id).exportDir).some(name => name.includes(id)));
    await send('fork', [...history, { role: 'assistant', content: 'ok' }, { role: 'user', content: 'next' }]);
    assert.doesNotMatch(seen.at(-1)!, /needle/);
    replies.push(tool('search_context', { conversation_id: id, query: 'needle' }));
    await send('reader', history.slice(0, 1));
    assert.match(seen.at(-1)!, /original text, not in any summary/);
    await f.run(['delete', id, '--force']);
    for (const other of ['fork', 'reader']) assert.ok(f.store(other).current);
    noTrace(f.data, id);
    await send(id, [...history, { role: 'assistant', content: 'ok' }, { role: 'user', content: 'next' },
      { role: 'assistant', content: 'ok' }, { role: 'user', content: 'again' }]);
  });
});

// Built-in mocks and the clock are process-wide; keep them outside the concurrent CLI cases.
test('an unreadable session fails the CLI list but the page skips it and keeps short IDs unique', async t => {
  const f = setup(t);
  const visible = f.seed('shared00aaaa', ago(2 * hour));
  const hidden = f.seed('shared00bbbb', ago(2 * hour));
  const { api } = await start(t, f);
  const read = disk.readFileSync;
  const blocked = t.mock.method(disk, 'readFileSync', (...args: Parameters<typeof read>) => {
    if (args[0] === meta(hidden)) throw Object.assign(new Error('unreadable'), { code: 'EACCES' });
    return read(...args);
  });
  syncBuiltinESMExports();
  try {
    const rows = await (await api()).json() as { shortId: string }[];
    assert.deepEqual(rows.map(row => row.shortId), ['shared00a']);
    const deny = `import fs from 'node:fs'; import { syncBuiltinESMExports } from 'node:module'; const read = fs.readFileSync;
      fs.readFileSync = (path, ...args) => {
        if (path === ${JSON.stringify(meta(hidden))}) throw Object.assign(new Error('unreadable'), { code: 'EACCES' });
        return read(path, ...args);
      }; syncBuiltinESMExports();`;
    assert.match(await f.run(['--all'], 1, f.root, ['--import', `data:text/javascript,${encodeURIComponent(deny)}`]), /unreadable/);
    await f.run(['delete', rows[0]!.shortId]);
    assert.ok(!existsSync(visible) && existsSync(hidden));
  } finally {
    blocked.mock.restore();
    syncBuiltinESMExports();
  }
});

test('the page yields within one session while reading agents and counting files', async t => {
  const f = setup(t), folder = f.seed('large', ago(hour));
  for (let i = 0; i < 4; i++) f.seed('large', ago(hour), f.root, `worker${i}`);
  const exports = join(folder, 'exports');
  for (let i = 0; i < 160; i++) put(join(exports, String(i)), 'data');
  const { api } = await start(t, f);
  const read = disk.readFileSync, stat = disk.lstatSync;
  // Expiry can read the same metadata at startup. Observe the last read of each file.
  const agents = new Map<string, number>(), files = new Set<number>();
  let turn = 0;
  const reads = t.mock.method(disk, 'readFileSync', (...args: Parameters<typeof read>) => {
    if (String(args[0]).startsWith(join(folder, 'agents'))) {
      agents.set(String(args[0]), turn);
      setImmediate(() => turn++);
    }
    return read(...args);
  });
  const stats = t.mock.method(disk, 'lstatSync', (...args: Parameters<typeof stat>) => {
    if (dirname(String(args[0])) === exports) {
      if (!files.size) setImmediate(() => turn++);
      files.add(turn);
    }
    return stat(...args);
  });
  syncBuiltinESMExports();
  try {
    const [row] = await (await api()).json() as { agents: unknown[]; size: number }[];
    assert.equal(row?.agents.length, 4);
    assert.ok(row.size >= 160 * 4);
    assert.equal(new Set(agents.values()).size, 4);
    assert.ok(files.size > 1);
  } finally {
    reads.mock.restore();
    stats.mock.restore();
    syncBuiltinESMExports();
  }
});

test('a stalled project falls back without delaying other projects or queuing repeated lookups', { timeout: 5000 }, async t => {
  const f = setup(t);
  const slow = join(f.home, 'disconnected'), linked = join(f.home, 'linked');
  const git = join(f.root, '.git', 'worktrees', 'linked');
  put(join(linked, '.git'), `gitdir: ${git}\n`);
  put(join(git, 'commondir'), '../..');
  const folder = f.seed('slow', ago(hour), slow);
  f.seed('fast', ago(hour), linked);
  const { api } = await start(t, f);
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const stat = fs.stat, read = fs.readFile;
  let resolved = Promise.withResolvers<void>();
  const lookup = t.mock.method(fs, 'readFile', async (path: string, encoding: BufferEncoding) => {
    const result = await read(path, encoding);
    if (path === join(git, 'commondir')) resolved.resolve();
    return result;
  });
  let calls = 0;
  const resume = Promise.withResolvers<void>();
  const probe = t.mock.method(fs, 'stat', async (path: string) => {
    if (path === join(slow, '.git')) {
      calls++;
      await resume.promise;
      return statSync(join(f.root, '.git'));
    }
    return stat(path);
  });
  syncBuiltinESMExports();
  try {
    for (let i = 0; i < 2; i++) {
      const response = api();
      await resolved.promise;
      await new Promise<void>(done => setImmediate(done));
      t.mock.timers.tick(500);
      resolved = Promise.withResolvers<void>();
      const rows = await (await response).json() as { id: string; project: string }[];
      assert.equal(rows.find(r => r.id === 'fast')?.project, f.root);
      assert.equal(rows.find(r => r.id === 'slow')?.project, basename(dirname(folder)));
    }
    assert.equal(calls, 1);
  } finally {
    resume.resolve();
    await new Promise<void>(done => setImmediate(done));
    probe.mock.restore();
    lookup.mock.restore();
    syncBuiltinESMExports();
  }
});

test('concurrent page readers share a running project lookup', { timeout: 5000 }, async t => {
  const f = setup(t), sub = join(f.root, 'sub');
  mkdirSync(sub);
  f.seed('shared', ago(hour), sub);
  const { api } = await start(t, f);
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const stat = fs.stat, entered = Promise.withResolvers<void>(), resume = Promise.withResolvers<void>();
  let calls = 0;
  const probe = t.mock.method(fs, 'stat', async (path: string) => {
    if (path === join(sub, '.git')) {
      calls++;
      entered.resolve();
      await resume.promise;
    }
    // Only the second scan sees the additional project.
    if (path === join(f.home, '.git')) resume.resolve();
    return stat(path);
  });
  syncBuiltinESMExports();
  try {
    const first = api();
    await entered.promise;
    f.seed('other', ago(2 * hour), f.home);
    for (const response of await Promise.all([first, api()])) {
      const rows = await response.json() as { id: string; project: string }[];
      assert.equal(rows.find(r => r.id === 'shared')?.project, f.root);
    }
    assert.equal(calls, 1);
  } finally {
    resume.resolve();
    probe.mock.restore();
    syncBuiltinESMExports();
  }
});

test('page deletion sends interrupted cleanup warnings to the proxy logger', async t => {
  const f = setup(t);
  const old = f.seed('expired', ago(40 * day));
  const { warnings, api } = await start(t, f);
  await t.waitFor(() => assert.ok(!existsSync(old)));
  const trash = join(f.data, '.trash', randomUUID());
  put(state(trash), 'left behind');
  const folder = f.seed('remove', ago(2 * hour));
  const rm = fs.rm;
  const remove = t.mock.method(fs, 'rm', (path: string, options: Parameters<typeof rm>[1]) => path === trash
    ? Promise.reject(Object.assign(new Error('blocked'), { code: 'EACCES' })) : rm(path, options));
  syncBuiltinESMExports();
  try {
    assert.equal((await api('/remove')).status, 200);
    assert.ok(!existsSync(folder));
    assert.ok(warnings.includes('Could not finish removing a deleted session: EACCES'));
  } finally {
    remove.mock.restore();
    syncBuiltinESMExports();
  }
});

test('expiry reports a failed removal by code and short ID, never by path', async t => {
  const f = setup(t), id = randomUUID();
  const folder = f.seed(id, ago(40 * day));
  const failure = Object.assign(new Error(`Cannot remove ${folder}`), { code: 'EACCES' });
  const remove = t.mock.method(fs, 'rm', () => Promise.reject(failure));
  syncBuiltinESMExports();
  try {
    const { warnings } = await start(t, f);
    await t.waitFor(() => assert.match(warnings.join('\n'), /EACCES/));
    assert.ok(warnings.some(line => line.includes(id.slice(0, 8))));
    assert.ok(warnings.every(line => !line.includes(id.slice(0, 9)) && !line.includes(f.data)));
  } finally {
    remove.mock.restore();
    syncBuiltinESMExports();
  }
});

test('expiry runs at startup and daily, rereads global settings and skips active sessions and broken config', async t => {
  const f = setup(t);
  t.mock.timers.enable({ apis: ['Date', 'setInterval', 'setTimeout'], now: Date.now() });
  put(f.config, JSON.stringify({ sessionExpiryDays: 10 }));
  const old = f.seed(randomUUID(), ago(11 * day));
  const recent = f.seed(randomUUID(), ago(4 * day));
  const parent = f.seed('parent', ago(20 * day));
  f.seed('parent', ago(day), f.root, 'worker');
  const broken = f.seed(randomUUID(), ago(20 * day));
  writeFileSync(meta(broken), '{');
  for (const file of [meta(broken), state(broken)]) utimesSync(file, ago(20 * day), ago(20 * day));
  const orphan = join(dirname(old), randomUUID());
  put(state(orphan), 'broken');
  utimesSync(state(orphan), ago(20 * day), ago(20 * day));
  put(join(orphan, 'exports', 'recent'), 'new');
  const trash = join(f.data, '.trash', randomUUID());
  put(state(trash), 'left behind');
  const { hold, warnings } = await start(t, f);
  const gone = (...paths: string[]) => t.waitFor(() => assert.ok(paths.every(path => !existsSync(path))), { timeout: 3000 });
  await gone(old, broken, trash);
  for (const dir of [recent, parent, orphan]) assert.ok(existsSync(dir), dir);

  const active = f.seed('active', ago(5 * day));
  const sentinel = f.seed('zz-last', ago(5 * day));
  const finish = await hold('active', 'worker');
  used(join(active, 'agents', 'worker'), ago(5 * day));
  put(f.config, JSON.stringify({ sessionExpiryDays: 3 }));
  t.mock.timers.tick(day);
  await gone(recent, sentinel);
  assert.ok(existsSync(active));
  assert.equal((await finish()).status, 200);

  const keep = f.seed(randomUUID(), ago(40 * day));
  put(f.config, '{');
  const before = warnings.length;
  t.mock.timers.tick(day);
  await t.waitFor(() => assert.ok(warnings.slice(before).some(line => line.includes(f.config) && line.includes('invalid JSON'))));
  assert.ok(existsSync(keep));
  put(f.config, '{}');
  t.mock.timers.tick(day);
  await gone(keep);
});
