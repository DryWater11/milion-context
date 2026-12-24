// node scripts/record-replay.ts — never needed by npm test.
import assert from 'node:assert/strict';
import { execSync, fork } from 'node:child_process';
import { once } from 'node:events';
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { cases, image, largeResult, pages, type Features, type Message } from '../tests/replay-cases.ts';
import { driver, fixtures, listen, normalize } from '../tests/replay-driver.ts';

const root = join(execSync('npm root -g --offline', { encoding: 'utf8' }).trim(), 'billion-context');
const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')) as { version: string };
assert.equal(pkg.version, '0.1.219', 'replay requires billion-context 0.1.219');
const home = mkdtempSync(join(tmpdir(), 'mc-replay-'));
const config = join(home, 'config.json');
const copy = join(home, 'reference');
const link = join(copy, 'node_modules', 'jimp');
let linked = false;

async function start(upstream: URL, features: Features) {
  writeFileSync(config, JSON.stringify({ ...(features.images ? { imageRescale: true } : {}),
    compress: { modelContextLimit: 256000, maxContextLimit: '85%',
    emergencyThresholdPercent: '97%', nudgeGrowthTokens: 60000,
    ccr: { enabled: features.largeResults ?? false } } }));
  const probe = createServer();
  const url = await listen(probe);
  await new Promise<void>(resolve => probe.close(() => resolve()));
  // Allowlist rather than inherit credentials, proxy settings or Node flags.
  const child = fork(join(features.images ? copy : root, 'dist/index.js'), [], {
    cwd: home, execArgv: ['--import', new URL('./replay-isolation.ts', import.meta.url).href],
    env: {
      SystemRoot: process.env.SystemRoot, PATH: process.env.PATH,
      HOME: home, USERPROFILE: home, APPDATA: home, LOCALAPPDATA: home, TEMP: home, TMP: home, TMPDIR: home,
      XDG_CONFIG_HOME: home, XDG_DATA_HOME: home, XDG_CACHE_HOME: home, XDG_STATE_HOME: home,
      BILI_CONFIG_FILE: config, BILI_SESSIONS_DIR: join(home, 'sessions'), BILI_STRICT_PORT: '1',
      ACP_HOST: '127.0.0.1', ACP_PORT: url.port, ACP_UPSTREAM: upstream.origin, BILI_CLAUDE_UPSTREAM: upstream.origin,
      ACP_AUTO_UPDATE: '0', ACP_AUTO_RESTART_ON_UPDATE: '0', BILI_ADVISORY_CHECK: '0', BILI_RELEASE_NOTES_CHECK: '0',
    },
  });
  const exited = once(child, 'exit');
  async function close() { if (child.exitCode === null && !child.signalCode) child.kill(); await exited; }
  try {
    const [ready] = await Promise.race([once(child, 'message', { signal: AbortSignal.timeout(12000) }), exited]) as unknown[];
    assert.equal(ready, 'ready', 'reference proxy exited before listening');
    return { url, close };
  } catch (err) { await close(); throw err; }
}

