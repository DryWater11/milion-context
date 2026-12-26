import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import type { TestContext } from 'node:test';
import { model } from './pi-codex.ts';
import { tempRoot } from './temp.ts';

const install = join(homedir(), '.pi/agent/install');
const current = join(install, 'current-version');
const version = existsSync(current) ? readFileSync(current, 'utf8').trim() : undefined;
export const pi = join(install, 'releases', version ?? '', 'node_modules/@earendil-works/pi-coding-agent/dist/cli.js');
export const options = { skip: version === undefined && 'pi is not installed', timeout: 30000 };
export const src = join(import.meta.dirname, '..', 'src');

export async function listen(t: TestContext, handler: http.RequestListener, connected?: () => void) {
  const server = http.createServer(handler).listen(0, '127.0.0.1');
  if (connected) server.on('connection', connected);
  await once(server, 'listening');
  t.after(() => {
    server.close();
    server.closeAllConnections();
  });
  return (server.address() as AddressInfo).port;
}

// Fail closed even if pi ignores a broken extension or the proxy uses the wrong upstream.
function localOnly(ports: number[]) {
  const guard = `import { Socket } from 'node:net';
    const connect = Socket.prototype.connect;
    Socket.prototype.connect = function (...args) {
      const opts = Array.isArray(args[0]) ? args[0][0] : args[0];
      const host = typeof opts === 'object' ? opts.host : args[1];
      const port = typeof opts === 'object' ? opts.port : opts;
      if (host !== '127.0.0.1' || !${JSON.stringify(ports)}.includes(+port)) {
        console.error('Blocked non-test connection');
        throw Error('Blocked non-test connection');
      }
      return connect.apply(this, args);
    };`;
  return `--import=data:text/javascript,${encodeURIComponent(guard)}`;
}

export function setup(t: TestContext, trap?: number) {
  const home = tempRoot(t);
  const cwd = join(home, 'pi project é');
  const agent = join(home, 'agent');
  const config = join(home, '.config', 'milion-context');
  for (const dir of [cwd, agent, config]) mkdirSync(dir, { recursive: true });
  writeFileSync(join(cwd, 'sample.txt'), 'only in the sample file');
  const claims = { 'https://api.openai.com/auth': { chatgpt_account_id: 'invented-account' } };
  const access = `fake.${Buffer.from(JSON.stringify(claims)).toString('base64url')}.fake`;
  writeFileSync(join(agent, 'auth.json'), JSON.stringify({
    anthropic: { type: 'api_key', key: 'invented' },
    'openai-codex': { type: 'oauth', access, refresh: 'invented', expires: Date.now() + 86400000 },
  }));
  writeFileSync(join(agent, 'settings.json'), JSON.stringify({ retry: { enabled: false }, compaction: { keepRecentTokens: 0 } }));

  function run(ports: number[], ...args: string[]) {
    const proxy = `http://127.0.0.1:${trap}`;
    const env = { ...trap && { HTTP_PROXY: proxy, HTTPS_PROXY: proxy, NO_PROXY: 'example.invalid' }, PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, HOME: home, USERPROFILE: home,
      TEMP: home, TMP: home, TMPDIR: home, PI_CODING_AGENT_DIR: agent, NODE_OPTIONS: localOnly(trap ? [...ports, trap] : ports) };
    const child = spawn(process.execPath, args, { cwd, env, windowsHide: true, signal: t.signal });
    const closed = once(child, 'close');
    let errors = '';
    child.stderr.setEncoding('utf8').on('data', (chunk: string) => { errors += chunk; });
    return { child, errors: () => errors, async stop() {
      child.kill();
      await closed;
    } };
  }

  function configure(port: number) {
    writeFileSync(join(config, 'config.json'), JSON.stringify({ port }));
  }
  const common = [pi, '--offline', '-ne', '-e', join(src, 'pi-extension.ts'), '--no-mcp', '-ns', '-nc', '-np',
    '--no-themes', '-na', '--provider', 'openai-codex', '--tools', 'read'];
  const sessionRpc = [...common, '--mode', 'rpc'];
  const rpc = [...sessionRpc, '--no-session'];

  async function turn(port: number, summaryPort?: number, followUp?: string) {
    configure(port);
    const router = join(home, 'router.ts');
    if (summaryPort) {
      // Keep ctx.model on Codex while dispatching the summary to a different provider.
      writeFileSync(router, `export default function (pi) {
        pi.registerProvider('anthropic', { baseUrl: 'http://127.0.0.1:${summaryPort}' });
        pi.registerVirtualModel({ provider: 'openai-codex', id: 'auto-test', name: 'Test',
          route(request, ctx) {
            const registry = ctx.modelRegistry;
            const model = request.reason === 'direct' ? registry.find('anthropic', 'claude-sonnet-4-6')
              : registry.find('openai-codex', '${model}');
            return { model, thinkingLevel: 'off' };
          } });
      }`);
    }
    const proc = run(summaryPort ? [port, summaryPort] : [port, 0], ...rpc,
      ...summaryPort ? ['-e', router, '--model', 'auto-test'] : ['--model', model]);
    const notices: string[] = [];
    const answers: { stopReason: string; content: { text: string }[]; errorMessage?: string }[] = [];
    try {
      proc.child.stdin.write(JSON.stringify({ type: 'prompt', message: 'Read sample.txt' }) + '\n');
      for await (const line of createInterface({ input: proc.child.stdout })) {
        const event = JSON.parse(line) as { type: string; command?: string; method?: string; message: string | (typeof answers[number] & { role: string }) };
        if (event.method === 'notify' && typeof event.message === 'string') notices.push(event.message);
        if (event.type === 'message_end' && typeof event.message === 'object' && event.message.role === 'assistant') answers.push(event.message);
        if (event.type === 'agent_settled') {
          if (followUp) {
            proc.child.stdin.write(JSON.stringify({ type: 'prompt', message: followUp }) + '\n');
            followUp = undefined;
            continue;
          }
          if (!summaryPort) return { notices, answers };
          proc.child.stdin.write(JSON.stringify({ type: 'compact' }) + '\n');
        }
        if (event.command === 'compact') return { notices, answers, compact: line };
      }
      assert.fail(`pi exited before the turn finished: ${proc.errors()}`);
    } finally {
      await proc.stop();
      assert.doesNotMatch(proc.errors(), /Blocked non-test connection/);
    }
  }
  return { run, turn, rpc, common, sessionRpc, configure, home, cwd };
}
