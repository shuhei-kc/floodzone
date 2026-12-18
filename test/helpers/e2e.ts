/** Shared set-up for end-to-end tests: real patched bridge, mock servers, mock engine. */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { prepareBridge } from "../../src/bridge-patch.js";
import type { Clock } from "../../src/clock.js";
import { parseConfig, type Config } from "../../src/config.js";
import { MemoryLogger } from "../../src/logger.js";
import type { SessionOutcome } from "../../src/session.js";
import { Supervisor, type SupervisorOptions } from "../../src/supervisor.js";
import { MockCsaServer, type MockServerOptions } from "./mock-csa-server.js";
import { waitFor } from "./net.js";

// Windows cannot run a script by its first line; the bridge starts a .cmd through cmd.exe.
export const MOCK_ENGINE = fileURLToPath(
  new URL(
    process.platform === "win32" ? "../fixtures/mock-engine.cmd" : "../fixtures/mock-engine.mjs",
    import.meta.url,
  ),
);

export const MIN = 60_000;
/** 2026-12-18 09:30:00 JST, a floodgate slot. */
export const SLOT = Date.UTC(2026, 11, 18, 0, 30, 0);

/** A wall clock that tests can set; real time keeps running from the set point. */
export class TestClock implements Clock {
  private offset = 0;

  constructor(startAtMs: number) {
    this.set(startAtMs);
  }

  set(wallMs: number): void {
    this.offset = wallMs - Date.now();
  }

  now(): number {
    return Date.now() + this.offset;
  }

  mono(): number {
    return performance.now();
  }
}

export type World = {
  dir: string;
  floodgate: MockCsaServer;
  shogizone: MockCsaServer;
  config: Config;
  clock: TestClock;
  logger: MemoryLogger;
  outcomes: SessionOutcome[];
  supervisor: Supervisor;
  /** Starts the supervisor; the promise resolves with the exit code. */
  start(): Promise<number>;
  /** Text of every bridge log written so far, in session order. */
  sessionLogs(): string;
  waitOutcomes(n: number, timeoutMs?: number): Promise<void>;
  cleanup(): Promise<void>;
};

export type WorldOptions = {
  startAt: number;
  floodgate?: MockServerOptions;
  shogizone?: MockServerOptions;
  /** Overrides merged into the configuration document. */
  configOverrides?: {
    floodgate?: Record<string, unknown>;
    shogizone?: Record<string, unknown>;
    csa?: Record<string, unknown>;
    advanced?: Record<string, unknown>;
  };
  supervisor?: Partial<Pick<SupervisorOptions, "only" | "once">>;
  /** Started in place of the patched bridge (which createWorld still prepares). */
  bridgeScript?: string;
  onOutcome?: (outcome: SessionOutcome, world: World) => void;
};

export async function createWorld(options: WorldOptions): Promise<World> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "floodzone-e2e-"));
  const floodgate = await MockCsaServer.start("floodgate", options.floodgate ?? {});
  const shogizone = await MockCsaServer.start("shogizone", options.shogizone ?? {});
  const overrides = options.configOverrides ?? {};
  const config = parseConfig(
    {
      engine: {
        name: "MockEngine",
        path: MOCK_ENGINE,
        options: { USI_Ponder: { type: "check", value: false } },
        engineTimeoutSeconds: 20,
      },
      floodgate: {
        host: "127.0.0.1",
        port: floodgate.port,
        id: "me",
        gameName: "floodgate-300-10F",
        trip: "fg-secret",
        minLeadSeconds: 1,
        matchGraceSeconds: 1,
        ...overrides.floodgate,
      },
      shogizone: {
        host: "127.0.0.1",
        port: shogizone.port,
        id: "me",
        gameName: "hayazashi-300-2F",
        trip: "sz-secret",
        ...overrides.shogizone,
      },
      csa: { ...overrides.csa },
      logDir: path.join(dir, "logs"),
      record: { dir: path.join(dir, "records") },
      advanced: {
        tickSeconds: 0.05,
        connectTimeoutSeconds: 3,
        loginTimeoutSeconds: 3,
        exitGraceSeconds: 3,
        killGraceSeconds: 2,
        backoffInitialSeconds: 0.2,
        backoffMaxSeconds: 1,
        ...overrides.advanced,
      },
    },
    { baseDir: dir },
  );
  const clock = new TestClock(options.startAt);
  const logger = new MemoryLogger();
  const outcomes: SessionOutcome[] = [];
  const bridge = prepareBridge();
  const world = {} as World;
  const supervisor = new Supervisor({
    config,
    logger,
    clock,
    bridgeScript: options.bridgeScript ?? bridge.scriptPath,
    ...options.supervisor,
    onOutcome: (outcome) => {
      outcomes.push(outcome);
      options.onOutcome?.(outcome, world);
    },
  });
  let running: Promise<number> | null = null;
  Object.assign(world, {
    dir,
    floodgate,
    shogizone,
    config,
    clock,
    logger,
    outcomes,
    supervisor,
    start: () => {
      running = supervisor.run();
      return running;
    },
    sessionLogs: () => {
      const logDir = path.join(config.logDir, "sessions");
      if (!fs.existsSync(logDir)) {
        return "";
      }
      return fs
        .readdirSync(logDir)
        .sort((a, b) => a.slice(-30).localeCompare(b.slice(-30)) || a.localeCompare(b))
        .map((name) => fs.readFileSync(path.join(logDir, name), "utf8"))
        .join("\n");
    },
    waitOutcomes: (n: number, timeoutMs = 20_000) =>
      waitFor(() => outcomes.length >= n, `${n} session outcome(s)`, timeoutMs),
    cleanup: async () => {
      supervisor.requestStop("test cleanup");
      if (running !== null) {
        // If a test failed in the middle of a game, end that game.
        supervisor.currentSession?.force();
        await running;
      }
      await floodgate.close();
      await shogizone.close();
      fs.rmSync(dir, { recursive: true, force: true });
    },
  } satisfies Omit<World, never>);
  return world;
}
