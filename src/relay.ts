/**
 * Transparent local TCP relay between the bridge and the real CSA server.
 *
 * bridge  <-- downstream -->  Relay  <-- upstream -->  CSA server
 *
 * Rules:
 * - Bytes are never modified, inserted or reordered. The only thing the relay
 *   may do besides forwarding is to stop forwarding and close both sides.
 * - The relay closes a live session in exactly two places: `cut()` (the public
 *   gate, which refuses unless `isSafeToAbort()` holds) and the summary guard
 *   (which acts only while a Game_Summary is still withheld from the bridge,
 *   so the bridge cannot have agreed to it). Everything else merely completes
 *   what one of the two peers started: a FIN or a close is passed on to the
 *   other peer, and the sockets are released a moment later.
 * - No flow control. CSA traffic is a few bytes per second; pausing a socket
 *   would only add a way to stall a game.
 * - Nothing here does synchronous I/O or logging. State changes are reported
 *   through events and the listener decides what to do with them.
 */
import { EventEmitter } from "node:events";
import net from "node:net";
import { CsaObserver, type GameInfo, type Phase } from "./csa-observer.js";

export type RelayOptions = {
  upstreamHost: string;
  upstreamPort: number;
  /** Time allowed for the TCP connection to the server. */
  connectTimeoutMs: number;
  keepAliveInitialDelayMs: number;
  summaryGuard: boolean;
  /** How long the upstream socket is drained after a cut, to detect races. */
  cutDrainMs?: number;
  /** How long a socket may linger after its peer side has closed. */
  lingerMs?: number;
  /** A Game_Summary withheld for longer than this is refused. */
  summaryTimeoutMs?: number;
};

export type RelayState =
  /** Created or listening; the bridge has not connected. */
  | "IDLE"
  /** The bridge connected; connecting to the server. */
  | "CONNECTING"
  | "RELAYING"
  /** Closed on purpose by `cut()` or by the summary guard. */
  | "CUT"
  /** Both sockets are gone. */
  | "CLOSED";

export type CloseCause =
  | "cut"
  | "guard"
  | "upstream-connect-failed"
  | "upstream-closed"
  | "downstream-closed";

export interface RelayEvents {
  /** The bridge connected to the relay. */
  downstream: [];
  /** The TCP connection to the server is established. */
  upstream: [];
  phase: [phase: Phase, previous: Phase];
  /** The summary guard refused a game and the relay cut the connection. */
  guardRejected: [reason: string];
  /** A Game_Summary arrived after a cut: the server had already paired us. */
  cutRace: [];
  /** The observer failed; the relay keeps forwarding but never intervenes. */
  observerError: [error: unknown];
  /** A socket error. Informational: `closed` follows. */
  socketError: [side: "upstream" | "downstream", error: Error];
  /** Both sockets are gone. Emitted exactly once. */
  closed: [cause: CloseCause];
}

const DEFAULT_CUT_DRAIN_MS = 2_000;
const DEFAULT_LINGER_MS = 2_000;
const DEFAULT_SUMMARY_TIMEOUT_MS = 60_000;

export class Relay extends EventEmitter<RelayEvents> {
  private readonly observer: CsaObserver;
  private readonly server: net.Server;
  private _state: RelayState = "IDLE";
  private downstream: net.Socket | null = null;
  private upstream: net.Socket | null = null;
  private upstreamConnected = false;
  private upstreamClosed = false;
  private downstreamClosed = false;
  /** Bridge bytes that arrived before the server connection was ready. */
  private pendingUp: Buffer[] = [];
  private downstreamEnded = false;
  private closeCause: CloseCause | null = null;
  private closedEmitted = false;
  private raceReported = false;
  private lingerStarted = false;
  private holdTimer: NodeJS.Timeout | null = null;
  private timers = new Set<NodeJS.Timeout>();
  private _bytesUp = 0;
  private _bytesDown = 0;

  constructor(private readonly options: RelayOptions) {
    super();
    this.observer = new CsaObserver({ summaryGuard: options.summaryGuard });
    this.server = net.createServer({ allowHalfOpen: true }, (socket) => this.onAccept(socket));
    // A listener error after listen() must never become an uncaught exception.
    this.server.on("error", () => {});
  }

