/**
 * The usi-csa-bridge child process and its process group.
 *
 * The bridge is started in its own process group (`detached`), for two
 * reasons: Ctrl-C in the terminal then reaches floodzone only, not the bridge
 * or the engine; and the whole group, engine included, can be signalled at
 * once when a session has to be cleaned up.
 *
 * Windows has neither of these, so the same two goals are reached differently
 * there (see WINDOWS_LAUNCHER and win-process.ts): the bridge gets a hidden
 * console of its own, and the processes of the session are tracked through the
 * process table.
 *
 * This class does not decide *whether* the bridge may be stopped. The session
 * does, and only after the relay's cut() gate has agreed.
 */
import { execFile, spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { isPidFree, listProcesses, ProcessTree } from "./win-process.js";

const isWindows = process.platform === "win32";

/**
 * Windows: what `detached` starts instead of the bridge itself.
 *
 * A detached process has no console. If the bridge were that process, Windows
 * would open a new, visible console window for the engine of every game, and
 * closing that window would kill the engine. If the bridge were not detached,
 * it would share floodzone's console and Ctrl-C there would reach the bridge
 * and the engine directly.
 *
 * So this launcher is the detached process. It starts the bridge with
 * `windowsHide`, which gives the bridge a new console whose window is hidden;
 * the engine inherits that console. Nobody can type Ctrl-C into it or close
 * it. The launcher then only waits and passes the exit code on.
 */
export const WINDOWS_LAUNCHER = [
  'const { spawn } = require("node:child_process");',
  'const child = spawn(process.execPath, process.argv.slice(1), { stdio: "inherit", windowsHide: true });',
  'child.on("error", () => process.exit(1));',
  'child.on("exit", (code) => process.exit(code === null ? 1 : code));',
].join(" ");

function taskkillPath(): string {
  const root = process.env.SystemRoot ?? process.env.windir ?? "C:\\Windows";
  return path.join(root, "System32", "taskkill.exe");
}

export type BridgeSpawnOptions = {
  /** The patched bundle. */
  scriptPath: string;
  configPath: string;
  /** Absolute directory for game records. */
  recordDir: string;
  saveRecord: boolean;
  engineTimeoutSeconds: number;
  cwd: string;
  /** Open file descriptor that receives the bridge's stdout and stderr. */
  logFd: number;
};

export type BridgeExit = { code: number | null; signal: NodeJS.Signals | null };

export type ConfirmGoneOptions = {
  /** Time allowed after SIGTERM, and again after SIGKILL. */
  killGraceMs: number;
  pollMs?: number;
};

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/**
 * True when a process of the group is still running. Zombies do not count:
 * they hold no CPU and no engine, and in a container without an init process
 * nobody may ever reap them.
 */
export async function isGroupAlive(pgid: number): Promise<boolean> {
  try {
    process.kill(-pgid, 0);
  } catch (e) {
    // ESRCH: no such group. EPERM would mean it exists but is not ours.
    return (e as NodeJS.ErrnoException).code === "EPERM";
  }
  if (process.platform !== "linux") {
    return true;
  }
  let entries: string[];
  try {
    entries = await fs.promises.readdir("/proc");
  } catch {
    return true;
  }
  for (const entry of entries) {
    if (!/^[0-9]+$/.test(entry)) {
      continue;
    }
    let stat: string;
    try {
      stat = await fs.promises.readFile(`/proc/${entry}/stat`, "utf8");
    } catch {
      continue; // Exited meanwhile.
    }
    // "pid (comm) state ppid pgrp ..." and comm may itself contain ") ".
    const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
    const state = fields[0];
    const pgrp = Number(fields[2]);
    if (pgrp === pgid && state !== "Z" && state !== "X") {
      return true;
    }
  }
  return false;
}

export class BridgeProcess {
  readonly pid: number;
  /** Resolves when the bridge process itself has exited. Never rejects. */
  readonly exited: Promise<BridgeExit>;
  private exit: BridgeExit | null = null;
  /** Set once the group was seen empty. It is never signalled again after that. */
  private confirmedGone = false;
  /** Windows: the processes of this session, as far as they were seen. */
  private readonly tree: ProcessTree | null;

  private constructor(child: ChildProcess, pid: number) {
    this.pid = pid;
    this.tree = isWindows ? new ProcessTree(pid) : null;
    this.exited = new Promise((resolve) => {
      child.once("exit", (code, signal) => {
        this.exit = { code, signal };
        resolve(this.exit);
      });
    });
  }

  /** Starts the bridge. Rejects when the process cannot be started. */
  static start(options: BridgeSpawnOptions): Promise<BridgeProcess> {
    const args = [
      options.scriptPath,
      options.configPath,
      "--record-dir",
      options.recordDir,
      "--engine-timeout",
      String(Math.ceil(options.engineTimeoutSeconds)),
      "--log-level",
      "info",
    ];
    if (options.saveRecord) {
      args.push("--save-record");
    }
    return new Promise((resolve, reject) => {
      const command = isWindows ? ["-e", WINDOWS_LAUNCHER, "--", ...args] : args;
      const child = spawn(process.execPath, command, {
        cwd: options.cwd,
        detached: true,
        // The bridge writes straight into the log file. A pipe would make it
        // depend on floodzone reading fast enough.
        stdio: ["ignore", options.logFd, options.logFd],
        windowsHide: true,
      });
      child.once("error", reject);
      child.once("spawn", () => {
        child.off("error", reject);
        // Later errors (e.g. a failed kill) must not become uncaught exceptions.
        child.on("error", () => {});
        if (child.pid === undefined) {
          reject(new Error("bridge started without a pid"));
          return;
        }
        resolve(new BridgeProcess(child, child.pid));
      });
    });
  }

  get hasExited(): boolean {
    return this.exit !== null;
  }

  get exitInfo(): BridgeExit | null {
    return this.exit;
  }

  /**
   * Windows: looks at the process table and remembers which processes belong
   * to this session. A process that is started and orphaned between two calls
   * is not seen, so the session calls this once the engine is up.
   * Resolves to false when the table could not be read. Never rejects.
   */
  async track(): Promise<boolean> {
    if (this.tree === null || this.confirmedGone) {
      return true;
    }
    const table = await listProcesses();
    if (table === null) {
      return false;
    }
    this.tree.update(table, this.exit === null);
    return true;
  }

  /** True while the bridge or anything it started is still running. */
  async hasLiveProcesses(): Promise<boolean> {
    if (this.confirmedGone) {
      return false;
    }
    if (this.tree === null) {
      return this.exit === null || (await isGroupAlive(this.pid));
    }
    if (this.exit === null) {
      return true;
    }
    // A pid that no process has needs no further proof.
    if (this.tree.pids().every((pid) => pid === this.pid || isPidFree(pid))) {
      return false;
    }
    // Some pid is in use: by one of ours, or by a stranger that got the number.
    const table = await listProcesses();
    if (table === null) {
      return true;
    }
    this.tree.update(table, false);
    return this.tree.alive(table).length > 0;
  }

  /**
   * Windows: ends every process of the session. There is no polite signal on
   * Windows; both SIGTERM and SIGKILL end up here.
   */
  private async killTreeWindows(): Promise<void> {
    const tree = this.tree;
    if (tree === null) {
      return;
    }
    if (this.exit === null) {
      // The launcher is running, so the tree can be walked from it.
      await new Promise<void>((resolve) => {
        try {
          execFile(
            taskkillPath(),
            ["/PID", String(this.pid), "/T", "/F"],
            { windowsHide: true, timeout: 15_000 },
            () => resolve(),
          );
        } catch {
          resolve();
        }
      });
    }
    // Whatever is left: only processes proven to be ours by pid and creation time.
    const table = await listProcesses();
    if (table === null || this.confirmedGone) {
      return;
    }
    tree.update(table, this.exit === null);
    for (const entry of tree.alive(table)) {
      try {
        process.kill(entry.pid, "SIGKILL");
      } catch {
        // Gone meanwhile.
      }
    }
  }

  /** Signals the bridge and everything it started. False when nothing was signalled. */
  signalGroup(signal: NodeJS.Signals): boolean {
    if (this.confirmedGone) {
      return false;
    }
    if (isWindows) {
      void this.killTreeWindows();
      return true;
    }
    try {
      process.kill(-this.pid, signal);
      return true;
    } catch {
      return false;
    }
  }

  /**
   * Makes sure nothing of this session is left running before the next one
   * starts: two engines competing for the CPU would lose games on time.
   *
   * Waits for the group to disappear, escalating to SIGTERM and then SIGKILL.
   * Returns false if processes survive even that; the caller must then not
   * start another session.
   *
   * Call only when the session is over (the relay is closed or was cut).
   */
  async confirmGone(options: ConfirmGoneOptions): Promise<boolean> {
    const pollMs = options.pollMs ?? 50;
    const waitGone = async (ms: number): Promise<boolean> => {
      const deadline = performance.now() + ms;
      for (;;) {
        if (!(await this.hasLiveProcesses())) {
          return true;
        }
        if (performance.now() >= deadline) {
          return false;
        }
        await sleep(pollMs);
      }
    };
    if (this.confirmedGone) {
      return true;
    }
    // A kill on Windows is always the hard kind, so what is still shutting
    // down gets the grace period to finish by itself first.
    let gone = await waitGone(isWindows ? options.killGraceMs : 0);
    if (!gone) {
      this.signalGroup("SIGTERM");
      gone = await waitGone(options.killGraceMs);
    }
    if (!gone) {
      this.signalGroup("SIGKILL");
      gone = await waitGone(options.killGraceMs);
    }
    if (gone) {
      this.confirmedGone = true;
    }
    return gone;
  }
}
