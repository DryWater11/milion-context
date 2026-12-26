import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { createConfig } from './config.ts';
import { status } from './lifetime.ts';

type Headers = Record<string, string | null>;
interface Pi {
  registerProvider(name: string, options: { baseUrl: string; headers: Headers }): void;
  on(event: 'session_start', handler: (event: unknown, ctx: {
    scopedModels: readonly { model: { provider: string; baseUrl: string } }[];
    ui: { notify(message: string, level: 'error'): void };
  }) => void): void;
  on(event: 'before_provider_headers', handler: (event: { headers: Headers }, ctx: {
    cwd: string; sessionManager: { getSessionId(): string };
  }) => void): void;
}

export default async function extension(pi: Pi) {
  // pi's HTTP and WebSocket dispatchers both consult this list on each connection.
  const key = process.env.no_proxy === undefined ? 'NO_PROXY' : 'no_proxy';
  const bypass = process.env[key] ?? '';
  if (!bypass.split(/[,\s]+/).some(host => host === '*' || host === '127.0.0.1')) {
    process.env[key] = bypass ? `${bypass},127.0.0.1` : '127.0.0.1';
  }

  // Never send credentials to an unconfirmed listener, including a pre-pi proxy.
  let port = 0;
  let notice: string | undefined;
  try {
    const [major, minor] = process.versions.node.split('.').map(Number);
    if (major! < 24 || (major === 24 && minor! < 5)) throw new Error('Node 24.5 or newer required.');
    await promisify(execFile)(process.execPath, [join(import.meta.dirname, 'cli.ts'), 'start'], { windowsHide: true });
    const configured = createConfig().global().port;
    const proxy = await status(configured);
    if (!proxy) throw new Error('Proxy is not running.');
    if (!proxy.pi) throw new Error('Proxy lacks pi support. Run mc stop and then mc start.');
    port = configured;
  } catch (error) {
    const reason = error instanceof Error && 'stderr' in error ? String(error.stderr).trim().split(/\r?\n/).at(-1) || 'Cannot run mc start.'
      : error instanceof Error ? error.message : 'Proxy startup failed.';
    notice = `milion-context: ${reason} Fix the problem and run /reload.`;
  }
  const marker = randomUUID();
  const baseUrl = `http://127.0.0.1:${port}`;
  pi.registerProvider('openai-codex', { baseUrl, headers: { 'x-mc-provider': marker } });
  pi.on('session_start', (_, ctx) => {
    // /reload refreshes the selected model but cycling reuses the original --models objects.
    for (const { model } of ctx.scopedModels) {
      if (model.provider === 'openai-codex') model.baseUrl = baseUrl;
    }
    if (notice) ctx.ui.notify(notice, 'error');
    notice = undefined;
  });
  pi.on('before_provider_headers', ({ headers }, ctx) => {
    // pi merges the actual provider's headers before this hook. A summary can use a different model than ctx.model.
    if (headers['x-mc-provider'] !== marker) return;
    headers['x-mc-provider'] = null;
    headers['x-mc-session'] = ctx.sessionManager.getSessionId();
    headers['x-mc-cwd'] = encodeURIComponent(ctx.cwd);
  });
}
