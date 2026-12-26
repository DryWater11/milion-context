import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, readdirSync, rmdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { text } from 'node:stream/consumers';
import { describe, test, type TestContext } from 'node:test';
import { connectedProjects } from '../src/connect.ts';
import { createProxy } from '../src/proxy.ts';
import { createUpstream } from '../src/upstream.ts';
import { codex, message, model, stream } from './pi-codex.ts';
import { listen, options, setup, src } from './pi-helper.ts';
import { listen as bind } from './replay-driver.ts';
import { tempRoot } from './temp.ts';

const helper = join(src, 'pi-extension.ts');
const npm = 'npm:billion-context';
function put(path: string, value: object | string) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, typeof value === 'string' ? value : JSON.stringify(value));
}

function fixture(t: TestContext, home = tempRoot(t), cwd = join(home, 'project'), agent = join(home, 'agent')) {
  mkdirSync(cwd, { recursive: true });
  const file = join(agent, 'settings.json'), project = join(cwd, '.pi', 'settings.json');
  const root = join(home, '.local/share/milion-context');
  const env: NodeJS.ProcessEnv = { HOME: home, USERPROFILE: home, SystemRoot: process.env.SystemRoot, PI_CODING_AGENT_DIR: agent };
  function mc(action: string, expected = 0, ...extra: string[]) {
    const result = spawnSync(process.execPath, [join(src, 'cli.ts'), action, 'pi', ...extra], { cwd, env, encoding: 'utf8', timeout: 15000 });
    const out = result.stdout + result.stderr;
    assert.equal(result.status, expected, out);
    return out;
  }
  const raw = () => readFileSync(file, 'utf8');
  const settings = () => JSON.parse(raw().replace(/^\uFEFF/, '')) as { extensions: string[] };
  return { env, agent, root, file, project, mc, settings, raw };
}

