import assert from 'node:assert/strict';
import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import { test } from 'node:test';
import { createProxy } from '../src/proxy.ts';
import { withBrowser } from './browser.ts';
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
  await tab.wait(running);
  assert.equal(await tab.evaluate(heading), 'Sessions');
  assert.equal(await tab.evaluate('document.documentElement.scrollWidth <= innerWidth'), true);

  for (const name of ['Config', 'Logs', 'Sessions']) {
    const hash = `#${name.toLowerCase()}`;
    await tab.evaluate(`document.querySelector('nav a[href="${hash}"]').click()`);
    await tab.wait(`location.hash === '${hash}' && ${heading} === '${name}'`);
  }
  await tab.evaluate('history.back()');
  await tab.wait(`${heading} === 'Logs'`);
  await tab.send('Page.reload');
  await tab.wait(`performance.getEntriesByType('navigation')[0]?.type === 'reload' && ${heading} === 'Logs' && ${running}`);
  await tab.evaluate(`location.hash = '#unknown'`);
  await tab.wait(`${heading} === 'Sessions'`);

  // Advance the browser clock past a poll interval without waiting in real time.
  async function advance() {
    const start = Number(await tab.evaluate('performance.now()'));
    await tab.send('Emulation.setVirtualTimePolicy', { policy: 'advance', budget: 3500 });
    await tab.wait(`performance.now() >= ${start + 3499}`);
  }
  await tab.send('Emulation.setVirtualTimePolicy', { policy: 'pause' });
  await tab.evaluate(`
    window.calls = 0;
    const original = window.fetch;
    window.fetch = async (...args) => {
      if (new URL(args[0], location.href).pathname !== '/_mc/api/proxy') return original(...args);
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
}));
