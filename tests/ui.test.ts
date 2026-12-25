import assert from 'node:assert/strict';
import { once } from 'node:events';
import { existsSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { test } from 'node:test';
import { createProxy } from '../src/proxy.ts';
import { projectName } from '../src/store.ts';
import { createUpstream } from '../src/upstream.ts';
import { withBrowser } from './browser.ts';
import { listen } from './replay-driver.ts';
import { tempRoot } from './temp.ts';

test('the proxy page shows live status and keeps the selected tab in browser history', t => withBrowser(t, async tab => {
  const server = createProxy({
    host: 'unused', destroy() {}, request(req) { assert.fail(`Forwarded ${req.url}`); },
  }, () => {}, undefined, tempRoot(t));
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => {
    server.close();
    server.closeAllConnections();
  });
  const { port } = server.address() as AddressInfo;
  await tab.send('Emulation.setDeviceMetricsOverride', { width: 400, height: 800, deviceScaleFactor: 1, mobile: false });
  await tab.open(`http://127.0.0.1:${port}/_mc/ui`);
  const heading = `document.querySelector('h1')?.innerText`;
  const running = `document.querySelector('[role=status]')?.innerText.includes('Running · port ${port} · up ')`;
  const loaded = `document.querySelector('main').innerText.includes('No sessions.')`;
  await tab.wait(`${running} && ${loaded}`);
  assert.equal(await tab.evaluate(heading), 'Sessions');
  assert.equal(await tab.evaluate('document.documentElement.scrollWidth <= innerWidth'), true);

  for (const name of ['Config', 'Logs', 'Sessions']) {
    const hash = `#${name.toLowerCase()}`;
    await tab.evaluate(`document.querySelector('nav a[href="${hash}"]').click()`);
    await tab.wait(`location.hash === '${hash}' && ${heading} === '${name}'`);
  }
  await tab.wait(loaded);
  await tab.evaluate('history.back()');
  await tab.wait(`${heading} === 'Logs'`);
  await tab.send('Page.reload');
  await tab.wait(`performance.getEntriesByType('navigation')[0]?.type === 'reload' && ${heading} === 'Logs' && ${running}`);
  await tab.evaluate(`location.hash = '#unknown'`);
  await tab.wait(`${heading} === 'Sessions' && ${loaded}`);

  // Advance the browser clock past a poll interval without waiting in real time.
  async function advance() {
    const start = Number(await tab.evaluate('performance.now()'));
    await tab.send('Emulation.setVirtualTimePolicy', { policy: 'advance', budget: 3500 });
    await tab.wait(`performance.now() >= ${start + 3499}`);
  }
  await tab.send('Emulation.setVirtualTimePolicy', { policy: 'pause' });
  await tab.evaluate(`
    window.calls = 0;
    window.sessionCalls = 0;
    const original = window.fetch;
    window.fetch = async (...args) => {
      const path = new URL(args[0], location.href).pathname;
      if (path === '/_mc/api/sessions') window.sessionCalls++;
      if (path !== '/_mc/api/proxy') return original(...args);
      const call = ++window.calls;
      if (call === 1) throw new TypeError('Failed to fetch');
      const reply = await original(...args);
      if (call === 3) await new Promise(resolve => { window.release = resolve; });
      return reply;
    };
  `);
  await advance();
  await tab.wait(`document.querySelector('[role=status]')?.innerText === 'Proxy is not responding'`);
  await advance();
  await tab.wait(running);

  await tab.send('Target.createTarget', { url: 'about:blank' });
  await tab.wait('document.hidden');
  await advance();
  assert.equal(await tab.evaluate('calls'), 2);
  await tab.send('Page.bringToFront');
  await tab.wait('!document.hidden && !!window.release');
  await advance();
  assert.equal(await tab.evaluate('calls'), 3);
  await tab.send('Target.createTarget', { url: 'about:blank' });
  await tab.wait('document.hidden');
  await tab.send('Page.bringToFront');
  await tab.wait('!document.hidden');
  assert.equal(await tab.evaluate('calls'), 3);
  await tab.evaluate('release()');
  // Virtual time is still paused: neither refresh can wait for a timer.
  await tab.wait('calls === 4');

  await tab.wait('sessionCalls > 0');
  await tab.evaluate(`document.querySelector('nav a[href="#logs"]').click()`);
  await advance();
  await tab.wait(`${heading} === 'Logs'`);
  const before = await tab.evaluate('sessionCalls');
  await advance();
  assert.equal(await tab.evaluate('sessionCalls'), before);
}));

