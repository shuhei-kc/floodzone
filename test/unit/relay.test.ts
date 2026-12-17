import { randomBytes } from "node:crypto";
import { afterEach, describe, expect, it } from "vitest";
import type { Phase } from "../../src/csa-observer.js";
import { Relay, type CloseCause, type RelayOptions } from "../../src/relay.js";
import { summaryText } from "../helpers/csa.js";
import { connectClient, FakeServer, type Peer, sleep, unusedPort, waitFor } from "../helpers/net.js";

const GAME_ID = "wdoor+floodgate-300-10F+black+white+20261218093000";
const LOGIN = "LOGIN me floodgate-300-10F,secret\n";

type Setup = {
  server: FakeServer;
  relay: Relay;
  client: Peer;
  upstream: Peer;
  phases: Phase[];
  closed: CloseCause[];
  guardRejected: string[];
  observerErrors: unknown[];
  races: number;
};

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) {
    await cleanup();
  }
});

function track(relay: Relay) {
  const record = {
    phases: [] as Phase[],
    closed: [] as CloseCause[],
    guardRejected: [] as string[],
    observerErrors: [] as unknown[],
    races: 0,
  };
  relay.on("phase", (phase) => record.phases.push(phase));
  relay.on("closed", (cause) => record.closed.push(cause));
  relay.on("guardRejected", (reason) => record.guardRejected.push(reason));
  relay.on("observerError", (e) => record.observerErrors.push(e));
  relay.on("cutRace", () => {
    record.races += 1;
  });
  return record;
}

async function setup(
  overrides: Partial<RelayOptions> = {},
  clientHalfOpen = false,
): Promise<Setup> {
  const server = await FakeServer.start();
  cleanups.push(() => server.close());
  const relay = new Relay({
    upstreamHost: "127.0.0.1",
    upstreamPort: server.port,
    connectTimeoutMs: 2_000,
    keepAliveInitialDelayMs: 10_000,
    summaryGuard: true,
    cutDrainMs: 300,
    lingerMs: 300,
    ...overrides,
  });
  const record = track(relay);
  const port = await relay.listen();
  cleanups.push(() => relay.closeListener());
  const client = await connectClient(port, clientHalfOpen);
  cleanups.push(() => {
    client.socket.destroy();
  });
  client.write(LOGIN); // Sent immediately, like the bridge does.
  const upstream = await server.peer();
  await waitFor(() => upstream.text === LOGIN, "LOGIN at the server");
  const result: Setup = { server, relay, client, upstream, ...record };
  // `races` is a number and was copied; keep it live.
  Object.defineProperty(result, "races", { get: () => record.races });
  return result;
}

/** Writes `data` in randomly sized pieces with pauses, to exercise chunk boundaries. */
async function writeInPieces(peer: Peer, data: Buffer, maxPiece: number): Promise<void> {
  let at = 0;
  while (at < data.length) {
    const size = 1 + Math.floor(Math.random() * maxPiece);
    peer.write(data.subarray(at, at + size));
    at += size;
    if (Math.random() < 0.3) {
      await sleep(1);
    }
  }
}

async function toWaiting(s: Setup): Promise<void> {
  s.upstream.write("LOGIN:me OK\n");
  await waitFor(() => s.relay.phase === "WAITING", "WAITING");
  await waitFor(() => s.client.text === "LOGIN:me OK\n", "login reply at the client");
}

async function toPlaying(s: Setup): Promise<string> {
  await toWaiting(s);
  s.upstream.write(summaryText());
  await waitFor(() => s.client.text.endsWith("END Game_Summary\n"), "summary at the client");
  s.client.write(`AGREE ${GAME_ID}\n`);
  await waitFor(() => s.upstream.text.endsWith(`AGREE ${GAME_ID}\n`), "AGREE at the server");
  s.upstream.write(`START:${GAME_ID}\n`);
  await waitFor(() => s.relay.phase === "PLAYING", "PLAYING");
  return "LOGIN:me OK\n" + summaryText() + `START:${GAME_ID}\n`;
}

