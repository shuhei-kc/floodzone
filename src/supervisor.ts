/**
 * The outer loop: decide where to play, run one session, repeat.
 *
 * Stopping is always "after the current game". Signals and internal errors
 * only set a flag; the session's withdrawal policy acts on it when, and only
 * when, the relay's gate agrees that no game can be affected.
 */
import fs from "node:fs";
import path from "node:path";
import type { Clock } from "./clock.js";
import { scheduleConfigOf, SERVER_NAMES, type Config, type ServerName } from "./config.js";
import type { Logger } from "./logger.js";
import { decide, type Decision } from "./schedule.js";
import { startSession, type SessionHandle, type SessionOutcome } from "./session.js";

export const EXIT_OK = 0;
export const EXIT_ERROR = 1;
/** Internal error (EX_SOFTWARE). A service manager should restart floodzone. */
export const EXIT_INTERNAL = 70;

export type SupervisorOptions = {
  config: Config;
  logger: Logger;
  clock: Clock;
  /** The patched bridge bundle. */
  bridgeScript: string;
  /** Use only this server. */
  only?: ServerName;
  /** Stop after the first session that played a game. */
  once?: boolean;
  /** Called after every session. Exceptions are logged and ignored. */
  onOutcome?: (outcome: SessionOutcome) => void;
};

/** SIGBREAK is Ctrl-Break on Windows; it is treated like SIGTERM. */
export type StopSignal = "SIGINT" | "SIGTERM" | "SIGHUP" | "SIGBREAK";

type Backoff = { failures: number; untilMono: number };

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

function opponentOf(outcome: SessionOutcome): string {
  const g = outcome.game;
  return (g.yourTurn === "-" ? g.nameBlack : g.nameWhite) ?? "?";
}

/** One line per game, e.g. `[shogizone] WIN vs Foo (#RESIGN, 112 plies, id …)`. */
export function formatGameLine(outcome: SessionOutcome): string {
  const g = outcome.game;
  const plies = g.positionMoves + g.moves;
  return `[${outcome.server}] ${g.result ?? "?"} vs ${opponentOf(outcome)} (${g.endReason ?? "no reason given"}, ${plies} plies, id ${g.gameId ?? "?"})`;
}

export class Supervisor {
  private readonly config: Config;
  private readonly logger: Logger;
  private readonly clock: Clock;
  private readonly enabled: Record<ServerName, boolean>;
  private readonly backoff: Record<ServerName, Backoff> = {
    floodgate: { failures: 0, untilMono: 0 },
    shogizone: { failures: 0, untilMono: 0 },
  };
  private current: SessionHandle | null = null;
  private stopReason: string | null = null;
  private exitCode = EXIT_OK;
  private interrupts = 0;
  private sessionCounter = 0;
  private running = false;

  constructor(private readonly options: SupervisorOptions) {
    this.config = options.config;
    this.logger = options.logger;
    this.clock = options.clock;
    this.enabled = {
      floodgate: this.config.floodgate.enabled,
      shogizone: this.config.shogizone.enabled,
    };
    if (options.only !== undefined) {
      if (!this.enabled[options.only]) {
        throw new Error(`--only ${options.only}: that server is not enabled in the configuration`);
      }
      for (const name of SERVER_NAMES) {
        this.enabled[name] = name === options.only;
      }
    }
  }

  get stopping(): boolean {
    return this.stopReason !== null;
  }

  get currentSession(): SessionHandle | null {
    return this.current;
  }

  /** Stop after the current game, or at once when no game is in sight. */
  requestStop(reason: string): void {
    if (this.stopReason === null) {
      this.stopReason = reason;
      const inGame = this.current?.inGame() === true;
      this.logger.info(
        inGame
          ? `stop requested (${reason}): a game is in progress, floodzone will exit when it ends`
          : `stop requested (${reason})`,
      );
    }
  }

  /**
   * Signal policy. The first signal of any kind requests a stop. During a
   * game, a second SIGINT only warns and a third one forces the shutdown,
   * losing the game. SIGTERM, SIGHUP and SIGBREAK never force anything.
   */
  handleSignal(signal: StopSignal): void {
    const first = this.stopReason === null;
    this.requestStop(signal);
    if (signal !== "SIGINT") {
      return;
    }
    this.interrupts += 1;
    if (first || this.current === null || !this.current.inGame()) {
      return;
    }
    if (this.interrupts < 3) {
      this.logger.warn(
        "a game is in progress and floodzone will exit when it ends. Press Ctrl-C once more to force the shutdown: THE GAME WILL BE LOST.",
      );
      return;
    }
    this.exitCode = EXIT_ERROR;
    this.current.force();
  }

