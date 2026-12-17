/**
 * A scriptable CSA server for end-to-end tests. It speaks just enough of the
 * protocol for usi-csa-bridge to log in, agree, play and finish a game.
 */
import net from "node:net";
import { summaryText, type SummaryOptions } from "./csa.js";
import { waitFor } from "./net.js";

export type MockServerOptions = {
  /** Reply to LOGIN. */
  login?: "ok" | "incorrect";
  /** Send a Game_Summary this long after a successful login. Null: wait for match(). */
  matchAfterMs?: number | null;
  summary?: SummaryOptions;
  /** Send exactly this text instead of a generated summary. */
  rawSummary?: string;
};

export class MockConnection {
  readonly lines: string[] = [];
  loggedIn = false;
  agreed = false;
  started = false;
  finished = false;
  ended = false;
  closed = false;
  private buffer = "";

  constructor(
    readonly socket: net.Socket,
    private readonly server: MockCsaServer,
  ) {
    socket.setNoDelay(true);
    socket.on("data", (chunk) => {
      this.buffer += chunk.toString("utf8");
      for (;;) {
        const at = this.buffer.indexOf("\n");
        if (at < 0) {
          break;
        }
        const line = this.buffer.slice(0, at);
        this.buffer = this.buffer.slice(at + 1);
        this.lines.push(line);
        this.onLine(line);
      }
    });
    socket.on("end", () => {
      this.ended = true;
      socket.end();
    });
    socket.on("close", () => {
      this.closed = true;
    });
    socket.on("error", () => {});
  }

  send(text: string): void {
    if (!this.socket.destroyed && this.socket.writable) {
      this.socket.write(text);
    }
  }

  get gameId(): string {
    return this.server.options.summary?.gameId ?? `${this.server.name}+test+black+white+1`;
  }

  /** Offers a game now. */
  match(): void {
    this.send(this.summary());
  }

  summary(): string {
    return (
      this.server.options.rawSummary ??
      summaryText({ ...this.server.options.summary, gameId: this.gameId })
    );
  }

  /** Ends the running game, e.g. finish("#TIME_UP", "#WIN"). */
  finish(reason: string, result: string): void {
    this.finished = true;
    this.send(`${reason}\n${result}\n`);
  }

  private onLine(line: string): void {
    if (line.startsWith("LOGIN ")) {
      if (this.server.options.login === "incorrect") {
        this.send("LOGIN:incorrect\n");
        return;
      }
      this.loggedIn = true;
      this.send(`LOGIN:${line.split(" ")[1] ?? "x"} OK\n`);
      const delay = this.server.options.matchAfterMs;
      if (delay !== null && delay !== undefined) {
        setTimeout(() => this.match(), delay);
      }
    } else if (line.startsWith("AGREE")) {
      this.agreed = true;
      this.started = true;
      this.send(`START:${this.gameId}\n`);
    } else if (line === "%TORYO") {
      this.finished = true;
      this.send("%TORYO,T1\n#RESIGN\n#LOSE\n");
    } else if (/^[+-][0-9]{4}[A-Z]{2}/.test(line)) {
      this.send(`${line.split(",")[0]},T1\n`);
    }
  }
}

export class MockCsaServer {
  readonly connections: MockConnection[] = [];
  private readonly server: net.Server;

  private constructor(
    readonly name: string,
    public options: MockServerOptions,
  ) {
    this.server = net.createServer({ allowHalfOpen: true }, (socket) => {
      this.connections.push(new MockConnection(socket, this));
    });
  }

  static async start(name: string, options: MockServerOptions = {}): Promise<MockCsaServer> {
    const mock = new MockCsaServer(name, options);
    await new Promise<void>((resolve) => mock.server.listen(0, "127.0.0.1", resolve));
    return mock;
  }

  get port(): number {
    return (this.server.address() as net.AddressInfo).port;
  }

  /** The n-th connection, once it has logged in. */
  async connection(index = 0, timeoutMs = 15_000): Promise<MockConnection> {
    await waitFor(
      () => this.connections[index]?.loggedIn === true,
      `${this.name}: login on connection #${index}`,
      timeoutMs,
    );
    return this.connections[index] as MockConnection;
  }

  /** All LOGIN lines received so far. */
  get logins(): string[] {
    return this.connections.flatMap((c) => c.lines.filter((l) => l.startsWith("LOGIN ")));
  }

  async close(): Promise<void> {
    for (const c of this.connections) {
      c.socket.destroy();
    }
    await new Promise<void>((resolve) => this.server.close(() => resolve()));
  }
}
