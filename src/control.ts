import { readFileSync } from 'node:fs';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { connectedProjects } from './connect.ts';
import { object } from './config.ts';
import { readLogs } from './logs.ts';
import { hash } from './store.ts';
import { configProjects, deleteSession, readSessions, refusals, sessionIds } from './sessions.ts';
import type { sentContexts } from './engine/sent.ts';
import { detail, type Config } from './detail.ts';
import manifest from '../package.json' with { type: 'json' };

// Reserve aliases too, but only dispatch the literal endpoints. Never normalize forwarded URLs.
export function reserved(target: string) {
  let path = target.split(/[?#]/, 1)[0]!;
  for (let depth = 0; depth < 8; depth++) {
    let level = 0;
    for (const part of path.split(/[/\\]/)) {
      if (!part || part === '.') continue;
      if (part === '..') level = Math.max(0, level - 1);
      else if (!level && /^_mc(?:[?#]|$)/.test(part)) return true;
      else level++;
    }
    if (!/%[\da-f]{2}/i.test(path)) return false;
    path = path.replace(/%([\da-f]{2})/gi, (_, hex: string) => String.fromCharCode(parseInt(hex, 16)));
  }
  return true;
}

const startedAt = new Date(Date.now() - process.uptime() * 1000).toISOString();

export function loadPage() {
  const files = new Map<string, { type: string; body: Buffer }>();
  for (const [name, type] of Object.entries({
    'index.html': 'text/html', 'style.css': 'text/css', 'app.js': 'text/javascript', 'icon.svg': 'image/svg+xml',
    'chart.js': 'text/javascript', 'chart.css': 'text/css', 'detail.js': 'text/javascript', 'config.js': 'text/javascript', 'logs.js': 'text/javascript',
  })) {
    const path = name === 'index.html' ? '/_mc/ui' : `/_mc/ui/${name}`;
    files.set(path, { type, body: readFileSync(new URL(`./ui/${name}`, import.meta.url)) });
  }
  return files;
}

export function control(req: IncomingMessage, res: ServerResponse, inFlight: number, stop: (res: ServerResponse) => void,
  files?: ReturnType<typeof loadPage>, sessions?: { root: string; pi?: boolean; config: Config; sent: ReturnType<typeof sentContexts>; busy: (id: string) => boolean; warn: (message: string) => void }) {
  const { headers, method, url = '' } = req;
  const port = req.socket.localPort;
  function reply(status: number, body: object = {}) {
    res.writeHead(status, { 'Content-Type': 'application/json', Connection: 'close' });
    res.end(JSON.stringify(body));
  }
  const page = url === '/_mc/ui' || url.startsWith('/_mc/ui/');
  const api = url.startsWith('/_mc/api/');
  if (page || api) {
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('Cross-Origin-Resource-Policy', 'same-origin');
  }
  if (req.headersDistinct.host?.length !== 1 || ![`127.0.0.1:${port}`, `localhost:${port}`].includes(headers.host!)) {
    return reply(403);
  }
  const site = headers['sec-fetch-site'];
  if (page) {
    if (method !== 'GET' || (site !== 'none' && site !== 'same-origin')) return reply(403);
    const file = files?.get(url);
    if (!file) return reply(404);
    res.setHeader('Content-Security-Policy', "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; " +
      "img-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'");
    res.writeHead(200, { 'Content-Type': `${file.type}; charset=utf-8` });
    res.end(file.body);
    return;
  }
  if (headers['x-mc-control'] !== '1') return reply(403);
  if (api) {
    if (site !== 'same-origin' || ((method !== 'GET' || 'origin' in headers) && headers.origin !== `http://${headers.host}`)) {
      return reply(403);
    }
    if (method === 'GET' && url === '/_mc/api/proxy') {
      return reply(200, { version: manifest.version, port, uptime: process.uptime(), inFlight });
    }
    if (sessions && ((method === 'GET' && /^\/_mc\/api\/config(?:\?|$)/.test(url)) || (method === 'POST' && url === '/_mc/api/config'))) {
      const { root, config } = sessions;
      if (typeof config !== 'function' || !config.page) return reply(404, { scopes: [] });
      const settings = config.page;
      void (async () => {
        const query = new URLSearchParams(url.split('?')[1]);
        let scope = query.get('scope') ?? 'global', model = query.get('model') ?? '';
        let change;
        if (method === 'POST') {
          let raw = '';
          req.setEncoding('utf8');
          for await (const chunk of req) {
            raw += String(chunk);
            if (raw.length > 65536) return reply(413);
          }
          let data: unknown;
          try { data = JSON.parse(raw); } catch { return reply(400); }
          if (!object(data) || typeof data.scope !== 'string' || typeof data.key !== 'string' || typeof data.version !== 'string' ||
            (data.model !== undefined && typeof data.model !== 'string') ||
            (data.unset === true ? 'value' in data : data.unset !== undefined || typeof data.value !== 'string')) return reply(400);
          scope = data.scope;
          model = data.model ?? '';
          change = { key: data.key, version: data.version, ...(typeof data.value === 'string' && { value: data.value }) };
        }
        const { roots, incomplete } = await configProjects(root, await connectedProjects(root));
        const paths = new Map([['global', '']]);
        for (const project of [...roots].sort()) paths.set(hash(process.platform === 'win32' ? project.toLowerCase() : project), project);
        const scopes = [...paths].map(([id, path]) => ({ id, name: path || 'Global' }));
        const cwd = paths.get(scope);
        if (cwd === undefined) return reply(incomplete ? 503 : 404, { scopes, incomplete });
        const { status, body } = await settings(cwd, model, change);
        reply(status, { scopes, incomplete, ...body });
      })().catch(() => reply(500));
      return;
    }
    if (sessions && method === 'GET' && /^\/_mc\/api\/logs(?:\?|$)/.test(url)) {
      const query = new URLSearchParams(url.split('?')[1]);
      void readLogs(sessions.root, query, () => res.destroyed).then(page => {
        if (!res.destroyed) reply(200, { ...page, ids: sessionIds(sessions.root), foreground: process.env.MC_BACKGROUND !== '1' });
      }).catch(() => reply(500));
      return;
    }
    if (sessions && method === 'GET' && url === '/_mc/api/sessions') {
      if (process.platform === 'win32') res.setHeader('X-MC-Ignore-Project-Case', '1');
      void readSessions(sessions.root).then(rows => reply(200, rows.map(row =>
        ({ ...row, cwd: undefined, active: sessions.busy(row.id) }))), () => reply(500));
      return;
    }
    const sent = /^\/_mc\/api\/sessions\/([\w-]{1,128}(?:\/[\w-]{1,128})?)\/sent\/context(?:\/(\d+))?(?:\?version=([a-f0-9-]{36}))?$/.exec(url);
    if (sessions && method === 'GET' && sent) {
      void sessions.sent.read(sent[1]!, sent[2], sent[3]).then(result => {
        if (result === null) reply(204);
        else reply(200, result);
      }, () => reply(500));
      return;
    }
    const path = /^\/_mc\/api\/sessions\/([\w-]{1,128})(?:\/([\w-]{1,128}))?(?:\/blocks\/(b\d+)\/originals)?(?:\?version=([a-f0-9]{64}))?$/.exec(url);
    if (sessions && method === 'GET' && path) {
      void detail(sessions.root, sessions.config, () => res.destroyed, path[1]!, path[2], path[3], path[4]).then(result => {
        if (res.destroyed) return;
        if (result === undefined) return reply(404);
        if (result === null) return reply(204);
        if (result instanceof Uint8Array) {
          res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' });
          res.end(result);
        } else reply(200, result);
      }, () => reply(500));
      return;
    }
    const match = /^\/_mc\/api\/sessions\/([a-zA-Z0-9_-]{1,128})(\?confirm=1)?$/.exec(url);
    if (sessions && method === 'DELETE' && match) {
      void deleteSession(match[1]!, !!match[2], { ...sessions, removed: sessions.sent.drop }).then(() => reply(200), (error: unknown) => {
        const reason = refusals.get(error);
        reply(reason === 'missing' ? 404 : reason ? 409 : 500, { reason });
      });
      return;
    }
    return reply(404);
  }
  if ('origin' in headers || 'sec-fetch-site' in headers) return reply(403);
  if (method === 'GET' && url === '/_mc/status') {
    return reply(200, { name: 'milion-context', version: manifest.version, ui: true, pi: sessions?.pi === true, pid: process.pid, startedAt, uptime: process.uptime(), inFlight });
  }
  if (method === 'POST' && url === '/_mc/stop') {
    if (headers['x-mc-pid'] !== String(process.pid) || headers['x-mc-started-at'] !== startedAt) return reply(412);
    if (inFlight && headers['x-mc-force'] !== '1') return reply(409, { inFlight });
    stop(res);
    return reply(200);
  }
  reply(404);
}
