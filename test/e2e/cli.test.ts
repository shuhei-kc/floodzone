/**
 * The real command, as its own process, with real signals: compiled with tsc and started with
 * node, against mock servers and the mock engine.
 *
 * Windows cannot deliver SIGTERM, SIGHUP or SIGINT to another process (it
 * simply ends it), so the signal tests are skipped there. Stopping through
 * "floodzone stop" is tested on every platform.
 */
import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { MOCK_ENGINE } from "../helpers/e2e.js";
import { MockCsaServer } from "../helpers/mock-csa-server.js";
import { sleep, waitFor } from "../helpers/net.js";

const isWindows = process.platform === "win32";
const repo = path.resolve(".");
// Under node_modules so that the compiled code finds usi-csa-bridge the normal way.
const outDir = path.join(repo, "node_modules", ".cache", "floodzone-cli-test");
const cli = path.join(outDir, "cli.js");

let dir: string;
let server: MockCsaServer;
const children: ChildProcess[] = [];
/** Background processes started with "floodzone start". */
const background: number[] = [];

type Running = { child: ChildProcess; output: () => string; exit: Promise<number | null> };

function start(args: string[], env: NodeJS.ProcessEnv = {}): Running {
  const child = spawn(process.execPath, [cli, ...args], {
    cwd: dir,
    env: { ...process.env, ...env },
    stdio: ["ignore", "pipe", "pipe"],
  });
  children.push(child);
  let output = "";
  child.stdout?.on("data", (d: Buffer) => (output += d.toString()));
  child.stderr?.on("data", (d: Buffer) => (output += d.toString()));
  const exit = new Promise<number | null>((resolve) => child.once("exit", (code) => resolve(code)));
  return { child, output: () => output, exit };
}

function writeConfig(extra: Record<string, unknown> = {}): string {
  const file = path.join(dir, "config.json");
  fs.writeFileSync(
    file,
    JSON.stringify({
      engine: { name: "MockEngine", path: MOCK_ENGINE, engineTimeoutSeconds: 20 },
      floodgate: { enabled: false },
      shogizone: { host: "127.0.0.1", port: server.port, id: "me", tripEnv: "SZ_TRIP" },
      advanced: { tickSeconds: 0.05, exitGraceSeconds: 3, killGraceSeconds: 2 },
      ...extra,
    }),
  );
  return file;
}

/** Every file below `root`, as one string. */
function allText(root: string): string {
  let text = "";
  for (const entry of fs.readdirSync(root, { withFileTypes: true, recursive: true })) {
    if (entry.isFile()) {
      text += fs.readFileSync(path.join(entry.parentPath, entry.name), "utf8");
    }
  }
  return text;
}

/** The command line of every process on this machine. */
function commandLines(): string[] {
  const text = isWindows
    ? execFileSync(
        "powershell.exe",
        ["-NoProfile", "-NonInteractive", "-Command", "Get-CimInstance Win32_Process | ForEach-Object { $_.CommandLine }"],
        { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 },
      )
    : execFileSync("ps", ["-eo", "args"], { encoding: "utf8" });
  return text.split(/\r?\n/);
}

/** Runs "floodzone start" and returns the pid of the background process. */
async function startInBackground(args: string[], env: NodeJS.ProcessEnv): Promise<number> {
  const started = start(["start", ...args], env);
  expect(await started.exit, started.output()).toBe(0);
  const pid = Number(/\(pid ([0-9]+)\)/.exec(started.output())?.[1]);
  expect(pid).toBeGreaterThan(0);
  background.push(pid);
  return pid;
}

/** True unless the process is gone or is only a zombie waiting to be reaped. */
function isRunning(pid: number): boolean {
  try {
    process.kill(pid, 0);
  } catch {
    return false;
  }
  try {
    const stat = fs.readFileSync(`/proc/${pid}/stat`, "utf8");
    return !stat.slice(stat.lastIndexOf(")") + 2).startsWith("Z");
  } catch {
    return process.platform !== "linux";
  }
}

beforeAll(() => {
  fs.rmSync(outDir, { recursive: true, force: true });
  execFileSync(
    process.execPath,
    [path.join(repo, "node_modules", "typescript", "bin", "tsc"), "-p", "tsconfig.build.json", "--outDir", outDir],
    { cwd: repo, stdio: "pipe" },
  );
}, 120_000);

afterAll(() => {
  fs.rmSync(outDir, { recursive: true, force: true });
});

afterEach(async () => {
  for (const child of children.splice(0)) {
    if (child.exitCode === null && child.signalCode === null) {
      child.kill("SIGKILL");
    }
  }
  for (const pid of background.splice(0)) {
    try {
      process.kill(pid, "SIGKILL");
    } catch {
      // Already gone, as it should be.
    }
  }
  await server?.close();
  // On Windows a directory cannot be removed while a process that is just
  // exiting still has it as its working directory.
  fs.rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
});

async function world(options: ConstructorParameters<typeof Object>[0] = {}): Promise<void> {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "floodzone-cli-"));
  server = await MockCsaServer.start("shogizone", options as never);
}

