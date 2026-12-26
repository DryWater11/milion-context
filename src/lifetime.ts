import { spawn } from 'node:child_process';
import { Agent, request } from 'node:http';
import { join } from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';

const agent = new Agent({ proxyEnv: {} });
export class PortBusy extends Error {}
const busy = (port: number) => new PortBusy(`Port ${port} is in use by another program`);

type Reply = { status: number; body: Record<string, unknown> };

const undecided = Symbol('no complete answer');

type StopRequest = { pid: number; startedAt: string; force: boolean };

function call(port: number, timeout: number, stop?: StopRequest): Promise<Reply | undefined | typeof undecided> {
  return new Promise((resolve, reject) => {
    const req = request({ hostname: '127.0.0.1', port, agent, path: stop ? '/_mc/stop' : '/_mc/status',
      method: stop ? 'POST' : 'GET',
      headers: { Host: `127.0.0.1:${port}`, 'x-mc-control': '1', ...(stop && {
        'x-mc-pid': String(stop.pid), 'x-mc-started-at': stop.startedAt, 'x-mc-force': stop.force ? '1' : '0',
      }) },
      signal: AbortSignal.timeout(timeout),
    }, res => {
      let text = '';
      res.setEncoding('utf8');
      res.on('data', (chunk: string) => {
        text += chunk;
        if (text.length > 4096) {
          reject(busy(port));
          res.destroy();
        }
      });
      res.on('close', () => {
        if (!res.complete) return resolve(undecided);
        try {
          const body: unknown = JSON.parse(text);
          if (body && typeof body === 'object') {
            return resolve({ status: res.statusCode!, body: body as Record<string, unknown> });
          }
        } catch { /* Not our protocol. */ }
        reject(busy(port));
      });
    });
    req.on('upgrade', (_, socket) => {
      socket.destroy();
      reject(busy(port));
    });
    req.on('error', (error: NodeJS.ErrnoException) => {
      if (error.code === 'ECONNREFUSED') resolve(undefined);
      else if (error.code?.startsWith('HPE_')) reject(busy(port));
      else resolve(undecided);
    });
    req.end();
  });
}

async function retry<T>(port: number, deadline: number, probe: (timeout: number) => Promise<T | typeof undecided>) {
  let timeout = 750;
  while (performance.now() < deadline) {
    const result = await probe(Math.max(1, Math.min(timeout, Math.ceil(deadline - performance.now()))));
    if (result !== undecided) return result;
    timeout *= 2;
    await wait(50);
  }
  throw new Error(`Port ${port} does not answer`);
}

export async function status(port: number, deadline = performance.now() + 4000) {
  const reply = await retry(port, deadline, timeout => call(port, timeout));
  if (!reply) return;
  const { name, version, pid, startedAt, uptime, inFlight } = reply.body;
  if (reply.status !== 200 || name !== 'milion-context' || typeof version !== 'string' || typeof pid !== 'number' ||
      typeof startedAt !== 'string' || typeof uptime !== 'number' || typeof inFlight !== 'number') throw busy(port);
  return { name, version, pid, startedAt, uptime, inFlight, ui: reply.body.ui === true, pi: reply.body.pi === true };
}

export async function start(port: number) {
  const current = await status(port);
  if (current) return current;
  const child = spawn(process.execPath, [join(import.meta.dirname, 'cli.ts'), 'serve', '--port', String(port)], {
    cwd: import.meta.dirname, detached: true, windowsHide: true, stdio: ['ignore', 'ignore', 'pipe'],
    env: { ...process.env, MC_BACKGROUND: '1' },
  });
  let failure = '';
  let stderr = '';
  child.stderr.setEncoding('utf8').on('data', (text: string) => { stderr += text; });
  child.on('error', error => { failure = error.message; });
  child.on('close', () => { failure ||= stderr.trim().split(/\r?\n/).at(-1) || 'Proxy exited before startup'; });
  const deadline = performance.now() + 10_000;
  try {
    while (performance.now() < deadline) {
      // Even after EADDRINUSE, another simultaneous start may have won.
      const died = failure;
      const running = await status(port, deadline);
      if (running) return running;
      if (died) throw new Error(died);
      await wait(40);
    }
    throw new Error(`Proxy did not start on port ${port} within 10 seconds`);
  } catch (error) {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    throw error;
  } finally {
    child.stderr.destroy();
    child.unref();
  }
}

export async function openUI(port: number) {
  if (!(await start(port)).ui) throw new Error('This proxy has no web UI. Run mc stop and then mc start.');
  const url = `http://127.0.0.1:${port}/_mc/ui`;
  console.log(url);
  const browser = process.env.BROWSER || (process.platform === 'win32' ? 'explorer.exe' : process.platform === 'darwin' ? 'open' : 'xdg-open');
  // A detached browser must not lock the caller's directory on Windows.
  const child = spawn(browser, [url], { cwd: import.meta.dirname, detached: true, stdio: 'ignore', windowsHide: true });
  child.on('error', () => { /* The printed address still works. */ });
  child.unref();
}

export async function stop(port: number, force: boolean) {
  const original = await status(port);
  if (!original) return console.log('Proxy is not running');
  const reply = await retry(port, performance.now() + 4000, timeout => call(port, timeout, { ...original, force }));
  if (!reply || reply.status === 412) return;
  if (reply.status === 409 && typeof reply.body.inFlight === 'number') {
    const count = reply.body.inFlight;
    throw new Error(`${count} request${count === 1 ? '' : 's'} in progress; use --force to stop anyway`);
  }
  if (reply.status !== 200) throw new Error(`Cannot stop proxy on port ${port}`);
  const deadline = performance.now() + 10_000;
  while (performance.now() < deadline) {
    const current = await status(port, deadline);
    if (current?.pid !== original.pid || current.startedAt !== original.startedAt) return;
    await wait(40);
  }
  throw new Error(`Proxy still running on port ${port}`);
}