describe('pi settings', () => {
  test('requires an agent directory, expands ~ and rejects --global', t => {
    const { mc, env, agent, root, file, settings } = fixture(t);
    env.PI_CODING_AGENT_DIR = '~/agent';
    for (const action of ['on', 'off']) {
      assert.match(mc(action, 2, '--global'), /usage/);
      assert.match(mc(action, 1), /pi not found/i);
    }
    assert.ok(!existsSync(agent) && !existsSync(root));
    mkdirSync(agent);
    assert.match(mc('on'), /\/reload/);
    assert.deepEqual(settings().extensions, [helper]);
    assert.match(mc('off'), /restart.*still.*proxy/i);
    assert.ok(!existsSync(file));
    assert.deepEqual(readdirSync(agent), []);
  });

  test('exact restore after two connections; pi is not a project', async t => {
    const { file, mc, raw, settings, root } = fixture(t);
    const original = '\uFEFF{\r\n\t"extensions" : ["雪.ts"],\r\n\t"foreign" : true\r\n}';
    put(file, original);
    mc('on'); mc('on');
    assert.deepEqual(settings().extensions, ['雪.ts', helper]);
    assert.match(raw(), /^\uFEFF\{\r\n\t"/);
    assert.deepEqual(await connectedProjects(root), []);
    mc('off');
    assert.equal(raw(), original);
  });

  test('a rewrite keeps both neighbours, order, formatting, and unknown keys', t => {
    const { file, mc, raw } = fixture(t);
    put(file, {});
    mc('on');
    const format = (extensions: string[]) => '\uFEFF' + JSON.stringify({ other: { nested: 42 }, extensions }, null, '\t').replaceAll('\n', '\r\n') + '\r\n';
    put(file, format(['a', helper, 'b']));
    mc('off');
    assert.equal(raw(), format(['a', 'b']));
    for (const initial of [{}, { extensions: [] }]) {
      put(file, initial);
      mc('on');
      put(file, { extensions: [helper], later: true });
      mc('off');
      assert.deepEqual(JSON.parse(raw()), { ...initial, later: true });
    }
  });

  test('never claims a pre-existing helper or rewrites an edited entry', t => {
    const { file, mc, raw } = fixture(t);
    const original = JSON.stringify({ extensions: [helper] });
    put(file, original);
    mc('on'); mc('off');
    assert.equal(raw(), original);
    put(file, {});
    mc('on');
    const edited = '{ "extensions" : ["other.ts"] }';
    put(file, edited);
    assert.match(mc('off'), /gone|changed/i);
    assert.equal(raw(), edited);
  });

  test('respects a held lock and releases its own on refusal', t => {
    const { file, mc, root } = fixture(t);
    put(file, '{');
    const lock = `${file}.lock`;
    mkdirSync(lock);
    assert.match(mc('on', 1), /locked/i);
    rmdirSync(lock);
    assert.match(mc('on', 1), /invalid JSON/);
    assert.ok(!existsSync(lock) && !existsSync(root));
  });

  for (const when of ['settings', 'final record', 'final record then edit']) {
    test(`interruption: ${when}`, t => {
      const { file, env, mc, raw, settings } = fixture(t);
      const before = '{ "before" : true }';
      put(file, before);
      const preload = `import fs from 'node:fs'; import { syncBuiltinESMExports } from 'node:module';
        const rename = fs.renameSync; let writes = 0;
        fs.renameSync = (from, to) => {
          if (${when === 'settings' ? "to.endsWith('settings.json')" : "to.includes('connections') && ++writes === 2"}) throw Error('interrupted');
          rename(from, to);
        }; syncBuiltinESMExports();`;
      env.NODE_OPTIONS = `--import=data:text/javascript,${encodeURIComponent(preload)}`;
      assert.match(mc('on', 1), /interrupted/);
      delete env.NODE_OPTIONS;
      assert.ok(!existsSync(`${file}.lock`));
      if (when === 'settings') assert.equal(raw(), before);
      else assert.deepEqual(settings().extensions, [helper]);
      if (when.endsWith('edit')) put(file, { ...settings(), later: true });
      mc('off');
      assert.equal(raw(), when.endsWith('edit') ? '{"before":true,"later":true}' : before);
    });
  }

  test('trim package sources in both string and object entries', t => {
    const { file, mc, root } = fixture(t);
    const sources = ['npm:billion-context ', 'git: github.com/owner/billion-context ',
      ' https://example.org/owner/billion-context ', ' ./billion-context '];
    const packages = sources.flatMap(source => [source, { source }]);
    put(file, { packages });
    const out = mc('on', 1);
    for (const i of packages.keys()) assert.ok(out.includes(`${file}: packages[${i}]`), out);
    assert.ok(!existsSync(root));
  });

  test('a mixed manifest list falls back to discovery instead of hiding other extensions', t => {
    const { file, agent, mc, root } = fixture(t);
    put(file, { extensions: ['./direct'] });
    for (const dir of ['extensions', 'direct']) {
      put(join(agent, dir, 'package.json'), { pi: { extensions: ['safe.ts', null] } });
      put(join(agent, dir, 'safe.ts'), '');
      put(join(agent, dir, 'billion-context.ts'), '');
    }
    const out = mc('on', 1);
    assert.ok(out.includes(join(agent, 'extensions', 'billion-context.ts')), out);
    assert.ok(out.includes(`${file}: extensions[0]`), out);
    assert.ok(!existsSync(root));
  });

  test('all suspect packages are named before any write, including duplicates and both scopes', t => {
    const { file, project, mc, root, raw } = fixture(t);
    const packages = [{ source: npm, extensions: ['src/*.ts'] }, npm, 'git:github.com/owner/billion-context.git@main',
      { source: '../billion-context' }, 'https://example.org/user/billion-context.git', 'C:\\tools\\billion-context'];
    put(file, { packages, extensions: ['node_modules/billion-context/src/index.ts'] });
    put(project, { packages: [{ source: 'npm:billion-context@2.0', autoload: false, extensions: ['+index.ts'] }] });
    const before = raw();
    const out = mc('on', 1);
    for (const i of packages.keys()) assert.ok(out.includes(`${file}: packages[${i}]`), out);
    assert.ok(out.includes(`${project}: packages[0]`));
    assert.match(out, /pi remove npm:billion-context --local/);
    assert.match(out, /extensions\[0\]/);
    assert.equal(raw(), before);
    assert.ok(!existsSync(root));
  });

  for (const name of ['billion-context-pi', 'billion-context-pi-subagents']) {
    test(`pi compression conflict: ${name}`, t => {
      const { file, agent, mc, root } = fixture(t);
      const packages = [`npm:${name}`, `npm:${name}@1.2.3`, `git:github.com/owner/${name}.git@main`, `../${name}`, './bundle'];
      put(file, { packages, extensions: [`node_modules/${name}/index.ts`] });
      put(join(agent, 'bundle', 'extensions', name, 'index.ts'), '');
      const folder = join(agent, 'extensions', name);
      put(join(folder, 'index.ts'), '');
      if (name === 'billion-context-pi-subagents') {
        mc('on'); mc('off');
        return;
      }
      const out = mc('on', 1);
      for (const i of packages.keys()) assert.ok(out.includes(`${file}: packages[${i}]`), out);
      assert.equal(out.match(/pi remove npm:billion-context-pi\./g)?.length, 2);
      assert.ok(out.includes('extensions[0]') && out.includes(folder), out);
      assert.ok(!existsSync(root));
    });
  }

  test('an untrusted project cannot hide a personal connection, and a delta can enable another', t => {
    const { file, project, mc, settings, root } = fixture(t);
    // Fresh agent: no trust decision has been made for this project.
    put(file, { packages: [npm] });
    put(project, { packages: [{ source: `${npm}@1`, extensions: [] }] });
    assert.ok(mc('on', 1).includes(`${file}: packages[0]`));
    assert.ok(!existsSync(root));
    put(file, { packages: [{ source: npm, extensions: [] }] });
    mc('on');
    put(project, { packages: [{ source: npm, autoload: false, extensions: ['+index.ts'] }] });
    assert.match(mc('on', 1), /pi remove npm:billion-context --local/);
    mc('off');
    assert.equal(settings().extensions, undefined);
  });

  for (const scope of ['personal', 'project']) {
    for (const first of [true, false]) {
      test(`${scope} duplicates: enabled entry ${first ? 'first' : 'last'}`, t => {
        const { file, project, mc } = fixture(t);
        const local = scope === 'project';
        const path = local ? project : file;
        put(file, {});
        const disabled = { source: `${npm}@1.2.3`, extensions: [] };
        put(path, { packages: first ? [npm, disabled] : [disabled, npm] });
        const out = mc('on', 1);
        assert.ok(out.includes(`${path}: packages[${first ? 0 : 1}]`), out);
        assert.equal(out.match(/pi remove npm:billion-context/g)?.length, 1);
      });
    }
  }

  test('a project delta can leave the second personal declaration enabled', t => {
    const { file, project, mc, root } = fixture(t);
    put(file, { packages: [{ source: npm, extensions: [] }, npm] });
    put(project, { packages: [{ source: npm, autoload: false, extensions: ['-other.ts'] }] });
    const out = mc('on', 1);
    assert.ok(out.includes(`${file}: packages[1]`), out);
    assert.doesNotMatch(out, /packages\[0\]/);
    assert.ok(!existsSync(root));
  });

  test('git refs and local paths are checked independently; unknown filters fail closed', t => {
    const { file, project, mc } = fixture(t);
    const source = 'git:git@github.com:owner/billion-context.git@v1';
    const local = join(dirname(file), 'billion-context');
    put(file, { packages: [source, './billion-context'] });
    put(project, { packages: [
      { source: 'https://github.com/owner/billion-context@v2', extensions: [] },
      { source: local, extensions: [] },
    ] });
    const out = mc('on', 1);
    for (const i of [0, 1]) assert.ok(out.includes(`${file}: packages[${i}]`));
    put(file, { packages: [{ source, extensions: [] }, 'https://github.com/owner/billion-context@v2',
      { source: local, extensions: [] }, './billion-context'] });
    const duplicates = mc('on', 1);
    for (const i of [1, 3]) assert.ok(duplicates.includes(`${file}: packages[${i}]`));
    put(project, { packages: [{ source: npm, extensions: null }] });
    assert.match(mc('on', 1), /pi remove npm:billion-context --local/);
    put(project, { packages: [{}] });
    assert.match(mc('on', 1), /packages\[0\]/);
  });

  for (const kind of ['manifest', 'directory', 'convention', 'nested manifest', 'glob', 'clean']) {
    test(`local bundle: ${kind}`, t => {
      const { file, agent, mc, root } = fixture(t);
      const bundle = join(agent, 'bundle');
      const base = kind === 'convention' || kind === 'clean' ? 'extensions' : 'vendor';
      const name = kind === 'clean' || kind === 'nested manifest' ? 'alias' : 'billion-context';
      const entry = `${base}/${name}/index.ts`;
      const declared = kind === 'directory' ? base : kind === 'glob' ? 'vendor/*/index.ts' : entry;
      put(file, { packages: ['./bundle'] });
      put(join(bundle, 'package.json'), { name: 'bundle', pi: { extensions: [base === 'extensions' ? 'safe.ts' : declared] } });
      put(join(bundle, 'safe.ts'), '');
      put(join(bundle, entry), '');
      if (kind === 'nested manifest') put(join(bundle, base, name, 'package.json'), { name: 'billion-context' });
      if (kind === 'clean') {
        mc('on'); mc('off');
      } else {
        const out = mc('on', 1);
        assert.match(out, /packages\[0\].*billion-context/);
        if (kind === 'glob') assert.match(out, /glob|pattern/i);
        assert.ok(!existsSync(root));
      }
    });
  }

  test('manifest owner of a nested extension is checked for auto, direct and local package sources', t => {
    const { file, mc, agent } = fixture(t);
    const alias = join(agent, 'extensions', 'alias');
    const nested = join(alias, 'dist', 'src', 'index.js');
    put(join(alias, 'package.json'), { name: 'billion-context', pi: { extensions: ['dist/src/index.js'] } });
    put(nested, '');
    put(file, { extensions: [nested, alias], packages: [nested, alias] });
    const out = mc('on', 1);
    for (const key of [alias, 'extensions[0]', 'extensions[1]', 'packages[0]', 'packages[1]']) assert.ok(out.includes(key), out);
    put(join(alias, 'dist', 'package.json'), { name: 'different' });
    const split = mc('on', 1);
    assert.ok(split.includes(alias));
    assert.doesNotMatch(split, /(?:extensions|packages)\[0\]/);
    assert.match(split, /extensions\[1\]/);
  });

  test('both auto-discovery directories, local manifest and direct project entry', t => {
    const { file, project, mc } = fixture(t);
    put(file, {});
    const a = join(dirname(file), 'extensions', 'billion-context.ts');
    const b = join(dirname(project), 'extensions', 'alias');
    put(a, ''); put(join(b, 'package.json'), { name: 'billion-context' }); put(join(b, 'index.ts'), '');
    put(project, { extensions: ['../billion-context/index.js'] });
    const out = mc('on', 1);
    for (const name of [a, b, project]) assert.ok(out.includes(name), out);
  });
});

test('installed pi loads the settings entry without -e, and no longer routes through mc after off', options, async t => {
  const { home, cwd, common, run, configure } = setup(t);
  const { mc } = fixture(t, home, cwd);
  const fake = codex(stream([message('answer', 'Routed.')]));
  const port = await listen(t, fake.handler);
  const upstream = createUpstream(new URL(`http://127.0.0.1:${port}`));
  const proxy = createProxy(upstream, () => {}, undefined, home, {}, undefined, upstream);
  t.after(() => { proxy.close(); proxy.closeAllConnections(); upstream.destroy(); });
  const address = Number((await bind(proxy)).port);
  configure(address);
  const args = common.filter(s => !['-ne', '-e', helper].includes(s));
  for (const action of ['on', 'off']) {
    mc(action);
    const proc = run([address], ...args, '--no-session', '--print', '--model', model, 'Hello');
    proc.child.stdin.end();
    try {
      const out = await text(proc.child.stdout);
      if (action === 'on') assert.match(out, /Routed\./, proc.errors());
      else assert.match(proc.errors(), /Blocked non-test connection/);
      assert.equal(fake.seen.length, 1);
    } finally { await proc.stop(); }
  }
});
