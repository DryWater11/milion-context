import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { tempRoot } from './temp.ts';

const executable = [process.env.ProgramFiles, process.env['ProgramFiles(x86)'], process.env.LOCALAPPDATA]
  .flatMap(root => root ? [join(root, 'Google/Chrome/Application/chrome.exe'), join(root, 'Microsoft/Edge/Application/msedge.exe')] : [])
  .find(existsSync);

type Reply = { result?: { value?: unknown }; exceptionDetails?: unknown; errorText?: string };
type Message = {
  id?: number; result: Reply; error?: { message: string };
  method?: string; params: {
    type?: string; entry?: { level: string; source: string; url?: string; text: string }; issue?: { code: string }; response?: { status: number; url: string };
  };
};

function page(socket: WebSocket) {
  const errors: string[] = [];
  const pending = new Map<number, PromiseWithResolvers<Reply>>();
  let conflict: string | undefined;
  let received = false;
  let id = 0;
  socket.onmessage = event => {
    const { id, result, error, method, params } = JSON.parse(String(event.data)) as Message;
    if (id !== undefined) {
      const call = pending.get(id);
      if (error) call?.reject(new Error(error.message));
      else call?.resolve(result);
    } else if (method === 'Network.responseReceived' && params.response && params.response.status >= 400) {
      const { status, url } = params.response;
      if (!received && status === 409 && url.split('?')[0] === conflict) received = true;
      else errors.push(`${status} ${url}`);
    } else if (method === 'Log.entryAdded' && params.entry?.source === 'network' && conflict &&
      params.entry.url?.split('?')[0] === conflict && params.entry.text.includes('409')) {
      // Chrome also logs the refused request as a network error.
      return;
    } else if (method === 'Runtime.exceptionThrown' ||
      (method === 'Runtime.consoleAPICalled' && (params.type === 'error' || params.type === 'assert')) ||
      (method === 'Log.entryAdded' && params.entry?.level === 'error') ||
      (method === 'Audits.issueAdded' && params.issue?.code === 'ContentSecurityPolicyIssue') ||
      method === 'Network.loadingFailed') {
      errors.push(String(event.data));
    }
  };
  socket.onclose = () => {
    for (const call of pending.values()) call.reject(new Error('Browser disconnected'));
  };

  async function send(method: string, params = {}) {
    const key = ++id;
    const call = Promise.withResolvers<Reply>();
    pending.set(key, call);
    const timeout = setTimeout(() => call.reject(new Error(`Timed out: ${method}`)), 10000);
    try {
      socket.send(JSON.stringify({ id: key, method, params }));
      return await call.promise;
    } finally {
      clearTimeout(timeout);
      pending.delete(key);
    }
  }

  async function evaluate(expression: string) {
    const reply = await send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
    assert.equal(reply.exceptionDetails, undefined, `${expression}: ${JSON.stringify(reply.exceptionDetails)}`);
    return reply.result?.value;
  }

  async function wait(condition: string) {
    const end = Date.now() + 10000;
    while (Date.now() < end) {
      assert.deepEqual(errors, []);
      if (await evaluate(condition)) return;
      await delay(50);
    }
    assert.fail(`Timed out waiting for ${condition}`);
  }

  async function open(url: string) {
    const { errorText } = await send('Page.navigate', { url });
    assert.equal(errorText, undefined);
    await wait(`location.href === ${JSON.stringify(url)} && document.readyState === 'complete'`);
  }

  return {
    send, open, evaluate, wait,
    expectConflict(url: string) { conflict = url; },
    check() {
      if (conflict) assert.ok(received, `Expected 409 for ${conflict}`);
      assert.deepEqual(errors, []);
    },
  };
}

export async function withBrowser(t: TestContext, run: (tab: ReturnType<typeof page>) => Promise<void>) {
  if (!executable) return t.skip('Chrome or Edge is not installed');
  const profile = tempRoot(t);
  const child = spawn(executable, ['--headless', '--no-first-run', '--no-default-browser-check', '--disable-background-networking',
    `--user-data-dir=${profile}`, '--remote-debugging-port=0', 'about:blank'], { stdio: 'ignore' });
  const closed = new Promise<void>(resolve => child.once('close', () => resolve()));
  let socket: WebSocket | undefined;
  try {
    await once(child, 'spawn');
    const file = join(profile, 'DevToolsActivePort');
    const timeout = AbortSignal.timeout(15000);
    // The debugging port can be ready before the first tab exists.
    while (!socket) {
      assert.equal(child.exitCode, null, 'Browser exited before DevTools started');
      await delay(50, undefined, { signal: timeout });
      if (!existsSync(file)) continue;
      const port = parseInt(readFileSync(file, 'utf8'), 10);
      if (!port) continue;
      const response = await fetch(`http://127.0.0.1:${port}/json/list`, { signal: timeout });
      const targets = await response.json() as { type: string; webSocketDebuggerUrl: string }[];
      const target = targets.find(target => target.type === 'page');
      if (target) socket = new WebSocket(target.webSocketDebuggerUrl);
    }
    await once(socket, 'open', { signal: timeout });
    const tab = page(socket);
    for (const domain of ['Runtime', 'Log', 'Network', 'Audits']) await tab.send(`${domain}.enable`);
    await run(tab);
    tab.check();
  } finally {
    if (socket?.readyState === WebSocket.OPEN) {
      socket.send(JSON.stringify({ id: 0, method: 'Browser.close' }));
      await Promise.race([closed, delay(3000, undefined, { ref: false })]);
    }
    socket?.close();
    if (child.exitCode === null) child.kill();
    await closed;
  }
}
