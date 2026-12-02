// A TCP proxy on loopback, between a program and the embedded Postgres, that can be told to stop forwarding in both
// directions while keeping both sockets open: what a network that silently stops carrying packets looks like. Test-only.
//
// When it is "hung" nothing passes either way, and a socket that one side closes is NOT closed on the other side (a lost FIN):
// the database's own session stays where it is until the database lets it go by its own settings. `holdOn` hangs it at one chosen
// moment: when a chunk sent to the database contains a given text, either before that chunk is forwarded or just after it.
import net from 'node:net';

export interface ProxyConn {
  id: number;
  /** The program's side was closed by the program (a socket the program destroyed). */
  clientClosed: boolean;
  upstreamClosed: boolean;
}

export interface HangProxy {
  readonly port: number;
  /** Stops forwarding, both ways, for every connection, old and new. Sockets stay open. */
  hang(): void;
  /** Forwards again (what was dropped while hung stays dropped). */
  heal(): void;
  isHung(): boolean;
  /** Hangs once, the next time a chunk sent to the database contains this text. */
  holdOn(text: string, when: 'before' | 'after'): void;
  /**
   * Like holdOn('after'), but the proxy then STOPS READING from both sides (it does not drop what arrives, it does not read it), keeping both sockets open and
   * passing no close on. A database that is sending the program a large answer then blocks in its own send (state active, wait ClientWrite), as on a real
   * link that stopped acknowledging. Review 6's case B.
   */
  stallOn(text: string): void;
  /** How many chunks sent to the database so far contained this text, counted when they arrive at the proxy (also while hung or stalled). */
  seen(text: string): number;
  /** Resolves when a holdOn has fired. */
  fired(): boolean;
  conns(): ProxyConn[];
  /**
   * Closes HARD (a reset, not a goodbye) both sockets of every connection that has sent the database a chunk containing this text, and of no other:
   * the program sees its connection die under it while a statement is in flight, and the database's side is told too.
   */
  dropConnectionsThatSent(text: string): number;
  /** Ends every socket and the listener. Safe to call twice. */
  close(): Promise<void>;
}

export async function startHangProxy(targetPort: number): Promise<HangProxy> {
  let hung = false;
  let hold: { text: Buffer; when: 'before' | 'after' } | undefined;
  let didFire = false;
  let stall: Buffer | undefined;
  const arrivals: Buffer[] = [];
  let nextId = 1;
  const conns: ProxyConn[] = [];
  const sockets = new Set<net.Socket>();
  const pairs = new Map<number, { client: net.Socket; upstream: net.Socket; sent: Buffer[] }>();

  const server = net.createServer((client) => {
    const rec: ProxyConn = { id: nextId++, clientClosed: false, upstreamClosed: false };
    conns.push(rec);
    const upstream = net.connect({ host: '127.0.0.1', port: targetPort });
    sockets.add(client);
    sockets.add(upstream);
    const pair = { client, upstream, sent: [] as Buffer[] };
    pairs.set(rec.id, pair);
    client.on('error', () => undefined);
    upstream.on('error', () => undefined);

    client.on('data', (d: Buffer) => {
      arrivals.push(d);
      pair.sent.push(d);
      if (hung) return;
      if (stall !== undefined && d.includes(stall)) {
        stall = undefined;
        didFire = true;
        upstream.write(d);
        hung = true; // no close is passed on from here
        for (const s of sockets) s.pause();
        return;
      }
      if (hold !== undefined && d.includes(hold.text)) {
        const h = hold;
        hold = undefined;
        didFire = true;
        if (h.when === 'before') {
          hung = true;
          return;
        }
        upstream.write(d);
        hung = true;
        return;
      }
      upstream.write(d);
    });
    upstream.on('data', (d: Buffer) => {
      if (hung) return;
      client.write(d);
    });
    client.on('close', () => {
      rec.clientClosed = true;
      sockets.delete(client);
      // a lost FIN: while hung, the database's side is not told
      if (!hung) upstream.destroy();
    });
    upstream.on('close', () => {
      rec.upstreamClosed = true;
      sockets.delete(upstream);
      if (!hung) client.destroy();
    });
  });
  server.on('error', () => undefined);
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      server.off('error', reject);
      resolve();
    });
  });
  const port = (server.address() as net.AddressInfo).port;

  let closed = false;
  return {
    port,
    hang: () => {
      hung = true;
    },
    heal: () => {
      hung = false;
    },
    isHung: () => hung,
    stallOn: (text) => {
      stall = Buffer.from(text, 'latin1');
      didFire = false;
    },
    seen: (text) => {
      const needle = Buffer.from(text, 'latin1');
      return arrivals.filter((a) => a.includes(needle)).length;
    },
    holdOn: (text, when) => {
      hold = { text: Buffer.from(text, 'latin1'), when };
      didFire = false;
    },
    fired: () => didFire,
    dropConnectionsThatSent: (text) => {
      const needle = Buffer.from(text, 'latin1');
      let n = 0;
      for (const [id, p] of pairs) {
        if (!p.sent.some((b) => b.includes(needle))) continue;
        n++;
        pairs.delete(id);
        for (const sock of [p.client, p.upstream]) {
          if (typeof sock.resetAndDestroy === 'function') sock.resetAndDestroy();
          else sock.destroy();
        }
      }
      return n;
    },
    conns: () => conns,
    async close() {
      if (closed) return;
      closed = true;
      hung = false;
      for (const s of sockets) s.destroy();
      sockets.clear();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}