test('Sessions filters projects, shows labels as text and refuses deletion during a request', t => withBrowser(t, async tab => {
  const root = tempRoot(t), project = tempRoot(t), other = tempRoot(t);
  const held = Promise.withResolvers<void>(), resume = Promise.withResolvers<void>();
  let hold = false;
  const fake = createServer((req, res) => void (async () => {
    req.resume();
    if (hold) {
      held.resolve();
      await resume.promise;
    }
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({ content: [{ type: 'text', text: 'ok' }], stop_reason: 'end_turn', usage: { input_tokens: 10 } }));
  })());
  const upstream = createUpstream(await listen(fake));
  const server = createProxy(upstream, () => {}, undefined, root);
  t.after(() => {
    resume.resolve();
    server.close();
    server.closeAllConnections();
    upstream.destroy();
    fake.close();
    fake.closeAllConnections();
  });
  const url = await listen(server);
  async function send(id: string, cwd: string, content: string, agent?: string) {
    const response = await fetch(new URL('/v1/messages', url), { method: 'POST', headers: {
      'x-claude-code-session-id': id, 'x-claude-code-request-class': agent ? 'subagent' : 'main',
      ...(agent && { 'x-claude-code-agent-id': agent }),
    }, body: JSON.stringify({ model: 'test', max_tokens: 1000, system: `cwd: ${cwd}`, messages: [{ role: 'user', content }] }) });
    assert.equal(response.status, 200, await response.text());
  }
  const id = 'session-to-delete', label = 'Review <em>markup</em>';
  await send(id, project, label);
  await send(id, project, 'Inspect files', 'worker');
  await send('other-session', other, 'Another task');
  const alternate = other.replace('mc-test-', 'MC-TEST-');
  await send('alternate-session', alternate, 'Different spelling');
  await send('slash-session', alternate.replaceAll('\\', '/') + '/', 'Different separators');
  const folder = join(root, 'sessions', projectName(project), id);
  assert.ok(existsSync(join(folder, 'state.json')));
  await tab.open(new URL('/_mc/ui', url).href);
  const list = `document.querySelector('main').innerText`;
  const filtered = `${list}.includes('${label}') && !${list}.includes('Another task')`;
  await tab.wait(`${list}.includes('${label}') && ${list}.includes('Another task')`);
  assert.equal(await tab.evaluate(`document.querySelector('main em')`), null);
  const selected = `document.querySelector('select').selectedOptions[0].text`;
  assert.equal(await tab.evaluate(selected), 'All projects');
  const windows = process.platform === 'win32';
  assert.equal(await tab.evaluate(`document.querySelector('select').length`), windows ? 3 : 4);
  const spelling = windows ? other.replace('mc-test-', 'Mc-Test-') : alternate;
  await tab.evaluate(`location.hash = "sessions?project=${encodeURIComponent(spelling)}"`);
  await tab.wait(`${list}.includes('Different spelling') && !${list}.includes('${label}')`);
  assert.equal(await tab.evaluate(`${list}.includes('Another task')`), windows);
  assert.equal(await tab.evaluate(`${list}.includes('Different separators')`), true);
  assert.ok([other, alternate].includes(String(await tab.evaluate(selected))));
  await tab.evaluate('history.back()');
  await tab.wait(`${list}.includes('${label}') && ${list}.includes('Another task')`);
  await tab.evaluate(`{
    const select = document.querySelector('select');
    select.selectedIndex = [...select.options].findIndex(option => option.text === ${JSON.stringify(project)});
    select.dispatchEvent(new Event('change', { bubbles: true }));
  }`);
  await tab.wait(filtered);
  await tab.send('Page.reload');
  await tab.wait(`performance.getEntriesByType('navigation')[0]?.type === 'reload' && ${filtered}`);
  await tab.evaluate('history.back()');
  await tab.wait(`${list}.includes('Another task')`);
  await tab.evaluate('history.forward()');
  await tab.wait(filtered);
  assert.equal(await tab.evaluate(`document.querySelector('details').open`), false);
  await tab.evaluate(`document.querySelector('details summary').click()`);
  await tab.wait(`${list}.includes('Inspect files')`);
  await tab.evaluate(`{
    const original = window.fetch;
    window.fetch = (...args) => {
      if (args[0] !== '/_mc/api/sessions') return original(...args);
      window.fetch = original;
      throw new TypeError('Failed to fetch');
    };
  }`);
  await tab.send('Emulation.setVirtualTimePolicy', { policy: 'advance', budget: 3500 });
  await tab.wait(`${list}.includes('stale') && ${list}.includes('Inspect files')`);

  const dialog = `document.querySelector('dialog[open]')`;
  const remove = (scope: string) => `[...document.querySelectorAll('${scope} button')].find(b => b.innerText === 'Delete').click()`;
  await tab.evaluate(remove('main'));
  await tab.wait(`${dialog}?.innerText.includes('${label}') && ${dialog}.innerText.includes('last hour')`);
  // Start after the dialog opens so the page cannot rely on the last list it fetched.
  hold = true;
  const pending = send(id, project, label);
  await Promise.race([held.promise, pending.then(() => assert.fail('Request was not held'))]);
  await tab.send('Emulation.setVirtualTimePolicy', { policy: 'advance', budget: 3500 });
  await tab.wait(`${list}.includes('active now') && !${list}.includes('stale')`);
  assert.equal(await tab.evaluate(`${dialog}.contains(document.activeElement) && document.querySelector('details').open`), true);
  async function escape() {
    for (const type of ['keyDown', 'keyUp']) {
      await tab.send('Input.dispatchKeyEvent', { type, key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 });
    }
  }
  const cancel = `[...${dialog}.querySelectorAll('button')].find(b => b.innerText === 'Cancel')`;
  // Stall one delete until the browser aborts it, leaving refreshes alone.
  await tab.evaluate(`{
    const original = window.fetch;
    window.fetch = (url, options) => {
      if (options?.method !== 'DELETE') return original(url, options);
      window.fetch = original;
      return new Promise((_, reject) => options.signal?.addEventListener('abort', () => reject(options.signal.reason)));
    };
  }`);
  await tab.evaluate(remove('dialog[open]'));
  await tab.evaluate(`${cancel}.click()`);
  await escape();
  assert.equal(await tab.evaluate(`${dialog}?.querySelectorAll('button:disabled').length`), 2);
  await tab.send('Emulation.setVirtualTimePolicy', { policy: 'pauseIfNetworkFetchesPending', budget: 10500 });
  await tab.wait(`${dialog}?.innerText.includes('Could not delete')`);
  await tab.evaluate(`${cancel}.click()`);
  await tab.wait(`!${dialog}`);

  await tab.evaluate(remove('main'));
  tab.expectConflict(new URL(`/_mc/api/sessions/${id}`, url).href);
  await tab.evaluate(remove('dialog[open]'));
  await tab.wait(`${dialog}?.innerText.includes('running')`);
  assert.ok(existsSync(join(folder, 'state.json')));
  assert.equal(await tab.evaluate(`${dialog}.querySelector('button:disabled')`), null);
  await escape();
  await tab.wait(`!${dialog}`);
  await tab.evaluate(remove('main'));
  resume.resolve();
  await pending;
  await tab.evaluate(remove('dialog[open]'));
  await tab.wait(`!${dialog} && !${list}.includes('${label}')`);
  assert.equal(existsSync(folder), false);
  assert.ok(existsSync(join(root, 'sessions', projectName(other), 'other-session', 'state.json')));
}));
