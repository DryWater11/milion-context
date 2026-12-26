import assert from 'node:assert/strict';
import { once } from 'node:events';
import { existsSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { text } from 'node:stream/consumers';
import { test } from 'node:test';
import { createConfig } from '../src/config.ts';
import { createEngine } from '../src/engine/host.ts';
import { snapshot } from '../src/engine/session.ts';
import { createLogs } from '../src/logs.ts';
import { createProxy } from '../src/proxy.ts';
import { openStore, projectName } from '../src/store.ts';
import { createUpstream } from '../src/upstream.ts';
import { withBrowser } from './browser.ts';
import { listen } from './replay-driver.ts';
import { tempRoot } from './temp.ts';
import { mergedSession } from './ui-fixture.ts';

test('the proxy page shows live status and keeps the selected tab in browser history', t => withBrowser(t, async tab => {
  const server = createProxy({
    host: 'unused', destroy() {}, request(req) { assert.fail(`Forwarded ${req.url}`); },
  }, () => {}, undefined, tempRoot(t), createConfig(tempRoot(t)).resolve);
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
    if (name === 'Logs') await tab.wait(`document.querySelector('main').innerText.includes('No logs yet')`);
    if (name === 'Config') await tab.wait(`document.querySelector('input[name=port]')?.disabled`);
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

test('Logs page keeps the reading position, filters in the address and links only unique sessions', t => withBrowser(t, async tab => {
  const root = tempRoot(t);
  const { data } = mergedSession(root);
  const logs = createLogs(join(root, 'logs'));
  const server = createProxy({ host: 'unused', destroy() {}, request() { assert.fail(); } }, () => {}, undefined, root);
  t.after(() => server.shutdown());
  const url = await listen(server);
  const request = { time: '', method: 'POST', path: '/v1/messages', requestClass: 'main', session: 'review', status: 200,
    durationMs: 37, bytesIn: 20, bytesOut: 30, outcome: 'complete' as const, rounds: 2, blocks: 1 };
  logs.complete({ ...request, status: 429 });
  for (let i = 0; i < 100; i++) logs.complete(request);
  logs.warn('<img src=x>');
  await tab.open(new URL('/_mc/ui#logs', url).href);
  const rows = `document.querySelectorAll('tbody tr')`;
  const main = `document.querySelector('main').innerText`;
  await tab.wait(`${rows}.length === 100 && ${main}.includes('<img src=x>')`);
  assert.equal(await tab.evaluate(`!!document.querySelector('main img')`), false);
  await tab.evaluate(`document.querySelector('table').parentElement.scrollTop = 600; window.anchor = ${rows}[12]`);
  const y = await tab.evaluate('anchor.getBoundingClientRect().top');
  logs.warn('Newest');
  await tab.send('Emulation.setVirtualTimePolicy', { policy: 'advance', budget: 3500 });
  await tab.wait(`${rows}[0].innerText.includes('Newest')`);
  assert.ok(Math.abs(Number(await tab.evaluate('anchor.getBoundingClientRect().top')) - Number(y)) < 1);
  await tab.evaluate(`[...document.querySelectorAll('button')].find(b => b.innerText === 'Load older').click()`);
  await tab.wait(`${rows}.length === 103 && ${main}.includes('429')`);
  await tab.evaluate(`document.querySelector('tbody a').click()`);
  await tab.send('Emulation.setVirtualTimePolicy', { policy: 'advance', budget: 50 });
  await tab.wait(`${main}.includes('Review changes')`);
  await tab.evaluate(`document.querySelector('article a[href^="#logs"]').click()`);
  await tab.send('Emulation.setVirtualTimePolicy', { policy: 'advance', budget: 50 });
  await tab.wait(`location.hash === '#logs?session=review' && ${rows}.length === 100`);
  await tab.evaluate(`document.querySelector('input[type=checkbox]').click()`);
  await tab.send('Emulation.setVirtualTimePolicy', { policy: 'advance', budget: 50 });
  await tab.wait(`location.hash.includes('problems') && ${rows}.length === 1 && ${main}.includes('429') && ${main}.includes('Problem')`);
  openStore('review-too', undefined, { model: 'test', messages: [] }, () => {}, root).save(data);
  await tab.send('Emulation.setVirtualTimePolicy', { policy: 'advance', budget: 3500 });
  await tab.wait(`${main}.includes('review') && !document.querySelector('tbody a')`);
}));

test('Logs explains foreground misses and pauses a backlog without skipping lines', t => withBrowser(t, async tab => {
  const root = tempRoot(t);
  const logs = createLogs(join(root, 'logs'));
  const server = createProxy({ host: 'unused', destroy() {}, request() { assert.fail(); } }, () => {}, undefined, root);
  t.after(() => server.shutdown());
  for (let i = 0; i < 50; i++) logs.warn(`Original ${i}`);
  await tab.open(new URL('/_mc/ui#logs?session=missing', await listen(server)).href);
  const main = `document.querySelector('main').innerText`;
  await tab.wait(`${main}.includes('No matching log lines.') && ${main}.includes('instead of saving them')`);
  await tab.evaluate(`location.hash = '#logs'`);
  await tab.wait(`${main}.includes('Original 49')`);
  await tab.evaluate(`
    window.box = document.querySelector('table').parentElement;
    box.scrollTop = 400;
    window.original = box.innerText;
    window.reads = 0;
    const fetchLogs = window.fetch;
    window.fetch = (...args) => {
      if (args[0].startsWith('/_mc/api/logs')) window.reads++;
      return fetchLogs(...args);
    };
  `);
  for (let i = 0; i < 501; i++) logs.warn(`Arrival ${i}`);
  await tab.send('Emulation.setVirtualTimePolicy', { policy: 'advance', budget: 3500 });
  await tab.wait(`${main}.includes('Show newest')`);
  assert.equal(await tab.evaluate('reads'), 5);
  assert.equal(await tab.evaluate('box.innerText === original && box.scrollTop === 400'), true);
  const start = Number(await tab.evaluate('performance.now()'));
  await tab.send('Emulation.setVirtualTimePolicy', { policy: 'advance', budget: 7000 });
  await tab.wait(`performance.now() >= ${start + 6999}`);
  assert.equal(await tab.evaluate('reads'), 5);
  await tab.evaluate(`[...document.querySelectorAll('button')].find(b => b.innerText === 'Show newest').click()`);
  await tab.wait(`box.innerText.includes('Arrival 500') && !${main}.includes('Show newest')`);
  assert.equal(await tab.evaluate('reads'), 6);
  assert.equal(await tab.evaluate(`box.scrollTop === 0 && box.querySelectorAll('tbody tr').length === 100 && !box.innerText.includes('Original')`), true);
  logs.warn('Resumed');
  await tab.send('Emulation.setVirtualTimePolicy', { policy: 'advance', budget: 3500 });
  await tab.wait(`box.innerText.includes('Resumed')`);
}));

for (const position of ['top', 'scrolled', 'focused']) test(`Logs bounds live rows when ${position}`, t => withBrowser(t, async tab => {
  const root = tempRoot(t);
  mergedSession(root);
  const logs = createLogs(join(root, 'logs'));
  const server = createProxy({ host: 'unused', destroy() {}, request() { assert.fail(); } }, () => {}, undefined, root);
  t.after(() => server.shutdown());
  for (let i = 0; i < 110; i++) logs.warn(`Original ${i}`);
  await tab.open(new URL('/_mc/ui#logs', await listen(server)).href);
  const rows = `document.querySelectorAll('tbody tr')`;
  await tab.wait(`${rows}.length === 100`);
  await tab.evaluate(`[...document.querySelectorAll('button')].find(b => b.innerText === 'Load older').click()`);
  await tab.wait(`${rows}.length === 110`);
  for (const count of [610, 1110]) {
    for (let i = 0; i < 499; i++) logs.warn(`Live ${i}`);
    logs.complete({ time: '', method: 'POST', path: '/v1/messages', requestClass: 'main', session: 'review', status: 200,
      durationMs: 37, bytesIn: 20, bytesOut: 30, outcome: 'complete' });
    await tab.send('Emulation.setVirtualTimePolicy', { policy: 'advance', budget: 3500 });
    await tab.wait(`${rows}.length === ${count}`);
  }
  await tab.evaluate(`window.box = document.querySelector('table').parentElement`);
  if (position === 'scrolled') await tab.evaluate('box.scrollTop = 400');
  if (position === 'focused') await tab.evaluate(`window.link = box.querySelector('a'); link.focus({preventScroll: true})`);
  logs.warn('Over limit');
  await tab.send('Emulation.setVirtualTimePolicy', { policy: 'advance', budget: 3500 });
  if (position === 'top') {
    await tab.wait(`${rows}.length === 100 && ${rows}[0].innerText.includes('Over limit')`);
    assert.equal(await tab.evaluate(`document.querySelector('main').innerText.includes('Load older')`), true);
  } else {
    await tab.wait(`document.querySelector('main').innerText.includes('Show newest')`);
    assert.equal(await tab.evaluate(`${rows}.length`), 1110);
    assert.equal(await tab.evaluate(position === 'focused' ? 'document.activeElement === link && box.scrollTop === 0' : 'box.scrollTop === 400'), true);
  }
}));

test('a hidden Logs tab stops between pages and restarts from the same line', t => withBrowser(t, async tab => {
  const root = tempRoot(t);
  const logs = createLogs(join(root, 'logs'));
  const server = createProxy({ host: 'unused', destroy() {}, request() { assert.fail(); } }, () => {}, undefined, root);
  t.after(() => server.shutdown());
  logs.warn('Original');
  await tab.open(new URL('/_mc/ui#logs', await listen(server)).href);
  await tab.wait(`document.querySelector('tbody')?.innerText.includes('Original')`);
  await tab.evaluate(`
    window.reads = [];
    const original = window.fetch;
    window.fetch = async (...args) => {
      const response = await original(...args);
      if (args[0].startsWith('/_mc/api/logs') && reads.push(args[0]) === 1) {
        const data = await response.json();
        response.json = () => new Promise(resolve => { window.release = () => resolve(data); });
      }
      return response;
    };
  `);
  for (let i = 0; i < 101; i++) logs.warn(`Live ${i}`);
  await tab.send('Emulation.setVirtualTimePolicy', { policy: 'advance', budget: 3500 });
  await tab.wait('!!window.release');
  await tab.send('Target.createTarget', { url: 'about:blank' });
  await tab.wait('document.hidden');
  await tab.evaluate('release()');
  assert.equal(await tab.evaluate(`document.querySelectorAll('tbody tr').length`), 1);
  await tab.send('Page.bringToFront');
  await tab.wait(`document.querySelectorAll('tbody tr').length === 102`);
  assert.equal(await tab.evaluate('reads.length === 3 && reads[0] === reads[1]'), true);
}));

test('Config can leave an unavailable project for Global and keeps the exact selected model key', t => withBrowser(t, async tab => {
  const config = createConfig(tempRoot(t));
  const key = 'foo\nbar';
  config.edit('', 'modelContextLimit', '31000', true, key);
  const server = createProxy({ host: 'unused', destroy() {}, request() { assert.fail(); } }, () => {}, undefined, tempRoot(t), config.resolve);
  t.after(() => server.shutdown());
  await tab.send('Page.enable');
  await tab.send('Page.addScriptToEvaluateOnNewDocument', { source: `
    const original = window.fetch;
    window.fetch = (url, init) => {
      if (url.startsWith('/_mc/api/config?scope=offline')) {
        return Promise.resolve(Response.json({ scopes: [{ id: 'global', name: 'Global' }], incomplete: true }, { status: 503 }));
      }
      return original(url, init);
    };
  ` });
  await tab.open(new URL('/_mc/ui#config?scope=offline', await listen(server)).href);
  await tab.wait(`document.body.innerText.includes('Could not refresh config')`);
  assert.equal(await tab.evaluate(`document.querySelector('.config input:enabled, .config button:enabled') === null`), true);
  assert.equal(await tab.evaluate(`document.querySelector('select[name=scope]').selectedOptions[0]?.text`), 'Unavailable project');
  await tab.evaluate(`
    const select = document.querySelector('select[name=scope]');
    select.value = 'global';
    select.dispatchEvent(new Event('change'));
    window.rule = () => [...document.querySelectorAll('.config button')].find(b => b.textContent === ${JSON.stringify(key)});
    window.limit = () => document.querySelector('input[name=modelContextLimit]');
  `);
  await tab.wait(`location.hash === '#config?scope=global' && !!rule()`);
  await tab.evaluate('rule().click()');
  await tab.wait(`limit()?.value === '31000'`);
  await tab.evaluate(`
    limit().value = '34000';
    limit().dispatchEvent(new Event('input'));
    limit().closest('.setting').querySelector('button').click();
  `);
  await tab.wait(`limit().closest('.setting').innerText.includes('Current: 34000')`);
  assert.equal(config.resolve('', key).modelContextLimit, 34000);
  assert.doesNotMatch(config.show(''), /foobar/);
  await tab.evaluate(`document.querySelector('input[name=model]').dispatchEvent(new Event('input'))`);
  await tab.wait(`limit()?.value === '256000'`);
}));

test('Config keeps a draft through refresh and conflict, then saves and resets a model rule', t => withBrowser(t, async tab => {
  const root = tempRoot(t), project = tempRoot(t);
  const body = { model: 'test', system: `cwd: ${project}`, messages: [{ role: 'user' as const, content: 'hello' }] };
  const store = openStore('settings', undefined, body, () => {}, root);
  createEngine().begin('settings', body, store);
  store.save(snapshot(store.current!));
  const config = createConfig(tempRoot(t));
  config.edit('', 'upstreamProxy', 'http://me:pl%61nted@localhost', true);
  const server = createProxy({
    host: 'unused', destroy() {}, request(req) { assert.fail(`Forwarded ${req.url}`); },
  }, () => {}, undefined, root, config.resolve);
  t.after(() => { server.close(); server.closeAllConnections(); });
  const url = await listen(server);
  await tab.open(new URL('/_mc/ui#config', url).href);
  await tab.wait(`document.body.innerText.includes('me:***@localhost')`);
  assert.equal(await tab.evaluate(`/planted|pl%61nted/.test(document.body.innerText)`), false);
  await tab.evaluate(`
    window.field = key => document.querySelector('input[name=' + key + ']');
    window.typeValue = (key, value) => {
      field(key).value = value;
      field(key).dispatchEvent(new Event('input'));
    };
    window.row = () => field('modelContextLimit')?.closest('.setting');
    typeValue('model', 'test');
  `);
  await tab.wait(`field('images')?.disabled && row()`);
  await tab.evaluate(`
    typeValue('modelContextLimit', '32000');
    window.scope = document.querySelector('select[name=scope]');
    window.originalFetch = window.fetch;
    window.fetch = async (url, init) => {
      if (url.startsWith('/_mc/api/config')) return Response.json({ scopes: [], incomplete: true }, { status: 503 });
      return originalFetch(url, init);
    };
    document.dispatchEvent(new Event('visibilitychange'));
  `);
  await tab.wait(`document.body.innerText.includes('Could not refresh config')`);
  assert.equal(await tab.evaluate(`scope.value === 'global' && field('modelContextLimit').value === '32000'`), true);
  await tab.evaluate(`
    window.fetch = async (url, init) => {
      if (!url.startsWith('/_mc/api/config')) return originalFetch(url, init);
      if (init.method === 'POST') {
        await new Promise(resolve => { window.releaseSave = resolve; });
        return originalFetch(url, init);
      }
      const data = await (await originalFetch(url, init)).json();
      return Response.json({ ...data, incomplete: true, scopes: data.scopes.slice(0, 1) });
    };
  `);
  assert.equal(await tab.evaluate('scope.length'), 2);
  config.edit('', 'modelContextLimit', '34000', true, 'test');
  await tab.evaluate(`document.dispatchEvent(new Event('visibilitychange'))`);
  await tab.wait(`row()?.innerText.includes('Current: 34000')`);
  assert.equal(await tab.evaluate(`field('modelContextLimit').value`), '32000');
  assert.equal(await tab.evaluate('scope.length'), 2);
  tab.expectConflict(new URL('/_mc/api/config', url).href);
  await tab.evaluate(`
    window.save = row().querySelector('button');
    save.focus();
    save.click();
  `);
  await tab.wait('!!window.releaseSave');
  assert.equal(await tab.evaluate(`document.querySelectorAll('.setting button:enabled').length`), 0);
  await tab.evaluate('window.fetch = originalFetch; releaseSave()');
  await tab.wait(`row().innerText.includes('Nothing was saved')`);
  assert.equal(await tab.evaluate('document.activeElement === save'), true);
  assert.equal(await tab.evaluate(`field('images').closest('.setting').querySelectorAll('button:enabled').length`), 0);
  assert.equal(await tab.evaluate(`field('maxContextPercent').closest('.setting').querySelectorAll('button:enabled').length`), 2);
  assert.equal(await tab.evaluate(`field('modelContextLimit').value`), '32000');
  assert.equal(config.resolve('', 'test').modelContextLimit, 34000);
  await tab.evaluate(`row().querySelector('button').click()`);
  await tab.wait(`row().innerText.includes('Current: 32000')`);
  assert.equal(config.resolve('', 'test').modelContextLimit, 32000);
  await tab.evaluate(`row().querySelectorAll('button')[1].click()`);
  await tab.wait(`row().innerText.includes('Source: default')`);
  assert.equal(config.resolve('', 'test').modelContextLimit, 256000);
}));

test('the sessions list and detail label pi and show unfamiliar harnesses as text', t => withBrowser(t, async tab => {
  const root = tempRoot(t);
  const { data } = mergedSession(root);
  for (const harness of ['pi', '<b>future</b>']) {
    openStore(harness === 'pi' ? 'codex' : 'future', undefined, { cwd: root, harness }, assert.fail, root).save(data);
  }
  const server = createProxy({ host: 'unused', destroy() {}, request() { assert.fail(); } }, () => {}, undefined, root);
  t.after(() => server.shutdown());
  await tab.open(new URL('/_mc/ui#sessions', await listen(server)).href);
  await tab.wait(`document.querySelectorAll('main strong small').length === 2`);
  assert.equal(await tab.evaluate(`[...document.querySelectorAll('main strong small')].map(n => n.textContent).sort().join(',')`), '<b>future</b>,pi');
  await tab.evaluate(`location.hash = '#sessions/codex'`);
  await tab.wait(`document.querySelector('main h1 small')?.textContent === 'pi'`);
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
  await tab.evaluate(`location.hash = '#sessions/${id}/worker'`);
  await tab.wait(`document.querySelector('.sent button.conversation')?.innerText.includes('Inspect files')`);
  await tab.evaluate(`document.querySelector('.sent button.conversation').click()`);
  await tab.wait(`document.querySelector('article pre')?.textContent.includes('Inspect files')`);
  await tab.evaluate('history.back()');
  await tab.wait(filtered);
  await tab.evaluate(`document.querySelector('details').open = true`);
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

test('a fold stays with its request across a side reply and disappears with its sample', t => withBrowser(t, async tab => {
  const root = tempRoot(t);
  const messages = Array.from({ length: 21 }, (_, i) => ({
    role: i % 2 ? 'assistant' as const : 'user' as const, content: 'x'.repeat(6000) + i,
  }));
  const body = { model: 'test', system: `cwd: ${root}`, messages };
  const store = openStore('overlap', undefined, body, () => {}, root);
  const engine = createEngine();
  const turn = engine.begin('overlap', body, store);
  engine.begin('overlap', body, store, 'side_reply');
  const content = 'm00002–m00002\nCompleted the work and recorded the details in the report.';
  const results = turn.run([{ name: 'compress', id: 'c', json: JSON.stringify({ content }) }]);
  assert.ok(results[0]!.ok, results[0]!.text);
  turn.feedback(results);

  const server = createProxy({ host: 'unused', destroy() {}, request() { assert.fail(); } }, () => {}, undefined, root);
  t.after(() => server.shutdown());
  await tab.open(new URL('/_mc/ui#sessions/overlap', await listen(server)).href);
  const mark = `document.querySelector('[aria-label="Show block b1"]')`;
  await tab.wait(`${mark} && document.querySelector('[role=slider]').getAttribute('aria-valuemax') === '2'`);
  assert.equal(await tab.evaluate(`${mark}.dispatchEvent(new MouseEvent('click'));
    document.querySelector('[role=slider]').getAttribute('aria-valuenow')`), '1');

  const session = store.current!;
  for (let i = 0; i < 1199; i++) session.analysis.observe({ messages: [], tokenCount: 42 }, false);
  store.save(snapshot(session));
  await tab.evaluate(`document.dispatchEvent(new Event('visibilitychange'))`);
  await tab.wait(`document.querySelector('main').innerText.includes('Last 1200 requests') && !${mark}`);
}));

test('mixed tool replies show pending blocks and keep the summary that was actually sent', t => withBrowser(t, async tab => {
  const root = tempRoot(t);
  const short = 'Completed the work and recorded the details in the report.';
  const long = `${short} The report is ready for review.`;
  const mixed = (summary: string) => ({ stop_reason: 'tool_use', content: [
    ...(summary === short ? [{ type: 'tool_use', name: 'decompress', id: 'd', input: { blockId: 'b1' } }] : []),
    { type: 'tool_use', name: 'compress', id: 'c', input: { content: `m00002–m00002 Report\n${summary}` } },
    { type: 'tool_use', name: 'Read', id: 'r', input: {} },
  ] });
  const replies = [mixed(long), mixed(short)];
  const seen: string[] = [];
  const fake = createServer((req, res) => void text(req).then(body => {
    seen.push(body);
    res.end(JSON.stringify(replies.shift() ?? { stop_reason: 'end_turn', content: [] }));
  }));
  const upstream = createUpstream(await listen(fake));
  const server = createProxy(upstream, () => {}, undefined, root);
  t.after(() => { server.shutdown(); upstream.destroy(); fake.close(); });
  const url = await listen(server);
  const messages = Array.from({ length: 21 }, (_, i) => ({ role: i % 2 ? 'assistant' : 'user', content: `Original ${i} ` + 'x'.repeat(6000) }));
  async function send() {
    const res = await fetch(new URL('/v1/messages', url), { method: 'POST', headers: {
      'x-claude-code-session-id': 'mixed', 'x-claude-code-request-class': 'main',
    }, body: JSON.stringify({ model: 'test', system: `cwd: ${root}`, messages }) });
    assert.equal(res.status, 200, await res.text());
  }
  await send();
  assert.equal(seen.length, 1);
  await tab.open(new URL('/_mc/ui#sessions/mixed', url).href);
  const article = `document.querySelector('article')?.innerText`;
  const summary = `document.querySelector('article pre')?.textContent`;
  await tab.wait(`${article}?.includes('take effect with the next request')`);
  assert.equal(await tab.evaluate(`!document.querySelector('.sent [data-block]') && document.querySelector('.sizes').innerText.includes('Block summaries 0')`), true);
  await tab.evaluate(`document.querySelector('[aria-label="Show block b1"]').focus()`);
  await tab.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Enter', code: 'Enter' });
  await tab.wait(`${summary} === '${long}' && document.querySelector('[data-block="b1"]').ariaPressed === 'true'`);
  await send();
  assert.equal(seen.length, 2);
  const wire = JSON.parse(seen[1]!) as { messages: { content: { text?: string }[] | string }[] };
  const sent = wire.messages.flatMap(m => typeof m.content === 'string' ? [m.content] : m.content.map(b => b.text)).find(s => s?.includes(long));
  assert.ok(sent);
  await tab.evaluate(`document.dispatchEvent(new Event('visibilitychange'))`);
  await tab.wait(`${article}.includes('rewritten') && ${summary} === ${JSON.stringify(sent)} && document.querySelector('.sent [data-block="b1"]') !== null`);
  await tab.evaluate(`[...document.querySelectorAll('article button')].find(b => b.innerText === 'Show original messages').click()`);
  await tab.wait(`${article}.includes('Original 1 ')`);
  await send();
  await tab.evaluate(`document.dispatchEvent(new Event('visibilitychange'))`);
  await tab.wait(`${summary}.includes('${short}') && !${summary}.includes('${long}') && !${article}.includes('rewritten') && ${article}.includes('Original 1 ')`);
}));

test('sent context keeps a selection across new rounds, not at a reused index', t => withBrowser(t, async tab => {
  const root = tempRoot(t);
  const { store, data } = mergedSession(root);
  const server = createProxy({ host: 'unused', destroy() {}, request() { assert.fail(); } }, () => {}, undefined, root);
  t.after(() => server.shutdown());
  await tab.send('Emulation.setDeviceMetricsOverride', { width: 1200, height: 700, deviceScaleFactor: 1, mobile: false });
  await tab.open(new URL('/_mc/ui', await listen(server)).href);
  // Change only the upstream round, leaving the saved detail at the same version.
  await tab.evaluate(`{
    const fetch = window.fetch;
    window.version = crypto.randomUUID();
    window.reads = [];
    window.entries = [
      {kind:'system', key:'s', tokens:20, preview:'Hidden prompt'},
      {kind:'tools', key:'t', tokens:30, preview:'Hidden definitions'},
      {kind:'conversation', key:'a', tokens:10, role:'user', ref:'m00001', preview:'<em>Hello</em>'},
      {kind:'block', key:'b', tokens:40, block:'b3'},
      {kind:'call', key:'c', tokens:15, role:'assistant', tool:'Read', preview:'file'},
      {kind:'result', key:'r', tokens:55, role:'user', tool:'Read', preview:'image/png (38 bytes)'},
      ...Array.from({length:1000}, (_, i) => ({kind:'conversation', role:'user', key:'msg'+i, tokens:2, preview:'Line '+i}))
    ];
    window.fetch = (url, options) => {
      const {pathname, searchParams} = new URL(url, location.href);
      const path = '/_mc/api/sessions/review/sent/context';
      if (!pathname.startsWith(path)) return fetch(url, options);
      const same = searchParams.get('version') === version;
      if (pathname === path) return Promise.resolve(same ? new Response(null, {status:204}) : Response.json({version, entries}));
      const entry = entries[Number(pathname.slice(path.length + 1))];
      reads.push(entry.key);
      return Promise.resolve(Response.json(!same || entry.key === 'c' ? {gone:true} : {text:entry.block ? '<em>Combined</em>' : 'Full <em>'+entry.key+'</em>'}));
    };
    location.hash = '#sessions/review';
  }`);
  const text = `document.querySelector('article')?.innerText`;
  const rows = `document.querySelectorAll('.columns > :first-child button')`;
  await tab.wait(`${rows}.length === 1006 && ${text}.includes('<em>Combined</em>')`);
  assert.deepEqual(await tab.evaluate('reads'), ['b']);
  assert.equal(await tab.evaluate(`${text}.includes('estimated') && ${text}.includes('Free ') &&
    ${text}.includes('Conversation and tool calls ' + (2025).toLocaleString()) && !${text}.includes('Hidden') && !document.querySelector('article em')`), true);
  for (const [index, value] of ['System prompt', 'Tool definitions', '<em>Hello</em>', 'Topic b3', 'Tool call · Read', 'image/png (38 bytes)'].entries()) {
    assert.equal(await tab.evaluate(`${rows}[${index}].innerText.includes('${value}')`), true);
  }
  await tab.evaluate(`${rows}[1].click()`);
  await tab.wait(`${text}.includes('Full <em>t</em>') && !document.querySelector('article em')`);
  await tab.evaluate(`${rows}[4].click()`);
  await tab.wait(`${text}.includes('no longer')`);
  await tab.evaluate(`document.querySelector('article summary').click(); ${rows}[1005].focus(); ${rows}[1005].click()`);
  await tab.wait(`${text}.includes('Full <em>msg999</em>') && scrollY > 0`);
  const refresh = (change: string) => tab.evaluate(`${change}; version = crypto.randomUUID(); document.dispatchEvent(new Event('visibilitychange'))`);
  await refresh(`window.topBefore = scrollY; entries.splice(2, 0, {...entries[2], key:'new'})`);
  await tab.wait(`${rows}.length === 1007`);
  assert.equal(await tab.evaluate(`document.activeElement === ${rows}[1006] && document.activeElement.getAttribute('aria-pressed') === 'true' &&
    scrollY === topBefore && document.querySelector('article details').open && ${text}.includes('Full <em>msg999</em>')`), true);
  assert.deepEqual(await tab.evaluate('reads'), ['b', 't', 'c', 'msg999']);
  await refresh(`entries[1006] = {...entries[1006], key:'replacement', preview:'New text'}`);
  await tab.wait(`${text}.includes('New text') && ${text}.includes('no longer') && !${text}.includes('Full <em>msg999</em>')`);
  await tab.send('Emulation.setDeviceMetricsOverride', { width: 400, height: 640, deviceScaleFactor: 1, mobile: false });
  await tab.evaluate(`${rows}[4].click()`);
  await tab.wait(`${text}.includes('<em>Combined</em>')`);
  assert.equal(await tab.evaluate(`document.documentElement.scrollWidth <= innerWidth`), true);
  await tab.evaluate(`document.querySelector('article details').open = false;
    [...document.querySelectorAll('article button')].find(b => b.innerText === 'Show original messages').click()`);
  await tab.wait(`${text}.includes('Original second')`);
  const kept = `document.activeElement.matches('[data-block="b3"][aria-pressed="true"]') && ${text}.includes('Original second')`;
  await tab.evaluate(`${rows}[4].focus(); window.previous = entries; entries = []; version = ''; document.dispatchEvent(new Event('visibilitychange'))`);
  await tab.wait(`${text}.includes('next request') && ${kept}`);
  await refresh('entries = previous');
  await tab.wait(`${rows}.length === 1007 && ${kept}`);
  data.state.blocks[2]!.active = false;
  store.save(data);
  await refresh('entries.splice(4, 1)');
  await tab.wait(`document.activeElement.closest('details[open]') && ${kept}`);
  // Local counts are too low: every size on the page uses the session's measured ratio.
  data.state.blocks[2]!.active = true;
  data.budget.factor = 1.5;
  store.save(data);
  await refresh(`entries = previous.slice(0, 6).filter(e => e.key !== 'new').concat({kind:'block', key:'b', tokens:40, block:'b3'})`);
  await tab.wait(`!${text}.includes('4,000 → ') && ${text}.includes('6,000 → ')`);
  await tab.wait(`${text}.includes('256 of ') && ${text}.includes('System prompt 30') && ${text}.includes('Tool definitions 45')`);
  await tab.evaluate(`${rows}[1].click()`);
  await tab.wait(`${text}.includes('45 tokens (estimated)')`);
}));

test('session detail shows the cache hit rate and when a fold pays back', t => withBrowser(t, async tab => {
  const root = tempRoot(t);
  const { store, data } = mergedSession(root);
  const server = createProxy({ host: 'unused', destroy() {}, request() { assert.fail(); } }, () => {}, undefined, root);
  t.after(() => server.shutdown());
  await tab.send('Emulation.setDeviceMetricsOverride', { width: 400, height: 640, deviceScaleFactor: 1, mobile: false });
  await tab.open(new URL('/_mc/ui#sessions/review', await listen(server)).href);
  const text = `document.querySelector('main').innerText`;
  const refresh = () => tab.evaluate(`document.dispatchEvent(new Event('visibilitychange'))`);
  await tab.wait(`${text}.includes('No cache data yet')`);
  const { usage, folds } = data.analysis;
  usage.forEach((sample, i) => { sample.sampleId = `s${i}`; });
  Object.assign(folds[1]!, { sampleId: 's1', blockIds: ['b3'], removed: 50_000, summary: 2000 });
  const reply = (i: number, input: number, cached: number) => ({ at: usage[i]!.at, sampleId: `s${i}`, input, cached, paid: (input - cached) * 1.25 });
  data.analysis.replies = [reply(0, 100_000, 0), reply(1, 110_000, 100_000)];
  store.save(data);
  await refresh();
  await tab.wait(`${text}.includes('47.6%') && ${text}.includes('b3: the next reply shows its cost')`);
  data.analysis.replies.push(reply(2, 62_000, 20_000));
  store.save(data);
  await refresh();
  await tab.wait(`${text}.includes('0 of 1 fold paid back') && ${text}.includes('b3: about 11 requests to go')`);
  await tab.wait(`${text}.includes('Pays back after 12 requests, 1 so far') && ${text}.includes('hit rate 32.3%')`);
  assert.equal(await tab.evaluate('document.documentElement.scrollWidth <= innerWidth'), true);
}));

test('session detail keeps the selected fold, originals and zoom across saves', t => withBrowser(t, async tab => {
  const root = tempRoot(t);
  const { store, data } = mergedSession(root);
  const server = createProxy({ host: 'unused', destroy() {}, request() { assert.fail(); } }, () => {}, undefined, root);
  t.after(() => server.shutdown());
  const url = await listen(server);
  await tab.send('Emulation.setDeviceMetricsOverride', { width: 400, height: 640, deviceScaleFactor: 1, mobile: false });
  const filter = `#sessions?project=${encodeURIComponent(root)}`;
  await tab.open(new URL(`/_mc/ui${filter}`, url).href);
  const text = `document.querySelector('main').innerText`;
  const click = (label: string) => tab.evaluate(`[...document.querySelectorAll('main a,main button')].find(b => b.innerText === '${label}').click()`);
  await tab.wait(`${text}.includes('Review changes')`);
  await tab.evaluate(`{
    const fetch = window.fetch;
    window.fetch = (url, options) => {
      if (url !== '/_mc/api/sessions/review') return fetch(url, options);
      window.fetch = fetch;
      return new Promise((_, reject) => window.failDetail = () => reject(new TypeError()));
    };
  }`);
  await click('Review changes');
  const empty = `!document.querySelector('article svg')?.getClientRects().length && !document.querySelector('article .columns')?.getClientRects().length`;
  await tab.wait(`${text}.includes('Loading session') && !document.querySelector('article [role=alert]')?.innerText && ${empty}`);
  await tab.evaluate('window.failDetail()');
  await tab.wait(`${text}.includes('Could not refresh') && ${empty}`);
  const refresh = () => tab.evaluate(`document.dispatchEvent(new Event('visibilitychange'))`);
  await refresh();
  await tab.wait(`location.hash === '#sessions/review' && ${text}.includes('<em>Combined</em>')`);
  assert.equal(await tab.evaluate(`!document.querySelector('main em') && document.documentElement.scrollWidth <= innerWidth`), true);
  assert.equal(await tab.evaluate(`${text}.includes('next request')`), true);
  assert.equal(await tab.evaluate(`performance.getEntriesByType('resource').some(e => e.name.endsWith('/originals'))`), false);
  await click('Show original messages');
  await tab.wait(`${text}.includes('Original second')`);
  await tab.evaluate(`document.querySelector('[data-block="b3"]').focus()`);
  data.state.blocks[2]!.active = false;
  store.save(data);
  await refresh();
  await tab.wait(`${text}.includes('No active blocks.') && document.activeElement.matches('article details:not([open]) summary')`);
  data.state.blocks[2]!.active = true;
  store.save(data);
  await refresh();
  await tab.wait(`!${text}.includes('No active blocks.')`);
  await tab.evaluate(`document.querySelector('[aria-label="Show block b1"]').focus()`);
  await tab.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Enter', code: 'Enter' });
  await tab.wait(`${text}.includes('Summary b1')`);
  await click('b2');
  await tab.wait(`${text}.includes('Summary b2')`);
  await tab.evaluate(`document.querySelector('article details summary').click(); window.scrollTo(0,0)`);
  const { x, y, width } = await tab.evaluate(`document.querySelector('svg').getBoundingClientRect().toJSON()`) as { x: number; y: number; width: number };
  for (const [type, dx] of [['mousePressed', 80], ['mouseMoved', width * .6], ['mouseReleased', width * .6]] as const) {
    await tab.send('Input.dispatchMouseEvent', { type, x: x + dx, y: y + 100, button: 'left', clickCount: 1 });
  }
  await tab.wait(`${text}.includes('Reset zoom')`);
  await click('Show original messages');
  await tab.wait(`${text}.includes('Original second') && !${text}.includes('Original first')`);
  await tab.evaluate(`[...document.querySelectorAll('button')].find(b => b.innerText === 'Hide original messages').focus(); scrollTo(0,80)`);
  data.state.blocks[1]!.summary = 'Updated b2';
  store.save(data);
  await refresh();
  await tab.wait(`${text}.includes('Updated b2')`);
  assert.equal(await tab.evaluate(`${text}.includes('Reset zoom') && ${text}.includes('Original second') && scrollY === 80 &&
    document.querySelector('article details').open && document.activeElement.innerText === 'Hide original messages'`), true);
  await click('Reset zoom');
  const start = data.analysis.usage[0]!.at;
  data.analysis.usage = [{ at: start, value: 4567 }];
  store.save(data);
  await refresh();
  const slider = `document.querySelector('[role=slider]')`;
  await tab.wait(`${slider}.getAttribute('aria-valuemax') === '1' && ${text}.includes('Request #1')`);
  const marks = `document.querySelectorAll('svg [role=button]')`;
  assert.equal(await tab.evaluate(`${marks}.length`), 1);
  await tab.evaluate(`${marks}[0].dispatchEvent(new MouseEvent('click'))`);
  assert.equal(await tab.evaluate(`${text}.includes('Also folded at this request:')`), true);
  await click('b3');
  await tab.wait(`${text}.includes('Combined')`);
  await tab.evaluate(`document.querySelector('.chart div button').focus()`);
  data.analysis.folds[1]!.blockIds = [];
  store.save(data);
  await refresh();
  await tab.wait(`document.querySelectorAll('.chart div button').length === 1 && document.activeElement.innerText === 'b2'`);
  data.analysis.folds[1]!.blockIds = ['b3'];
  data.analysis.usage = Array.from({ length: 1200 }, (_, i) => ({ at: start + i * 1000, value: 123 + i }));
  store.save(data);
  await refresh();
  await tab.wait(`${text}.includes('Last 1200 requests')`);
  await tab.evaluate(`${slider}.focus()`);
  await tab.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Home', code: 'Home' });
  await tab.wait(`${slider}.getAttribute('aria-valuetext').includes('123 tokens')`);
  await tab.evaluate('scrollTo(0,0)');
  // Two markers closer than the old hit width must each own their side of the midpoint.
  const [a, b] = await tab.evaluate(`[...${marks}].map(m => m.querySelector('line').getBoundingClientRect().x)`) as [number, number];
  assert.ok(b > a && b - a < 8);
  for (const [dx, summary] of [[a * .75 + b * .25, 'Summary b1'], [a * .25 + b * .75, 'Combined']] as const) {
    await tab.evaluate(`document.elementFromPoint(${dx}, ${y + 100}).dispatchEvent(new MouseEvent('click', {bubbles:true}))`);
    await tab.wait(`${text}.includes('${summary}')`);
  }
  await click('Inspect files');
  await tab.wait(`location.hash.endsWith('/worker') && ${text}.includes('No samples yet.')`);
  await tab.evaluate('history.back()');
  await tab.wait(`${text}.includes('Combined')`);
  await click('Show original messages');
  await tab.wait(`${text}.includes('Original first')`);
  data.state.blocks[2]!.createdAt++;
  data.state.blocks[2]!.summary = 'Replacement block';
  store.save(data);
  await refresh();
  await tab.wait(`${text}.includes('Replacement block') && !${text}.includes('Original first')`);
  await tab.evaluate(`{
    const fetch = window.fetch;
    window.fetch = (url, options) => {
      if (!url.endsWith('/originals')) return fetch(url, options);
      window.fetch = fetch;
      window.pendingOriginal = options.signal;
      return new Promise(() => {});
    };
  }`);
  await click('Show original messages');
  await tab.wait(`window.pendingOriginal && !window.pendingOriginal.aborted`);
  rmSync(join(root, 'sessions', projectName(root), 'review'), { recursive: true });
  const replacement = mergedSession(root);
  replacement.data.state.blocks[2]!.createdAt = data.state.blocks[2]!.createdAt;
  replacement.store.save(replacement.data);
  await refresh();
  await tab.wait(`window.pendingOriginal.aborted && ${text}.includes('Combined') && ${text}.includes('Show original messages')`);
  await tab.evaluate('history.back()');
  await tab.wait(`location.hash === ${JSON.stringify(filter)} && document.querySelector('section a') && document.querySelector('select').value === ${JSON.stringify(root)}`);
  writeFileSync(join(root, 'sessions', projectName(root), 'review', 'state.json'), 'broken');
  await click('Review changes');
  await tab.wait(`${text}.includes('Could not read the saved session.')`);
  await click('Delete');
  await tab.evaluate(`document.querySelector('dialog .delete').click()`);
  await tab.wait(`${text}.includes('No sessions.')`);
}));
