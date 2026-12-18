#!/usr/bin/env node
/**
 * Command line entry point.
 */
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { BridgePatchError, prepareBridge } from "./bridge-patch.js";
import { systemClock } from "./clock.js";
import { ConfigError, loadConfig, redactConfig, type Config, type ServerName } from "./config.js";
import { acquireLock, lockHolder, LockError } from "./lock.js";
import { FileLogger } from "./logger.js";
import { EXIT_ERROR, EXIT_INTERNAL, EXIT_OK, Supervisor, type StopSignal } from "./supervisor.js";

const USAGE = `floodzone - one USI engine on floodgate and ShogiZone

Usage:
  floodzone run <config> [--only floodgate|shogizone] [--once]
  floodzone start <config> [--only floodgate|shogizone] [--once]
  floodzone stop <config>
  floodzone validate <config>

Commands:
  run        Keep playing. After every game, connect to floodgate if one of its
             games is about to start, otherwise to ShogiZone.
  start      The same in the background, without a terminal. Use this on
             Windows, where closing the terminal of "run" ends the game.
  stop       Ask the running floodzone to exit after the current game.
  validate   Check the configuration and print it (trips are hidden).

Options for run and start:
  --only <server>   Use only this server.
  --once            Exit after the first session in which a game was played.

Stopping:
  "floodzone stop", Ctrl-C, SIGTERM or SIGHUP once: exit after the current game.
  Ctrl-C three times during a game: forced exit; the game is lost.
`;

const LOCK_FILE = "floodzone.lock";
/** Created by "floodzone stop"; the running floodzone looks for it. */
const STOP_FILE = "floodzone.stop";

/** Synchronous output. Used only before any session exists and at exit. */
function print(fd: 1 | 2, text: string): void {
  try {
    fs.writeSync(fd, text.endsWith("\n") ? text : `${text}\n`);
  } catch {
    // The terminal is gone; nothing to tell.
  }
}

type RunArgs = { command: "run" | "start"; configPath: string; only?: ServerName; once: boolean };
type Args = RunArgs | { command: "validate" | "stop"; configPath: string } | { command: "help" };

export function parseArgs(argv: string[]): Args {
  if (argv.length === 0 || argv.includes("--help") || argv.includes("-h")) {
    return { command: "help" };
  }
  const [command, ...rest] = argv;
  if (command !== "run" && command !== "start" && command !== "stop" && command !== "validate") {
    throw new Error(`unknown command: ${String(command)}`);
  }
  const takesRunOptions = command === "run" || command === "start";
  let configPath: string | undefined;
  let only: ServerName | undefined;
  let once = false;
  for (let i = 0; i < rest.length; i += 1) {
    const arg = rest[i] as string;
    if (takesRunOptions && arg === "--once") {
      once = true;
    } else if (takesRunOptions && arg === "--only") {
      const value = rest[i + 1];
      if (value !== "floodgate" && value !== "shogizone") {
        throw new Error("--only must be followed by floodgate or shogizone");
      }
      only = value;
      i += 1;
    } else if (arg.startsWith("-")) {
      throw new Error(`unknown option: ${arg}`);
    } else if (configPath === undefined) {
      configPath = arg;
    } else {
      throw new Error(`unexpected argument: ${arg}`);
    }
  }
  if (configPath === undefined) {
    throw new Error("the configuration file is missing");
  }
  if (command === "validate" || command === "stop") {
    return { command, configPath };
  }
  return only === undefined ? { command, configPath, once } : { command, configPath, only, once };
}

function describeConfig(config: Config): string {
  return JSON.stringify(redactConfig(config), null, 2);
}