describe("floodzone command", () => {
  it.skipIf(isWindows)("SIGTERM during a game: the process stays until the game is over, then exits 0", async () => {
    await world({ matchAfterMs: 50 });
    const config = writeConfig();
    const run = start(["run", config], { SZ_TRIP: "tr1p-s3cret", MOCK_ENGINE_MODE: "move" });
    const conn = await server.connection();
    await waitFor(() => conn.lines.some((l) => l.startsWith("+7776FU")), "our first move");
    const lockPath = path.join(dir, "logs", "floodzone.lock");
    expect(fs.readFileSync(lockPath, "utf8").trim()).toBe(String(run.child.pid));

    // A second instance with the same log directory refuses to start.
    const second = start(["run", config], { SZ_TRIP: "tr1p-s3cret" });
    expect(await second.exit).toBe(1);
    expect(second.output()).toMatch(/another floodzone seems to be running/);
    expect(server.connections.length).toBe(1);

    // The trip is not on any command line.
    const ours = commandLines()
      .filter((l) => /^\S*node /.test(l))
      .filter((l) => l.includes(cli) || l.includes("usi-csa-bridge") || l.includes(MOCK_ENGINE));
    expect(ours.length).toBeGreaterThanOrEqual(3); // floodzone, the bridge, the engine
    expect(ours.join("\n")).not.toContain("tr1p-s3cret");

    run.child.kill("SIGTERM");
    run.child.kill("SIGHUP");
    run.child.kill("SIGINT");
    await sleep(800);
    expect(run.child.exitCode).toBeNull();
    expect(conn.closed).toBe(false);

    conn.finish("#TIME_UP", "#WIN");
    expect(await run.exit).toBe(0);
    expect(run.output()).toMatch(/\[shogizone\] WIN vs \S+ \(#TIME_UP/);
    expect(server.logins).toEqual(["LOGIN me hayazashi-300-2F,tr1p-s3cret"]);
    expect(server.connections.length).toBe(1);

    expect(fs.existsSync(lockPath)).toBe(false);
    expect(fs.readdirSync(path.join(dir, "logs", "run"))).toEqual([]);
    const games = fs.readFileSync(path.join(dir, "logs", "games.jsonl"), "utf8").trim().split("\n");
    expect(games.map((g) => (JSON.parse(g) as { result: string }).result)).toEqual(["WIN"]);
    expect(fs.readdirSync(path.join(dir, "records", "shogizone")).length).toBe(1);
    // The trip is in no log, record or console output.
    expect(allText(dir)).not.toContain("tr1p-s3cret");
    expect(run.output()).not.toContain("tr1p-s3cret");
  });

  it.skipIf(isWindows)("the third Ctrl-C during a game forces the exit with code 1 and leaves no process behind", async () => {
    await world({ matchAfterMs: 50 });
    const engineLog = path.join(dir, "engine.log");
    const run = start(["run", writeConfig()], {
      SZ_TRIP: "x",
      MOCK_ENGINE_MODE: "move",
      MOCK_ENGINE_LOG: engineLog,
    });
    const conn = await server.connection();
    await waitFor(() => conn.lines.some((l) => l.startsWith("+7776FU")), "our first move");
    const enginePid = Number(fs.readFileSync(engineLog, "utf8").split(" ")[0]);
    run.child.kill("SIGINT");
    await sleep(100);
    run.child.kill("SIGINT");
    await sleep(300);
    expect(run.child.exitCode).toBeNull();
    expect(conn.closed).toBe(false);
    run.child.kill("SIGINT");
    expect(await run.exit).toBe(1);
    expect(run.output()).toMatch(/THE GAME WILL BE LOST/);
    await waitFor(() => conn.closed, "the server connection to close");
    expect(isRunning(enginePid)).toBe(false);
  });

  it.skipIf(isWindows)("SIGTERM while waiting in the lobby exits promptly with code 0", async () => {
    await world({ matchAfterMs: null });
    const run = start(["run", writeConfig()], { SZ_TRIP: "x" });
    const conn = await server.connection();
    await waitFor(() => conn.lines.some((l) => l.startsWith("LOGIN")), "login");
    await sleep(200);
    run.child.kill("SIGTERM");
    expect(await run.exit).toBe(0);
    await waitFor(() => conn.closed, "the server connection to close");
    expect(conn.lines.filter((l) => l !== "")).toEqual(["LOGIN me hayazashi-300-2F,x"]);
  });

  it("start runs in the background; stop during a game takes effect only when the game is over", async () => {
    await world({ matchAfterMs: 50 });
    const config = writeConfig();
    const engineLog = path.join(dir, "engine.log");
    const env = { SZ_TRIP: "tr1p-s3cret", MOCK_ENGINE_MODE: "move", MOCK_ENGINE_LOG: engineLog };
    const pid = await startInBackground([config], env);
    const conn = await server.connection();
    await waitFor(() => conn.lines.some((l) => l.startsWith("+7776FU")), "our first move");
    const lockPath = path.join(dir, "logs", "floodzone.lock");
    expect(fs.readFileSync(lockPath, "utf8").trim()).toBe(String(pid));
    const enginePid = Number(fs.readFileSync(engineLog, "utf8").split(" ")[0]);

    // Neither "start" nor "run" gets past the one that is running.
    const second = start(["start", config], env);
    expect(await second.exit).toBe(1);
    expect(second.output()).toMatch(/already running/);
    const third = start(["run", config], env);
    expect(await third.exit).toBe(1);
    expect(third.output()).toMatch(/another floodzone seems to be running/);
    expect(server.connections.length).toBe(1);

    // The trip is not on any command line.
    const ours = commandLines().filter(
      (l) => l.includes(cli) || l.includes("usi-csa-bridge") || l.includes("mock-engine"),
    );
    expect(ours.length).toBeGreaterThanOrEqual(3); // floodzone, the bridge, the engine
    expect(ours.join("\n")).not.toContain("tr1p-s3cret");

    // "stop" needs neither the trip nor the engine.
    const stop = start(["stop", config], { SZ_TRIP: "" });
    expect(await stop.exit, stop.output()).toBe(0);
    expect(stop.output()).toContain(`(pid ${pid})`);
    await sleep(800);
    expect(isRunning(pid)).toBe(true);
    expect(conn.closed).toBe(false);

    conn.finish("#TIME_UP", "#WIN");
    await waitFor(() => !isRunning(pid), "floodzone to exit");
    expect(server.logins).toEqual(["LOGIN me hayazashi-300-2F,tr1p-s3cret"]);
    expect(server.connections.length).toBe(1);
    await waitFor(() => !isRunning(enginePid), "the engine to exit");

    expect(fs.existsSync(lockPath)).toBe(false);
    expect(fs.existsSync(path.join(dir, "logs", "floodzone.stop"))).toBe(false);
    expect(fs.readdirSync(path.join(dir, "logs", "run"))).toEqual([]);
    const log = fs.readFileSync(path.join(dir, "logs", "floodzone.log"), "utf8");
    expect(log).toMatch(/\[shogizone\] WIN vs \S+ \(#TIME_UP/);
    expect(log).toMatch(/floodzone stopped \(stop command\)/);
    const games = fs.readFileSync(path.join(dir, "logs", "games.jsonl"), "utf8").trim().split("\n");
    expect(games.map((g) => (JSON.parse(g) as { result: string }).result)).toEqual(["WIN"]);
    expect(fs.readdirSync(path.join(dir, "records", "shogizone")).length).toBe(1);
    // The trip is in no log and no record.
    expect(allText(dir)).not.toContain("tr1p-s3cret");

    // Nothing is running now, and "stop" says so.
    const idle = start(["stop", config]);
    expect(await idle.exit).toBe(1);
    expect(idle.output()).toMatch(/not running/);
  });

  it("stop while waiting in the lobby exits promptly", async () => {
    await world({ matchAfterMs: null });
    const config = writeConfig();
    const pid = await startInBackground([config], { SZ_TRIP: "x" });
    const conn = await server.connection();
    await waitFor(() => conn.lines.some((l) => l.startsWith("LOGIN")), "login");
    await sleep(200);
    const stop = start(["stop", config]);
    expect(await stop.exit).toBe(0);
    await waitFor(() => !isRunning(pid), "floodzone to exit");
    await waitFor(() => conn.closed, "the server connection to close");
    expect(conn.lines.filter((l) => l !== "")).toEqual(["LOGIN me hayazashi-300-2F,x"]);
    expect(fs.existsSync(path.join(dir, "logs", "floodzone.lock"))).toBe(false);
  });

  it("start reports a bad configuration itself instead of failing out of sight", async () => {
    await world({ matchAfterMs: null });
    const bad = start(["start", writeConfig({ typo: 1 })], { SZ_TRIP: "x" });
    expect(await bad.exit).toBe(1);
    expect(bad.output()).toContain("typo is not a known setting");
    expect(server.connections.length).toBe(0);
  });

  it("--once exits after one game; validate and bad input give the right exit codes", async () => {
    await world({ matchAfterMs: 50 });
    const config = writeConfig();
    const run = start(["run", config, "--once", "--only", "shogizone"], { SZ_TRIP: "x" });
    expect(await run.exit).toBe(0);
    expect(server.connections.length).toBe(1);

    const ok = start(["validate", config], { SZ_TRIP: "hidden-trip" });
    expect(await ok.exit).toBe(0);
    expect(ok.output()).toContain("OK");
    expect(ok.output()).not.toContain("hidden-trip");

    const missingEnv = start(["validate", config], { SZ_TRIP: "" });
    expect(await missingEnv.exit).toBe(1);

    const bad = start(["run", writeConfig({ typo: 1 })], { SZ_TRIP: "x" });
    expect(await bad.exit).toBe(1);
    expect(bad.output()).toContain("typo is not a known setting");
    expect(server.connections.length).toBe(1);

    const usage = start(["run"]);
    expect(await usage.exit).toBe(1);
    expect(usage.output()).toContain("Usage:");
  });
});