  /** Starts listening on a loopback port chosen by the OS and returns it. */
  listen(): Promise<number> {
    return new Promise((resolve, reject) => {
      const onError = (e: Error) => reject(e);
      this.server.once("error", onError);
      this.server.listen({ host: "127.0.0.1", port: 0 }, () => {
        this.server.off("error", onError);
        const address = this.server.address();
        if (address === null || typeof address === "string") {
          reject(new Error("relay: unexpected listen address"));
          return;
        }
        resolve(address.port);
      });
    });
  }

  get state(): RelayState {
    return this._state;
  }

  get phase(): Phase {
    return this.observer.phase;
  }

  get gameInfo(): Readonly<GameInfo> {
    return this.observer.gameInfo;
  }

  get bytesUp(): number {
    return this._bytesUp;
  }

  get bytesDown(): number {
    return this._bytesDown;
  }

  /**
   * True while the bridge's socket is open in both directions: the bridge is
   * connected and may still be playing. False before it connects and once it
   * has sent FIN or its socket has closed.
   */
  get bridgeAttached(): boolean {
    return this.downstream !== null && !this.downstreamEnded && !this.downstreamClosed;
  }

  /**
   * True when closing the connection cannot affect a game:
   * - the bridge has not connected, or the server connection is not up yet
   *   (nothing has been exchanged), or
   * - the connection to the server is completely closed, or was already cut, or
   * - the observer says so (no Game_Summary reached the bridge, or game over).
   */
  isSafeToAbort(): boolean {
    switch (this._state) {
      case "IDLE":
      case "CONNECTING":
      case "CUT":
      case "CLOSED":
        return true;
      case "RELAYING":
        return this.upstreamClosed || this.observer.isSafeToAbort();
    }
  }

  /**
   * The gate. Stops forwarding and closes both sides, but only when that
   * cannot affect a game. Returns false, and does nothing at all, otherwise.
   *
   * Everything happens synchronously inside this call, so no byte from the
   * server can reach the bridge between the safety check and the close.
   */
  cut(): boolean {
    if (!this.isSafeToAbort()) {
      return false;
    }
    if (this._state === "CUT" || this._state === "CLOSED") {
      return true;
    }
    this.doCut("cut");
    return true;
  }

  /**
   * Stops listening. Call when the session is over. Sockets are not touched
   * here; they are closed by `cut()` or when one of the peers closes.
   */
  closeListener(): void {
    if (this.server.listening) {
      this.server.close();
    }
  }

  // ---------------------------------------------------------------------------

  private doCut(cause: "cut" | "guard"): void {
    this._state = "CUT";
    this.closeCause ??= cause;
    this.pendingUp = [];
    this.downstream?.destroy();
    const upstream = this.upstream;
    if (upstream !== null && !upstream.destroyed) {
      if (this.upstreamConnected) {
        // Close like the bridge does (FIN, no LOGOUT) and keep reading for a
        // moment: `onUpstreamData` discards the bytes and reports a race.
        upstream.end();
        this.after(this.options.cutDrainMs ?? DEFAULT_CUT_DRAIN_MS, () => upstream.destroy());
      } else {
        upstream.destroy();
      }
    }
    this.maybeClosed();
  }

  private onAccept(socket: net.Socket): void {
    if (this.downstream !== null || this._state !== "IDLE") {
      // Only the first connection is the bridge. The listener stays open until
      // the session ends so the port cannot be taken over by someone else.
      socket.on("error", () => {});
      socket.destroy();
      return;
    }
    this.downstream = socket;
    this._state = "CONNECTING";
    socket.setNoDelay(true);
    socket.on("error", (e) => this.safeEmit("socketError", "downstream", e));
    socket.on("data", (chunk) => this.onDownstreamData(chunk));
    socket.on("end", () => this.onDownstreamEnd());
    socket.on("close", () => this.onDownstreamClose());
    this.safeEmit("downstream");
    this.connectUpstream();
  }

