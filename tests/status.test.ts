import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { lstatSync, mkdirSync, readdirSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { basename, dirname, join } from 'node:path';
import { text } from 'node:stream/consumers';
import { describe, test, type TestContext } from 'node:test';
import manifest from '../package.json' with { type: 'json' };
import { createProxy } from '../src/proxy.ts';
import { createUpstream } from '../src/upstream.ts';
import { tempRoot } from './temp.ts';

const cli = join(import.meta.dirname, '..', 'src', 'cli.ts');
const flags = { CLAUDE_CODE_GATEWAY_HINT_HEADERS: '1', DISABLE_AUTO_COMPACT: '1' };
const foreign = 'http://planted-user:planted-password@127.0.0.1:18789/planted-path?planted-query#planted-fragment';
const upstreamProxy = 'http://planted-user:planted-password@planted-upstream.invalid:8080';
const token = { ANTHROPIC_AUTH_TOKEN: 'planted-token' };

function put(file: string, value: object | string) {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, typeof value === 'string' ? value : JSON.stringify(value));
}

function snapshot(home: string) {
  return readdirSync(home, { recursive: true, encoding: 'utf8' }).sort().map(name => {
    const file = join(home, name), stat = lstatSync(file);
    return [name, stat.mtimeMs, stat.isFile() && readFileSync(file)];
  });
}

async function listen(server: http.Server) {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const { port } = server.address() as AddressInfo;
  assert.ok(port !== 17980 && port !== 18789);
  return port;
}

async function freePort() {
  const server = http.createServer();
  try { return await listen(server); }
  finally { server.close(); }
}

async function setup(t: TestContext, state: 'up' | 'down' | http.Server = 'down', configDir = 'personal') {
  const home = tempRoot(t), root = join(home, 'my project');
  for (let dir = dirname(home); ; dir = dirname(dir)) {
    for (const name of ['.git', '.milion-context.json']) {
      const path = join(dir, name);
      if (lstatSync(path, { throwIfNoEntry: false })) assert.fail(`Refusing to run status tests under ${path}`);
    }
    if (dir === dirname(dir)) break;
  }
  mkdirSync(root);
  let port: number;
  if (state === 'up') {
    const proxy = createProxy(createUpstream(new URL('http://unused.invalid')), () => {}, undefined, home);
    t.after(() => proxy.shutdown());
    port = await listen(proxy);
  } else if (state === 'down') port = await freePort();
  else {
    t.after(() => { state.close(); state.closeAllConnections(); });
    port = await listen(state);
  }
  const config = join(home, '.config', 'milion-context', 'config.json');
  const project = join(root, '.milion-context.json');
  const local = join(root, '.claude', 'settings.local.json');
  const global = join(home, configDir, 'settings.json');
  const url = `http://127.0.0.1:${port}`;
  put(config, { port, upstreamProxy });
  const env: NodeJS.ProcessEnv = { ...process.env, HOME: home, USERPROFILE: home, CLAUDE_CONFIG_DIR: dirname(global),
    PI_CODING_AGENT_DIR: join(home, '.pi', 'agent'), ANTHROPIC_BASE_URL: 'https://planted-shell.invalid', GIT_CONFIG_NOSYSTEM: '1' };
  for (const key of Object.keys(env)) {
    if (/^(GIT_DIR|GIT_WORK_TREE|GIT_CONFIG_GLOBAL|XDG_CONFIG_HOME)$/i.test(key)) delete env[key];
  }
  function record() {
    const dir = join(home, '.local', 'share', 'milion-context', 'connections');
    const files = readdirSync(dir);
    assert.equal(files.length, 1);
    return join(dir, files[0]!);
  }
  async function run(args: string[], code: number, cwd = root, nodeArgs: string[] = []) {
    const child = spawn(process.execPath, [...nodeArgs, cli, ...args], { cwd, env, timeout: 20000 });
    const closed = once(child, 'close') as Promise<[number | null]>;
    const [[exit], out, err] = await Promise.all([closed, text(child.stdout), text(child.stderr)]);
    assert.doesNotMatch(out + err, /planted/i);
    assert.equal(exit, code, out + err);
    return out + err;
  }
  async function report(code: 0 | 1, connected: boolean, cwd = root, nodeArgs: string[] = []) {
    const before = snapshot(home);
    const out = await run(['status'], code, cwd, nodeArgs);
    assert.deepEqual(snapshot(home), before);
    assert.match(out, connected ? /^Connected: yes\b/m : /^Connected: no\b/m);
    if (!nodeArgs.length) assert.match(out, /^Proxy:/m);
    assert.match(out, /^Config:/m);
    if (code) assert.match(out, /^Problems:/m);
    else assert.doesNotMatch(out, /^Problems:/m);
    return out;
  }
  return { home, root, port, config, project, local, global, url, record, run, report };
}

