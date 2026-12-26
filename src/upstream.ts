import http, { type IncomingMessage } from 'node:http';
import https from 'node:https';

export const maxHeaderSize = 1024 * 1024;

const hop = ['connection', 'keep-alive', 'proxy-authenticate', 'proxy-authorization', 'proxy-connection',
  'te', 'trailer', 'transfer-encoding', 'upgrade'];

export function forwardedHeaders({ rawHeaders }: IncomingMessage, host?: string, without: string[] = []) {
  const drop = new Set([...hop, ...without]);
  for (let i = 0; i < rawHeaders.length; i += 2) {
    if (rawHeaders[i]!.toLowerCase() === 'connection') {
      for (const name of rawHeaders[i + 1]!.split(',')) drop.add(name.trim().toLowerCase());
    }
  }
  const headers: string[] = [];
  if (host) drop.add('host');
  for (let i = 0; i < rawHeaders.length; i += 2) {
    const name = rawHeaders[i]!;
    if (!drop.has(name.toLowerCase())) headers.push(name, rawHeaders[i + 1]!);
  }
  if (host) headers.push('Host', host);
  return headers;
}

export function requestTarget(req: IncomingMessage) {
  const target = req.url!.replace(/^[a-z][a-z\d+.-]*:\/\/[^/?]*/i, '');
  return target === '*' || target.startsWith('/') ? target : '/' + target;
}

export function createUpstream(base: URL, proxy?: URL) {
  if (proxy && !['http:', 'https:'].includes(proxy.protocol)) throw new Error('Expected an HTTP(S) proxy');
  const transport = base.protocol === 'https:' ? https : http;
  const agent = new transport.Agent({
    keepAlive: true,
    proxyEnv: proxy ? { HTTPS_PROXY: proxy.href, HTTP_PROXY: proxy.href } : {},
  });
  const prefix = base.pathname.replace(/\/$/, '');
  return {
    host: base.host,
    destroy: () => agent.destroy(),
    /** With `body`, sends that instead of the request's own stream; `plainReply` asks for a reply that is not encoded. */
    request(req: IncomingMessage, onReply: (reply: IncomingMessage) => void, body?: Buffer, plainReply = false, plainBody = false) {
      const headers = forwardedHeaders(req, base.host, [
        'x-mc-session', 'x-mc-cwd', 'x-mc-parent', 'x-mc-provider', ...(plainBody ? ['content-encoding'] : []),
        ...(body ? ['content-length', 'expect'] : []), ...(plainReply ? ['accept-encoding'] : [])]);
      if (body) headers.push('Content-Length', String(body.length));
      if (plainReply) headers.push('Accept-Encoding', 'identity');
      const target = requestTarget(req);
      let path = target === '*' ? target : prefix + target;
      if (!body && req.headers['transfer-encoding']) headers.push('Transfer-Encoding', 'chunked');
      // Node 24's HTTP proxy rewrite cannot read Host or add auth with raw header arrays.
      if (proxy && transport === http) {
        path = base.origin + (path === '*' ? '/' : path);
        if (proxy.username || proxy.password) {
          const auth = `${decodeURIComponent(proxy.username)}:${decodeURIComponent(proxy.password)}`;
          headers.push('Proxy-Authorization', `Basic ${Buffer.from(auth).toString('base64')}`);
        }
      }
      const outgoing = transport.request(base.origin, { agent, method: req.method, path, headers, maxHeaderSize }, onReply);
      outgoing.maxHeadersCount = 0;
      if (body) outgoing.end(body);
      return outgoing;
    },
  };
}

export type Upstream = ReturnType<typeof createUpstream>;
