/**
 * Logging that can never stall the event loop.
 *
 * The relay runs on the same event loop, so a blocked log write would delay
 * moves. Node writes to a terminal or a pipe synchronously: a terminal paused
 * with Ctrl-S, or a pipe whose reader has stopped, would block the whole
 * process. Therefore:
 *
 * - the log file is an ordinary asynchronous write stream, and
 * - console output goes through `fs.write` (libuv thread pool), one line at a
 *   time, from a bounded queue. If the console is stuck the queue fills up and
 *   further lines are dropped (they are still in the log file).
 *
 * Nothing in src/ may use `console.*`.
 */
import fs from "node:fs";

export type LogLevel = "debug" | "info" | "warn" | "error";

const LEVEL_ORDER: Record<LogLevel, number> = { debug: 10, info: 20, warn: 30, error: 40 };

export interface Logger {
  debug(message: string): void;
  info(message: string): void;
  warn(message: string): void;
  error(message: string): void;
  /** Flushes what can be flushed within `timeoutMs` and stops. */
  close(timeoutMs?: number): Promise<void>;
}

export type LoggerOptions = {
  /** Log file, appended to. Omit to log to the console only. */
  filePath?: string;
  /** File descriptor for console output (default 2, stderr). Null disables it. */
  consoleFd?: number | null;
  consoleLevel?: LogLevel;
  maxConsoleQueue?: number;
};

function pad(n: number, width = 2): string {
  return String(n).padStart(width, "0");
}

/** Local time with offset, e.g. `2026-12-18 09:30:01.123+09:00`. */
export function formatTimestamp(date: Date): string {
  const offsetMinutes = -date.getTimezoneOffset();
  const sign = offsetMinutes >= 0 ? "+" : "-";
  const abs = Math.abs(offsetMinutes);
  return (
    `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ` +
    `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}.${pad(date.getMilliseconds(), 3)}` +
    `${sign}${pad(Math.floor(abs / 60))}:${pad(abs % 60)}`
  );
}

export class FileLogger implements Logger {
  private stream: fs.WriteStream | null = null;
  private readonly consoleFd: number | null;
  private readonly consoleLevel: number;
  private readonly maxConsoleQueue: number;
  private consoleQueue: string[] = [];
  private consoleBusy = false;
  private consoleBroken = false;
  private dropped = 0;
  private idleWaiters: Array<() => void> = [];

  constructor(options: LoggerOptions) {
    this.consoleFd = options.consoleFd === undefined ? 2 : options.consoleFd;
    this.consoleLevel = LEVEL_ORDER[options.consoleLevel ?? "info"];
    this.maxConsoleQueue = options.maxConsoleQueue ?? 1000;
    if (options.filePath !== undefined) {
      const stream = fs.createWriteStream(options.filePath, { flags: "a" });
      // A full disk must not turn into an uncaught exception.
      stream.on("error", () => {
        this.stream = null;
      });
      this.stream = stream;
    }
  }

  debug(message: string): void {
    this.write("debug", message);
  }

  info(message: string): void {
    this.write("info", message);
  }

  warn(message: string): void {
    this.write("warn", message);
  }

  error(message: string): void {
    this.write("error", message);
  }

  private write(level: LogLevel, message: string): void {
    const line = `${formatTimestamp(new Date())} ${level.toUpperCase().padEnd(5)} ${message}\n`;
    const stream = this.stream;
    if (stream !== null && !stream.destroyed && stream.writable) {
      stream.write(line);
    }
    if (LEVEL_ORDER[level] >= this.consoleLevel) {
      this.toConsole(line);
    }
  }

  private toConsole(line: string): void {
    if (this.consoleFd === null || this.consoleBroken) {
      return;
    }
    if (this.consoleQueue.length >= this.maxConsoleQueue) {
      this.dropped += 1;
      return;
    }
    this.consoleQueue.push(line);
    this.pump();
  }

  private pump(): void {
    if (this.consoleBusy || this.consoleFd === null) {
      return;
    }
    let text = this.consoleQueue.shift();
    if (text === undefined) {
      for (const waiter of this.idleWaiters.splice(0)) {
        waiter();
      }
      return;
    }
    if (this.dropped > 0) {
      text = `... ${this.dropped} console lines dropped (see the log file) ...\n${text}`;
      this.dropped = 0;
    }
    this.consoleBusy = true;
    fs.write(this.consoleFd, text, (error) => {
      this.consoleBusy = false;
      if (error !== null) {
        // EPIPE or EIO: the terminal or pipe is gone. Keep running without it.
        this.consoleBroken = true;
        this.consoleQueue = [];
      }
      this.pump();
    });
  }

  close(timeoutMs = 1000): Promise<void> {
    const consoleIdle = new Promise<void>((resolve) => {
      if (!this.consoleBusy && this.consoleQueue.length === 0) {
        resolve();
      } else {
        this.idleWaiters.push(resolve);
      }
    });
    const fileDone = new Promise<void>((resolve) => {
      const stream = this.stream;
      this.stream = null;
      if (stream === null || stream.destroyed) {
        resolve();
      } else {
        stream.end(() => resolve());
      }
    });
    const timeout = new Promise<void>((resolve) => {
      setTimeout(resolve, timeoutMs).unref();
    });
    return Promise.race([Promise.all([consoleIdle, fileDone]).then(() => undefined), timeout]);
  }
}

/** A logger that keeps everything in memory. For tests. */
export class MemoryLogger implements Logger {
  readonly lines: Array<{ level: LogLevel; message: string }> = [];

  debug(message: string): void {
    this.lines.push({ level: "debug", message });
  }

  info(message: string): void {
    this.lines.push({ level: "info", message });
  }

  warn(message: string): void {
    this.lines.push({ level: "warn", message });
  }

  error(message: string): void {
    this.lines.push({ level: "error", message });
  }

  close(): Promise<void> {
    return Promise.resolve();
  }

  text(): string {
    return this.lines.map((l) => `${l.level} ${l.message}`).join("\n");
  }
}
