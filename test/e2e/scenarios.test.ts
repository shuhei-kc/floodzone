import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { summaryText } from "../helpers/csa.js";
import { prepareBridge } from "../../src/bridge-patch.js";
import { createWorld, MIN, SLOT, type World } from "../helpers/e2e.js";
import { sleep, waitFor } from "../helpers/net.js";

let world: World | null = null;

afterEach(async () => {
  delete process.env.MOCK_ENGINE_MODE;
  delete process.env.MOCK_ENGINE_LOG;
  delete process.env.FRAGILE_LAUNCHER_BRIDGE;
  delete process.env.FRAGILE_LAUNCHER_PIDFILE;
  await world?.cleanup();
  world = null;
});

const FRAGILE_LAUNCHER = fileURLToPath(new URL("../fixtures/fragile-launcher.mjs", import.meta.url));

const kinds = (w: World) => w.outcomes.map((o) => `${o.server}:${o.kind}`);

describe("choosing the server", () => {
  it("after a shogizone game, goes to floodgate when its slot is near, and plays there", async () => {
    world = await createWorld({
      startAt: SLOT - 20 * MIN,
      shogizone: { matchAfterMs: 100 },
      floodgate: { matchAfterMs: 100 },
      onOutcome: (outcome, w) => {
        if (w.outcomes.length === 1) {
          // The first game ended three minutes before the slot.
          w.clock.set(SLOT - 3 * MIN);
        } else {
          w.supervisor.requestStop("test done");
        }
        void outcome;
      },
    });
    expect(await world.start()).toBe(0);
    expect(kinds(world)).toEqual(["shogizone:played", "floodgate:played"]);
    expect(world.floodgate.logins).toEqual(["LOGIN me floodgate-300-10F,fg-secret"]);
    expect(world.logger.text()).toMatch(/\[floodgate [^\]]+\] starting a session: next slot 09:30 JST/);
    expect(fs.readdirSync(path.join(world.config.record.dir, "floodgate")).length).toBe(1);
    expect(fs.readdirSync(path.join(world.config.record.dir, "shogizone")).length).toBe(1);
  });

  it("starts each engine only after the previous one is gone", async () => {
    const engineLog = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "floodzone-engine-")), "engine.log");
    process.env.MOCK_ENGINE_LOG = engineLog;
    world = await createWorld({
      startAt: SLOT - 20 * MIN,
      shogizone: { matchAfterMs: 50 },
      onOutcome: (_o, w) => {
        if (w.outcomes.length === 3) {
          w.supervisor.requestStop("test done");
        }
      },
    });
    expect(await world.start()).toBe(0);
    expect(kinds(world)).toEqual(["shogizone:played", "shogizone:played", "shogizone:played"]);
    // Every engine process must have quit before the next one starts.
    const events = fs
      .readFileSync(engineLog, "utf8")
      .split("\n")
      .filter((l) => /^[0-9]+ (start|quit|stdin closed|SIGTERM)$/.test(l))
      .map((l) => l.split(" ").slice(1).join(" "));
    expect(events).toEqual(["start", "quit", "start", "quit", "start", "quit"]);
    fs.rmSync(path.dirname(engineLog), { recursive: true, force: true });
  });

  it("leaves floodgate when no game came after the slot, and plays on shogizone", async () => {
    world = await createWorld({
      startAt: SLOT - 2_000,
      floodgate: { matchAfterMs: null },
      shogizone: { matchAfterMs: 100 },
      supervisor: { once: true },
    });
    expect(await world.start()).toBe(0);
    expect(kinds(world)).toEqual(["floodgate:withdrawn", "shogizone:played"]);
    expect(world.outcomes[0]!.detail).toMatch(/no game 1s after the floodgate slot/);
    const fg = world.floodgate.connections[0]!;
    // Left by closing the connection: no AGREE, no LOGOUT, nothing else was sent.
    expect(fg.lines.filter((l) => l !== "")).toEqual(["LOGIN me floodgate-300-10F,fg-secret"]);
    await waitFor(() => fg.closed, "floodgate connection closed");
  });

  it("never leaves floodgate when matchGraceSeconds is 0", async () => {
    world = await createWorld({
      startAt: SLOT - 2_000,
      floodgate: { matchAfterMs: null },
      configOverrides: { floodgate: { matchGraceSeconds: 0 } },
    });
    void world.start();
    const fg = await world.floodgate.connection();
    world.clock.set(SLOT + 20 * MIN);
    await sleep(500);
    expect(world.outcomes).toEqual([]);
    expect(fg.closed).toBe(false);
    fg.match();
    await world.waitOutcomes(1);
    expect(kinds(world)).toEqual(["floodgate:played"]);
  });

  it("leaves the shogizone lobby when a floodgate slot comes near", async () => {
    world = await createWorld({
      startAt: SLOT - 20 * MIN,
      shogizone: { matchAfterMs: null },
      floodgate: { matchAfterMs: 100 },
      supervisor: { once: true },
    });
    const done = world.start();
    const lobby = await world.shogizone.connection();
    await sleep(300);
    expect(world.outcomes).toEqual([]); // Still waiting in the lobby.
    world.clock.set(SLOT - 4 * MIN);
    expect(await done).toBe(0);
    expect(kinds(world)).toEqual(["shogizone:withdrawn", "floodgate:played"]);
    expect(world.outcomes[0]!.detail).toMatch(/leaving the lobby for floodgate/);
    expect(lobby.lines.filter((l) => l !== "")).toEqual(["LOGIN me hayazashi-300-2F,sz-secret"]);
  });

  it("stays in the lobby when leaveLobbyForFloodgate is off", async () => {
    world = await createWorld({
      startAt: SLOT - 20 * MIN,
      shogizone: { matchAfterMs: null },
      configOverrides: { shogizone: { leaveLobbyForFloodgate: false } },
      supervisor: { once: true },
    });
    const done = world.start();
    const lobby = await world.shogizone.connection();
    world.clock.set(SLOT - 4 * MIN);
    await sleep(500);
    expect(world.outcomes).toEqual([]);
    lobby.match();
    expect(await done).toBe(0);
    expect(kinds(world)).toEqual(["shogizone:played"]);
  });
});

