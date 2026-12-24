#!/usr/bin/env node
import { parseArgs } from 'node:util';
import manifest from '../package.json' with { type: 'json' };
import { createProxy } from './proxy.ts';
import { createUpstream, type Upstream } from './upstream.ts';

const usage = 'usage: mc --version | mc serve [--port n] [--upstream url] [--upstream-proxy url]';

function usageError(message: string) {
  console.error(message);
  process.exitCode = 2;
}

function httpUrl(value: string) {
  const url = URL.parse(value);
  return url && (url.protocol === 'http:' || url.protocol === 'https:') ? url : null;
}

function serve(args: string[]) {
  let values;
  try {
    ({ values } = parseArgs({ args, options: {
      port: { type: 'string', default: '17980' },
      upstream: { type: 'string', default: 'https://api.anthropic.com' },
      'upstream-proxy': { type: 'string' },
    } }));
  } catch {
    return usageError(usage);
  }
  const port = Number(values.port);
  if (!/^\d+$/.test(values.port) || port > 65535) return usageError('--port must be an integer from 0 to 65535');
  const base = httpUrl(values.upstream);
  if (!base) return usageError('--upstream must be an HTTP or HTTPS URL');
  const proxy = values['upstream-proxy'] === undefined ? undefined : httpUrl(values['upstream-proxy']);
  if (proxy === null) return usageError('--upstream-proxy must be an HTTP or HTTPS URL');

  let upstream: Upstream;
  try {
    upstream = createUpstream(base, proxy);
  } catch {
    return usageError('Invalid upstream or upstream proxy configuration');
  }
  const server = createProxy(upstream, info => console.log(JSON.stringify(info)), message => console.error(message));
  server.on('error', (error: NodeJS.ErrnoException) => {
    console.error(`Cannot listen on port ${port}: ${error.code === 'EADDRINUSE' ? 'address already in use' : error.code}`);
    process.exitCode = 1;
  });
  server.listen(port, '127.0.0.1', () => {
    const address = server.address();
    if (!address || typeof address === 'string') return;
    console.error(`Listening on http://${address.address}:${address.port} upstream=${base.host} proxy=${proxy?.host ?? 'direct'}`);
  });
  function stop() {
    server.close();
    server.closeAllConnections();
    upstream.destroy();
    // The agent doesn't track sockets still waiting for CONNECT.
    setTimeout(() => process.exit(0), 1000).unref();
  }
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
}

const args = process.argv.slice(2);
if (args.length === 1 && args[0] === '--version') {
  console.log(manifest.version);
} else if (args[0] === 'serve') {
  serve(args.slice(1));
} else {
  usageError(usage);
}