  /**
   * Called for uncaught exceptions and unhandled rejections. Never exits in
   * the middle of a game: it schedules the stop and lets the game finish.
   */
  reportInternalError(error: unknown, origin: string): void {
    const text = error instanceof Error ? (error.stack ?? error.message) : String(error);
    this.logger.error(`internal error (${origin}): ${text}`);
    this.exitCode = EXIT_INTERNAL;
    this.requestStop("internal error");
  }

  /** Runs until stopped. Resolves with the process exit code. */
  async run(): Promise<number> {
    if (this.running) {
      throw new Error("Supervisor.run() called twice");
    }
    this.running = true;
    const { config, logger } = this;
    logger.info(
      `floodzone started: engine ${config.engine.name}; servers: ${SERVER_NAMES.filter((n) => this.enabled[n]).join(", ")}`,
    );
    let waitingLogged: string | null = null;
    while (this.stopReason === null) {
      try {
        if (!this.enabled.floodgate && !this.enabled.shogizone) {
          logger.error("no usable server is left; exiting");
          this.exitCode = EXIT_ERROR;
          break;
        }
        const decision = this.decideNow();
        const server = decision.target;
        const wait = this.backoff[server].untilMono - this.clock.mono();
        if (wait > 0) {
          const note = `${server}:${this.backoff[server].failures}`;
          if (waitingLogged !== note) {
            waitingLogged = note;
            logger.info(`[${server}] waiting ${Math.ceil(wait / 1000)}s before retrying (${decision.reason})`);
          }
          await sleep(Math.min(wait, 1000, config.advanced.tickSeconds * 1000));
          continue;
        }
        waitingLogged = null;
        const outcome = await this.runOneSession(decision);
        await this.afterSession(outcome);
      } catch (e) {
        // The loop itself failed. If a session is still running, let it finish.
        this.reportInternalError(e, "supervisor loop");
        const session = this.current;
        if (session !== null) {
          await session.done.catch(() => {});
          this.current = null;
        }
      }
    }
    logger.info(`floodzone stopped (${this.stopReason ?? "no usable server"})`);
    return this.exitCode;
  }

  private decideNow(): Decision {
    return decide(this.clock.now(), scheduleConfigOf(this.config, this.enabled));
  }

  private nextSessionId(): string {
    this.sessionCounter += 1;
    const stamp = formatSessionStamp(this.clock.now());
    return `${stamp}-${String(this.sessionCounter).padStart(4, "0")}`;
  }

  private async runOneSession(decision: Decision): Promise<SessionOutcome> {
    const { config, logger, clock } = this;
    const server = decision.target;
    await this.pruneSessionLogs();
    const sessionId = this.nextSessionId();
    logger.info(`[${server} ${sessionId}] starting a session: ${decision.reason}`);

    const withdrawPolicy = (): string | null => {
      if (this.stopReason !== null) {
        return `stop requested (${this.stopReason})`;
      }
      if (decision.target === "floodgate") {
        const grace = config.floodgate.matchGraceSeconds * 1000;
        if (grace > 0 && clock.now() >= decision.slotAtMs + grace) {
          return `no game ${config.floodgate.matchGraceSeconds}s after the floodgate slot`;
        }
        return null;
      }
      if (config.shogizone.leaveLobbyForFloodgate && this.enabled.floodgate) {
        const now = this.decideNow();
        if (now.target === "floodgate") {
          return `leaving the lobby for floodgate: ${now.reason}`;
        }
      }
      return null;
    };

    const session = startSession({
      sessionId,
      server,
      config,
      bridgeScript: this.options.bridgeScript,
      logger,
      clock,
      withdrawPolicy,
    });
    this.current = session;
    try {
      return await session.done;
    } finally {
      this.current = null;
    }
  }

