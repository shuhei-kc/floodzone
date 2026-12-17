#!/usr/bin/env node
/**
 * Command line entry point.
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { BridgePatchError, prepareBridge } from "./bridge-patch.js";
import { systemClock } from "./clock.js";
import { ConfigError, loadConfig, redactConfig, type Config, type ServerName } from "./config.js";
import { acquireLock, LockError } from "./lock.js";
import { FileLogger } from "./logger.js";
import { EXIT_ERROR, EXIT_INTERNAL, EXIT_OK, Supervisor, type StopSignal } from "./supervisor.js";

const USAGE = `floodzone - one USI engine on floodgate and ShogiZone

Usage:
  floodzone run <config> [--only floodgate|shogizone] [--once]
  floodzone validate <config>

Commands:
  run        Keep playing. After every game, connect to floodgate if one of its
             games is about to start, otherwise to ShogiZone.
  validate   Check the configuration and print it (trips are hidden).

Options for run:
  --only <server>   Use only this server.
  --once            Exit after the first session in which a game was played.

Stopping:
  Ctrl-C, SIGTERM or SIGHUP once: exit after the current game.
  Ctrl-C three times during a game: forced exit; the game is lost.
`;

/** Synchronous output. Used only before any session exists and at exit. */
function print(fd: 1 | 2, text: string): void {
  try {
    fs.writeSync(fd, text.endsWith("\n") ? text : `${text}\n`);
  } catch {
    // The terminal is gone; nothing to tell.
  }
}

type RunArgs = { command: "run"; configPath: string; only?: ServerName; once: boolean };
type Args = RunArgs | { command: "validate"; configPath: string } | { command: "help" };

export function parseArgs(argv: string[]): Args {
  if (argv.length === 0 || argv.includes("--help") || argv.includes("-h")) {
    return { command: "help" };
  }
  const [command, ...rest] = argv;
  if (command !== "run" && command !== "validate") {
    throw new Error(`unknown command: ${String(command)}`);
  }
  let configPath: string | undefined;
  let only: ServerName | undefined;
  let once = false;
  for (let i = 0; i < rest.length; i += 1) {
    const arg = rest[i] as string;
    if (command === "run" && arg === "--once") {
      once = true;
    } else if (command === "run" && arg === "--only") {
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
  if (command === "validate") {
    return { command, configPath };
  }
  return only === undefined ? { command, configPath, once } : { command, configPath, only, once };
}

function describeConfig(config: Config): string {
  return JSON.stringify(redactConfig(config), null, 2);
}

async function runCommand(args: RunArgs): Promise<number> {
  if (process.platform === "win32") {
    print(2, "floodzone supports Linux and macOS only.");
    return EXIT_ERROR;
  }
  const config = loadConfig(args.configPath);
  const bridge = prepareBridge();

  fs.mkdirSync(config.logDir, { recursive: true });
  const releaseLock = acquireLock(path.join(config.logDir, "floodzone.lock"));
  const logger = new FileLogger({ filePath: path.join(config.logDir, "floodzone.log") });
  let exitCode = EXIT_INTERNAL;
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

    for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"] as StopSignal[]) {
      process.on(signal, () => supervisor.handleSignal(signal));
    }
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
    releaseLock();
    await logger.close(2000);
  }
  return exitCode;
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
