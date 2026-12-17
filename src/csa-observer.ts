/**
 * Watches the server-to-client half of a CSA session.
 *
 * Two jobs:
 *
 * 1. Track the phase of the session so the relay knows when cutting the
 *    connection cannot affect a game (`isSafeToAbort`).
 * 2. Summary guard: from `BEGIN Game_Summary` to `END Game_Summary` the bytes
 *    are held back and checked. A summary that the bridge would turn into a
 *    wrong clock is never delivered, so the bridge cannot AGREE to it.
 *
 * Asymmetry on purpose: anything that makes cutting *unsafe* is detected more
 * loosely than the bridge parses it, and anything that makes cutting *safe*
 * is detected at least as strictly. A parsing difference between this class
 * and the bridge can then only lead to "floodzone does not intervene".
 *
 * Only the server-to-client direction is parsed. Client-to-server bytes are
 * forwarded by the relay without being looked at.
 */

export type Phase =
  /** Nothing accepted by the server yet. */
  | "PRE_LOGIN"
  | "LOGIN_FAILED"
  /** Logged in, no game offered. */
  | "WAITING"
  /** A Game_Summary has begun (held, or already delivered to the bridge). */
  | "OFFERED"
  | "REJECTED"
  | "PLAYING"
  | "GAME_OVER"
  /** The observer failed. Never intervene again. */
  | "UNKNOWN";

export type GameResult = "WIN" | "LOSE" | "DRAW" | "CENSORED" | "CHUDAN";

export type SideTime = {
  totalTime: number | null;
  timeUnit: string | null;
  byoyomi: number | null;
  increment: number | null;
};

export type GameInfo = {
  gameId: string | null;
  nameBlack: string | null;
  nameWhite: string | null;
  yourTurn: "+" | "-" | null;
  black: SideTime;
  white: SideTime;
  /** Moves contained in the Position block (prescribed opening or resumed game). */
  positionMoves: number;
  /** Moves played after START. */
  moves: number;
  /** The last special line before the result, e.g. "#RESIGN" or "#TIME_UP". */
  endReason: string | null;
  result: GameResult | null;
};

export type FeedResult = {
  /** Bytes to deliver to the bridge now, in order. */
  forward: Buffer[];
  /** Set when the summary guard refuses the game: deliver nothing more and cut. */
  reject: string | null;
};

export type ObserverOptions = {
  summaryGuard: boolean;
  /** Longest line and largest held summary accepted, in bytes. */
  maxBufferBytes?: number;
};

const DEFAULT_MAX_BUFFER_BYTES = 64 * 1024;
const LF = 0x0a;
const CR = 0x0d;

const RESULTS: ReadonlyMap<string, GameResult> = new Map([
  ["#WIN", "WIN"],
  ["#LOSE", "LOSE"],
  ["#DRAW", "DRAW"],
  ["#CENSORED", "CENSORED"],
  ["#CHUDAN", "CHUDAN"],
]);

type TimeBlock = "Time" | "Time+" | "Time-";

function emptySideTime(): SideTime {
  return { totalTime: null, timeUnit: null, byoyomi: null, increment: null };
}

function emptyGameInfo(): GameInfo {
  return {
    gameId: null,
    nameBlack: null,
    nameWhite: null,
    yourTurn: null,
    black: emptySideTime(),
    white: emptySideTime(),
    positionMoves: 0,
    moves: 0,
    endReason: null,
    result: null,
  };
}

/** True when the bridge would read this Time_Unit value as a positive unit. */
export function isValidTimeUnit(value: string): boolean {
  return /^[1-9][0-9]*(msec|sec|min)$/.test(value);
}

/**
 * Checks a complete Game_Summary. Returns null when the bridge can be trusted
 * with it, otherwise the reason for refusing it.
 *
 * The bridge only reads time settings inside a `BEGIN Time` / `BEGIN Time+` /
 * `BEGIN Time-` block and silently uses "0 seconds" for anything it did not
 * find. A summary without a usable Total_Time for both sides would therefore
 * make the engine move instantly or lose on time.
 */
export function validateSummary(info: GameInfo): string | null {
  if (info.gameId === null || info.gameId === "") {
    return "Game_ID is missing";
  }
  if (info.yourTurn === null) {
    return "Your_Turn is missing or is neither + nor -";
  }
  for (const [label, side] of [
    ["black", info.black],
    ["white", info.white],
  ] as const) {
    if (side.totalTime === null) {
      return `Total_Time for ${label} is missing from the Time block or is not a number`;
    }
    // Time_Unit may be omitted: both the CSA protocol and the bridge default to 1sec.
    if (side.timeUnit !== null && !isValidTimeUnit(side.timeUnit)) {
      return `Time_Unit for ${label} is not understood: ${side.timeUnit}`;
    }
  }
  return null;
}

