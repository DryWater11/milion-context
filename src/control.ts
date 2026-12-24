import type { IncomingMessage, ServerResponse } from 'node:http';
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

export function control(req: IncomingMessage, res: ServerResponse, inFlight: number, stop: (res: ServerResponse) => void) {
  const { headers, method, url } = req;
  const port = req.socket.localPort;
  function reply(status: number, body: object = {}) {
    res.writeHead(status, { 'Content-Type': 'application/json', Connection: 'close' });
    res.end(JSON.stringify(body));
  }
  if (headers['x-mc-control'] !== '1' || 'origin' in headers || 'sec-fetch-site' in headers ||
      req.headersDistinct.host?.length !== 1 || ![`127.0.0.1:${port}`, `localhost:${port}`].includes(headers.host!)) {
    return reply(403);
  }
  if (method === 'GET' && url === '/_mc/status') {
    return reply(200, { name: 'milion-context', version: manifest.version, pid: process.pid, startedAt, uptime: process.uptime(), inFlight });
  }
  if (method === 'POST' && url === '/_mc/stop') {
    if (headers['x-mc-pid'] !== String(process.pid) || headers['x-mc-started-at'] !== startedAt) return reply(412);
    if (inFlight && headers['x-mc-force'] !== '1') return reply(409, { inFlight });
    stop(res);
    return reply(200);
  }
  reply(404);
}