describe("forwarding", () => {
  it("delivers a whole game byte for byte in both directions, whatever the chunking", async () => {
    const s = await setup();
    const down =
      "LOGIN:me OK\n\n" +
      summaryText() +
      `START:${GAME_ID}\n` +
      Array.from({ length: 200 }, (_, i) => `${i % 2 === 0 ? "+" : "-"}7776FU,T${i % 7}\n`).join("") +
      "#RESIGN\n#WIN\n";
    const up =
      `AGREE ${GAME_ID}\n` +
      Array.from({ length: 100 }, (_, i) => `+7776FU,'* ${i} +2726FU -8384FU\n`).join("") +
      "\n%TORYO\n";
    await Promise.all([
      writeInPieces(s.upstream, Buffer.from(down), 40),
      writeInPieces(s.client, Buffer.from(up), 40),
    ]);
    await waitFor(() => s.client.bytes.length === down.length, "all bytes at the client");
    await waitFor(() => s.upstream.bytes.length === LOGIN.length + up.length, "all bytes at the server");
    expect(s.client.text).toBe(down);
    expect(s.upstream.text).toBe(LOGIN + up);
    expect(s.phases).toEqual(["WAITING", "OFFERED", "PLAYING", "GAME_OVER"]);
    expect(s.relay.gameInfo).toMatchObject({ gameId: GAME_ID, result: "WIN", moves: 200 });
    expect(s.relay.bytesDown).toBe(down.length);
    expect(s.relay.bytesUp).toBe(LOGIN.length + up.length);
    expect(s.observerErrors).toEqual([]);
  });

  it("keeps forwarding arbitrary bytes even when the observer gives up", async () => {
    const s = await setup({ summaryGuard: false });
    // No line ends: the observer's line buffer overflows on purpose.
    const down = Buffer.from(randomBytes(200_000).map((b) => (b === 10 || b === 13 ? 1 : b)));
    const up = randomBytes(100_000);
    await Promise.all([writeInPieces(s.upstream, down, 9_000), writeInPieces(s.client, up, 9_000)]);
    await waitFor(() => s.client.bytes.length === down.length, "all bytes at the client");
    await waitFor(() => s.upstream.bytes.length === LOGIN.length + up.length, "all bytes at the server");
    expect(s.client.bytes.equals(down)).toBe(true);
    expect(s.upstream.bytes.subarray(LOGIN.length).equals(up)).toBe(true);
    expect(s.relay.phase).toBe("UNKNOWN");
    expect(s.observerErrors.length).toBe(1);
    // Once the observer is lost, the gate stays shut.
    expect(s.relay.cut()).toBe(false);
    expect(s.client.closed).toBe(false);
  });

  it("delivers a valid summary to the bridge in a single write", async () => {
    const s = await setup();
    await toWaiting(s);
    const before = s.client.chunks.length;
    // The first line arrives whole; everything after it arrives in fragments.
    const first = "BEGIN Game_Summary\n";
    s.upstream.write(first);
    await writeInPieces(s.upstream, Buffer.from(summaryText().slice(first.length)), 25);
    await waitFor(() => s.client.text.endsWith("END Game_Summary\n"), "summary at the client");
    expect(s.client.chunks.length).toBe(before + 1);
    expect(s.client.text).toBe("LOGIN:me OK\n" + summaryText());
    expect(s.guardRejected).toEqual([]);
  });

  it("drops extra connections without disturbing the first", async () => {
    const s = await setup();
    await toWaiting(s);
    const port = (s.client.socket.remotePort as number) ?? 0;
    const extra = await connectClient(port);
    await waitFor(() => extra.closed, "extra connection to be dropped");
    expect(s.server.peers.length).toBe(1);
    s.upstream.write("\n");
    await waitFor(() => s.client.text === "LOGIN:me OK\n\n", "data on the first connection");
    expect(s.client.closed).toBe(false);
  });
});

describe("listeners", () => {
  it("a throwing listener does not disturb the game; the error surfaces outside the socket code", async () => {
    const s = await setup();
    const surfaced: unknown[] = [];
    const onUncaught = (e: unknown) => surfaced.push(e);
    // vitest installs its own handlers; take over for the duration of the test.
    const saved = process.listeners("uncaughtException");
    process.removeAllListeners("uncaughtException");
    process.on("uncaughtException", onUncaught);
    try {
      s.relay.on("phase", (phase) => {
        throw new Error(`listener failed on ${phase}`);
      });
      const down =
        "LOGIN:me OK\n" + summaryText() + `START:${GAME_ID}\n+7776FU,T1\n-3334FU,T1\n#RESIGN\n#WIN\n`;
      const up = `AGREE ${GAME_ID}\n+7776FU\n%TORYO\n`;
      await Promise.all([
        writeInPieces(s.upstream, Buffer.from(down), 30),
        writeInPieces(s.client, Buffer.from(up), 30),
      ]);
      await waitFor(() => s.client.bytes.length === down.length, "all bytes at the client");
      await waitFor(() => s.upstream.bytes.length === LOGIN.length + up.length, "all bytes at the server");
      expect(s.client.text).toBe(down);
      expect(s.upstream.text).toBe(LOGIN + up);
      expect(s.relay.phase).toBe("GAME_OVER");
      await waitFor(() => surfaced.length === 4, "listener errors to surface");
      expect(surfaced.map((e) => (e as Error).message)).toEqual([
        "listener failed on WAITING",
        "listener failed on OFFERED",
        "listener failed on PLAYING",
        "listener failed on GAME_OVER",
      ]);
    } finally {
      process.off("uncaughtException", onUncaught);
      for (const listener of saved) {
        process.on("uncaughtException", listener);
      }
    }
  });
});

