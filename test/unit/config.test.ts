import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  buildBridgeConfig,
  ConfigError,
  loadConfig,
  loginPassword,
  parseConfig,
  redactConfig,
  scheduleConfigOf,
} from "../../src/config.js";

let dir: string;

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "floodzone-config-"));
  fs.writeFileSync(path.join(dir, "engine.sh"), "#!/bin/sh\n", { mode: 0o755 });
});

afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true });
});

const minimal = () => ({
  engine: { name: "E", path: "engine.sh" },
  floodgate: { id: "me" },
  shogizone: { id: "me" },
});

function problemsOf(document: unknown, env: NodeJS.ProcessEnv = {}): string[] {
  try {
    parseConfig(document, { baseDir: dir, env });
  } catch (e) {
    if (e instanceof ConfigError) {
      return e.problems;
    }
    throw e;
  }
  return [];
}

describe("parseConfig", () => {
  it("fills in the defaults", () => {
    const config = parseConfig(minimal(), { baseDir: dir, env: {} });
    expect(config.engine).toEqual({
      name: "E",
      path: path.join(dir, "engine.sh"),
      options: {},
      enableEarlyPonder: false,
      engineTimeoutSeconds: 180,
    });
    expect(config.floodgate).toEqual({
      enabled: true,
      host: "wdoor.c.u-tokyo.ac.jp",
      port: 4081,
      id: "me",
      gameName: "floodgate-300-10F",
      trip: "",
      protocolVersion: "v121_floodgate",
      slotMinutes: [0, 30],
      joinWithinMinutes: 5,
      minLeadSeconds: 60,
      matchGraceSeconds: 180,
    });
    expect(config.shogizone).toMatchObject({
      host: "shogizone.com",
      port: 4081,
      gameName: "hayazashi-300-2F",
      leaveLobbyForFloodgate: true,
    });
    expect(config.csa).toEqual({
      tcpKeepaliveInitialDelaySeconds: 10,
      blankLinePing: { initialDelay: 40, interval: 40 },
      summaryGuard: true,
    });
    expect(config.record).toEqual({
      save: true,
      dir: path.join(dir, "records"),
      format: ".csa",
      fileNameTemplate: "{datetime}{_title}{_sente}{_gote}",
      enableComment: true,
    });
    expect(config.logDir).toBe(path.join(dir, "logs"));
    expect(config.advanced).toMatchObject({ tickSeconds: 1, exitGraceSeconds: 10, keepSessionLogs: 200 });
  });

  it("accepts every documented setting", () => {
    const config = parseConfig(
      {
        engine: {
          name: "E",
          path: "engine.sh",
          options: {
            USI_Hash: { type: "spin", value: 1024 },
            USI_Ponder: { type: "check", value: true },
            EvalDir: { type: "string", value: "eval" },
          },
          enableEarlyPonder: true,
          engineTimeoutSeconds: 60,
        },
        floodgate: {
          enabled: true,
          host: "example.org",
          port: 4082,
          id: "me",
          gameName: "floodgate-600-10F",
          trip: "abc",
          protocolVersion: "v121",
          slotMinutes: [30, 0, 30],
          joinWithinMinutes: 10,
          minLeadSeconds: 90,
          matchGraceSeconds: 0,
        },
        shogizone: { enabled: false, leaveLobbyForFloodgate: false },
        csa: { tcpKeepaliveInitialDelaySeconds: 5, blankLinePing: false, summaryGuard: false },
        record: { save: false, dir: "/var/records", format: ".kif", fileNameTemplate: "{datetime}", enableComment: false },
        logDir: "/var/log/floodzone",
        advanced: { tickSeconds: 0.5 },
      },
      { baseDir: dir, env: {} },
    );
    expect(config.floodgate.slotMinutes).toEqual([0, 30]);
    expect(config.floodgate.matchGraceSeconds).toBe(0);
    expect(config.csa.blankLinePing).toBeNull();
    expect(config.record.dir).toBe(path.resolve("/var/records"));
    expect(config.logDir).toBe(path.resolve("/var/log/floodzone"));
    expect(config.shogizone.enabled).toBe(false);
  });

  it("rejects unknown keys at every level", () => {
    const doc = minimal() as Record<string, Record<string, unknown>>;
    expect(problemsOf({ ...doc, extra: 1 })).toContain("extra is not a known setting");
    expect(problemsOf({ ...doc, engine: { ...doc.engine, restartEngineOnCrash: true } })).toContain(
      "engine.restartEngineOnCrash is not a known setting",
    );
    expect(problemsOf({ ...doc, floodgate: { id: "me", slotMinute: [0] } })).toContain(
      "floodgate.slotMinute is not a known setting",
    );
    expect(problemsOf({ ...doc, csa: { blankLinePing: { initialDelay: 40, every: 40 } } })).toContain(
      "csa.blankLinePing.every is not a known setting",
    );
    expect(problemsOf({ ...doc, engine: { ...doc.engine, options: { A: { type: "spin", value: 1, x: 1 } } } })).toContain(
      "engine.options.A.x is not a known setting",
    );
  });

  it("reports all problems at once", () => {
    const problems = problemsOf({
      engine: { path: "missing-engine", engineTimeoutSeconds: 0 },
      floodgate: { id: "has space", port: 70000, slotMinutes: [60], minLeadSeconds: "60" },
      shogizone: { id: "" },
      csa: { blankLinePing: { initialDelay: 10, interval: 29 } },
      record: { format: ".txt" },
    });
    expect(problems).toEqual(
      expect.arrayContaining([
        expect.stringMatching(/^engine\.path: no such file/),
        expect.stringMatching(/^engine\.engineTimeoutSeconds must be/),
        "floodgate.id must not contain spaces or commas",
        expect.stringMatching(/^floodgate\.port must be an integer/),
        expect.stringMatching(/^floodgate\.slotMinutes must be/),
        expect.stringMatching(/^floodgate\.minLeadSeconds must be a number/),
        "shogizone.id is required",
        expect.stringMatching(/^csa\.blankLinePing\.initialDelay must be a number from 30/),
        expect.stringMatching(/^csa\.blankLinePing\.interval must be a number from 30/),
        expect.stringMatching(/^record\.format must be one of/),
      ]),
    );
  });

  it("rejects anything that would change the LOGIN line", () => {
    const doc = minimal();
    for (const [key, value] of [
      ["id", "a b"],
      ["id", "a,b"],
      ["gameName", "x y"],
      ["gameName", "x,y"],
      ["gameName", ""],
      ["trip", "p q"],
      ["trip", "p,q"],
      ["trip", "p\nLOGOUT"],
    ] as const) {
      const problems = problemsOf({ ...doc, shogizone: { id: "me", [key]: value } });
      expect(problems.length, `${key}=${JSON.stringify(value)}`).toBeGreaterThan(0);
    }
  });

  it("requires at least one enabled server, and does not check a disabled one", () => {
    const doc = minimal();
    expect(problemsOf({ ...doc, floodgate: { enabled: false }, shogizone: { enabled: false } })).toContain(
      "at least one of floodgate.enabled and shogizone.enabled must be true",
    );
    expect(problemsOf({ ...doc, floodgate: { enabled: false } })).toEqual([]);
  });

  it("reads the trip from the environment", () => {
    const doc = { ...minimal(), floodgate: { id: "me", tripEnv: "FG_TRIP" } };
    expect(parseConfig(doc, { baseDir: dir, env: { FG_TRIP: "s3cret" } }).floodgate.trip).toBe("s3cret");
    expect(problemsOf(doc, {})).toContain("floodgate.tripEnv: environment variable FG_TRIP is not set");
    expect(problemsOf({ ...doc, floodgate: { id: "me", trip: "a", tripEnv: "FG_TRIP" } }, { FG_TRIP: "b" })).toContain(
      "floodgate: set either trip or tripEnv, not both",
    );
  });

  it("rejects malformed engine options", () => {
    for (const option of [{ type: "spin", value: "1" }, { type: "check", value: 1 }, { type: "button" }, 5, { type: "string", value: "a\nb" }]) {
      const doc = { ...minimal(), engine: { path: "engine.sh", options: { X: option } } };
      expect(problemsOf(doc).some((p) => p.startsWith("engine.options.X")), JSON.stringify(option)).toBe(true);
    }
  });

  it("rejects a document that is not a mapping", () => {
    expect(problemsOf(null)).toEqual(["the configuration must be a mapping"]);
    expect(problemsOf([1])).toEqual(["the configuration must be a mapping"]);
  });
});