async function runCommand(args: RunArgs): Promise<number> {
  const config = loadConfig(args.configPath);
  const bridge = prepareBridge();

  fs.mkdirSync(config.logDir, { recursive: true });
  const releaseLock = acquireLock(path.join(config.logDir, LOCK_FILE));
  const stopFile = path.join(config.logDir, STOP_FILE);
  // A request that an earlier run never saw is not meant for this one.
  fs.rmSync(stopFile, { force: true });
  const logger = new FileLogger({ filePath: path.join(config.logDir, "floodzone.log") });
  let exitCode = EXIT_INTERNAL;
  let stopWatch: NodeJS.Timeout | null = null;
  try {
    logger.info(
      `usi-csa-bridge ${bridge.version} verified; using ${bridge.scriptPath}${bridge.created ? " (created)" : ""}`,
    );
    const supervisor = new Supervisor({
      config,
      logger,
      clock: systemClock,
      bridgeScript: bridge.scriptPath,
      once: args.once,
      ...(args.only === undefined ? {} : { only: args.only }),
    });

    const signals: StopSignal[] = ["SIGINT", "SIGTERM", "SIGHUP"];
    if (process.platform === "win32") {
      signals.push("SIGBREAK");
    }
    for (const signal of signals) {
      process.on(signal, () => supervisor.handleSignal(signal));
    }
    // "floodzone stop": the same request as SIGTERM, for where signals cannot be sent.
    stopWatch = setInterval(
      () => {
        fs.access(stopFile, (error) => {
          if (error === null) {
            supervisor.requestStop("stop command");
            fs.rm(stopFile, { force: true }, () => {});
          }
        });
      },
      Math.min(1000, config.advanced.tickSeconds * 1000),
    );
    // A closed terminal or a broken pipe must not end a game.
    process.stdout.on("error", () => {});
    process.stderr.on("error", () => {});
    process.on("uncaughtException", (error, origin) => {
      supervisor.reportInternalError(error, origin);
    });
    process.on("unhandledRejection", (reason) => {
      supervisor.reportInternalError(reason, "unhandledRejection");
    });

    exitCode = await supervisor.run();
  } finally {
    if (stopWatch !== null) {
      clearInterval(stopWatch);
    }
    fs.rmSync(stopFile, { force: true });
    releaseLock();
    await logger.close(2000);
  }
  return exitCode;
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/**
 * Starts "run" as a background process that has no terminal: nothing typed or
 * closed anywhere can reach it. It is stopped with "floodzone stop".
 */
async function startCommand(args: RunArgs): Promise<number> {
  // Whatever can be checked is checked here, where the user sees the answer.
  const config = loadConfig(args.configPath);
  prepareBridge();
  fs.mkdirSync(config.logDir, { recursive: true });
  const lockPath = path.join(config.logDir, LOCK_FILE);
  const holder = lockHolder(lockPath);
  if (holder !== null) {
    print(2, `floodzone: already running (pid ${holder}, lock file ${lockPath})`);
    return EXIT_ERROR;
  }
  const childArgs = [fileURLToPath(import.meta.url), "run", path.resolve(args.configPath)];
  if (args.only !== undefined) {
    childArgs.push("--only", args.only);
  }
  if (args.once) {
    childArgs.push("--once");
  }
  const child = spawn(process.execPath, childArgs, {
    detached: true,
    stdio: "ignore",
    windowsHide: true,
  });
  let exited: number | null | undefined;
  child.once("exit", (code) => {
    exited = code;
  });
  child.once("error", () => {
    exited = null;
  });
  const logPath = path.join(config.logDir, "floodzone.log");
  const deadline = performance.now() + 30_000;
  while (exited === undefined && lockHolder(lockPath) !== child.pid) {
    if (performance.now() >= deadline) {
      print(2, `floodzone: the background process (pid ${child.pid ?? "?"}) did not report in; see ${logPath}`);
      child.unref();
      return EXIT_ERROR;
    }
    await sleep(50);
  }
  if (exited !== undefined) {
    print(2, `floodzone: the background process exited at once (code ${exited ?? "?"}); see ${logPath}`);
    return EXIT_ERROR;
  }
  child.unref();
  print(1, `floodzone is running in the background (pid ${child.pid}).`);
  print(1, `  log:  ${logPath}`);
  print(1, `  stop: floodzone stop ${args.configPath}   (exits after the current game)`);
  return EXIT_OK;
}

function stopCommand(configPath: string): number {
  const config = loadConfig(configPath, { skipEngineCheck: true, allowMissingTripEnv: true });
  const holder = lockHolder(path.join(config.logDir, LOCK_FILE));
  if (holder === null) {
    print(2, `floodzone: not running (no live lock in ${config.logDir})`);
    return EXIT_ERROR;
  }
  fs.writeFileSync(path.join(config.logDir, STOP_FILE), `${new Date().toISOString()}\n`);
  print(1, `floodzone (pid ${holder}) will exit after the current game, or at once if no game is on.`);
  return EXIT_OK;
}

export async function main(argv: string[]): Promise<number> {
  let args: Args;
  try {
    args = parseArgs(argv);
  } catch (e) {
    print(2, `floodzone: ${(e as Error).message}\n\n${USAGE}`);
    return EXIT_ERROR;
  }
  try {
    switch (args.command) {
      case "help":
        print(1, USAGE);
        return EXIT_OK;
      case "validate": {
        const config = loadConfig(args.configPath);
        print(1, describeConfig(config));
        print(1, "OK");
        return EXIT_OK;
      }
      case "run":
        return await runCommand(args);
      case "start":
        return await startCommand(args);
      case "stop":
        return stopCommand(args.configPath);
    }
  } catch (e) {
    if (e instanceof ConfigError || e instanceof BridgePatchError || e instanceof LockError) {
      print(2, `floodzone: ${e.message}`);
      return EXIT_ERROR;
    }
    print(2, `floodzone: ${e instanceof Error ? (e.stack ?? e.message) : String(e)}`);
    return EXIT_INTERNAL;
  }
}

// Run only when executed directly, not when imported by tests.
function isMainModule(): boolean {
  try {
    const invoked = process.argv[1];
    return (
      invoked !== undefined &&
      fs.realpathSync(invoked) === fs.realpathSync(fileURLToPath(import.meta.url))
    );
  } catch {
    return false;
  }
}

if (isMainModule()) {
  void main(process.argv.slice(2)).then((code) => {
    // Sessions are over here; a stuck console write must not keep us alive.
    process.exit(code);
  });
}