describe("closing by a peer", () => {
  it("passes the bridge's FIN to the server and still delivers what the server sends after it", async () => {
    const s = await setup({}, true);
    const prefix = await toPlaying(s);
    s.upstream.write("#RESIGN\n#WIN\n");
    await waitFor(() => s.relay.phase === "GAME_OVER", "GAME_OVER");
    s.client.socket.end(); // The bridge logs out by closing.
    await waitFor(() => s.upstream.ended, "FIN at the server");
    expect(s.upstream.closed).toBe(false);
    s.upstream.write("late line\n");
    await waitFor(() => s.client.text === prefix + "#RESIGN\n#WIN\nlate line\n", "late data at the client");
    s.upstream.socket.end();
    await waitFor(() => s.closed.length === 1, "relay closed");
    expect(s.closed).toEqual(["downstream-closed"]);
    expect(s.relay.state).toBe("CLOSED");
    expect(s.client.closed).toBe(true);
  });

  it("passes the server's FIN to the bridge and still delivers what the bridge sends after it", async () => {
    const s = await setup({}, true);
    await toWaiting(s);
    s.upstream.socket.end();
    await waitFor(() => s.client.ended, "FIN at the client");
    s.client.write("after fin\n");
    await waitFor(() => s.upstream.text === LOGIN + "after fin\n", "late data at the server");
    s.client.socket.end();
    await waitFor(() => s.closed.length === 1, "relay closed");
    expect(["upstream-closed", "downstream-closed"]).toContain(s.closed[0]);
  });

  it("closes the bridge side when the server connection is reset during a game", async () => {
    const s = await setup();
    await toPlaying(s);
    s.upstream.socket.resetAndDestroy();
    await waitFor(() => s.client.ended || s.client.closed, "the client to notice");
    s.client.socket.end();
    await waitFor(() => s.closed.length === 1, "relay closed");
    expect(s.closed).toEqual(["upstream-closed"]);
    // Nothing can be playing any more, so cleaning up is allowed.
    expect(s.relay.isSafeToAbort()).toBe(true);
  });

  it("closes the server side when the bridge dies during a game", async () => {
    const s = await setup();
    await toPlaying(s);
    s.client.socket.destroy();
    await waitFor(() => s.upstream.ended, "FIN at the server");
    s.upstream.socket.end();
    await waitFor(() => s.closed.length === 1, "relay closed");
    expect(s.closed).toEqual(["downstream-closed"]);
  });

  it("destroys a peer that does not close within the linger time", async () => {
    const s = await setup({ lingerMs: 100 });
    await toWaiting(s);
    s.client.socket.destroy();
    await waitFor(() => s.upstream.ended, "FIN at the server");
    // The server never closes its side.
    await waitFor(() => s.closed.length === 1, "relay closed");
    expect(s.relay.state).toBe("CLOSED");
  });

  it("reports a failed server connection and closes the bridge side", async () => {
    const relay = new Relay({
      upstreamHost: "127.0.0.1",
      upstreamPort: await unusedPort(),
      connectTimeoutMs: 2_000,
      keepAliveInitialDelayMs: 10_000,
      summaryGuard: true,
      lingerMs: 100,
    });
    const record = track(relay);
    const port = await relay.listen();
    cleanups.push(() => relay.closeListener());
    const client = await connectClient(port);
    client.write(LOGIN);
    await waitFor(() => client.ended || client.closed, "the client to be closed");
    client.socket.end();
    await waitFor(() => record.closed.length === 1, "relay closed");
    expect(record.closed).toEqual(["upstream-connect-failed"]);
    expect(client.text).toBe("");
  });
});