describe("loadConfig", () => {
  it("reads YAML and JSON, resolving paths against the file's directory", () => {
    const yaml = path.join(dir, "a.yaml");
    fs.writeFileSync(yaml, "engine:\n  path: engine.sh\nfloodgate:\n  id: me\nshogizone:\n  enabled: false\n");
    expect(loadConfig(yaml, { env: {} }).engine.path).toBe(path.join(dir, "engine.sh"));
    const json = path.join(dir, "a.json");
    fs.writeFileSync(json, JSON.stringify(minimal()));
    expect(loadConfig(json, { env: {} }).shogizone.id).toBe("me");
  });

  it("reports unreadable files, syntax errors and duplicate keys", () => {
    expect(() => loadConfig(path.join(dir, "none.yaml"))).toThrow(ConfigError);
    const bad = path.join(dir, "bad.yaml");
    fs.writeFileSync(bad, "engine: [unclosed\n");
    expect(() => loadConfig(bad)).toThrow(/cannot parse/);
    fs.writeFileSync(bad, "logDir: a\nlogDir: b\n");
    expect(() => loadConfig(bad)).toThrow(/cannot parse/);
  });

  it("the example configuration is valid", () => {
    const example = path.resolve("floodzone.example.yaml");
    const config = loadConfig(example, { env: {}, skipEngineCheck: true });
    expect(config.floodgate.enabled && config.shogizone.enabled).toBe(true);
  });
});

