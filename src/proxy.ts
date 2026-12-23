import { createServer, type IncomingMessage } from 'node:http';
import { forwardedHeaders, maxHeaderSize, requestTarget, type Upstream } from './upstream.ts';

export interface Completion {
  time: string;
  method: string;
  path: string;
  requestClass: string | null;
  status: number | null;
  durationMs: number;
  bytesIn: number;
  bytesOut: number;
  outcome: 'complete' | 'client-abort' | 'upstream-error';
}

export function createProxy(upstream: Upstream, onComplete: (info: Completion) => void) {
  const server = createServer({ requestTimeout: 0, headersTimeout: 0, keepAliveTimeout: 0, maxHeaderSize });
  server.maxHeadersCount = 0;
  server.on('checkContinue', (req, res) => server.emit('request', req, res));
  server.on('checkExpectation', (req, res) => server.emit('request', req, res));
  server.on('request', (req, res) => {
    const time = new Date().toISOString();
    const start = performance.now();
    const requestClass = req.headers['x-claude-code-request-class'];
    let bytesIn = 0;
    let bytesOut = 0;
    let outgoing: ReturnType<Upstream['request']> | undefined;
    let reply: IncomingMessage | undefined;
    let failed = false;
    let completed = false;

    function cancel() {
      outgoing?.destroy();
      reply?.destroy();
    }

    function fail(error: Pick<NodeJS.ErrnoException, 'code'>) {
      if (completed || failed || res.destroyed || res.writableEnded) return;
      failed = true;
      cancel();
      if (res.headersSent) return res.destroy();
      const message = `Upstream ${upstream.host}: ${error.code ?? 'connection failed'}`;
      const body = JSON.stringify({ type: 'error', error: { type: 'api_error', message } });
      res.writeHead(502, { 'Content-Type': 'application/json' });
      if (req.method !== 'HEAD') bytesOut = Buffer.byteLength(body);
      res.end(body);
    }

    function complete() {
      if (completed) return;
      completed = true;
      if (req.readableEnded) req.socket.off('close', disconnect);
      if (!res.writableFinished) cancel();
      onComplete({
        time, method: req.method!, path: requestTarget(req).split('?')[0]!,
        requestClass: typeof requestClass === 'string' ? requestClass : null,
        status: res.headersSent ? res.statusCode : null, durationMs: performance.now() - start,
        bytesIn, bytesOut, outcome: failed ? 'upstream-error' : res.writableFinished ? 'complete' : 'client-abort',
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
    try {
      outgoing = upstream.request(req, (response) => {
        reply = response;
        response.on('error', fail);
        if (completed || res.destroyed || failed) return response.destroy();
        if (!response.statusCode || response.statusCode < 100) return fail({ code: 'HPE_INVALID_STATUS' });
        res.sendDate = false;
        res.writeHead(response.statusCode, response.statusMessage, forwardedHeaders(response));
        res.flushHeaders();
        response.on('data', (chunk: Buffer) => { bytesOut += chunk.length; });
        response.pipe(res);
      });
      outgoing.on('error', fail);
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
  return server;
}
