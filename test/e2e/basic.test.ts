import fs from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createWorld, MIN, SLOT, type World } from "../helpers/e2e.js";

let world: World | null = null;

afterEach(async () => {
  await world?.cleanup();
  world = null;
});

describe("one game", () => {
  it("plays a game on shogizone through the real bridge and records it", async () => {
    world = await createWorld({
      startAt: SLOT - 20 * MIN,
      shogizone: { matchAfterMs: 100 },
      supervisor: { once: true },
    });
    const code = await world.start();
    expect(code).toBe(0);
    expect(world.outcomes.map((o) => `${o.server}:${o.kind}`)).toEqual(["shogizone:played"]);
    const outcome = world.outcomes[0]!;
    expect(outcome.game).toMatchObject({ result: "LOSE", endReason: "#RESIGN", yourTurn: "+" });
    expect(outcome.leftoverProcesses).toBe(false);
    expect(world.shogizone.logins).toEqual(["LOGIN me hayazashi-300-2F,sz-secret"]);
    expect(world.floodgate.connections.length).toBe(0);

    const logs = world.sessionLogs();
    expect(logs).toContain("go btime 300000 wtime 300000 binc 10000 winc 10000");
    expect(logs).not.toContain("sz-secret");
    expect(world.logger.text()).not.toContain("sz-secret");
    expect(world.logger.text()).toContain("[shogizone] LOSE vs white (#RESIGN");

    const games = fs.readFileSync(path.join(world.config.logDir, "games.jsonl"), "utf8").trim().split("\n");
    expect(games.length).toBe(1);
    expect(JSON.parse(games[0]!)).toMatchObject({ server: "shogizone", result: "LOSE", outcome: "played" });
    const records = fs.readdirSync(path.join(world.config.record.dir, "shogizone"));
    expect(records.length).toBe(1);
    // The per-session directory with the bridge config (and the trip) is gone.
    expect(fs.readdirSync(path.join(world.config.logDir, "run"))).toEqual([]);
  });
});