  private async afterSession(outcome: SessionOutcome): Promise<void> {
    const { logger, config } = this;
    const tag = `[${outcome.server} ${outcome.sessionId}]`;
    const backoff = this.backoff[outcome.server];

    if (outcome.engineStartupMs !== null) {
      if (this.enabled.floodgate && isStartupSlow(outcome.engineStartupMs, config.floodgate.minLeadSeconds)) {
        logger.warn(
          `${tag} engine start-up took ${(outcome.engineStartupMs / 1000).toFixed(1)}s, more than half of floodgate.minLeadSeconds (${config.floodgate.minLeadSeconds}s); consider raising it`,
        );
      }
    }

    switch (outcome.kind) {
      case "played":
        logger.info(formatGameLine(outcome));
        break;
      case "withdrawn":
        logger.info(`${tag} left without a game: ${outcome.detail}`);
        break;
      case "guardRejected":
        this.enabled[outcome.server] = false;
        logger.error(
          `${tag} ${outcome.server} is DISABLED for the rest of this run: its Game_Summary cannot be handled safely (${outcome.detail}). See the session log.`,
        );
        break;
      case "rejected":
        logger.warn(`${tag} ${outcome.detail}`);
        break;
      default:
        logger.warn(`${tag} session failed (${outcome.kind}): ${outcome.detail}`);
        break;
    }

    // Back off after failures, so a broken server or engine is not hammered.
    const failed =
      outcome.kind === "connectFailed" ||
      outcome.kind === "loginFailed" ||
      outcome.kind === "bridgeFailed" ||
      (outcome.kind === "disconnected" && !outcome.gameSeen);
    if (failed && !outcome.loggedIn) {
      backoff.failures += 1;
    } else if (failed) {
      backoff.failures = 1;
    } else {
      backoff.failures = 0;
    }
    if (failed) {
      const delay = Math.min(
        config.advanced.backoffInitialSeconds * 2 ** (backoff.failures - 1),
        config.advanced.backoffMaxSeconds,
      );
      backoff.untilMono = this.clock.mono() + delay * 1000;
    } else {
      backoff.untilMono = 0;
    }

    if (outcome.gameSeen) {
      await this.appendGameRecord(outcome);
    }
    if (outcome.kind === "disconnected" && outcome.gameSeen) {
      logger.error(
        `${tag} the connection was lost after a game had been offered or started (phase ${outcome.phase}); the game may be lost`,
      );
    }

    if (outcome.leftoverProcesses) {
      // Starting another engine next to a surviving one would lose games on time.
      this.exitCode = EXIT_ERROR;
      this.requestStop("processes of the last session could not be stopped");
    }
    if (this.options.once === true && outcome.kind === "played") {
      this.requestStop("--once");
    }
    try {
      this.options.onOutcome?.(outcome);
    } catch (e) {
      logger.error(`onOutcome callback failed: ${String(e)}`);
    }
  }

  private async appendGameRecord(outcome: SessionOutcome): Promise<void> {
    const g = outcome.game;
    const entry = {
      endedAt: new Date(outcome.endedAtMs).toISOString(),
      startedAt: new Date(outcome.startedAtMs).toISOString(),
      server: outcome.server,
      sessionId: outcome.sessionId,
      outcome: outcome.kind,
      result: g.result,
      endReason: g.endReason,
      gameId: g.gameId,
      black: g.nameBlack,
      white: g.nameWhite,
      side: g.yourTurn === "-" ? "white" : g.yourTurn === "+" ? "black" : null,
      opponent: opponentOf(outcome),
      positionMoves: g.positionMoves,
      moves: g.moves,
      detail: outcome.detail,
    };
    try {
      await fs.promises.appendFile(
        path.join(this.config.logDir, "games.jsonl"),
        JSON.stringify(entry) + "\n",
      );
    } catch (e) {
      this.logger.warn(`cannot write games.jsonl: ${String(e)}`);
    }
  }

  /** Keeps the newest session logs. A full disk would hurt a running game. */
  private async pruneSessionLogs(): Promise<void> {
    const dir = path.join(this.config.logDir, "sessions");
    try {
      const names = (await fs.promises.readdir(dir)).filter((n) => n.endsWith(".log")).sort();
      const excess = names.length - (this.config.advanced.keepSessionLogs - 1);
      for (const name of names.slice(0, Math.max(0, excess))) {
        await fs.promises.rm(path.join(dir, name), { force: true });
      }
    } catch {
      // The directory does not exist yet.
    }
  }
}

/** Session IDs and session-log names use UTC, so they sort correctly whatever the local zone does. */
export function formatSessionStamp(wallMs: number): string {
  const d = new Date(wallMs);
  const p = (n: number) => String(n).padStart(2, "0");
  return `${d.getUTCFullYear()}${p(d.getUTCMonth() + 1)}${p(d.getUTCDate())}-${p(d.getUTCHours())}${p(d.getUTCMinutes())}${p(d.getUTCSeconds())}`;
}

/** True when the engine needed more than half of the lead time floodgate sessions are given. */
export function isStartupSlow(engineStartupMs: number, minLeadSeconds: number): boolean {
  return engineStartupMs > (minLeadSeconds * 1000) / 2;
}