  private connectUpstream(): void {
    const upstream = net.connect({
      host: this.options.upstreamHost,
      port: this.options.upstreamPort,
      allowHalfOpen: true,
      noDelay: true,
      keepAlive: true,
      keepAliveInitialDelay: this.options.keepAliveInitialDelayMs,
    });
    this.upstream = upstream;
    upstream.on("error", (e) => this.safeEmit("socketError", "upstream", e));
    upstream.on("data", (chunk) => this.onUpstreamData(chunk));
    upstream.on("end", () => this.onUpstreamEnd());
    upstream.on("close", () => this.onUpstreamClose());
    const timeout = this.after(this.options.connectTimeoutMs, () => {
      if (!this.upstreamConnected) {
        upstream.destroy(new Error("relay: connect timeout"));
      }
    });
    upstream.once("connect", () => {
      this.cancel(timeout);
      if (this._state !== "CONNECTING") {
        return; // Cut or closed while connecting.
      }
      this.upstreamConnected = true;
      this._state = "RELAYING";
      const pending = this.pendingUp;
      this.pendingUp = [];
      for (const chunk of pending) {
        this.writeUp(chunk);
      }
      if (this.downstreamEnded) {
        upstream.end();
      }
      this.safeEmit("upstream");
    });
  }

  // --- bridge -> server ------------------------------------------------------

  private onDownstreamData(chunk: Buffer): void {
    if (this._state === "RELAYING") {
      this.writeUp(chunk);
    } else if (this._state === "CONNECTING") {
      this.pendingUp.push(chunk);
    }
  }

  private writeUp(chunk: Buffer): void {
    const upstream = this.upstream;
    if (upstream !== null && !upstream.destroyed && upstream.writable) {
      this._bytesUp += chunk.length;
      upstream.write(chunk);
    }
  }

  private onDownstreamEnd(): void {
    // The bridge sent FIN (this is how it logs out). Pass it on.
    this.downstreamEnded = true;
    const upstream = this.upstream;
    if (this.upstreamConnected && upstream !== null && !upstream.destroyed) {
      upstream.end();
    }
    this.lingerThenDestroy();
  }

  private onDownstreamClose(): void {
    this.downstreamClosed = true;
    if (this._state !== "CUT") {
      this.closeCause ??= "downstream-closed";
    }
    this.closePeer(this.upstream, this.upstreamConnected);
    this.maybeClosed();
  }

  // --- server -> bridge ------------------------------------------------------

  private onUpstreamData(chunk: Buffer): void {
    if (this._state === "CUT") {
      if (!this.raceReported && chunk.includes("Game_Summary")) {
        this.raceReported = true;
        this.safeEmit("cutRace");
      }
      return;
    }
    if (this._state !== "RELAYING") {
      return;
    }
    const before = this.observer.phase;
    if (this.observer.forwardFirst) {
      // A clock may be running: deliver first, look afterwards.
      this.writeDown(chunk);
      try {
        this.observer.feed(chunk);
      } catch (e) {
        this.observer.markUnknown();
        this.safeEmit("observerError", e);
      }
    } else {
      // No game can be running: nothing is lost by looking first, and it lets
      // the summary guard withhold a Game_Summary until it has been checked.
      const wasHolding = this.observer.holding;
      let reject: string | null = null;
      let forward: Buffer[];
      try {
        const result = this.observer.feed(chunk);
        forward = result.forward;
        reject = result.reject;
      } catch (e) {
        if (wasHolding || this.observer.holding) {
          // Bytes are withheld and can no longer be accounted for. The bridge
          // has not seen the end of the summary, so cutting is safe.
          forward = [];
          reject = `summary guard failed: ${String(e)}`;
        } else {
          forward = [chunk];
        }
        this.observer.markUnknown();
        this.safeEmit("observerError", e);
      }
      if (reject !== null) {
        this.doCut("guard");
        this.emitTransitions(before);
        this.safeEmit("guardRejected", reject);
        return;
      }
      if (forward.length === 1) {
        this.writeDown(forward[0] as Buffer);
      } else if (forward.length > 1) {
        this.writeDown(Buffer.concat(forward));
      }
    }
    this.updateHoldTimer();
    this.emitTransitions(before);
  }