export class CsaObserver {
  private _phase: Phase = "PRE_LOGIN";
  private readonly guard: boolean;
  private readonly maxBufferBytes: number;
  /** Bytes of the current, not yet terminated line. */
  private partial: Buffer[] = [];
  private partialBytes = 0;
  /** Bytes withheld from the bridge while a summary is being received. */
  private held: Buffer[] = [];
  private heldBytes = 0;
  private _holding = false;
  private inSummary = false;
  private timeBlock: TimeBlock | null = null;
  private inPosition = false;
  private invalidReason: string | null = null;
  private info: GameInfo = emptyGameInfo();
  private transitions: Phase[] = [];

  constructor(options: ObserverOptions) {
    this.guard = options.summaryGuard;
    this.maxBufferBytes = options.maxBufferBytes ?? DEFAULT_MAX_BUFFER_BYTES;
  }

  get phase(): Phase {
    return this._phase;
  }

  /** True while summary bytes are withheld from the bridge. */
  get holding(): boolean {
    return this._holding;
  }

  /**
   * True in phases where a clock may be running. The relay then delivers the
   * bytes first and lets the observer look at them afterwards.
   */
  get forwardFirst(): boolean {
    return !this._holding && this._phase !== "PRE_LOGIN" && this._phase !== "WAITING";
  }

  get gameInfo(): Readonly<GameInfo> {
    return this.info;
  }

  /**
   * True when cutting the connection cannot affect a game: no Game_Summary
   * has reached the bridge, or the game is over.
   */
  isSafeToAbort(): boolean {
    switch (this._phase) {
      case "PRE_LOGIN":
      case "WAITING":
        // An unterminated line may be the start of "BEGIN Game_Summary".
        return this.partialBytes === 0;
      case "LOGIN_FAILED":
      case "REJECTED":
      case "GAME_OVER":
        return true;
      case "OFFERED":
      case "PLAYING":
      case "UNKNOWN":
        return false;
    }
  }

  /** Phases entered since the last call, in order. */
  takeTransitions(): Phase[] {
    const result = this.transitions;
    this.transitions = [];
    return result;
  }

  private setPhase(phase: Phase): void {
    if (phase !== this._phase) {
      this._phase = phase;
      this.transitions.push(phase);
    }
  }

  /** Called by the relay when `feed` threw. Intervention is disabled for good. */
  markUnknown(): void {
    this.setPhase("UNKNOWN");
    this._holding = false;
    this.held = [];
    this.heldBytes = 0;
    this.partial = [];
    this.partialBytes = 0;
  }

  /**
   * Processes bytes received from the server and returns the bytes to deliver
   * to the bridge. Outside of a held summary this is always exactly `chunk`.
   */
  feed(chunk: Buffer): FeedResult {
    if (this._phase === "UNKNOWN") {
      return { forward: [chunk], reject: null };
    }
    const forward: Buffer[] = [];
    let start = 0;
    for (let i = 0; i < chunk.length; i += 1) {
      const byte = chunk[i];
      if (byte !== LF && byte !== CR) {
        continue;
      }
      // One complete line, including its terminator. The bridge reads lines
      // with node:readline, which also treats a lone CR as a line end.
      const piece = chunk.subarray(start, i + 1);
      start = i + 1;
      const line = this.takeLine(piece);
      const wasHolding = this._holding;
      const release = this.onLine(line);
      if (this._holding || wasHolding) {
        this.hold(piece);
      } else {
        forward.push(piece);
      }
      if (this.invalidReason !== null && this._holding) {
        return { forward: [], reject: this.invalidReason };
      }
      if (this._holding && this.heldBytes > this.maxBufferBytes) {
        return { forward: [], reject: "Game_Summary too large" };
      }
      if (release) {
        forward.push(...this.held);
        this.held = [];
        this.heldBytes = 0;
        this._holding = false;
      }
    }
    if (start < chunk.length) {
      const rest = chunk.subarray(start);
      this.partial.push(rest);
      this.partialBytes += rest.length;
      if (this.partialBytes > this.maxBufferBytes) {
        if (this._holding) {
          return { forward: [], reject: "line too long inside Game_Summary" };
        }
        throw new Error("line too long");
      }
      if (this._holding) {
        this.hold(rest);
      } else {
        forward.push(rest);
      }
    }
    if (this._holding && this.heldBytes > this.maxBufferBytes) {
      return { forward: [], reject: "Game_Summary too large" };
    }
    return { forward, reject: null };
  }

  private hold(piece: Buffer): void {
    this.held.push(piece);
    this.heldBytes += piece.length;
  }

  /** Joins the pending partial line with `piece` and strips the terminator. */
  private takeLine(piece: Buffer): string {
    const body = piece.subarray(0, piece.length - 1);
    let bytes: Buffer;
    if (this.partial.length === 0) {
      bytes = body;
    } else {
      bytes = Buffer.concat([...this.partial, body]);
      this.partial = [];
      this.partialBytes = 0;
    }
    return bytes.toString("utf8");
  }

