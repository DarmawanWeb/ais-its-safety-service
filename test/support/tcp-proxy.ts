import { connect, createServer, type Server, type Socket } from 'node:net';

/** A TCP proxy in front of a server whose link can be held (no data flows, sockets stay open). */
export interface TcpProxy {
  /** `nats://127.0.0.1:<port>` (the scheme of the target). */
  readonly url: string;
  /** Stops forwarding in both directions (what arrives is queued); connections stay open. */
  hold(): void;
  /** Forwards again, including what queued meanwhile. */
  release(): void;
  close(): Promise<void>;
}

/**
 * Starts a proxy to `target` (e.g. `nats://127.0.0.1:4222`): a held link is a
 * network partition the client cannot see (no FIN, no RST), as behind a
 * stalled load balancer or a dropped route.
 */
export async function startTcpProxy(target: string): Promise<TcpProxy> {
  const upstream = new URL(target);
  const sockets = new Set<Socket>();
  /** Chunks read while the link is held, per destination socket. */
  const queued = new Map<Socket, Buffer[]>();
  let held = false;
  const forward = (from: Socket, to: Socket) => {
    from.on('data', (chunk: Buffer) => {
      if (held) queued.get(to)?.push(chunk);
      else to.write(chunk);
    });
    from.on('close', () => to.destroy());
  };
  const server: Server = createServer((client) => {
    const server = connect(Number(upstream.port), upstream.hostname);
    for (const socket of [client, server]) {
      sockets.add(socket);
      queued.set(socket, []);
      socket.on('error', () => socket.destroy());
      socket.on('close', () => {
        sockets.delete(socket);
        queued.delete(socket);
      });
    }
    forward(client, server);
    forward(server, client);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (address === null || typeof address === 'string')
    throw new Error('The proxy has no TCP address');
  return {
    url: `${upstream.protocol}//127.0.0.1:${String(address.port)}`,
    hold() {
      held = true;
    },
    release() {
      held = false;
      for (const [socket, chunks] of queued) {
        for (const chunk of chunks.splice(0)) socket.write(chunk);
      }
    },
    async close() {
      for (const socket of sockets) socket.destroy();
      await new Promise<void>((resolve) => {
        server.close(() => {
          resolve();
        });
      });
    },
  };
}