describe("never interrupting a game", () => {
  it("plays the game when the summary is already arriving as the decision to leave is made", async () => {
    world = await createWorld({
      startAt: SLOT - 20 * MIN,
      shogizone: { matchAfterMs: null },
      supervisor: { once: true },
    });
    const done = world.start();
    const lobby = await world.shogizone.connection();
    const summary = lobby.summary();
    // The first part of the summary is on the wire ...
    lobby.send(summary.slice(0, 40));
    await waitFor(() => world!.supervisor.currentSession?.inGame() === true, "the session to see the summary");
    // ... when the rule says "leave for floodgate", and a stop is requested too.
    world.clock.set(SLOT - 4 * MIN);
    world.supervisor.handleSignal("SIGTERM");
    await sleep(500);
    expect(world.outcomes).toEqual([]);
    expect(lobby.closed).toBe(false);
    expect(world.logger.text()).not.toMatch(/refused to end the session/);
    lobby.send(summary.slice(40));
    expect(await done).toBe(0);
    expect(kinds(world)).toEqual(["shogizone:played"]);
    expect(world.outcomes[0]!.game.result).toBe("LOSE");
    expect(world.floodgate.connections.length).toBe(0);
  });

  it("on SIGTERM during a game, exits only after the game has ended", async () => {
    process.env.MOCK_ENGINE_MODE = "move";
    world = await createWorld({
      startAt: SLOT - 20 * MIN,
      shogizone: { matchAfterMs: 50 },
    });
    let exited = false;
    const done = world.start().then((code) => {
      exited = true;
      return code;
    });
    const conn = await world.shogizone.connection();
    await waitFor(() => conn.lines.some((l) => l.startsWith("+7776FU")), "our first move");
    world.supervisor.handleSignal("SIGTERM");
    world.supervisor.handleSignal("SIGHUP");
    world.supervisor.handleSignal("SIGINT");
    world.supervisor.handleSignal("SIGINT"); // Second Ctrl-C: a warning, nothing else.
    await sleep(700);
    expect(exited).toBe(false);
    expect(conn.closed).toBe(false);
    expect(world.logger.text()).toMatch(/THE GAME WILL BE LOST/);
    conn.finish("#TIME_UP", "#WIN");
    expect(await done).toBe(0);
    expect(kinds(world)).toEqual(["shogizone:played"]);
    expect(world.outcomes[0]!.game).toMatchObject({ result: "WIN", endReason: "#TIME_UP" });
    // No new session was started after the stop request.
    expect(world.shogizone.connections.length).toBe(1);
  });

  it("the third Ctrl-C during a game forces the shutdown", async () => {
    process.env.MOCK_ENGINE_MODE = "move";
    world = await createWorld({
      startAt: SLOT - 20 * MIN,
      shogizone: { matchAfterMs: 50 },
    });
    const done = world.start();
    const conn = await world.shogizone.connection();
    await waitFor(() => conn.lines.some((l) => l.startsWith("+7776FU")), "our first move");
    world.supervisor.handleSignal("SIGINT");
    world.supervisor.handleSignal("SIGINT");
    await sleep(200);
    expect(conn.closed).toBe(false);
    world.supervisor.handleSignal("SIGINT");
    expect(await done).toBe(1);
    expect(kinds(world)).toEqual(["shogizone:disconnected"]);
    expect(world.outcomes[0]!.detail).toMatch(/forced/);
    expect(world.logger.text()).toMatch(/FORCED shutdown/);
  });

  // On Windows the process floodzone starts is a launcher, and the bridge is
  // its child. Simulated here with a launcher that can be killed on its own;
  // on Windows itself the bridge would die with it (job object), so skip there.
  it.skipIf(process.platform === "win32")(
    "when the launcher dies but the bridge is still playing, waits for the game instead of killing the bridge",
    async () => {
      process.env.MOCK_ENGINE_MODE = "move";
      const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "floodzone-launcher-"));
      const pidFile = path.join(tmp, "launcher.pid");
      process.env.FRAGILE_LAUNCHER_BRIDGE = prepareBridge().scriptPath;
      process.env.FRAGILE_LAUNCHER_PIDFILE = pidFile;
      try {
        world = await createWorld({
          startAt: SLOT - 20 * MIN,
          shogizone: { matchAfterMs: 50 },
          bridgeScript: FRAGILE_LAUNCHER,
          supervisor: { once: true },
        });
        const done = world.start();
        const conn = await world.shogizone.connection();
        await waitFor(() => conn.lines.some((l) => l.startsWith("+7776FU")), "our first move");
        process.kill(Number(fs.readFileSync(pidFile, "utf8")), "SIGKILL");
        const w = world;
        // The session gives the connection 5 seconds to close after the
        // launcher exits; well past that, the game must still be on.
        await sleep(6_500);
        expect(conn.closed).toBe(false);
        expect(w.logger.text()).toMatch(/bridge is still connected; waiting for the game to end/);
        expect(w.supervisor.currentSession?.inGame()).toBe(true);
        conn.finish("#TIME_UP", "#WIN");
        expect(await done).toBe(0);
        expect(kinds(w)).toEqual(["shogizone:played"]);
        expect(w.outcomes[0]!.game).toMatchObject({ result: "WIN", endReason: "#TIME_UP" });
        expect(w.outcomes[0]!.leftoverProcesses).toBe(false);
      } finally {
        fs.rmSync(tmp, { recursive: true, force: true });
      }
    },
    30_000,
  );

  it("on a stop request while waiting, leaves at once", async () => {
    world = await createWorld({
      startAt: SLOT - 20 * MIN,
      shogizone: { matchAfterMs: null },
    });
    const done = world.start();
    await world.shogizone.connection();
    world.supervisor.handleSignal("SIGHUP");
    expect(await done).toBe(0);
    expect(kinds(world)).toEqual(["shogizone:withdrawn"]);
  });
});