function hooks(command = process.execPath, path = cli) {
  return { SessionStart: [{ hooks: [{ type: 'command', command, args: [path, 'start'], timeout: 30 }] }] };
}

describe('mc status', { concurrency: true }, () => {
  test('pi absent, disconnected, and connected with a stopped proxy', async t => {
    const { home, run, report } = await setup(t);
    const file = join(home, '.pi', 'agent', 'settings.json');
    assert.match(await report(0, false), /^pi: no .*not found/m);
    put(file, { packages: ['npm:billion-context'] });
    assert.ok((await report(0, false)).includes(`pi: no (${file})`));
    put(file, {});
    await run(['on', 'pi'], 0);
    const out = await report(1, false);
    assert.ok(out.includes(`pi: yes (${file})`));
    assert.match(out, /down.*next pi session/i);
  });

  test('pi status reports settings problems without edits, and on replaces a moved helper', async t => {
    const { home, root, run, record, report } = await setup(t, 'up');
    const file = join(home, '.pi', 'agent', 'settings.json');
    const project = join(root, '.pi', 'settings.json');
    const helper = join(dirname(cli), 'pi-extension.ts');
    put(file, {});
    await run(['on', 'pi'], 0);
    assert.match(await report(0, false), /^pi: yes/m);
    const old = join(home, 'old', 'pi-extension.ts');
    for (const path of [file, record()]) put(path, readFileSync(path, 'utf8').replace(JSON.stringify(helper), JSON.stringify(old)));
    assert.match(await report(1, false), /Missing pi extension .*mc on pi/i);
    await run(['on', 'pi'], 0);
    assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')), { extensions: [helper] });
    await report(0, false);
    put(file, { extensions: [helper, `-${helper}`] });
    assert.match(await report(1, false), /override/);
    put(file, { extensions: [helper, '!*.ts', `+${helper}`] });
    await report(0, false);
    put(project, { extensions: ['!**/pi-extension.ts', `-${helper}`] });
    await report(0, false);
    put(project, { extensions: [helper, '!**/pi-extension.ts'], packages: ['npm:billion-context'] });
    const out = await report(1, false);
    assert.ok(out.includes(project));
    assert.match(out, /override/);
    assert.match(out, /pi remove npm:billion-context --local/);
    put(project, '{planted');
    assert.match(await report(1, false), /invalid JSON.*repair/);
    unlinkSync(project);
    put(file, '{planted');
    assert.match(await report(1, false), /invalid JSON.*repair/);
    put(file, {});
    assert.match(await report(1, false), /Missing pi extension entry.*mc on pi/);
    unlinkSync(file);
    assert.match(await report(1, false), /Missing pi extension entry.*mc on pi/);
    await run(['on', 'pi'], 0);
    await report(0, false);
    await run(['off', 'pi'], 0);
    assert.match(await report(0, false), /^pi: no/m);
  });

  test('pi never prints secrets in settings entries, overrides or removal advice', async t => {
    const { home, run, report } = await setup(t, 'up');
    const file = join(home, '.pi', 'agent', 'settings.json');
    const helper = join(dirname(cli), 'pi-extension.ts');
    put(file, {});
    await run(['on', 'pi'], 0);
    const url = 'https://alice:planted-password@example.org/billion-context/index.ts';
    put(file, { extensions: [helper, url, '*planted-token*', '**/index.ts'], packages: [url, 'git:example.org/org/billion-context#planted-ref'] });
    // run() rejects "planted" anywhere in stdout or stderr, including on failure.
    assert.match(await run(['on', 'pi'], 1), /extensions\[1\]/);
    assert.match(await report(1, false), /override/);
    await run(['off', 'pi'], 0);
  });

  test('no files at all reports defaults without contacting the real default port', async t => {
    const { report, config, root, port } = await setup(t);
    unlinkSync(config);
    const refuse = `import { Agent } from 'node:http'; import { connect } from 'node:net';
      Agent.prototype.createConnection = () => connect(${port}, '127.0.0.1');`;
    const out = await report(0, false, root, ['--import', `data:text/javascript,${encodeURIComponent(refuse)}`]);
    assert.match(out, /^Connected: no \(no base URL is set\)$/m);
    assert.match(out, /^Config: none$/m);
    assert.match(out, /^Proxy: not running/m);
  });

  test('no connection or project config; shell URL is irrelevant', async t => {
    const { report, config } = await setup(t);
    const out = await report(0, false);
    assert.match(out, /^Proxy: not running\b/m);
    assert.ok(out.includes(config));
    assert.doesNotMatch(out, /\.milion-context\.json/);
  });

  test('rejects options and positional arguments', async t => {
    const { run } = await setup(t);
    await Promise.all([run(['status', '--json'], 2), run(['status', 'extra'], 2)]);
  });

  test('connected and running; leaves even a pending record untouched', async t => {
    const { run, report, record, config, local, project, port } = await setup(t, 'up');
    put(project, { models: { 'planted-model': { maxContextPercent: 80 } } });
    put(local, { env: token });
    await run(['on'], 0);
    const file = record();
    const saved = JSON.parse(readFileSync(file, 'utf8')) as object;
    put(file, { ...saved, pending: null, beforeHash: null, note: 'planted-record' });
    const out = await report(0, true);
    assert.ok(out.includes(`Connected: yes (${local})`));
    for (const path of [config, project]) assert.ok(out.includes(path), out);
    const line = out.match(/^Proxy: running.*$/m)?.[0];
    assert.ok(line && line.includes(String(port)) && line.includes(manifest.version), out);
    assert.match(line, /uptime|\bup\b|\d+\s*(?:s|sec(?:onds?)?|m|min(?:utes?)?|h|hours?)\b|\d+:\d+/i);
  });

  test('connected but down: suggests starting, without starting', async t => {
    const { run, report, port } = await setup(t);
    await run(['on'], 0);
    const out = await report(1, true);
    assert.match(out, /^Proxy: not running\b/m);
    assert.ok(out.includes(String(port)));
    assert.match(out, /mc start|next session/i);
  });

  test('global connection honors CLAUDE_CONFIG_DIR; project can redirect it', async t => {
    const { run, report, global, local } = await setup(t, 'up');
    await run(['on', '--global'], 0);
    assert.ok((await report(0, true)).includes(global));
    put(local, { env: { ANTHROPIC_BASE_URL: foreign } });
    const override = await report(1, false);
    assert.ok(override.includes(`Remove ANTHROPIC_BASE_URL from ${local} before running mc on --global`), override);
    unlinkSync(local);
    await run(['on'], 0);
    put(local, { env: { ...token, ANTHROPIC_BASE_URL: foreign } });
    const out = await report(1, false);
    assert.ok(out.includes(local));
    assert.match(out, /http:\/\/127\.0\.0\.1:18789/);
  });

  for (const issue of ['port', 'hook']) {
    test(`in the home folder repair the global ${issue} with mc on --global`, async t => {
      const { home, global, config, port, record, run, report } = await setup(t, 'up', '.claude');
      if (issue === 'port') put(config, { port: await freePort() });
      await run(['on', '--global'], 0, home);
      if (issue === 'port') put(config, { port });
      else {
        const old = join(home, 'old', 'cli.ts');
        for (const file of [global, record()]) {
          put(file, readFileSync(file, 'utf8').replace(JSON.stringify(cli), JSON.stringify(old)));
        }
      }
      const out = await report(1, issue === 'hook', home);
      assert.match(out, issue === 'port' ? /port changed.*mc on --global/i : /SessionStart hook.*mc on --global/i);
      assert.doesNotMatch(out, /overrides the global connection|remove it from that file/i);
      await run(['on', '--global'], 0, home);
      await report(0, true, home);
    });
  }

  test('override a shared URL locally without editing team settings', async t => {
    const { root, run, report } = await setup(t, 'up');
    await run(['on', '--global'], 0);
    const shared = join(root, '.claude', 'settings.json');
    put(shared, { env: { ANTHROPIC_BASE_URL: foreign } });
    const before = readFileSync(shared);
    const out = await report(1, false);
    assert.ok(out.includes(`${shared} overrides the global connection. Run mc on to connect this project without changing`), out);
    assert.doesNotMatch(out, /remove/i);
    await run(['on'], 0);
    await report(0, true);
    assert.deepEqual(readFileSync(shared), before);
  });

  test('another proxy without a record is fine; a local connection wins over it', async t => {
    const { run, report, global, local } = await setup(t, 'up');
    put(global, { env: { ...token, ANTHROPIC_BASE_URL: foreign } });
    const out = await report(0, false);
    assert.ok(out.includes(`Connected: no (${global} sends traffic to http://127.0.0.1:18789)`), out);
    await run(['on'], 0);
    assert.ok((await report(0, true)).includes(local));
  });

  test('a foreign URL replacing mc on in the same file is a problem', async t => {
    const { run, report, local } = await setup(t);
    await run(['on'], 0);
    put(local, { env: { ANTHROPIC_BASE_URL: foreign } });
    const out = await report(1, false);
    assert.ok(out.includes(`Remove ANTHROPIC_BASE_URL from ${local} before running mc on`), out);
    assert.doesNotMatch(out, /port changed/i);
  });

  test('a record does not make a pre-existing URL ours to update', async t => {
    const { run, report, local, url, config, port } = await setup(t);
    put(local, { env: { ANTHROPIC_BASE_URL: url } });
    await run(['on'], 0);
    let next = await freePort();
    while (next === port) next = await freePort();
    put(config, { port: next });
    const out = await report(1, false);
    assert.ok(out.includes(`Remove ANTHROPIC_BASE_URL from ${local} before running mc on`), out);
  });

  test('changed configured port calls for mc on again', async t => {
    const { run, report, port, config } = await setup(t);
    await run(['on'], 0);
    let next = await freePort();
    while (next === port) next = await freePort();
    put(config, { port: next });
    const out = await report(1, false);
    assert.ok(out.includes(String(port)) && out.includes(String(next)), out);
    assert.match(out, /port changed.*mc on again/i);
    assert.doesNotMatch(out, /remove/i);
  });

  test('shared settings come from cwd; flags merge per key and hooks can come from global', async t => {
    const { root, global, local, report, url } = await setup(t, 'up');
    const cwd = join(root, 'sub'), shared = join(cwd, '.claude', 'settings.json');
    mkdirSync(join(root, '.git'));
    put(global, { env: { ...token, ANTHROPIC_BASE_URL: foreign, DISABLE_AUTO_COMPACT: '1' }, hooks: hooks() });
    put(join(root, '.claude', 'settings.json'), { env: { DISABLE_AUTO_COMPACT: '0' } });
    put(shared, { env: { ...token, ANTHROPIC_BASE_URL: url, CLAUDE_CODE_GATEWAY_HINT_HEADERS: '1' } });
    assert.ok((await report(0, true, cwd)).includes(shared));
    put(local, { env: { DISABLE_AUTO_COMPACT: 'planted-flag' } });
    const out = await report(1, true, cwd);
    assert.ok(out.includes(`Set DISABLE_AUTO_COMPACT in ${local} to "1" or remove it before running mc on`), out);
    put(local, { env: { ANTHROPIC_BASE_URL: foreign } });
    assert.ok((await report(0, false, cwd)).includes(local));
  });

  for (const scope of ['global', 'shared']) {
    test(`override a flag inherited from ${scope} without editing its source`, async t => {
      const { root, global, local, report, run, url } = await setup(t, 'up');
      const file = scope === 'global' ? global : join(root, '.claude', 'settings.json');
      if (scope === 'global') put(local, { env: { ANTHROPIC_BASE_URL: url, DISABLE_AUTO_COMPACT: '1' }, hooks: hooks() });
      else await run(['on', '--global'], 0);
      put(file, { env: { CLAUDE_CODE_GATEWAY_HINT_HEADERS: '0' } });
      const before = readFileSync(file);
      const out = await report(1, true);
      assert.ok(out.includes(`CLAUDE_CODE_GATEWAY_HINT_HEADERS is inherited from ${file}; run mc on to override`), out);
      assert.doesNotMatch(out, /remove|--global/i);
      await run(['on'], 0);
      await report(0, true);
      assert.deepEqual(readFileSync(file), before);
    });
  }

  test('a local flag overriding a global connection must be fixed before mc on', async t => {
    const { local, report, run } = await setup(t, 'up');
    await run(['on', '--global'], 0);
    put(local, { env: { DISABLE_AUTO_COMPACT: '0' } });
    const out = await report(1, true);
    assert.ok(out.includes(`Set DISABLE_AUTO_COMPACT in ${local} to "1" or remove it before running mc on.`), out);
    put(local, {});
    await run(['on'], 0);
    await report(0, true);
  });

  test('missing flag is reported even without a record', async t => {
    const { local, report, url } = await setup(t, 'up');
    put(local, { env: { ANTHROPIC_BASE_URL: url, DISABLE_AUTO_COMPACT: '1' }, hooks: hooks() });
    assert.match(await report(1, true), /Missing CLAUDE_CODE_GATEWAY_HINT_HEADERS.*mc on again/);
  });

  for (const missing of ['flag', 'hook']) {
    test(`remove the trailing slash before repairing a missing ${missing}`, async t => {
      const { local, report, run, url } = await setup(t, 'up');
      const env = missing === 'flag' ? { DISABLE_AUTO_COMPACT: '1' } : flags;
      const start = missing === 'hook' ? undefined : hooks();
      put(local, { env: { ...env, ANTHROPIC_BASE_URL: `${url}/` }, hooks: start });
      const out = await report(1, true);
      assert.ok(out.includes(`Remove the trailing slash from ANTHROPIC_BASE_URL in ${local} before running mc on`), out);
      put(local, { env: { ...env, ANTHROPIC_BASE_URL: url }, hooks: start });
      await run(['on'], 0);
      await report(0, true);
    });
  }

  test('repair a moved global hook even when the project hook works', async t => {
    const { home, global, record, report, run } = await setup(t, 'up');
    await run(['on', '--global'], 0);
    const old = join(home, 'old', 'cli.ts');
    for (const file of [global, record()]) {
      put(file, readFileSync(file, 'utf8').replace(JSON.stringify(cli), JSON.stringify(old)));
    }
    await run(['on'], 0);
    const out = await report(1, true);
    assert.ok(out.includes(`SessionStart hook in ${global} cannot find Node or cli.ts; run mc on --global again`), out);
    await run(['on', '--global'], 0);
    await report(0, true);
  });

  for (const scope of ['local', 'global', 'shared']) {
    test(`remove the only broken ${scope} hook before installing one without a record`, async t => {
      const { root, local, global, report, run, url } = await setup(t, 'up');
      const file = scope === 'shared' ? join(root, '.claude', 'settings.json') : scope === 'global' ? global : local;
      const env = { ...flags, ANTHROPIC_BASE_URL: url };
      if (scope === 'shared') put(global, { env });
      const settings = scope === 'shared' ? {} : { env };
      put(file, { ...settings, hooks: hooks(join(root, 'missing-node')) });
      const out = await report(1, true);
      const command = scope === 'global' ? 'mc on --global' : 'mc on';
      assert.ok(out.includes(`SessionStart hook in ${file} cannot find Node or cli.ts; remove it from that file and run ${command}.`), out);
      assert.equal(out.match(/SessionStart/g)?.length, 1);
      put(file, settings);
      await run(scope === 'global' ? ['on', '--global'] : ['on'], 0);
      await report(0, true);
    });
  }

  test('a record does not own a different hook copied into its file', async t => {
    const { local, root, report, run, url } = await setup(t, 'up');
    await run(['on'], 0);
    const env = { ...flags, ANTHROPIC_BASE_URL: url };
    put(local, { env, hooks: hooks(join(root, 'missing-node')) });
    const out = await report(1, true);
    assert.match(out, /remove it from that file and run mc on\./);
    put(local, { env });
    await run(['on'], 0);
    await report(0, true);
  });

  test('remove a broken shared hook rather than refreshing a working local hook', async t => {
    const { root, report, run } = await setup(t, 'up');
    await run(['on'], 0);
    const shared = join(root, '.claude', 'settings.json');
    put(shared, { hooks: hooks(join(root, 'missing-node')) });
    const out = await report(1, true);
    assert.ok(out.includes(`SessionStart hook in ${shared} cannot find Node or cli.ts; remove it from that file.`), out);
    put(shared, {});
    await report(0, true);
  });

  for (const missing of ['hook', 'node', 'cli.ts']) {
    test(`missing ${missing} in the start hook settings`, async t => {
      const { local, report, url, home } = await setup(t, 'up');
      const path = join(home, 'missing', missing);
      const start = missing === 'hook' ? undefined : missing === 'node' ? hooks(path) : hooks(process.execPath, path);
      put(local, { env: { ...flags, ANTHROPIC_BASE_URL: url }, hooks: start });
      assert.match(await report(1, true), /hook|SessionStart|node|cli\.ts/i);
    });
  }

  test('uptime shows the two largest units', async t => {
    let uptime = 0;
    const { report } = await setup(t, http.createServer((_, res) => {
      res.end(JSON.stringify({ name: 'milion-context', version: manifest.version, pid: 1, startedAt: '', uptime, inFlight: 0 }));
    }));
    for (const [seconds, expected] of [[45.9, '45s'], [725, '12m 5s'], [11529, '3h 12m'], [187300, '2d 4h']] as const) {
      uptime = seconds;
      const out = await report(0, false);
      assert.ok(out.includes(`uptime ${expected}\n`), out);
    }
  });

  test('foreign program on the configured port gets only a status probe', async t => {
    const seen: string[] = [];
    const { report, port } = await setup(t, http.createServer((req, res) => {
      seen.push(`${req.method} ${req.url}`);
      if (seen.length === 1) setTimeout(() => res.end('planted-response'), 900);
      else res.end('planted-response');
    }));
    const out = await report(1, false);
    assert.match(out, new RegExp(`^Proxy: port ${port} held by another program`, 'm'));
    assert.ok(seen.length > 0);
    for (const probe of seen) assert.equal(probe, 'GET /_mc/status');
  });

  test('a silent listener is not mistaken for a stopped proxy', async t => {
    const { report } = await setup(t, http.createServer(() => {}));
    assert.match(await report(1, false), /^Proxy: no answer\b/m);
  });

  test('broken settings, project config and record do not hide other results', async t => {
    const { run, report, global, local, project, record } = await setup(t, 'up');
    await run(['on'], 0);
    const file = record();
    for (const path of [global, project, file]) put(path, '{planted-invalid');
    const out = await report(1, true);
    assert.ok(out.includes(local));
    assert.match(out, /^Proxy: running\b/m);
    const problems = out.slice(out.indexOf('Problems:'));
    for (const path of [global, project, file]) assert.ok(problems.includes(`${basename(path)}: root: invalid JSON`), out);
  });

  test('invalid project config keys and unrelated start hooks are not trusted', async t => {
    const { local, project, report, url } = await setup(t, 'up');
    put(project, { 'unknown-option': 'planted-value' });
    put(local, { env: { ...flags, ANTHROPIC_BASE_URL: url }, hooks: hooks(process.execPath, join('other', 'cli.ts')) });
    const out = await report(1, true);
    assert.ok(out.includes(`${project}: unknown-option: unknown key`), out);
    assert.match(out, /missing.*hook/i);
  });

  test('wrong settings shapes and invalid config values name the key only', async t => {
    const { report, global, root, local, project } = await setup(t);
    const shared = join(root, '.claude', 'settings.json');
    put(global, { env: 'planted-env' });
    put(shared, { hooks: 'planted-hooks' });
    put(local, { hooks: { SessionStart: 'planted-start' } });
    put(project, { images: 'planted-image' });
    const out = await report(1, false);
    assert.ok(out.includes(`${global}: env: expected an object`), out);
    assert.ok(out.includes(`${shared}: hooks: expected an object`), out);
    assert.ok(out.includes(`${local}: hooks.SessionStart: expected an array`), out);
    assert.ok(out.includes(`${project}: images: expected a boolean`), out);
  });

  test('filesystem errors show just the file and code', async t => {
    const { report, global, project } = await setup(t);
    for (const path of [global, project]) mkdirSync(path, { recursive: true });
    const out = await report(1, false);
    for (const path of [global, project]) assert.ok(out.includes(`- ${path}: EISDIR\n`), out);
  });

  test('bad global config prevents any port probe but not the rest of the report', async t => {
    const { config, project, root, report } = await setup(t);
    put(config, '{planted-invalid');
    put(project, { images: true });
    // Catch even a fallback to the default port without contacting it.
    const guard = `import { Socket } from 'node:net'; Socket.prototype.connect = () => process.exit(99);`;
    const out = await report(1, false, root, ['--import', `data:text/javascript,${encodeURIComponent(guard)}`]);
    assert.ok(out.includes(project));
    assert.ok(out.slice(out.indexOf('Problems:')).includes(config));
  });

  test('linked worktree uses the main checkout for local settings and project config', async t => {
    const { root, home, run, report, local, project } = await setup(t, 'up');
    const worktree = join(home, 'linked'), git = join(root, '.git', 'worktrees', 'linked');
    put(join(worktree, '.git'), `gitdir: ${git}\n`);
    put(join(git, 'commondir'), '../..\n');
    put(project, { images: true });
    await run(['on'], 0);
    const out = await report(0, true, worktree);
    assert.ok(out.includes(local) && out.includes(project), out);
  });
});