describe("cut(): the gate", () => {
  it("is allowed before the bridge connects, and later connections are dropped", async () => {
    const server = await FakeServer.start();
    cleanups.push(() => server.close());
    const relay = new Relay({
      upstreamHost: "127.0.0.1",
      upstreamPort: server.port,
      connectTimeoutMs: 2_000,
      keepAliveInitialDelayMs: 10_000,
      summaryGuard: true,
    });
    const record = track(relay);
    const port = await relay.listen();
    cleanups.push(() => relay.closeListener());
    expect(relay.isSafeToAbort()).toBe(true);
    expect(relay.cut()).toBe(true);
    // No sockets exist, so the relay is closed at once.
    expect(relay.state).toBe("CLOSED");
    expect(record.closed).toEqual(["cut"]);
    const client = await connectClient(port);
    await waitFor(() => client.closed, "the late connection to be dropped");
    expect(server.peers.length).toBe(0);
  });

  it("closes both sides while waiting, and the bridge receives nothing afterwards", async () => {
    const s = await setup();
    await toWaiting(s);
    expect(s.relay.isSafeToAbort()).toBe(true);
    expect(s.relay.cut()).toBe(true);
    expect(s.relay.state).toBe("CUT");
    // The server had already paired us: its summary is in flight.
    s.upstream.write(summaryText());
    await waitFor(() => s.client.closed, "the client to be closed");
    await waitFor(() => s.upstream.ended, "FIN at the server");
    await waitFor(() => s.races === 1, "the race to be reported");
    s.upstream.socket.end();
    await waitFor(() => s.closed.length === 1, "relay closed");
    expect(s.closed).toEqual(["cut"]);
    expect(s.client.text).toBe("LOGIN:me OK\n");
    expect(s.upstream.text).toBe(LOGIN); // Nothing was inserted, not even LOGOUT.
    expect(s.relay.cut()).toBe(true); // Idempotent.
    expect(s.closed.length).toBe(1);
  });

  it("closes on its own when the server keeps the connection open after a cut", async () => {
    const s = await setup({ cutDrainMs: 100 });
    await toWaiting(s);
    expect(s.relay.cut()).toBe(true);
    await waitFor(() => s.closed.length === 1, "relay closed");
    expect(s.races).toBe(0);
  });

  it("is refused while a line from the server is incomplete", async () => {
    const s = await setup();
    await toWaiting(s);
    s.upstream.write("BEGIN Game_Sum");
    await waitFor(() => s.client.text.endsWith("BEGIN Game_Sum"), "partial line at the client");
    expect(s.relay.cut()).toBe(false);
    expect(s.relay.state).toBe("RELAYING");
  });

  it("is refused from the first byte of a summary to the end of the game, and changes nothing", async () => {
    const s = await setup();
    await toWaiting(s);
    const refusedIn: string[] = [];
    const tryCut = (label: string) => {
      expect(s.relay.isSafeToAbort(), label).toBe(false);
      expect(s.relay.cut(), label).toBe(false);
      expect(s.relay.state, label).toBe("RELAYING");
      refusedIn.push(label);
    };

    const summary = summaryText();
    s.upstream.write(summary.slice(0, 60));
    await waitFor(() => s.relay.phase === "OFFERED", "OFFERED");
    tryCut("summary withheld");
    s.upstream.write(summary.slice(60));
    await waitFor(() => s.client.text.endsWith("END Game_Summary\n"), "summary at the client");
    tryCut("summary delivered");
    s.client.write(`AGREE ${GAME_ID}\n`);
    await waitFor(() => s.upstream.text.endsWith(`AGREE ${GAME_ID}\n`), "AGREE at the server");
    tryCut("agreed");
    s.upstream.write(`START:${GAME_ID}\n`);
    await waitFor(() => s.relay.phase === "PLAYING", "PLAYING");
    tryCut("playing");
    s.client.write("+7776FU\n");
    s.upstream.write("+7776FU,T1\n-3334FU,T1\n");
    await waitFor(() => s.client.text.endsWith("-3334FU,T1\n"), "moves at the client");
    tryCut("after moves");
    s.upstream.write("#TIME_UP\n");
    await waitFor(() => s.client.text.endsWith("#TIME_UP\n"), "reason at the client");
    tryCut("reason received, result pending");

    // The connection is fully intact after six refused attempts.
    expect(s.client.closed || s.client.ended || s.upstream.closed || s.upstream.ended).toBe(false);
    expect(s.upstream.text).toBe(LOGIN + `AGREE ${GAME_ID}\n+7776FU\n`);
    expect(refusedIn.length).toBe(6);

    s.upstream.write("#WIN\n");
    await waitFor(() => s.relay.phase === "GAME_OVER", "GAME_OVER");
    await waitFor(() => s.client.text.endsWith("#WIN\n"), "result at the client");
    expect(s.relay.isSafeToAbort()).toBe(true);
    expect(s.relay.cut()).toBe(true);
    await waitFor(() => s.client.closed, "the client to be closed");
    expect(s.client.text).toBe(
      "LOGIN:me OK\n" + summary + `START:${GAME_ID}\n+7776FU,T1\n-3334FU,T1\n#TIME_UP\n#WIN\n`,
    );
  });

  it("is allowed after REJECT and after a failed login", async () => {
    const a = await setup();
    await toWaiting(a);
    a.upstream.write(summaryText());
    await waitFor(() => a.relay.phase === "OFFERED", "OFFERED");
    a.upstream.write(`REJECT:${GAME_ID} by white\n`);
    await waitFor(() => a.relay.phase === "REJECTED", "REJECTED");
    expect(a.relay.cut()).toBe(true);

    const b = await setup();
    b.upstream.write("LOGIN:incorrect\n");
    await waitFor(() => b.relay.phase === "LOGIN_FAILED", "LOGIN_FAILED");
    expect(b.relay.cut()).toBe(true);
  });
});

