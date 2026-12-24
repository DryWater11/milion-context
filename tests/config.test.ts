import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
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

async function setupProxy(t: TestContext) {
  const home = configHome(t), root = join(home, 'data');
  const warnings: string[] = [];
  const dir = join(home, '.config', 'milion-context');
  mkdirSync(dir, { recursive: true });
  const globalFile = join(dir, 'config.json');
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
  return { globalFile, root, project, send, warnings };
}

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