describe("clock and summary handling", () => {
  it("does not add Increment for opening moves in the Position block", async () => {
    world = await createWorld({
      startAt: SLOT - 20 * MIN,
      shogizone: {
        matchAfterMs: 50,
        summary: {
          totalTime: 300,
          increment: 2,
          positionMoves: ["+7776FU,T0", "-3334FU,T0", "+2726FU,T0", "-8384FU,T0"],
        },
      },
      supervisor: { once: true },
    });
    expect(await world.start()).toBe(0);
    expect(kinds(world)).toEqual(["shogizone:played"]);
    const logs = world.sessionLogs();
    expect(logs).toContain("position startpos moves 7g7f 3c3d 2g2f 8c8d");
    // The unpatched bridge would say btime 304000 wtime 304000.
    expect(logs).toContain("go btime 300000 wtime 300000 binc 2000 winc 2000");
    expect(world.outcomes[0]!.game.positionMoves).toBe(4);
  });

  it("refuses a summary the bridge would misread and stops using that server", async () => {
    world = await createWorld({
      startAt: SLOT - 20 * MIN,
      shogizone: {
        matchAfterMs: 50,
        rawSummary: summaryText({ timeLines: ["Total_Time:300", "Increment:2"] }),
      },
      floodgate: { matchAfterMs: null },
    });
    void world.start();
    await world.waitOutcomes(1);
    expect(kinds(world)).toEqual(["shogizone:guardRejected"]);
    const sz = world.shogizone.connections[0]!;
    expect(sz.agreed).toBe(false);
    // With shogizone disabled, floodgate is used although its slot is far away.
    await world.floodgate.connection();
    await sleep(300);
    expect(world.shogizone.connections.length).toBe(1);
    expect(world.logger.text()).toMatch(/shogizone is DISABLED for the rest of this run/);
    // The bridge never saw the summary, so it never talked to the engine about a game.
    expect(world.sessionLogs()).not.toContain("> position");
  });

  it("lets the same summary through when the guard is turned off", async () => {
    world = await createWorld({
      startAt: SLOT - 20 * MIN,
      shogizone: {
        matchAfterMs: 50,
        rawSummary: summaryText({ timeLines: ["Total_Time:300", "Increment:2"] }),
      },
      configOverrides: { csa: { summaryGuard: false } },
      supervisor: { once: true },
    });
    expect(await world.start()).toBe(0);
    expect(kinds(world)).toEqual(["shogizone:played"]);
    expect(world.sessionLogs()).toContain("go btime 0 wtime 0");
  });
});