try {
  // The bundle imports jimp externally. Only the temporary copy can resolve it.
  cpSync(root, copy, { recursive: true });
  mkdirSync(join(copy, 'node_modules'), { recursive: true });
  symlinkSync(fileURLToPath(new URL('../node_modules/jimp', import.meta.url)), link, 'junction');
  linked = true;
  const replay = await driver(start);
  try {
    // Don't replace any fixture until the whole run succeeds: all files
    // share one string table, so a partial recording would corrupt the rest.
    const files = new Map<string, string>();
    const strings = new Map<string, string>();
    for (const [i, script] of cases.entries()) {
      const bodies = await replay.play(script, i);
      console.log(script.name, bodies.length);
      const rounds = script.turns.reduce((sum, t) => sum + t.rounds.length, 0);
      assert.equal(bodies.length, rounds, script.name);
      const results = (i: number) => (bodies[i]!.messages as Message[]).at(-1)!.content.map(b => b.content);
      if (script.name === 'large-off') assert.deepEqual(results(1), [largeResult]);
      if (script.name === 'large') {
        const [stored] = results(1);
        assert(typeof stored === 'string' && stored.includes('[acp-stored #m00006') && !stored.includes(largeResult));
        const file = join(home, 'billion-context', 'retrieve', 'm00006.txt');
        const [receipt] = results(2);
        assert(typeof receipt === 'string' && receipt.includes('acp-retrieved-file') && receipt.includes(file));
        assert(readFileSync(file, 'utf8') === largeResult, 'retrieved file differs from the tool result');
        assert.deepEqual(results(3), pages);
      }
      // A failed fold also makes a second request. Check the intended
      // effects before accepting a new baseline, not just the round counts.
      if (script.name === 'image') {
        const first = (bodies[0]!.messages as Message[]).at(-1)!.content;
        const [nested] = results(1) as Message['content'][];
        const small = first.find(b => b.type === 'image')!.source as { data: string };
        assert(small.data.length < image.length);
        assert.deepEqual(nested![0]!.source, small);
        assert.match(String(first.at(-1)!.text), /1600×2.*acp_read_original_image\("m00006"\)/);
        assert.match(String(nested![1]!.text), /1600×2.*acp_read_original_image\("m00008"\)/);
        const [receipt, original] = (bodies[3]!.messages as Message[]).at(-1)!.content;
        assert.deepEqual(original!.source, { type: 'base64', media_type: 'image/png', data: image });
        const prefix = `Local copy: ${join(home, '/')}`;
        assert(typeof receipt!.content === 'string' && receipt!.content.includes(prefix));
        // Scrub only this recording's random home, retaining the full reference export layout.
        receipt!.content = receipt!.content.replace(prefix, 'Local copy: <TEMP>/');
      }
      if (script.name === 'image-off') {
        const blocks = (bodies[0]!.messages as Message[]).flatMap(m => m.content);
        const sources = blocks.filter(b => b.type === 'image').map(b => b.source);
        assert.deepEqual(sources, [{ type: 'base64', media_type: 'image/png', data: image }]);
      }
      if (script.name === 'fork' || script.name === 'subagent') {
        // Child before and after its own fold, then the original session.
        const states = bodies.slice(2).map(body => {
          const messages = JSON.stringify(body.messages);
          assert(messages.includes('[Compressed conversation section] — Inventory'), script.name);
          assert(!messages.includes('Blue crates of pears'), script.name);
          const folded = messages.includes('[Compressed conversation section] — Labels');
          assert.equal(messages.includes('All serial numbers verified.'), !folded, script.name);
          return folded ? 'folded' : 'visible';
        });
        assert.deepEqual(states, ['visible', 'folded', 'visible'], script.name);
      }
      if (script.name === 'nudges') {
        assert.match(JSON.stringify(bodies[1]!.messages), /efficiency nudge/);
        assert.match(JSON.stringify(bodies[2]!.messages), /Context limit reached/);
      }
      if (script.history && script.name !== 'nudges' && script.name !== 'failure' && script.name !== 'image') {
        assert.match(JSON.stringify(bodies[1]!.messages), /\[Compressed conversation section\]/, script.name);
      }
      const json = JSON.stringify(bodies, (_, value: unknown) => {
        if (typeof value !== 'string') return value;
        const normalized = normalize(value);
        if (normalized.length < 400) return normalized;
        if (!strings.has(normalized)) strings.set(normalized, `s${strings.size}`);
        return { $text: strings.get(normalized) };
      }, 2);
      files.set(script.name, json);
    }
    files.set('strings', JSON.stringify(Object.fromEntries([...strings].map(([s, id]) => [id, s])), null, 2));
    mkdirSync(fixtures, { recursive: true });
    for (const [name, json] of files) writeFileSync(new URL(`${name}.json`, fixtures), json + '\n');
  } finally { await replay.close(); }
} finally {
  if (linked) unlinkSync(link);
  rmSync(home, { recursive: true, force: true, maxRetries: 3 });
}