  /** Handles one line. Returns true when the held summary may be released. */
  private onLine(line: string): boolean {
    if (line === "") {
      return false; // Keep-alive, or the LF of a CRLF pair.
    }
    switch (this._phase) {
      case "PRE_LOGIN":
        if (/^LOGIN:.* OK$/.test(line)) {
          this.setPhase("WAITING");
          return false;
        }
        if (line === "LOGIN:incorrect") {
          this.setPhase("LOGIN_FAILED");
          return false;
        }
        this.detectGameStart(line);
        return false;
      case "WAITING":
        this.detectGameStart(line);
        return false;
      case "OFFERED":
        return this.onOfferedLine(line);
      case "PLAYING":
        this.onPlayingLine(line);
        return false;
      case "LOGIN_FAILED":
      case "REJECTED":
      case "GAME_OVER":
      case "UNKNOWN":
        return false;
    }
  }

  /**
   * Looser than the bridge, which requires exactly "BEGIN Game_Summary":
   * anything that looks like the start of a game makes cutting unsafe.
   */
  private detectGameStart(line: string): void {
    if (line.startsWith("START:")) {
      this.setPhase("PLAYING");
      return;
    }
    if (line.startsWith("BEGIN") || line.includes("Game_Summary")) {
      this.setPhase("OFFERED");
      this.info = emptyGameInfo();
      this.invalidReason = null;
      this.timeBlock = null;
      this.inPosition = false;
      if (line === "BEGIN Game_Summary") {
        this.inSummary = true;
        this._holding = this.guard;
      } else {
        // Not something the bridge will accept as a summary. Nothing to hold,
        // but stay out of the way from now on.
        this.inSummary = false;
      }
    }
  }

  private onOfferedLine(line: string): boolean {
    if (line.startsWith("START:")) {
      this.setPhase("PLAYING");
      this.inSummary = false;
      return false;
    }
    if (!this.inSummary) {
      if (line.startsWith("REJECT:")) {
        this.setPhase("REJECTED");
      }
      return false;
    }
    if (line === "END Game_Summary") {
      this.inSummary = false;
      if (this._holding) {
        this.invalidReason = validateSummary(this.info);
        return this.invalidReason === null;
      }
      return false;
    }
    this.onSummaryLine(line);
    return false;
  }

  private onSummaryLine(line: string): void {
    if (this.inPosition) {
      if (line === "END Position") {
        this.inPosition = false;
      } else if (/^[+-][0-9]{4}[A-Z]{2}/.test(line)) {
        this.info.positionMoves += 1;
      }
      return;
    }
    if (this.timeBlock !== null) {
      if (line === "END Time" || line === "END Time+" || line === "END Time-") {
        this.timeBlock = null;
        return;
      }
      this.onTimeLine(this.timeBlock, line);
      return;
    }
    switch (line) {
      case "BEGIN Time":
        this.timeBlock = "Time";
        return;
      case "BEGIN Time+":
        this.timeBlock = "Time+";
        return;
      case "BEGIN Time-":
        this.timeBlock = "Time-";
        return;
      case "BEGIN Position":
        this.inPosition = true;
        return;
    }
    const sep = line.indexOf(":");
    if (sep < 0) {
      return;
    }
    const key = line.slice(0, sep);
    const value = line.slice(sep + 1);
    switch (key) {
      case "Game_ID":
        this.info.gameId = value;
        break;
      case "Name+":
        this.info.nameBlack = value;
        break;
      case "Name-":
        this.info.nameWhite = value;
        break;
      case "Your_Turn":
        this.info.yourTurn = value === "+" || value === "-" ? value : null;
        break;
    }
  }

  private onTimeLine(block: TimeBlock, line: string): void {
    const sep = line.indexOf(":");
    if (sep < 0) {
      return;
    }
    const key = line.slice(0, sep);
    const value = line.slice(sep + 1);
    const sides: SideTime[] =
      block === "Time"
        ? [this.info.black, this.info.white]
        : block === "Time+"
          ? [this.info.black]
          : [this.info.white];
    const asInteger = /^[0-9]+$/.test(value) ? Number(value) : null;
    for (const side of sides) {
      switch (key) {
        case "Time_Unit":
          side.timeUnit = value;
          break;
        case "Total_Time":
          side.totalTime = asInteger;
          break;
        case "Byoyomi":
          side.byoyomi = asInteger;
          break;
        case "Increment":
          side.increment = asInteger;
          break;
      }
    }
  }

  private onPlayingLine(line: string): void {
    const first = line.charCodeAt(0);
    if (first === 0x2b /* + */ || first === 0x2d /* - */) {
      this.info.moves += 1;
      return;
    }
    if (first !== 0x23 /* # */) {
      return;
    }
    // Stricter than "starts with": exactly the lines the bridge ends a game on.
    const result = RESULTS.get(line);
    if (result !== undefined) {
      this.info.result = result;
      this.setPhase("GAME_OVER");
      return;
    }
    this.info.endReason = line;
  }
}