describe("derived values", () => {
  const config = () =>
    parseConfig(
      {
        engine: { name: "E", path: "engine.sh", options: { USI_Hash: { type: "spin", value: 64 } } },
        floodgate: { id: "fg", trip: "fgtrip" },
        shogizone: { id: "sz" },
      },
      { baseDir: dir, env: {} },
    );

  it("builds the LOGIN password with and without a trip", () => {
    expect(loginPassword(config().floodgate)).toBe("floodgate-300-10F,fgtrip");
    expect(loginPassword(config().shogizone)).toBe("hayazashi-300-2F");
  });

  it("builds a bridge configuration that points at the relay and plays exactly one game", () => {
    expect(buildBridgeConfig(config(), "floodgate", 54321)).toEqual({
      usi: {
        name: "E",
        path: path.join(dir, "engine.sh"),
        options: { USI_Hash: { type: "spin", value: 64 } },
        enableEarlyPonder: false,
      },
      server: {
        protocolVersion: "v121_floodgate",
        host: "127.0.0.1",
        port: 54321,
        id: "fg",
        password: "floodgate-300-10F,fgtrip",
        tcpKeepalive: { initialDelay: 10 },
        blankLinePing: { initialDelay: 40, interval: 40 },
      },
      saveRecordFile: true,
      enableComment: true,
      recordFileNameTemplate: "{datetime}{_title}{_sente}{_gote}",
      recordFileFormat: ".csa",
      repeat: 1,
      autoRelogin: false,
      restartPlayerEveryGame: false,
    });
  });

  it("hides trips when printing", () => {
    const text = JSON.stringify(redactConfig(config()));
    expect(text).not.toContain("fgtrip");
    expect(text).toContain("*****");
    expect(redactConfig(config()).shogizone.trip).toBe("");
  });

  it("derives the schedule settings", () => {
    expect(scheduleConfigOf(config(), { floodgate: true, shogizone: false })).toEqual({
      floodgateEnabled: true,
      shogizoneEnabled: false,
      slotMinutes: [0, 30],
      joinWithinMs: 300_000,
      minLeadMs: 60_000,
    });
  });
});
