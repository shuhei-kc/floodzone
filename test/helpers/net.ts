/** Small socket helpers for tests. */
import net from "node:net";

export async function waitFor(
  condition: () => boolean,
  what = "condition",
  timeoutMs = 5_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!condition()) {
    if (Date.now() > deadline) {
      throw new Error(`timed out waiting for ${what}`);
    }
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

export const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** One end of a TCP connection that records everything it sees. */
export class Peer {
  readonly chunks: Buffer[] = [];
  ended = false;
  closed = false;
  errors: Error[] = [];

  constructor(readonly socket: net.Socket) {
    socket.on("data", (chunk) => this.chunks.push(chunk));
    socket.on("end", () => {
      this.ended = true;
    });
    socket.on("close", () => {
      this.closed = true;
    });
    socket.on("error", (e) => this.errors.push(e));
  }

  get bytes(): Buffer {
    return Buffer.concat(this.chunks);
  }

  get text(): string {
    return this.bytes.toString("utf8");
  }

  write(data: string | Buffer): void {
    this.socket.write(data);
  }
}

/** A TCP server standing in for a CSA server. */
export class FakeServer {
  readonly peers: Peer[] = [];
  private readonly server: net.Server;

  private constructor() {
    this.server = net.createServer({ allowHalfOpen: true }, (socket) => {
      socket.setNoDelay(true);
      this.peers.push(new Peer(socket));
    });
  }

  static async start(): Promise<FakeServer> {
    const fake = new FakeServer();
    await new Promise<void>((resolve) => fake.server.listen(0, "127.0.0.1", resolve));
    return fake;
  }

  get port(): number {
    return (this.server.address() as net.AddressInfo).port;
  }

  async peer(index = 0): Promise<Peer> {
    await waitFor(() => this.peers.length > index, `server connection #${index}`);
    return this.peers[index] as Peer;
  }

  async close(): Promise<void> {
    for (const peer of this.peers) {
      peer.socket.destroy();
    }
    await new Promise<void>((resolve) => this.server.close(() => resolve()));
  }
}

/** Connects like the bridge does. */
export async function connectClient(port: number, allowHalfOpen = false): Promise<Peer> {
  // The bridge uses the default (allowHalfOpen: false): it closes when the peer does.
  const socket = net.connect({ host: "127.0.0.1", port, allowHalfOpen });
  socket.setNoDelay(true);
  const peer = new Peer(socket);
  await new Promise<void>((resolve, reject) => {
    socket.once("connect", resolve);
    socket.once("error", reject);
  });
  return peer;
}

/** A port on which nothing listens. */
export async function unusedPort(): Promise<number> {
  const server = net.createServer();
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as net.AddressInfo).port;
  await new Promise<void>((resolve) => server.close(() => resolve()));
  return port;
}
