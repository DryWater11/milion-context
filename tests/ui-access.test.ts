import assert from 'node:assert/strict';
import { once } from 'node:events';
import { request, type IncomingMessage } from 'node:http';
import type { AddressInfo } from 'node:net';
import { test } from 'node:test';
import { createProxy } from '../src/proxy.ts';
import { tempRoot } from './temp.ts';

test('only the local page can read the proxy, and it cannot stop it', async t => {
  const forwarded: string[] = [];
  const server = createProxy({
    host: 'unused', destroy() {}, request(req) { assert.fail(`Forwarded ${req.url}`); },
  }, info => forwarded.push(info.path), undefined, tempRoot(t));
  t.after(() => server.shutdown());
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const { port } = server.address() as AddressInfo;
  const host = `127.0.0.1:${port}`;
  const origin = `http://${host}`;
  const page = '/_mc/ui';
  const api = '/_mc/api/proxy';
  const direct = { 'Sec-Fetch-Site': 'none' };
  const local = { 'Sec-Fetch-Site': 'same-origin' };
  const data = { ...local, 'X-MC-Control': '1' };

  async function check(path: string, code: number, headers: Record<string, string | string[]>, method = 'GET') {
    const raw = Object.entries({ Host: host, ...headers }).flatMap(([key, value]) =>
      [value].flat().flatMap(item => [key, item]));
    const req = request({ hostname: '127.0.0.1', port, path, method, headers: raw, agent: false });
    req.end();
    const [res] = await once(req, 'response') as [IncomingMessage];
    assert.equal(res.statusCode, code, `${method} ${path} ${JSON.stringify(headers)}`);
    assert.equal(res.headers['access-control-allow-origin'], undefined);
    if (path.startsWith(page) || path === api) {
      assert.equal(res.headers['cache-control'], 'no-store');
      assert.equal(res.headers['x-content-type-options'], 'nosniff');
      assert.equal(res.headers['referrer-policy'], 'no-referrer');
      assert.equal(res.headers['cross-origin-resource-policy'], 'same-origin');
    }
    let body = '';
    res.setEncoding('utf8');
    res.on('data', (part: string) => { body += part; });
    await once(res, 'end');
    return { headers: res.headers, body };
  }

  const html = await check(page, 200, direct);
  assert.match(html.body, /milion-context/);
  assert.deepEqual(new Set(String(html.headers['content-security-policy']).split(/;\s*/)), new Set([
    "default-src 'none'", "script-src 'self'", "style-src 'self'", "connect-src 'self'", "img-src 'self'",
    "base-uri 'none'", "form-action 'none'", "frame-ancestors 'none'",
  ]));
  await check(page, 200, local);
  await check(`${page}/style.css`, 200, local);
  await check(`${page}/tsconfig.json`, 404, local);
  await check(`${page}/../control.ts`, 404, local);
  await check(page, 403, {});
  await check(page, 403, local, 'POST');
  const foreign: Record<string, string | string[]>[] = [{ Host: `example.org:${port}` }, { Host: [host, host] },
    { 'Sec-Fetch-Site': 'cross-site' }, { 'Sec-Fetch-Site': 'same-site' }];
  for (const extra of foreign) {
    await check(page, 403, { ...direct, ...extra });
    await check(`${page}/app.js`, 403, { ...local, ...extra });
    await check(api, 403, { ...data, ...extra });
  }
  const state = JSON.parse((await check(api, 200, data)).body) as Record<string, unknown>;
  assert.equal(state.port, port);
  assert.equal(state.inFlight, 0);
  assert.equal(typeof state.version, 'string');
  assert.equal(typeof state.uptime, 'number');
  await check(api, 200, { ...data, Host: `localhost:${port}`, Origin: `http://localhost:${port}` });
  await check(api, 403, local);
  await check(api, 403, { 'X-MC-Control': '1' });
  await check(api, 403, { ...data, ...direct });
  await check(api, 403, { ...data, Origin: `http://localhost:${port}` });
  await check(api, 403, data, 'POST');
  await check(api, 403, { ...data, Origin: 'https://example.org' }, 'POST');
  await check(api, 404, { ...data, Origin: origin }, 'POST');
  await check('/_mc/status', 403, data);
  await check('/_mc/stop', 403, { ...data, Origin: origin }, 'POST');
  assert.deepEqual(forwarded, []);
});
