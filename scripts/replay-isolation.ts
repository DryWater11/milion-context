// Preloaded ONLY in the reference child. Even with updates off it tries to
// refresh the model registry. Fail closed before DNS, including for fetch.
import { Server, Socket } from 'node:net';

const upstream = new URL(process.env.ACP_UPSTREAM!);
// eslint-disable-next-line @typescript-eslint/unbound-method -- Reflect.apply preserves the receiver
Socket.prototype.connect = new Proxy(Socket.prototype.connect, {
  apply(connect, socket, args: unknown[]) {
    const first = Array.isArray(args[0]) ? args[0][0] as unknown : args[0];
    const options = first as { host?: string; port?: number };
    if (options.host !== '127.0.0.1' || String(options.port) !== upstream.port) {
      throw new Error('Replay blocked a non-model connection');
    }
    return Reflect.apply(connect, socket, args) as Socket;
  },
});

// eslint-disable-next-line @typescript-eslint/unbound-method -- Reflect.apply preserves the receiver
Server.prototype.listen = new Proxy(Server.prototype.listen, {
  apply(listen, server: Server, args: unknown[]) {
    server.once('listening', () => {
      const addr = server.address();
      if (addr && typeof addr !== 'string' && String(addr.port) === process.env.ACP_PORT) process.send!('ready');
    });
    return Reflect.apply(listen, server, args) as Server;
  },
});
process.on('disconnect', () => process.exit());