  /**
   * While a summary is withheld the bridge sees nothing, so a server that
   * never finishes it would leave the session stuck. Refuse it after a while;
   * the bridge has not seen END Game_Summary, so cutting is safe.
   */
  private updateHoldTimer(): void {
    if (!this.observer.holding) {
      if (this.holdTimer !== null) {
        this.cancel(this.holdTimer);
        this.holdTimer = null;
      }
      return;
    }
    if (this.holdTimer !== null) {
      return;
    }
    const ms = this.options.summaryTimeoutMs ?? DEFAULT_SUMMARY_TIMEOUT_MS;
    this.holdTimer = this.after(ms, () => {
      this.holdTimer = null;
      if (this._state === "RELAYING" && this.observer.holding) {
        this.doCut("guard");
        this.safeEmit("guardRejected", `Game_Summary was not completed within ${ms} ms`);
      }
    });
  }

  private emitTransitions(from: Phase): void {
    let previous = from;
    for (const phase of this.observer.takeTransitions()) {
      this.safeEmit("phase", phase, previous);
      previous = phase;
    }
  }

  private writeDown(chunk: Buffer): void {
    const downstream = this.downstream;
    if (downstream !== null && !downstream.destroyed && downstream.writable) {
      this._bytesDown += chunk.length;
      downstream.write(chunk);
    }
  }

  private onUpstreamEnd(): void {
    // The server sent FIN. Pass it on; anything still withheld is dropped,
    // which is fine because an incomplete summary cannot be agreed to.
    const downstream = this.downstream;
    if (downstream !== null && !downstream.destroyed) {
      downstream.end();
    }
    this.lingerThenDestroy();
  }

  private onUpstreamClose(): void {
    this.upstreamClosed = true;
    if (this._state !== "CUT") {
      this.closeCause ??= this.upstreamConnected ? "upstream-closed" : "upstream-connect-failed";
    }
    this.closePeer(this.downstream, true);
    this.maybeClosed();
  }

  // ---------------------------------------------------------------------------

  /**
   * One side is completely closed. Finish the other side: flush and send FIN,
   * then destroy it if the peer does not close within the linger time.
   */
  private closePeer(peer: net.Socket | null, established: boolean): void {
    if (peer === null || peer.destroyed) {
      return;
    }
    if (!established) {
      peer.destroy();
      return;
    }
    peer.end();
    this.after(this.options.lingerMs ?? DEFAULT_LINGER_MS, () => peer.destroy());
  }

  /**
   * A peer has sent FIN, so the CSA session is over for it. The FIN has been
   * passed on; give the other peer a moment to answer with its own FIN and
   * then release both sockets, so a silent peer cannot keep the session open.
   */
  private lingerThenDestroy(): void {
    if (this.lingerStarted) {
      return;
    }
    this.lingerStarted = true;
    this.after(this.options.lingerMs ?? DEFAULT_LINGER_MS, () => {
      this.downstream?.destroy();
      this.upstream?.destroy();
    });
  }

  private maybeClosed(): void {
    const downstreamGone = this.downstream === null || this.downstreamClosed;
    const upstreamGone = this.upstream === null || this.upstreamClosed;
    if (this.closedEmitted || this._state === "IDLE" || !downstreamGone || !upstreamGone) {
      return;
    }
    this.closedEmitted = true;
    this._state = "CLOSED";
    for (const timer of this.timers) {
      clearTimeout(timer);
    }
    this.timers.clear();
    this.safeEmit("closed", this.closeCause ?? "downstream-closed");
  }

  /**
   * Emits synchronously (the order of events matters) but never lets a
   * listener's exception unwind through a socket handler: that could leave a
   * live game connection half-processed. The exception is re-thrown from a
   * microtask, where the process-wide handler deals with it.
   */
  private safeEmit<K extends keyof RelayEvents>(event: K, ...args: RelayEvents[K]): void {
    try {
      (this.emit as (event: K, ...args: RelayEvents[K]) => boolean).call(this, event, ...args);
    } catch (e) {
      queueMicrotask(() => {
        throw e;
      });
    }
  }

  private after(ms: number, fn: () => void): NodeJS.Timeout {
    const timer = setTimeout(() => {
      this.timers.delete(timer);
      fn();
    }, ms);
    this.timers.add(timer);
    return timer;
  }

  private cancel(timer: NodeJS.Timeout): void {
    clearTimeout(timer);
    this.timers.delete(timer);
  }
}