describe("summary guard", () => {
  it("cuts before the bridge can see a summary it would misread", async () => {
    const s = await setup();
    await toWaiting(s);
    // Time settings outside a Time block: the bridge would play with 0 seconds.
    const bad = summaryText({ timeLines: ["Total_Time:300", "Increment:2"] });
    await writeInPieces(s.upstream, Buffer.from(bad), 30);
    await waitFor(() => s.guardRejected.length === 1, "the guard to reject");
    await waitFor(() => s.client.closed, "the client to be closed");
    await waitFor(() => s.upstream.ended, "FIN at the server");
    s.upstream.socket.end();
    await waitFor(() => s.closed.length === 1, "relay closed");
    expect(s.guardRejected[0]).toMatch(/Total_Time/);
    expect(s.closed).toEqual(["guard"]);
    // Bytes of the first line may be delivered before it is complete; nothing more.
    const afterLogin = s.client.text.slice("LOGIN:me OK\n".length);
    expect("BEGIN Game_Summary".startsWith(afterLogin)).toBe(true);
    expect(s.client.text).not.toContain("END Game_Summary");
    expect(s.upstream.text).toBe(LOGIN);
  });

  it("refuses a summary that is never completed", async () => {
    const s = await setup({ summaryTimeoutMs: 150 });
    await toWaiting(s);
    const summary = summaryText();
    s.upstream.write(summary.slice(0, summary.length - 20));
    await waitFor(() => s.relay.phase === "OFFERED", "OFFERED");
    expect(s.relay.cut()).toBe(false); // Not by the gate: only the guard may act here.
    await waitFor(() => s.guardRejected.length === 1, "the guard to time out");
    expect(s.guardRejected[0]).toMatch(/not completed/);
    await waitFor(() => s.client.closed, "the client to be closed");
    s.upstream.socket.end();
    await waitFor(() => s.closed.length === 1, "relay closed");
    expect(s.closed).toEqual(["guard"]);
    expect(s.client.text).toBe("LOGIN:me OK\n");
  });

  it("does not time out a summary that completes in time", async () => {
    const s = await setup({ summaryTimeoutMs: 150 });
    await toWaiting(s);
    s.upstream.write(summaryText());
    await waitFor(() => s.client.text.endsWith("END Game_Summary\n"), "summary at the client");
    await sleep(300);
    expect(s.guardRejected).toEqual([]);
    expect(s.relay.state).toBe("RELAYING");
    expect(s.client.closed).toBe(false);
  });

  it("lets the same summary through when the guard is disabled", async () => {
    const s = await setup({ summaryGuard: false });
    await toWaiting(s);
    const bad = summaryText({ timeLines: ["Total_Time:300", "Increment:2"] });
    s.upstream.write(bad);
    await waitFor(() => s.client.text === "LOGIN:me OK\n" + bad, "summary at the client");
    expect(s.guardRejected).toEqual([]);
    expect(s.relay.phase).toBe("OFFERED");
  });
});
