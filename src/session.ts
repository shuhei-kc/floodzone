/**
 * One session: start the bridge, relay it to one server, and wait until it is
 * over. A session plays at most one game.
 *
 * Ending a session early always goes through `terminate()`, which asks the
 * relay's cut() gate first and touches the bridge process only if the gate
 * agreed. Once a Game_Summary is in sight the gate refuses, so from then on
 * only the server and the bridge can end the session.
 */
import fs from "node:fs";
import path from "node:path";
import { BridgeProcess } from "./bridge-process.js";
import type { Clock } from "./clock.js";
import { buildBridgeConfig, type Config, type ServerName } from "./config.js";
import type { GameInfo, Phase, SideTime } from "./csa-observer.js";
import type { Logger } from "./logger.js";
import { Relay, type CloseCause } from "./relay.js";

export type SessionOutcome = {
  server: ServerName;
  sessionId: string;
  kind:
    /** A game was played to its result. */
    | "played"
    /** floodzone left on purpose before any game was offered. */
    | "withdrawn"
    /** The summary guard refused the offered game. */
    | "guardRejected"
    /** The server sent REJECT (the opponent did not agree). */
    | "rejected"
    | "connectFailed"
    | "loginFailed"
    /** The bridge or the engine did not come up. */
    | "bridgeFailed"
    /** The connection ended some other way, possibly in the middle of a game. */
    | "disconnected";
  detail: string;
  /** The server accepted the login. */
  loggedIn: boolean;
  /** A Game_Summary was seen, whether or not the game was finished. */
  gameSeen: boolean;
  phase: Phase;
  game: GameInfo;
  /** Time from starting the bridge until it connected (engine start-up), if it did. */
  engineStartupMs: number | null;
  bridgeExitCode: number | null;
  /** Processes of this session could not be removed. No further session may start. */
  leftoverProcesses: boolean;
  startedAtMs: number;
  endedAtMs: number;
};

/** Returns a reason to leave now, or null to stay. Asked only while leaving is safe. */
export type WithdrawPolicy = () => string | null;

export type SessionOptions = {
  sessionId: string;
  server: ServerName;
  config: Config;
  /** The patched bridge bundle. */
  bridgeScript: string;
  logger: Logger;
  clock: Clock;
  withdrawPolicy: WithdrawPolicy;
};

export type SessionHandle = {
  readonly sessionId: string;
  readonly server: ServerName;
  readonly done: Promise<SessionOutcome>;
  /** True while a game is offered or being played: nothing may interrupt it. */
  inGame(): boolean;
  phase(): Phase;
  /**
   * Kills the bridge without asking the gate. Only for the operator's explicit
   * forced shutdown; an ongoing game is lost.
   */
  force(): void;
};

type EarlyEnd = { kind: SessionOutcome["kind"]; detail: string };

/** Windows: when to take the first look at the processes of a session. */
const EARLY_TRACK_MS = 1500;

