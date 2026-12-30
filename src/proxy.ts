import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { control, loadPage, reserved } from './control.ts';
import { codexBody, labels, piSession } from './pi.ts';
import { responses } from './engine/responses.ts';
import { prepareResponseImages } from './engine/images.ts';
import { codexLoop } from './codex-loop.ts';
import { route, uncompressible } from './claude-code.ts';
import { dataRoot, openStore, requestDirectory, safe } from './store.ts';
import { sentContexts } from './engine/sent.ts';
import { scheduleExpiry } from './sessions.ts';
import { defaults, type Settings } from './settings.ts';
import { createEngine, type Body, type CodexBody, type Turn } from './engine/host.ts';
import { relayMessage, relayStream } from './loop.ts';
import { forwardedHeaders, maxHeaderSize, requestTarget, type Upstream } from './upstream.ts';

export interface Completion {
  time: string;
  method: string;
  path: string;
  requestClass: string | null;
  session?: string;
  status: number | null;
  durationMs: number;
  bytesIn: number;
  bytesOut: number;
  outcome: 'complete' | 'client-abort' | 'upstream-error' | 'stopped';
  /** Upstream requests made for this one, and the session's active blocks, when it went through the engine. */
  rounds?: number;
  blocks?: number;
  /** How the last Codex round got its connection, when it did not fail. */
  connection?: { reused: boolean; connectMs: number };
  network?: { code: string; phase: 'connect' | 'upload' | 'waiting' | 'response'; reused: boolean; elapsedMs: number;
    /** Whether the socket reported an error, or just ended. */
    closed: 'error' | 'end';
    /** Time until the tunnel and TLS were ready; missing if they never were. */
    connectMs?: number };
}

