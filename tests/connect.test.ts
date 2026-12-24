import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { createServer, type AddressInfo } from 'node:net';
import { dirname, join } from 'node:path';
import { text } from 'node:stream/consumers';
import { describe, test, type TestContext } from 'node:test';
import { status, stop } from '../src/lifetime.ts';
import { tempRoot } from './temp.ts';

const cli = join(import.meta.dirname, '..', 'src', 'cli.ts');
const start = { hooks: [{ type: 'command', command: process.execPath, args: [cli, 'start'], timeout: 30 }] };
const flags = { CLAUDE_CODE_GATEWAY_HINT_HEADERS: '1', DISABLE_AUTO_COMPACT: '1' };
const url = (port: number) => `http://127.0.0.1:${port}`;
const local = (root: string) => join(root, '.claude', 'settings.local.json');

function put(file: string, bytes: string | Buffer) {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, bytes);
}

function settings(file: string) {
  return JSON.parse(readFileSync(file, 'utf8').replace(/^\uFEFF/, '')) as {
    env: Record<string, string>; hooks: { SessionStart: (typeof start)[] };
  };
}

async function freePort() {
  const server = createServer().listen(0, '127.0.0.1');
  await once(server, 'listening');
  const { port } = server.address() as AddressInfo;
  await new Promise<void>(resolve => server.close(() => resolve()));
  assert.ok(port !== 17980 && port !== 18789);
  return port;
}

async function setup(t: TestContext) {
  const home = tempRoot(t), project = join(home, 'my project');
  for (let dir = dirname(home); ; dir = dirname(dir)) {
    for (const name of ['.git', '.milion-context.json']) {
      const path = join(dir, name);
      if (lstatSync(path, { throwIfNoEntry: false })) assert.fail(`Refusing to run connection tests under ${path}`);
    }
    if (dir === dirname(dir)) break;
  }
  mkdirSync(project);
  const env: NodeJS.ProcessEnv = { ...process.env, HOME: home, USERPROFILE: home, GIT_CONFIG_NOSYSTEM: '1' };
  for (const key of Object.keys(env)) {
    if (/^(CLAUDE_CONFIG_DIR|GIT_DIR|GIT_WORK_TREE|GIT_CONFIG_GLOBAL|XDG_CONFIG_HOME)$/i.test(key)) delete env[key];
  }
  const config = join(home, '.config', 'milion-context', 'config.json');
  const port = await freePort();
  put(config, JSON.stringify({ port }));
  const dir = join(home, '.local', 'share', 'milion-context', 'connections');
  const records = () => existsSync(dir) ? readdirSync(dir).map(name => join(dir, name)) : [];
  async function run(command: string, args: string[], cwd = project, expected = 0) {
    const child = spawn(command, args, { cwd, env, timeout: 20000 });
    const closed = once(child, 'close') as Promise<[number | null]>;
    const [[code], out, err] = await Promise.all([closed, text(child.stdout), text(child.stderr)]);
    assert.doesNotMatch(out + err, /planted/);
    assert.equal(code, expected, out + err);
    return out + err;
  }
  function mc(action: 'on' | 'off', { global = false, cwd = project, code = 0 } = {}) {
    return run(process.execPath, [cli, action, ...(global ? ['--global'] : [])], cwd, code);
  }
  return { home, project, env, config, port, records, run, mc, file: local(project), globalFile: join(home, '.claude', 'settings.json') };
}