describe("failures", () => {
  it("backs off after a refused login and retries", async () => {
    world = await createWorld({
      startAt: SLOT - 20 * MIN,
      shogizone: { login: "incorrect" },
      onOutcome: (_o, w) => {
        if (w.outcomes.length === 2) {
          w.shogizone.options = { matchAfterMs: 50 };
        }
      },
      supervisor: { once: true },
    });
    expect(await world.start()).toBe(0);
    expect(kinds(world)).toEqual(["shogizone:loginFailed", "shogizone:loginFailed", "shogizone:played"]);
    expect(world.logger.text()).toMatch(/\[shogizone\] waiting 1s before retrying/);
  });

  it("reports an unreachable server", async () => {
    world = await createWorld({
      startAt: SLOT - 20 * MIN,
      onOutcome: (_o, w) => w.supervisor.requestStop("test done"),
    });
    await world.shogizone.close();
    expect(await world.start()).toBe(0);
    expect(kinds(world)).toEqual(["shogizone:connectFailed"]);
  });

  it("handles REJECT without waiting for the bridge to reconnect", async () => {
    world = await createWorld({
      startAt: SLOT - 20 * MIN,
      shogizone: { matchAfterMs: null },
      onOutcome: (_o, w) => w.supervisor.requestStop("test done"),
    });
    const done = world.start();
    const conn = await world.shogizone.connection();
    // Offer a game, then reject it when the bridge agrees.
    const original = conn.send.bind(conn);
    conn.send = (text: string) => original(text.startsWith("START:") ? `REJECT:${conn.gameId} by white\n` : text);
    conn.match();
    expect(await done).toBe(0);
    expect(kinds(world)).toEqual(["shogizone:rejected"]);
    expect(world.shogizone.connections.length).toBe(1);
  });
});