export function createProxy(upstream: Upstream, onComplete: (info: Completion) => void, warn: (message: string) => void = () => {}, root = dataRoot,
  config: Partial<Settings> | ((cwd: string, model: string) => Settings) = {}, onStop?: () => void, codex?: Upstream) {
  const page = loadPage();
  const engine = createEngine();
  const preparing = new Map<string, Promise<void>>();
  const active = new Map<string, { store: ReturnType<typeof openStore>; users: number }>();
  const warned = new Set<string>();
  function warnOnce(message: string) {
    if (!warned.has(message)) warn(message);
    warned.add(message);
  }
  const server = createServer({ requestTimeout: 0, headersTimeout: 0, keepAliveTimeout: 0, maxHeaderSize });
  const sent = sentContexts();
  server.once('listening', () => {
    const timer = setInterval(sent.sweep, 30_000).unref();
    server.once('close', () => clearInterval(timer));
  });
  const sessions = new Map<IncomingMessage, string>();
  const busy = (id: string) => [...sessions.values()].includes(id);
  if (typeof config === 'function') server.once('listening', () => {
    server.once('close', scheduleExpiry(root, () => config('', '').sessionExpiryDays, busy, warn, sent.drop));
  });
  let inFlight = 0;
  let stopping = false;
  function shutdown(res?: ServerResponse) {
    if (stopping) return;
    stopping = true;
    server.close();
    upstream.destroy();
    codex?.destroy();
    onStop?.();
    const close = () => server.closeAllConnections();
    if (!res) return close();
    // Flush the acknowledgement before tearing down the control socket.
    res.once('finish', close);
    res.once('close', close);
    setTimeout(close, 500).unref();
  }
  server.maxHeadersCount = 0;
  server.on('checkContinue', (req, res) => server.emit('request', req, res));
  server.on('checkExpectation', (req, res) => server.emit('request', req, res));
  server.on('request', (req, res) => {
    if (stopping) return req.socket.destroy();
    if (reserved(requestTarget(req))) return control(req, res, inFlight, shutdown, page, { root, pi: !!codex, busy, warn, config, sent });
    inFlight++;
    const time = new Date().toISOString();
    const start = performance.now();
    const path = requestTarget(req).split('?')[0]!;
    const isCodex = path === '/codex/responses';
    const destination = isCodex ? codex : upstream;
    const requestClass = req.headers['x-claude-code-request-class'];
    let bytesIn = 0;
    let bytesOut = 0;
    let outgoing: ReturnType<Upstream['request']> | undefined;
    let reply: IncomingMessage | undefined;
    let finishedReply: IncomingMessage | undefined;
    let failed = false;
    let network: Completion['network'];
    let roundStart = start;
    let connectMs: number | undefined;
    let receivedHeaders = false;
    let completed = false;
    let release: (() => void) | undefined;
    let stopped = false;
    let codexFailure: ((message: string) => string) | undefined;
    let engaged: { rounds: number; blocks: number } | undefined;

    function cancel() {
      outgoing?.destroy();
      reply?.destroy();
    }

    function fail(error: Pick<NodeJS.ErrnoException, 'code' | 'syscall'>) {
      if (completed || failed || res.destroyed || res.writableEnded) return;
      if (isCodex && engaged) {
        network = {
          code: error.code && /^[A-Z0-9_]{1,64}$/.test(error.code) ? error.code : 'UNKNOWN',
          phase: receivedHeaders ? 'response' : connectMs === undefined ? 'connect' : outgoing?.writableFinished ? 'waiting' : 'upload',
          reused: outgoing?.reusedSocket ?? false, elapsedMs: Math.round(performance.now() - roundStart),
          closed: error.syscall ? 'error' : 'end', ...(connectMs !== undefined && { connectMs }),
        };
        return stop(new Error(`Codex connection failed: ${error.code ?? 'stream interrupted'}`));
      }
      failed = true;
      cancel();
      if (res.headersSent) return res.destroy();
      answer(502, 'api_error', `Upstream ${destination!.host}: ${error.code ?? 'connection failed'}`);
    }

    function answer(status: number, type: string, message: string, headers: string[] = []) {
      sendJson(status, { type: 'error', error: { type, message } }, ['Content-Type', 'application/json', ...headers]);
    }

    function sendJson(status: number, value: unknown, headers = ['Content-Type', 'application/json']) {
      const body = JSON.stringify(value);
      res.writeHead(status, headers);
      if (req.method !== 'HEAD') bytesOut = Buffer.byteLength(body);
      res.end(body);
    }

    /** Our own failure: the request ends here instead of going on uncompressed. */
    function stop(error: unknown) {
      if (completed || failed || res.destroyed || res.writableEnded) return;
      stopped = true;
      cancel();
      const reason = `milion-context stopped this request: ${error instanceof Error ? error.message : String(error)}`;
      warn(reason);
      const message = isCodex ? reason.replace(/500|502|timeout|prompt is too long/gi, '[redacted]') : reason;
      // After a 400, Claude Code 2.1.354 tries a dozen variants of the request with features removed.
      if (!res.headersSent) return answer(409, 'invalid_request_error', message, ['x-should-retry', 'false']);
      if (codexFailure) return res.end(codexFailure(message));
      res.end(`event: error\ndata: ${JSON.stringify({ type: 'error', error: { type: 'invalid_request_error', message } })}\n\n`);
    }

    function complete() {
      if (completed) return;
      completed = true;
      inFlight--;
      const session = sessions.get(req);
      sessions.delete(req);
      release?.();
      if (req.readableEnded) req.socket.off('close', disconnect);
      if (!res.writableFinished) cancel();
      onComplete({
        time, method: req.method!, path,
        requestClass: typeof requestClass === 'string' ? requestClass : null,
        status: res.headersSent ? res.statusCode : null, durationMs: performance.now() - start,
        bytesIn, bytesOut, outcome: failed ? 'upstream-error' : stopped ? 'stopped' : res.writableFinished ? 'complete' : 'client-abort',
        ...(session && safe(session) ? { session: session.slice(0, 8) } : {}),
        ...engaged, ...(network ? { network } : isCodex && receivedHeaders && connectMs !== undefined && { connection: { reused: outgoing!.reusedSocket, connectMs } }),
      });
    }

    // A queued pipelined response may never get a socket or emit close.
    function disconnect() {
      if (!req.readableEnded) cancel();
      complete();
    }

    res.once('close', complete);
    res.on('error', () => res.destroy());
    req.socket.once('close', disconnect);
    req.once('end', () => {
      if (completed) req.socket.off('close', disconnect);
    });
    req.on('error', () => {
      cancel();
      res.destroy();
    });
    req.on('data', (chunk: Buffer) => { bytesIn += chunk.length; });

    function open(body?: Buffer, plainBody = false) {
      outgoing = destination!.request(req, relay, body, false, plainBody);
      outgoing.on('error', fail);
      return outgoing;
    }

    function relay(response: IncomingMessage) {
      if (!accept(response)) return;
      res.sendDate = false;
      res.writeHead(response.statusCode!, response.statusMessage, forwardedHeaders(response));
      res.flushHeaders();
      response.on('data', (chunk: Buffer) => { bytesOut += chunk.length; });
      response.pipe(res);
    }

    function accept(response: IncomingMessage) {
      reply = response;
      response.on('error', fail);
      if (completed || res.destroyed || failed) response.destroy();
      else if (!response.statusCode || response.statusCode < 100) fail({ code: 'HPE_INVALID_STATUS' });
      else return true;
      return false;
    }

    let capture: ((body: Body | CodexBody) => void) | undefined;

    /** One upstream request of a conversation. It never settles once the exchange is over. */
    function send(body: Body | CodexBody) {
      engaged!.rounds++;
      return new Promise<IncomingMessage>((resolve) => {
        if (completed) return;
        roundStart = performance.now();
        connectMs = undefined;
        receivedHeaders = false;
        outgoing = destination!.request(req, (response) => {
          receivedHeaders = true;
          if (accept(response)) resolve(response);
        }, Buffer.from(JSON.stringify(body)), true, isCodex);
        if (isCodex) outgoing.once('socket', socket => {
          const ready = () => { connectMs = Math.round(performance.now() - roundStart); };
          if (outgoing?.reusedSocket) ready();
          else if ('secureConnecting' in socket && socket.secureConnecting) socket.once('secureConnect', ready);
          else if (socket.connecting) socket.once('connect', ready);
          else ready();
        });
        outgoing.on('error', fail);
        capture?.(body);
      });
    }

    async function write(text: string) {
      if (completed || res.destroyed) return;
      bytesOut += Buffer.byteLength(text);
      if (res.write(text)) return;
      await new Promise<void>((resolve) => {
        const done = () => {
          res.off('drain', done);
          res.off('close', done);
          resolve();
        };
        res.on('drain', done);
        res.on('close', done);
      });
    }

    async function converse(key: string, session: string, agent?: string, cwd?: string, parent?: string) {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(chunk as Buffer);
      const raw = Buffer.concat(chunks);
      let claude: Turn | undefined;
      let turn;
      try {
        const decoded = isCodex ? codexBody(raw, req.headers) : undefined;
        if (decoded?.summary) {
          if (!completed && !res.destroyed) open(decoded.bytes);
          return;
        }
        const pi = decoded?.body;
        const body = pi ? undefined : JSON.parse(raw.toString()) as Body;
        const reason = body && uncompressible(body);
        if (reason) {
          warnOnce(`Forwarded unchanged: ${reason}`);
          open(raw);
          return;
        }
        if (completed) return;
        // Share the state and its commit cursor, never the upstream exchange.
        // Keep the two unvalidated header values distinct until openStore checks them.
        const id = JSON.stringify([session, agent]);
        const lane = !pi && (requestClass === 'side_reply' || requestClass === 'compaction') ? requestClass : undefined;
        // Keep request order across /compact without holding a live store over an await.
        const disconnected = () => completed || res.destroyed || req.socket.destroyed;
        const previous = preparing.get(id);
        const ready = Promise.withResolvers<void>();
        preparing.set(id, ready.promise);
        let project, settings;
        try {
          if (previous) await previous;
          if (disconnected()) return;
          if (typeof config === 'function') {
            const directory = cwd ?? requestDirectory(session, agent, body!, root);
            if (!directory) warnOnce('No working directory; using global config only.');
            settings = config(directory, String((pi ?? body!).model ?? ''));
          } else settings = { ...defaults, ...config };
          if (settings.images) project = pi ? await prepareResponseImages(pi.input, disconnected) : await engine.prepareImages(body!.messages, disconnected);
        } finally {
          ready.resolve();
          if (preparing.get(id) === ready.promise) preparing.delete(id);
        }
        if (disconnected()) return;
        const live = active.get(id);
        const info = pi ? piSession(pi, cwd!, parent) : body!;
        const entry = live?.store.reuse(info, !!lane) ? live : { store: openStore(session, agent, info, warn, root, !!lane), users: 0 };
        turn = pi ? engine.beginWith(responses, key, pi, entry.store, lane, project, settings)
          : (claude = engine.begin(key, body!, entry.store, lane, project, settings));
        const { sentParts } = turn;
        if (!lane) {
          const current = entry.store.folderCheck();
          capture = body => sent.save(key, current, body, sentParts, engaged!.rounds === 1);
        }
        active.set(id, entry);
        entry.users++;
        release = () => {
          if (--entry.users === 0 && active.get(id) === entry) active.delete(id);
        };
      } catch (error) {
        return stop(error);
      }
      engaged = { rounds: 0, blocks: turn.blocks() };
      const first = await send(turn.body);
      turn.response(first.statusCode!);
      if (first.statusCode !== 200) return relay(first);
      if (first.headers['content-encoding'] && first.headers['content-encoding'] !== 'identity') {
        return stop(new Error('upstream encoded a reply although asked not to'));
      }
      try {
        if (!claude || first.headers['content-type']?.startsWith('text/event-stream')) {
          res.sendDate = false;
          const start = () => res.writeHead(200, first.statusMessage, forwardedHeaders(first, undefined, ['content-length']));
          if (claude) {
            start().flushHeaders();
            await relayStream({ turn: claude, send, write }, first);
          } else {
            const onTerminal = () => {
              // The rest of the reply no longer matters: a failure or our own late close must not fail the request.
              finishedReply = reply;
              for (const stream of [reply, outgoing]) stream?.off('error', fail).on('error', () => {});
            };
            await codexLoop({ turn, send, onTerminal, onFailure: render => { codexFailure = render; }, write: text => {
              if (!res.headersSent && !res.destroyed) start();
              return write(text);
            } }, first);
          }
          res.end();
        } else {
          const { status, body: message } = await relayMessage({ turn: claude, send }, first);
          if (!completed && !failed) sendJson(status, message, [
            ...forwardedHeaders(reply!, undefined, ['content-length', 'content-type', 'content-encoding']), 'Content-Type', 'application/json']);
        }
        engaged.blocks = turn.blocks();
      } catch (error) {
        if (reply?.destroyed && !reply.complete && reply !== finishedReply) fail(error as NodeJS.ErrnoException);
        else stop(error);
      }
    }

    async function forwardCodex() {
      if (req.headers.upgrade?.toLowerCase() === 'websocket') return answer(426, 'invalid_request_error', 'Use HTTP for Codex');
      if (!codex) throw new Error('No Codex upstream configured');
      const { session, cwd, parent } = labels(req.headers);
      sessions.set(req, session);
      if (req.headers.expect) res.writeContinue();
      await converse(session, session, undefined, cwd, parent);
    }

    if (isCodex) {
      forwardCodex().catch(stop);
      return;
    }
    const decision = route(req.method!, path, req.headers);
    if ('key' in decision) {
      sessions.set(req, decision.session);
      if (req.headers.expect) res.writeContinue();
      converse(decision.key, decision.session, decision.agent).catch(stop);
      return;
    }
    if (decision.warning) warnOnce(`Forwarded unchanged: ${decision.warning}`);
    try {
      outgoing = open();
      if (req.headers.expect) {
        outgoing.once('continue', () => res.writeContinue());
        outgoing.flushHeaders();
      }
      req.pipe(outgoing);
    } catch (error) {
      fail(error as NodeJS.ErrnoException);
    }
  });
  server.timeout = 0;
  return Object.assign(server, { shutdown });
}
