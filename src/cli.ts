#!/usr/bin/env node
import { format, parseArgs } from 'node:util';
import manifest from '../package.json' with { type: 'json' };
import { createConfig, UsageError } from './config.ts';
import { connect, connectPi } from './connect.ts';
import { openUI, start, stop } from './lifetime.ts';
import { createLogs } from './logs.ts';
import { createProxy } from './proxy.ts';
import { deleteSession, listSessions } from './sessions.ts';
import { reportStatus } from './status.ts';
import { createUpstream, type Upstream } from './upstream.ts';

const usage = 'usage: mc --version | mc (on | off) [--global | pi] | mc status | mc ui | mc sessions [--all] | mc sessions delete <id> [--force] | mc start | mc stop [--force] | mc serve [--port n] [--upstream url] [--codex-upstream url] [--upstream-proxy url] | mc config ...';
const configUsage = 'usage: mc config [--model id] | mc config (set key value | unset key) [--global] [--model key]';

function usageError(message: string) {
  console.error(message);
  process.exitCode = 2;
}

function configure(args: string[]) {
  let values, positionals;
  try {
    ({ values, positionals } = parseArgs({ args, allowPositionals: true, options: {
      global: { type: 'boolean' },
      model: { type: 'string' },
    } }));
  } catch {
    return usageError(configUsage);
  }
  if (values.model === '') return usageError(configUsage);
  const config = createConfig();
  const [action, key, value] = positionals;
  if (!positionals.length && !values.global) {
    console.log(config.show(process.cwd(), values.model));
  } else if (key && ((action === 'set' && positionals.length === 3) || (action === 'unset' && positionals.length === 2))) {
    config.edit(process.cwd(), key, value, values.global ?? false, values.model);
  } else {
    usageError(configUsage);
  }
}

function httpUrl(value: string) {
  const url = URL.parse(value);
  return url && (url.protocol === 'http:' || url.protocol === 'https:') ? url : null;
}

function serve(args: string[]) {
  let values;
  try {
    ({ values } = parseArgs({ args, options: {
      port: { type: 'string' },
      upstream: { type: 'string', default: 'https://api.anthropic.com' },
      'codex-upstream': { type: 'string', default: 'https://chatgpt.com/backend-api' },
      'upstream-proxy': { type: 'string' },
    } }));
  } catch {
    return usageError(usage);
  }
  const config = createConfig();
  const settings = config.global();
  const port = values.port === undefined ? settings.port : Number(values.port);
  if (values.port !== undefined && (!/^\d+$/.test(values.port) || port > 65535)) {
    return usageError('--port must be an integer from 0 to 65535');
  }
  const base = httpUrl(values.upstream);
  if (!base) return usageError('--upstream must be an HTTP or HTTPS URL');
  const codexBase = httpUrl(values['codex-upstream']);
  if (!codexBase) return usageError('--codex-upstream must be an HTTP or HTTPS URL');
  const proxyUrl = values['upstream-proxy'] ?? settings.upstreamProxy;
  const proxy = proxyUrl === undefined ? undefined : httpUrl(proxyUrl);
  if (proxy === null) return usageError('--upstream-proxy must be an HTTP or HTTPS URL');

  let upstream: Upstream, codex: Upstream;
  try {
    upstream = createUpstream(base, proxy);
    codex = createUpstream(codexBase, proxy);
  } catch {
    return usageError('Invalid upstream or upstream proxy configuration');
  }
  const logs = process.env.MC_BACKGROUND === '1' ? createLogs() : undefined;
  if (logs) process.on('uncaughtExceptionMonitor', (error: unknown) => {
    logs.warn(`Uncaught exception: ${error instanceof Error ? error.stack ?? error.message : String(error)}`);
  });
  const server = createProxy(upstream, logs?.complete ?? (info => console.log(JSON.stringify(info))),
    logs?.warn ?? (message => console.error(message)), undefined, config.resolve, () => {
      // The agent doesn't track sockets still waiting for CONNECT.
      setTimeout(() => process.exit(0), 1000).unref();
    }, codex);
  server.on('error', (error: NodeJS.ErrnoException) => {
    console.error(`Cannot listen on port ${port}: ${error.code === 'EADDRINUSE' ? 'address already in use' : error.code}`);
    process.exitCode = 1;
  });
  server.listen(port, '127.0.0.1', () => {
    const address = server.address();
    if (!address || typeof address === 'string') return;
    console.error(`Listening on http://${address.address}:${address.port} upstream=${base.host} proxy=${proxy?.host ?? 'direct'}`);
    if (logs) {
      // mc start closes our stderr once we answer. A later write there, such as a kernel warning, must not end the proxy.
      process.stderr.on('error', () => {});
      for (const method of ['log', 'info', 'warn', 'error', 'debug'] as const) {
        console[method] = (...args: unknown[]) => { logs.warn(format(...args)); };
      }
    }
  });
  process.on('SIGINT', () => server.shutdown());
  process.on('SIGTERM', () => server.shutdown());
}

const [command, ...args] = process.argv.slice(2);
try {
  if (command === '--version' && !args.length) {
    console.log(manifest.version);
  } else if (command === 'status' && !args.length) {
    process.exitCode = await reportStatus();
  } else if (command === 'sessions') {
    if (!args.length || (args.length === 1 && args[0] === '--all')) {
      console.log(await listSessions(args.length > 0));
    } else if (args[0] === 'delete' && (args.length === 2 || (args.length === 3 && args[2] === '--force'))) {
      console.log(await deleteSession(args[1]!, args.length === 3));
    } else usageError(usage);
  } else if (command === 'ui' && !args.length) {
    await openUI(createConfig().global().port);
  } else if (command === 'start' && !args.length) {
    await start(createConfig().global().port);
  } else if (command === 'stop' && (!args.length || (args.length === 1 && args[0] === '--force'))) {
    await stop(createConfig().global().port, args.length > 0);
  } else if ((command === 'on' || command === 'off') && args.length === 1 && args[0] === 'pi') {
    connectPi(command);
  } else if ((command === 'on' || command === 'off') && (!args.length || (args.length === 1 && args[0] === '--global'))) {
    await connect(command, args.length > 0);
  } else if (command === 'serve') {
    serve(args);
  } else if (command === 'config') {
    configure(args);
  } else {
    usageError(usage);
  }
} catch (error) {
  const message = error instanceof Error ? error.message : 'Command failed';
  console.error(command === 'start' ? message.replace(/[\r\n]+/g, ' ').slice(0, 500) : message);
  process.exitCode = command === 'start' || error instanceof UsageError ? 2 : 1;
}
