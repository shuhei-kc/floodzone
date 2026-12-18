import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { BridgeProcess } from "../../src/bridge-process.js";
import { parseArgs } from "../../src/cli.js";
import { acquireLock, LockError } from "../../src/lock.js";
import { FileLogger, formatTimestamp } from "../../src/logger.js";
import { formatSessionStamp, isStartupSlow } from "../../src/supervisor.js";
import { waitFor } from "../helpers/net.js";

const isWindows = process.platform === "win32";

let dir: string;

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "floodzone-misc-"));
});

afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true });
});

describe("source rules", () => {
  it("src never uses console.* or process.stdout/stderr.write (they can block the event loop)", () => {
    const offenders: string[] = [];
    for (const name of fs.readdirSync("src")) {
      const text = fs.readFileSync(path.join("src", name), "utf8");
      text.split("\n").forEach((line, i) => {
        const code = line.replace(/\/\/.*$/, "");
        if (/^\s*\*/.test(line) || /^\s*\/\*/.test(line)) {
          return;
        }
        if (/\bconsole\.\w+\(/.test(code) || /process\.(stdout|stderr)\.write\(/.test(code)) {
          offenders.push(`${name}:${i + 1}`);
        }
      });
    }
    expect(offenders).toEqual([]);
  });

  it("synchronous file I/O appears only in start-up code", () => {
    const allowed = new Set(["bridge-patch.ts", "cli.ts", "config.ts", "lock.ts"]);
    const offenders = fs
      .readdirSync("src")
      .filter((name) => !allowed.has(name))
      .filter((name) => /\b\w+Sync\(/.test(fs.readFileSync(path.join("src", name), "utf8")));
    expect(offenders).toEqual([]);
  });
});

describe("parseArgs", () => {
  it("parses the commands", () => {
    expect(parseArgs([])).toEqual({ command: "help" });
    expect(parseArgs(["run", "--help"])).toEqual({ command: "help" });
    expect(parseArgs(["validate", "c.yaml"])).toEqual({ command: "validate", configPath: "c.yaml" });
    expect(parseArgs(["run", "c.yaml"])).toEqual({ command: "run", configPath: "c.yaml", once: false });
    expect(parseArgs(["run", "--only", "floodgate", "c.yaml", "--once"])).toEqual({
      command: "run",
      configPath: "c.yaml",
      only: "floodgate",
      once: true,
    });
  });

  it("rejects what it does not understand", () => {
    expect(() => parseArgs(["play", "c.yaml"])).toThrow(/unknown command/);
    expect(() => parseArgs(["run"])).toThrow(/missing/);
    expect(() => parseArgs(["run", "c.yaml", "--only", "wdoor"])).toThrow(/--only/);
    expect(() => parseArgs(["run", "c.yaml", "--fast"])).toThrow(/unknown option/);
    expect(() => parseArgs(["run", "a.yaml", "b.yaml"])).toThrow(/unexpected argument/);
    expect(() => parseArgs(["validate", "c.yaml", "--once"])).toThrow(/unknown option/);
  });
});

describe("lock", () => {
  it("is exclusive, and released by its owner", () => {
    const lockPath = path.join(dir, "floodzone.lock");
    const release = acquireLock(lockPath);
    expect(fs.readFileSync(lockPath, "utf8").trim()).toBe(String(process.pid));
    expect(() => acquireLock(lockPath)).toThrow(LockError);
    release();
    expect(fs.existsSync(lockPath)).toBe(false);
    acquireLock(lockPath)();
  });

  it("takes over a lock only when its owner no longer exists", async () => {
    const lockPath = path.join(dir, "floodzone.lock");
    const child = spawn(process.execPath, ["-e", "setTimeout(() => {}, 60000)"]);
    const pid = child.pid as number;
    fs.writeFileSync(lockPath, `${pid}\n`);
    expect(() => acquireLock(lockPath)).toThrow(/another floodzone seems to be running/);
    child.kill("SIGKILL");
    await new Promise((resolve) => child.once("exit", resolve));
    const release = acquireLock(lockPath);
    expect(fs.readFileSync(lockPath, "utf8").trim()).toBe(String(process.pid));
    release();
  });

  it("does not take over a lock it cannot interpret", () => {
    const lockPath = path.join(dir, "floodzone.lock");
    fs.writeFileSync(lockPath, "not a pid\n");
    expect(() => acquireLock(lockPath)).toThrow(LockError);
    expect(fs.readFileSync(lockPath, "utf8")).toBe("not a pid\n");
  });
});

describe("FileLogger", () => {
  it("writes every level to the file and info and above to the console", async () => {
    const filePath = path.join(dir, "a.log");
    const consolePath = path.join(dir, "console.txt");
    const fd = fs.openSync(consolePath, "a");
    const logger = new FileLogger({ filePath, consoleFd: fd });
    logger.debug("d");
    logger.info("i");
    logger.warn("w");
    logger.error("e");
    await logger.close();
    fs.closeSync(fd);
    const file = fs.readFileSync(filePath, "utf8").trim().split("\n");
    expect(file.map((l) => l.split(" ").slice(2).join(" ").trim())).toEqual(["DEBUG d", "INFO  i", "WARN  w", "ERROR e"]);
    expect(fs.readFileSync(consolePath, "utf8").trim().split("\n").length).toBe(3);
  });

  // Node on Windows gives a pipe no file descriptor, so this cannot be set up there.
  it.skipIf(isWindows)("does not block or grow without bound when the console is stuck", async () => {
    // A pipe nobody reads fills up after 64 KiB; writes to it then never complete.
    const child = spawn(process.execPath, ["-e", "setTimeout(() => {}, 60000)"], {
      stdio: ["pipe", "ignore", "ignore"],
    });
    const fd = (child.stdin as unknown as { _handle: { fd: number } })._handle.fd;
    const filePath = path.join(dir, "b.log");
    const logger = new FileLogger({ filePath, consoleFd: fd, maxConsoleQueue: 50 });
    const line = "x".repeat(1024);
    const started = performance.now();
    for (let i = 0; i < 2000; i += 1) {
      logger.info(line);
    }
    const elapsed = performance.now() - started;
    expect(elapsed).toBeLessThan(2000);
    await logger.close(300);
    // Everything is in the file even though the console took almost nothing.
    await waitFor(() => fs.readFileSync(filePath, "utf8").split("\n").length === 2001, "log file complete");
    child.kill("SIGKILL");
  });

  it("survives a console that is gone", async () => {
    const fd = fs.openSync(path.join(dir, "gone.txt"), "a");
    fs.closeSync(fd);
    const logger = new FileLogger({ filePath: path.join(dir, "c.log"), consoleFd: fd });
    logger.info("one");
    logger.info("two");
    await logger.close();
    expect(fs.readFileSync(path.join(dir, "c.log"), "utf8")).toContain("two");
  });

  it("formats local time with its offset", () => {
    expect(formatTimestamp(new Date())).toMatch(/^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d\.\d{3}[+-]\d\d:\d\d$/);
  });
});

describe("BridgeProcess", () => {
  /** Starts a fake "bridge" that spawns a fake "engine" in the same process group. */
  async function startFake(script: string): Promise<{ bridge: BridgeProcess; logFd: number; pidFile: string }> {
    const scriptPath = path.join(dir, "fake-bridge.cjs");
    const pidFile = path.join(dir, "engine.pid");
    fs.writeFileSync(scriptPath, script.replaceAll("PIDFILE", JSON.stringify(pidFile)));
    const logFd = fs.openSync(path.join(dir, "bridge.log"), "a");
    const bridge = await BridgeProcess.start({
      scriptPath,
      configPath: path.join(dir, "none.json"),
      recordDir: dir,
      saveRecord: true,
      engineTimeoutSeconds: 5,
      cwd: dir,
      logFd,
    });
    return { bridge, logFd, pidFile };
  }

  it("passes the expected arguments and runs in its own process group", async () => {
    const { bridge, logFd } = await startFake(
      `console.log(JSON.stringify(process.argv.slice(2))); console.log("pgid-is-pid", process.pid);`,
    );
    const exit = await bridge.exited;
    fs.closeSync(logFd);
    expect(exit).toEqual({ code: 0, signal: null });
    const log = fs.readFileSync(path.join(dir, "bridge.log"), "utf8");
    expect(JSON.parse(log.split("\n")[0]!)).toEqual([
      path.join(dir, "none.json"),
      "--record-dir",
      dir,
      "--engine-timeout",
      "5",
      "--log-level",
      "info",
      "--save-record",
    ]);
    expect(await bridge.confirmGone({ killGraceMs: 500 })).toBe(true);
    expect(bridge.signalGroup("SIGKILL")).toBe(false); // Never signalled again.
  });

  it("removes an engine that outlives the bridge and ignores SIGTERM", async () => {
    // The engine writes its own pid. On Windows it is started through cmd.exe,
    // as a real engine given as .bat is: a direct child of the bridge would
    // die with the bridge there, the child of cmd.exe does not.
    const engineScript = path.join(dir, "fake-engine.cjs");
    fs.writeFileSync(
      engineScript,
      `require("node:fs").writeFileSync(${JSON.stringify(path.join(dir, "engine.pid"))}, String(process.pid));
       process.on("SIGTERM", () => {}); setInterval(() => {}, 1000);`,
    );
    const engineCommand = isWindows ? ["cmd.exe", "/c", "node", engineScript] : [process.execPath, engineScript];
    // On Windows the engine is found through the process table, which has to
    // be read while the bridge is still there; the session does the same.
    const { bridge, logFd, pidFile } = await startFake(`
      const { spawn } = require("node:child_process");
      const command = ${JSON.stringify(engineCommand)};
      spawn(command[0], command.slice(1), { stdio: "ignore" });
      setTimeout(() => process.exit(0), ${isWindows ? 4000 : 200});
    `);
    await waitFor(() => fs.existsSync(pidFile) && fs.readFileSync(pidFile, "utf8") !== "", "the engine to start");
    if (isWindows) {
      expect(await bridge.track()).toBe(true);
    }
    await bridge.exited;
    fs.closeSync(logFd);
    const enginePid = Number(fs.readFileSync(pidFile, "utf8"));
    expect(await bridge.hasLiveProcesses()).toBe(true);
    const started = performance.now();
    expect(await bridge.confirmGone({ killGraceMs: 300 })).toBe(true);
    expect(performance.now() - started).toBeGreaterThanOrEqual(250); // SIGTERM was tried first.
    expect(await bridge.hasLiveProcesses()).toBe(false);
    expect(() => process.kill(enginePid, 0)).toSatisfy((probe: () => void) => {
      try {
        probe();
        // It may still exist as a zombie; it must not be running.
        const stat = fs.readFileSync(`/proc/${enginePid}/stat`, "utf8");
        return stat.slice(stat.lastIndexOf(")") + 2).startsWith("Z");
      } catch {
        return true;
      }
    });
  });

  it("rejects when the process cannot be started", async () => {
    const logFd = fs.openSync(path.join(dir, "x.log"), "a");
    await expect(
      BridgeProcess.start({
        scriptPath: "x.js",
        configPath: "c.json",
        recordDir: dir,
        saveRecord: false,
        engineTimeoutSeconds: 1,
        cwd: path.join(dir, "no-such-dir"),
        logFd,
      }),
    ).rejects.toThrow();
    fs.closeSync(logFd);
  });
});

describe("supervisor helpers", () => {
  it("session stamps are UTC whatever the local time zone is", () => {
    const saved = process.env.TZ;
    try {
      for (const tz of ["Asia/Tokyo", "America/New_York", "UTC"]) {
        process.env.TZ = tz;
        expect(formatSessionStamp(Date.UTC(2026, 11, 17, 23, 5, 9)), tz).toBe("20261217-230509");
      }
    } finally {
      if (saved === undefined) {
        delete process.env.TZ;
      } else {
        process.env.TZ = saved;
      }
    }
  });

  it("warns about engine start-up only above half of minLeadSeconds", () => {
    expect(isStartupSlow(200, 10)).toBe(false);
    expect(isStartupSlow(5_000, 10)).toBe(false);
    expect(isStartupSlow(5_001, 10)).toBe(true);
    expect(isStartupSlow(29_000, 60)).toBe(false);
    expect(isStartupSlow(31_000, 60)).toBe(true);
  });
});