export function startSession(options: SessionOptions): SessionHandle {
  const { sessionId, server, config, logger, clock } = options;
  const advanced = config.advanced;
  const tag = `[${server} ${sessionId}]`;
  const serverConfig = config[server];

  const relay = new Relay({
    upstreamHost: serverConfig.host,
    upstreamPort: serverConfig.port,
    connectTimeoutMs: advanced.connectTimeoutSeconds * 1000,
    keepAliveInitialDelayMs: config.csa.tcpKeepaliveInitialDelaySeconds * 1000,
    summaryGuard: config.csa.summaryGuard,
    summaryTimeoutMs: advanced.summaryTimeoutSeconds * 1000,
  });

  let bridge: BridgeProcess | null = null;
  let forced = false;
  let loggedIn = false;
  let gameSeen = false;
  let earlyEnd: EarlyEnd | null = null;
  let guardReason: string | null = null;
  let closeCause: CloseCause | null = null;
  let relayClosedAt: number | null = null;
  let bridgeConnectedAt: number | null = null;
  let upstreamConnectedAt: number | null = null;
  let spawnedAt = clock.mono();
  const startedAtMs = clock.now();

  relay.on("downstream", () => {
    bridgeConnectedAt = clock.mono();
    logger.info(
      `${tag} engine ready after ${((bridgeConnectedAt - spawnedAt) / 1000).toFixed(1)}s; connecting to ${serverConfig.host}:${serverConfig.port}`,
    );
    // The engine is up: everything this session started exists now.
    trackProcesses();
  });
  relay.on("upstream", () => {
    upstreamConnectedAt = clock.mono();
    logger.debug(`${tag} connected to the server`);
  });
  relay.on("phase", (phase, previous) => {
    logger.debug(`${tag} phase ${previous} -> ${phase}`);
    switch (phase) {
      case "WAITING":
        loggedIn = true;
        logger.info(`${tag} logged in as ${serverConfig.id}, waiting for a game (${serverConfig.gameName})`);
        break;
      case "LOGIN_FAILED":
        logger.error(`${tag} the server refused the login (check id, gameName and trip)`);
        break;
      case "OFFERED":
        gameSeen = true;
        logger.info(`${tag} a game is being offered; floodzone will not intervene from here on`);
        break;
      case "PLAYING": {
        gameSeen = true;
        const g = relay.gameInfo;
        logger.info(
          `${tag} game started: ${g.nameBlack ?? "?"} vs ${g.nameWhite ?? "?"}, we are ${g.yourTurn === "-" ? "white" : "black"}, id ${g.gameId ?? "?"}`,
        );
        // For the supervised first run: compare this with the first "go" in the session log.
        logger.info(
          `${tag} time as announced by the server: black ${describeTime(g.black)}, white ${describeTime(g.white)}, ${g.positionMoves} move(s) in the starting position`,
        );
        break;
      }
      case "REJECTED":
        logger.warn(`${tag} the game was rejected before it started`);
        // The bridge would reconnect in 10 seconds; end the session instead.
        terminate({ kind: "rejected", detail: "the server sent REJECT" });
        break;
      case "GAME_OVER":
        logger.debug(`${tag} result line received`);
        break;
      case "UNKNOWN":
        logger.error(`${tag} the observer failed; this session will not be interrupted by floodzone`);
        break;
      case "PRE_LOGIN":
        break;
    }
  });
  relay.on("guardRejected", (reason) => {
    guardReason = reason;
    logger.error(`${tag} summary guard refused the game: ${reason}`);
  });
  relay.on("cutRace", () => {
    logger.warn(
      `${tag} a Game_Summary arrived right after leaving: the server had already paired us, and the opponent's game is cancelled`,
    );
  });
  relay.on("observerError", (e) => {
    logger.error(`${tag} observer error: ${String(e)}`);
  });
  relay.on("socketError", (side, e) => {
    logger.warn(`${tag} ${side} socket error: ${e.message}`);
  });
  relay.on("closed", (cause) => {
    closeCause = cause;
    relayClosedAt = clock.mono();
    logger.debug(`${tag} relay closed (${cause})`);
  });

  let trackWarned = false;
  /**
   * Windows: note which processes belong to this session, so that an engine
   * left behind can be found after the bridge is gone. Does nothing elsewhere.
   */
  function trackProcesses(): void {
    const running = bridge;
    if (running === null) {
      return;
    }
    void running.track().then((ok) => {
      if (!ok && !trackWarned) {
        trackWarned = true;
        logger.warn(
          `${tag} cannot read the process table; an engine left behind by this session would go unnoticed`,
        );
      }
    });
  }

  /**
   * The only way to end a live session early. Returns false, having changed
   * nothing, unless the relay agrees that no game can be affected.
   */
  function terminate(end: EarlyEnd): boolean {
    if (earlyEnd !== null) {
      return true;
    }
    if (!relay.cut()) {
      logger.error(`${tag} refused to end the session (${end.detail}): a game may be in progress`);
      return false;
    }
    earlyEnd = end;
    logger.info(`${tag} ending the session: ${end.detail}`);
    // The relay is cut, so the bridge has no connection left to lose.
    bridge?.signalGroup("SIGTERM");
    return true;
  }

  function checkTimers(): void {
    if (earlyEnd !== null || relay.state === "CUT" || relay.state === "CLOSED") {
      return;
    }
    // S4: once a game is in sight, no timeout and no policy applies.
    if (gameSeen || !relay.isSafeToAbort()) {
      return;
    }
    const now = clock.mono();
    if (bridgeConnectedAt === null) {
      const limit = (config.engine.engineTimeoutSeconds + advanced.bridgeConnectExtraSeconds) * 1000;
      if (bridge !== null && now - spawnedAt > limit) {
        terminate({ kind: "bridgeFailed", detail: "the bridge did not connect in time (engine start-up)" });
        return;
      }
    } else if (
      relay.phase === "PRE_LOGIN" &&
      upstreamConnectedAt !== null &&
      now - upstreamConnectedAt > advanced.loginTimeoutSeconds * 1000
    ) {
      terminate({ kind: "loginFailed", detail: "no reply to LOGIN in time" });
      return;
    }
    const reason = options.withdrawPolicy();
    if (reason !== null) {
      terminate({ kind: "withdrawn", detail: reason });
    }
  }

  async function run(): Promise<SessionOutcome> {
    const runDir = path.join(config.logDir, "run", sessionId);
    const confDir = path.join(runDir, "conf");
    const sessionLogDir = path.join(config.logDir, "sessions");
    const sessionLogPath = path.join(sessionLogDir, `${sessionId}-${server}.log`);
    const recordDir = path.join(config.record.dir, server);
    let logFile: fs.promises.FileHandle | null = null;
    let leftoverProcesses = false;
    let startError: string | null = null;
    let timer: NodeJS.Timeout | null = null;
    let earlyTrack: NodeJS.Timeout | null = null;

    try {
      await fs.promises.mkdir(sessionLogDir, { recursive: true });
      await fs.promises.mkdir(recordDir, { recursive: true });
      await fs.promises.mkdir(confDir, { recursive: true, mode: 0o700 });
      await fs.promises.chmod(confDir, 0o700);
      const port = await relay.listen();
      const configPath = path.join(confDir, "bridge.json");
      // Contains the trip: owner-only, and removed when the session ends.
      await fs.promises.writeFile(
        configPath,
        JSON.stringify(buildBridgeConfig(config, server, port), null, 2),
        { mode: 0o600 },
      );
      logFile = await fs.promises.open(sessionLogPath, "a");
      spawnedAt = clock.mono();
      bridge = await BridgeProcess.start({
        scriptPath: options.bridgeScript,
        configPath,
        recordDir,
        saveRecord: config.record.save,
        engineTimeoutSeconds: config.engine.engineTimeoutSeconds,
        cwd: runDir,
        logFd: logFile.fd,
      });
      logger.debug(`${tag} bridge started (pid ${bridge.pid}), log: ${sessionLogPath}`);
      // A first look early on, in case the engine never becomes ready. Not
      // needed once the bridge has connected: that already took a look, and a
      // game may be about to start.
      earlyTrack = setTimeout(() => {
        if (bridgeConnectedAt === null) {
          trackProcesses();
        }
      }, EARLY_TRACK_MS);
      if (forced) {
        bridge.signalGroup("SIGKILL");
      }
    } catch (e) {
      startError = (e as Error).message;
      logger.error(`${tag} cannot start the session: ${startError}`);
      relay.cut(); // Nothing is connected yet, so this always succeeds.
    }

    if (bridge !== null) {
      const running = bridge;
      timer = setInterval(() => {
        try {
          checkTimers();
        } catch (e) {
          logger.error(`${tag} timer check failed: ${String(e)}`);
        }
      }, advanced.tickSeconds * 1000);

      // The bridge normally ends by itself: after a game, after a failed login
      // and whenever its connection is closed. Give it exitGraceSeconds once
      // the relay is closed, then remove whatever is left.
      const exitGraceMs = advanced.exitGraceSeconds * 1000;
      for (;;) {
        const exited = await Promise.race([
          running.exited.then(() => true),
          new Promise<boolean>((resolve) => setTimeout(() => resolve(false), advanced.tickSeconds * 1000)),
        ]);
        if (exited) {
          break;
        }
        if (relayClosedAt !== null && clock.mono() - relayClosedAt > exitGraceMs) {
          logger.warn(`${tag} the bridge did not exit by itself; stopping it`);
          break;
        }
      }
      clearInterval(timer);
      timer = null;
      if (earlyTrack !== null) {
        clearTimeout(earlyTrack);
      }

      if (relay.state === "IDLE") {
        relay.cut(); // The bridge exited without ever connecting.
      } else if (relay.state !== "CLOSED" && relay.state !== "CUT" && running.hasExited) {
        // The bridge is gone; its socket closes and the relay follows.
        const deadline = clock.mono() + 5000;
        while (relayClosedAt === null && clock.mono() < deadline) {
          await new Promise((resolve) => setTimeout(resolve, 20));
        }
        // On Windows the process that exited is the launcher, not the bridge.
        // If the bridge is still connected, it may still be playing, and
        // confirmGone below would kill it. Wait until it lets go of the
        // connection, or until the cut() gate agrees that no game is left;
        // only a forced shutdown skips this.
        let warned = false;
        while (relayClosedAt === null && relay.bridgeAttached && !forced && !relay.cut()) {
          if (!warned) {
            warned = true;
            logger.error(
              `${tag} the process floodzone started has exited but the bridge is still connected; waiting for the game to end before cleaning up`,
            );
          }
          await new Promise((resolve) => setTimeout(resolve, 100));
        }
      }
      // From here the session is over: the relay is closed or cut, the
      // operator forced the shutdown, or the bridge process itself has exited
      // with no game left on the connection.
      leftoverProcesses = !(await running.confirmGone({ killGraceMs: advanced.killGraceSeconds * 1000 }));
      if (leftoverProcesses) {
        logger.error(`${tag} processes of this session are still running and could not be stopped`);
      }
    }

    relay.closeListener();
    if (logFile !== null) {
      await logFile.close().catch(() => {});
    }
    await fs.promises.rm(runDir, { recursive: true, force: true }).catch((e: unknown) => {
      logger.warn(`${tag} cannot remove ${runDir}: ${String(e)}`);
    });

    const game: GameInfo = structuredClone(relay.gameInfo) as GameInfo;
    const phase = relay.phase;
    const bridgeExitCode = bridge === null ? null : (bridge.exitInfo?.code ?? null);
    const base = {
      server,
      sessionId,
      loggedIn,
      gameSeen,
      phase,
      game,
      engineStartupMs: bridgeConnectedAt === null ? null : Math.round(bridgeConnectedAt - spawnedAt),
      bridgeExitCode,
      leftoverProcesses,
      startedAtMs,
      endedAtMs: clock.now(),
    };
    const outcome = (kind: SessionOutcome["kind"], detail: string): SessionOutcome => ({
      ...base,
      kind,
      detail,
    });

    if (startError !== null) {
      return outcome("bridgeFailed", `cannot start: ${startError}`);
    }
    if (guardReason !== null) {
      return outcome("guardRejected", guardReason);
    }
    if (phase === "GAME_OVER") {
      return outcome("played", `${game.result ?? "?"}${game.endReason === null ? "" : ` (${game.endReason})`}`);
    }
    if (forced) {
      return outcome("disconnected", "forced shutdown by the operator");
    }
    const early = earlyEnd as EarlyEnd | null;
    if (early !== null) {
      return outcome(early.kind, early.detail);
    }
    if (phase === "PLAYING" || phase === "OFFERED" || phase === "UNKNOWN") {
      return outcome("disconnected", `the connection ended in phase ${phase} (${closeCause ?? "unknown"})`);
    }
    if (phase === "REJECTED") {
      return outcome("rejected", "the server sent REJECT");
    }
    if (phase === "LOGIN_FAILED") {
      return outcome("loginFailed", "the server refused the login");
    }
    if (bridgeConnectedAt === null) {
      return outcome(
        "bridgeFailed",
        `the bridge exited before connecting (exit code ${bridgeExitCode ?? "?"}); see the session log`,
      );
    }
    if (closeCause === "upstream-connect-failed") {
      return outcome("connectFailed", `cannot connect to ${serverConfig.host}:${serverConfig.port}`);
    }
    return outcome("disconnected", `the connection ended in phase ${phase} (${closeCause ?? "unknown"})`);
  }

  const done = run();

  return {
    sessionId,
    server,
    done,
    inGame: () =>
      relay.state === "RELAYING" && !relay.isSafeToAbort(),
    phase: () => relay.phase,
    force: () => {
      forced = true;
      logger.error(`${tag} FORCED shutdown: killing the bridge and the engine now`);
      bridge?.signalGroup("SIGKILL");
    },
  };
}

function describeTime(t: SideTime): string {
  const unit = t.timeUnit ?? "1sec";
  const part = (label: string, value: number | null) => `${label} ${value === null ? "-" : value}`;
  return `${part("total", t.totalTime)} ${part("byoyomi", t.byoyomi)} ${part("increment", t.increment)} (unit ${unit})`;
}