describe('mc on and off', { concurrency: true }, () => {
  test('preserves foreign settings and formatting, and a second on keeps the original bytes', async t => {
    const { file, port, records, mc } = await setup(t);
    const original = '\uFEFF{\r\n\t"z" : [true, "雪"],\r\n\t"env": {"TOKEN":"planted"},\r\n\t"a": 2\r\n}';
    put(file, original);
    const out = await mc('on');
    assert.match(out, /settings\.local\.json/);
    assert.match(out, /restart/i);
    assert.doesNotMatch(out, /gitignore|not ignored/i);
    const connected = readFileSync(file, 'utf8');
    assert.match(connected, /^\uFEFF\{\r\n\t"/);
    assert.doesNotMatch(connected, /(?<!\r)\n|\r?\n$/);
    const value = settings(file);
    assert.deepEqual(Object.keys(value).filter(key => key !== 'hooks'), ['z', 'env', 'a']);
    assert.deepEqual(value, { z: [true, '雪'], env: { TOKEN: 'planted', ANTHROPIC_BASE_URL: url(port), ...flags }, a: 2,
      hooks: { SessionStart: [start] } });
    assert.equal(records().length, 1);
    const record = records()[0]!;
    if (process.platform !== 'win32') assert.equal(lstatSync(record).mode & 0o777, 0o600);
    const before = readFileSync(record);
    await mc('on');
    assert.equal(readFileSync(file, 'utf8'), connected);
    assert.deepEqual(readFileSync(record), before);
    assert.match(await mc('off'), /restart/i);
    assert.deepEqual(readFileSync(file), Buffer.from(original));
    assert.deepEqual(records(), []);
  });

  test('a new port updates our URL without duplicating the hook or losing the original', async t => {
    const { mc, config, port, file } = await setup(t);
    const original = '{\n    "env": { "DISABLE_AUTO_COMPACT": "1" }\n}\n';
    put(file, original);
    await mc('on');
    assert.equal(settings(file).env.ANTHROPIC_BASE_URL, url(port));
    let next = await freePort();
    while (next === port) next = await freePort();
    put(config, JSON.stringify({ port: next }));
    await mc('on');
    assert.equal(settings(file).env.ANTHROPIC_BASE_URL, url(next));
    assert.deepEqual(settings(file).hooks.SessionStart, [start]);
    assert.match(readFileSync(file, 'utf8'), /^\{\n {4}"[\s\S]*\}\n$/);
    await mc('off');
    assert.equal(readFileSync(file, 'utf8'), original);
  });

  test('a port refresh keeps intervening edits and does not claim a pre-existing start hook', async t => {
    const { file, mc, config, port } = await setup(t);
    put(file, JSON.stringify({ hooks: { SessionStart: [start] } }));
    await mc('on');
    put(file, JSON.stringify({ ...settings(file), later: true }));
    let next = await freePort();
    while (next === port) next = await freePort();
    put(config, JSON.stringify({ port: next }));
    await mc('on');
    assert.equal(settings(file).env.ANTHROPIC_BASE_URL, url(next));
    await mc('off');
    assert.deepEqual(settings(file), { hooks: { SessionStart: [start] }, later: true });
  });

  test('off keeps matching pre-existing values and user hooks on both sides of ours', async t => {
    const { file, mc, port } = await setup(t);
    const before = { hooks: [{ type: 'command', command: 'before' }] };
    const after = { matcher: 'resume', hooks: [{ type: 'command', command: 'after' }] };
    const env = { ANTHROPIC_BASE_URL: url(port), ...flags };
    put(file, JSON.stringify({ env, hooks: { SessionStart: [before], Stop: [] } }));
    await mc('on');
    const value = settings(file);
    assert.deepEqual(value.hooks.SessionStart, [before, start]);
    put(file, JSON.stringify({ ...value, hooks: { ...value.hooks, SessionStart: [before, start, after] }, later: true }));
    await mc('off');
    assert.deepEqual(settings(file), { env, hooks: { SessionStart: [before, after], Stop: [] }, later: true });
  });

  test('off notes and preserves a changed entry, pruning only empty containers we created', async t => {
    const { file, mc, records } = await setup(t);
    await mc('on');
    const value = settings(file);
    value.env.ANTHROPIC_BASE_URL = 'https://other.example';
    put(file, JSON.stringify(value));
    assert.match(await mc('off'), /ANTHROPIC_BASE_URL|changed|edited|modified/i);
    assert.deepEqual(settings(file), { env: { ANTHROPIC_BASE_URL: 'https://other.example' } });
    assert.deepEqual(records(), []);
    const bytes = readFileSync(file);
    assert.match(await mc('off'), /not connected/i);
    assert.deepEqual(readFileSync(file), bytes);
  });

  test('a later edit keeps pre-existing empty containers', async t => {
    const { mc, file } = await setup(t);
    const original = { env: {}, hooks: { SessionStart: [] } };
    put(file, JSON.stringify(original));
    await mc('on');
    put(file, JSON.stringify({ ...settings(file), later: 42 }));
    await mc('off');
    assert.deepEqual(settings(file), { ...original, later: 42 });
  });

  for (const [name, raw, reason] of [
    ['comments', '{/* planted */}', /JSON|comment/i], ['non-object', '[]', /object/i],
    ['invalid UTF-8', Buffer.from([123, 34, 255, 34, 58, 49, 125]), /UTF-?8/i],
    ['env', '{"env":null}', /env/], ['hooks', '{"hooks":[]}', /hooks/],
    ['SessionStart', '{"hooks":{"SessionStart":{}}}', /SessionStart/],
    ['another URL', '{"env":{"ANTHROPIC_BASE_URL":"https://planted:planted@other.example"}}', /other\.example/],
    ['a URL with a path token', '{"env":{"ANTHROPIC_BASE_URL":"https://gateway.example:8443/api/planted/v1"}}', /https:\/\/gateway\.example:8443;/],
    ['a scheme-less URL', '{"env":{"ANTHROPIC_BASE_URL":"gateway.example:8443/api/planted/v1"}}', /\[hidden\]/],
    ...Object.keys(flags).map(key => [key, JSON.stringify({ env: { [key]: '0' } }), new RegExp(key)] as const),
  ] as const) {
    test(`on refuses ${name} before writing`, async t => {
      const { mc, file, records } = await setup(t);
      put(file, raw);
      const error = await mc('on', { code: 1 });
      assert.match(error, /settings\.local\.json/);
      assert.match(error, reason);
      if (name === 'another URL' || name in flags) assert.match(error, /remove/i);
      assert.deepEqual(readFileSync(file), Buffer.from(raw));
      assert.deepEqual(records(), []);
    });
  }

  test('off refuses comments and keeps the record until the file is repaired', async t => {
    const { file, records, mc } = await setup(t);
    await mc('on');
    const connected = readFileSync(file, 'utf8');
    const invalid = '// planted\n' + connected;
    put(file, invalid);
    await mc('off', { code: 1 });
    assert.equal(readFileSync(file, 'utf8'), invalid);
    assert.equal(records().length, 1);
    put(file, connected + '\n');
    await mc('off');
    assert.ok(!existsSync(file));
    assert.deepEqual(records(), []);
  });

  test('off drops the record when the file has disappeared', async t => {
    const { file, records, mc } = await setup(t);
    put(file, '{"old":true}');
    await mc('on');
    unlinkSync(file);
    assert.match(await mc('off'), /gone|missing|removed|deleted|no longer|not found|does not exist/i);
    assert.ok(!existsSync(file));
    assert.deepEqual(records(), []);
  });

  for (const retry of [false, true]) {
    test(`interrupted on followed by ${retry ? 'another on and ' : ''}off`, async t => {
      const { file, mc, records } = await setup(t);
      const original = '{ "before" : true }\n';
      put(file, original);
      await mc('on');
      // Recreate the gap between the two writes without knowing the record format.
      put(file, original);
      assert.equal(records().length, 1);
      if (retry) {
        await mc('on');
        assert.deepEqual(settings(file).hooks.SessionStart, [start]);
      }
      await mc('off');
      assert.equal(readFileSync(file, 'utf8'), original);
      assert.deepEqual(records(), []);
    });
  }

  const failSettingsRename = `import fs from 'node:fs'; import { syncBuiltinESMExports } from 'node:module';
      const rename = fs.renameSync;
      fs.renameSync = (from, to) => {
        if (to.endsWith('settings.local.json')) throw new Error('interrupted');
        rename(from, to);
      };
      syncBuiltinESMExports();`;

  test('a failed settings rename does not claim matching entries added afterwards', async t => {
    const { file, mc, records, env } = await setup(t);
    put(file, '{}');
    env.NODE_OPTIONS = `--import=data:text/javascript,${encodeURIComponent(failSettingsRename)}`;
    assert.match(await mc('on', { code: 1 }), /interrupted/);
    delete env.NODE_OPTIONS;
    assert.equal(records().length, 1);
    assert.equal(readFileSync(file, 'utf8'), '{}');
    const later = JSON.stringify({ env: flags });
    put(file, later);
    await mc('on');
    await mc('off');
    assert.equal(readFileSync(file, 'utf8'), later);
  });

  test('a failed port refresh settings rename leaves the previous record in charge after an edit', async t => {
    const { file, mc, records, env, port, config } = await setup(t);
    await mc('on');
    let next = await freePort();
    while (next === port) next = await freePort();
    put(config, JSON.stringify({ port: next }));
    env.NODE_OPTIONS = `--import=data:text/javascript,${encodeURIComponent(failSettingsRename)}`;
    assert.match(await mc('on', { code: 1 }), /interrupted/);
    delete env.NODE_OPTIONS;
    assert.equal(settings(file).env.ANTHROPIC_BASE_URL, url(port));
    put(file, JSON.stringify({ ...settings(file), later: true }));
    await mc('off');
    assert.deepEqual(settings(file), { later: true });
    assert.deepEqual(records(), []);
  });

  for (const refresh of [false, true]) {
    const cases = ['off', 'edit then off', 'change flag then off', 'on then edit then off'];
    if (!refresh) cases.push('change URL then off');
    for (const follow of cases) {
      test(`failed final record rename on ${refresh ? 'port refresh' : 'first connection'}: ${follow}`, async t => {
        const { file, mc, records, env, port, config } = await setup(t);
        const original = '{ "before" : true }\n';
        let wanted = port;
        if (refresh) {
          put(file, original);
          await mc('on');
          while (wanted === port) wanted = await freePort();
          put(config, JSON.stringify({ port: wanted }));
        }
        const preload = `import fs from 'node:fs'; import { syncBuiltinESMExports } from 'node:module';
          const rename = fs.renameSync;
          let writes = 0;
          fs.renameSync = (from, to) => {
            if (to.includes('connections') && ++writes === 2) throw new Error('interrupted');
            rename(from, to);
          };
          syncBuiltinESMExports();`;
        env.NODE_OPTIONS = `--import=data:text/javascript,${encodeURIComponent(preload)}`;
        assert.match(await mc('on', { code: 1 }), /interrupted/);
        delete env.NODE_OPTIONS;
        assert.equal(settings(file).env.ANTHROPIC_BASE_URL, url(wanted));
        assert.equal(records().length, 1);
        if (follow === 'change URL then off') {
          const value = settings(file);
          value.env.ANTHROPIC_BASE_URL = 'https://user.example';
          put(file, JSON.stringify(value));
          await mc('off');
          assert.deepEqual(settings(file), { env: { ANTHROPIC_BASE_URL: 'https://user.example' } });
          assert.deepEqual(records(), []);
          return;
        }
        const changeFlag = follow.startsWith('on') || follow.startsWith('change flag');
        if (follow.startsWith('on')) {
          const pending = readFileSync(records()[0]!);
          await mc('on');
          assert.ok(!pending.equals(readFileSync(records()[0]!)));
        }
        if (follow !== 'off') {
          const value = settings(file);
          if (changeFlag) value.env.DISABLE_AUTO_COMPACT = '0';
          put(file, JSON.stringify({ ...value, later: true }));
        }
        await mc('off');
        assert.deepEqual(records(), []);
        if (follow !== 'off') {
          assert.deepEqual(settings(file), { ...(refresh && { before: true }), later: true,
            ...(changeFlag && { env: { DISABLE_AUTO_COMPACT: '0' } }) });
        } else if (refresh) assert.equal(readFileSync(file, 'utf8'), original);
        else assert.ok(!existsSync(file));
      });
    }
  }

  test('global refuses billion-context while project settings override it independently', async t => {
    const { file, globalFile, mc, records, port } = await setup(t);
    const original = JSON.stringify({ env: { ANTHROPIC_BASE_URL: url(18789), ...flags } });
    put(globalFile, original);
    assert.match(await mc('on', { global: true, code: 1 }), /127\.0\.0\.1:18789/);
    assert.deepEqual(records(), []);
    await mc('on');
    assert.equal(settings(file).env.ANTHROPIC_BASE_URL, url(port));
    await mc('off');
    assert.ok(!existsSync(dirname(file)));
    assert.equal(readFileSync(globalFile, 'utf8'), original);
  });

  test('at home only --global may connect', async t => {
    const { home, globalFile, mc, port } = await setup(t);
    assert.match(await mc('on', { cwd: home, code: 1 }), /--global/);
    assert.ok(!existsSync(local(home)));
    await mc('on', { global: true });
    assert.equal(settings(globalFile).env.ANTHROPIC_BASE_URL, url(port));
    await mc('off', { global: true });
    assert.ok(!existsSync(globalFile));
  });

  test('--global follows CLAUDE_CONFIG_DIR and leaves other files there', async t => {
    const { home, env, globalFile, mc } = await setup(t);
    const dir = join(home, 'custom dir');
    env.CLAUDE_CONFIG_DIR = dir;
    const file = join(dir, 'settings.json');
    await mc('on', { global: true });
    assert.deepEqual(settings(file).hooks.SessionStart, [start]);
    put(join(dir, 'other'), 'keep');
    await mc('off', { global: true });
    assert.deepEqual(readdirSync(dir), ['other']);
    assert.ok(!existsSync(globalFile));
  });

  for (const bare of [false, true]) {
    test(`a linked worktree uses the ${bare ? 'worktree root' : 'main checkout'}`, async t => {
      const { home, project, mc } = await setup(t);
      const main = join(home, 'main'), cwd = join(project, 'sub');
      const git = join(main, bare ? 'main.git' : '.git', 'worktrees', 'linked');
      mkdirSync(cwd);
      put(join(project, '.git'), `gitdir: ${git}\n`);
      put(join(git, 'commondir'), '../..\n');
      await mc('on', { cwd });
      const file = local(bare ? project : main);
      assert.ok(existsSync(file));
      assert.ok(!existsSync(local(cwd)) && !existsSync(local(bare ? main : project)));
      await mc('off', { cwd });
      assert.ok(!existsSync(file));
    });
  }

  test('on warns only for an unignored project file and never edits .gitignore', async t => {
    const { run, project, file, mc } = await setup(t);
    await run('git', ['init', '-q']);
    const cwd = join(project, 'sub'), ignore = join(project, '.gitignore');
    mkdirSync(cwd);
    assert.match(await mc('on', { cwd }), /ignore/i);
    assert.ok(existsSync(file) && !existsSync(ignore));
    await mc('off', { cwd });
    put(ignore, '.claude/settings.local.json\n');
    assert.doesNotMatch(await mc('on', { cwd }), /gitignore|not ignored/i);
    assert.equal(readFileSync(ignore, 'utf8'), '.claude/settings.local.json\n');
  });

  test('a linked settings directory resolves before the settings file exists', async t => {
    const { project, home, file, mc } = await setup(t);
    const dir = join(home, 'dotfiles');
    mkdirSync(dir);
    symlinkSync(dir, dirname(file), 'junction');
    await mc('on');
    assert.ok(existsSync(file));
    await mc('off');
    assert.deepEqual(readdirSync(dir), []);
    unlinkSync(dirname(file));
    const personal = join(home, '.claude');
    mkdirSync(personal);
    symlinkSync(personal, dirname(local(project)), 'junction');
    assert.match(await mc('on', { code: 1 }), /--global/);
    assert.deepEqual(readdirSync(personal), []);
  });

  test('edits through a symlink and restores its target without replacing the link', async t => {
    const { file, home, mc } = await setup(t);
    const target = join(home, 'dotfiles.json');
    put(target, '{ }\n');
    mkdirSync(dirname(file));
    try { symlinkSync(target, file, 'file'); } catch (error) {
      if (process.platform === 'win32' && (error as NodeJS.ErrnoException).code === 'EPERM') return t.skip('File symlinks denied');
      throw error;
    }
    await mc('on');
    assert.ok(lstatSync(file).isSymbolicLink());
    assert.deepEqual(settings(target).hooks.SessionStart, [start]);
    await mc('off');
    assert.ok(lstatSync(file).isSymbolicLink());
    assert.equal(readFileSync(target, 'utf8'), '{ }\n');
  });

  test('the installed exec hook silently starts the proxy and off leaves it running', async t => {
    const { port, file, mc, run, env, home } = await setup(t);
    await mc('on');
    const entry = settings(file).hooks.SessionStart[0]!;
    assert.deepEqual(entry, start);
    const { command, args } = entry.hooks[0]!;
    assert.equal(await status(port), undefined);
    // Identify our background child even if another process takes the free port.
    const marker = join(home, 'proxy.pid');
    const preload = `import { writeFileSync } from 'node:fs';
      if (process.argv[2] === 'serve') writeFileSync(${JSON.stringify(marker)}, String(process.pid))`;
    env.NODE_OPTIONS = `--import=data:text/javascript,${encodeURIComponent(preload)}`;
    try {
      assert.equal(await run(command, args), '');
      const pid = Number(readFileSync(marker, 'utf8'));
      assert.equal((await status(port))?.pid, pid);
      await mc('off');
      assert.equal((await status(port))?.pid, pid);
    } finally {
      if (existsSync(marker) && (await status(port))?.pid === Number(readFileSync(marker, 'utf8'))) await stop(port, true);
    }
  });
});
