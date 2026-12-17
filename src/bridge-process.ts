/**
 * The usi-csa-bridge child process and its process group.
 *
 * The bridge is started in its own process group (`detached`), for two
 * reasons: Ctrl-C in the terminal then reaches floodzone only, not the bridge
 * or the engine; and the whole group, engine included, can be signalled at
 * once when a session has to be cleaned up.
 *
 * This class does not decide *whether* the bridge may be stopped. The session
 * does, and only after the relay's cut() gate has agreed.
 */
import { spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs";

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

  private constructor(child: ChildProcess, pid: number) {
    this.pid = pid;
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
      const child = spawn(process.execPath, args, {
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

  /** Signals the bridge and everything it started. False when nothing was signalled. */
  signalGroup(signal: NodeJS.Signals): boolean {
    if (this.confirmedGone) {
      return false;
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
        if (this.exit !== null && !(await isGroupAlive(this.pid))) {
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
    let gone = await waitGone(0);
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
