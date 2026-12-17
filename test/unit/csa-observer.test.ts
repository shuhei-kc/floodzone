import { describe, expect, it } from "vitest";
import { CsaObserver, isValidTimeUnit, type Phase } from "../../src/csa-observer.js";
import { summaryLines, summaryText } from "../helpers/csa.js";

const GAME_ID = "wdoor+floodgate-300-10F+black+white+20261218093000";

function feedText(observer: CsaObserver, text: string) {
  const result = observer.feed(Buffer.from(text, "utf8"));
  return { forwarded: Buffer.concat(result.forward).toString("utf8"), reject: result.reject };
}

/** Feeds `text` one byte at a time and returns everything that was forwarded. */
function feedBytewise(observer: CsaObserver, text: string) {
  const out: Buffer[] = [];
  let reject: string | null = null;
  const bytes = Buffer.from(text, "utf8");
  for (let i = 0; i < bytes.length && reject === null; i += 1) {
    const result = observer.feed(bytes.subarray(i, i + 1));
    out.push(...result.forward);
    reject = result.reject;
  }
  return { forwarded: Buffer.concat(out).toString("utf8"), reject };
}

const fullGame =
  "LOGIN:me OK\n" +
  summaryText() +
  `START:${GAME_ID}\n` +
  "+7776FU,T3\n-3334FU,T2\n%TORYO,T1\n#RESIGN\n#WIN\n";

describe("phase tracking", () => {
  it("follows a whole game", () => {
    const o = new CsaObserver({ summaryGuard: true });
    const phases: Phase[] = [o.phase];
    const step = (text: string) => {
      feedText(o, text);
      phases.push(o.phase);
    };
    step("LOGIN:me OK\n");
    step("\n"); // keep-alive reply
    step(summaryText());
    step(`START:${GAME_ID}\n`);
    step("+7776FU,T3\n");
    step("-3334FU,T2\n");
    step("%TORYO,T1\n#RESIGN\n");
    step("#WIN\n");
    expect(phases).toEqual([
      "PRE_LOGIN",
      "WAITING",
      "WAITING",
      "OFFERED",
      "PLAYING",
      "PLAYING",
      "PLAYING",
      "PLAYING",
      "GAME_OVER",
    ]);
    expect(o.gameInfo).toMatchObject({
      gameId: GAME_ID,
      nameBlack: "black",
      nameWhite: "white",
      yourTurn: "+",
      moves: 2,
      endReason: "#RESIGN",
      result: "WIN",
      positionMoves: 0,
    });
    expect(o.gameInfo.black).toEqual({ totalTime: 300, timeUnit: "1sec", byoyomi: 0, increment: 10 });
    expect(o.gameInfo.white).toEqual(o.gameInfo.black);
  });

  it("gives the same result one byte at a time and with CRLF", () => {
    for (const text of [fullGame, fullGame.replaceAll("\n", "\r\n"), fullGame.replaceAll("\n", "\r")]) {
      const o = new CsaObserver({ summaryGuard: true });
      const { forwarded, reject } = feedBytewise(o, text);
      expect(reject).toBeNull();
      expect(forwarded).toBe(text);
      expect(o.phase).toBe("GAME_OVER");
      expect(o.gameInfo).toMatchObject({ gameId: GAME_ID, moves: 2, result: "WIN" });
    }
  });

  it("recognises every result line, and only exact ones", () => {
    for (const [line, result] of [
      ["#WIN", "WIN"],
      ["#LOSE", "LOSE"],
      ["#DRAW", "DRAW"],
      ["#CENSORED", "CENSORED"],
      ["#CHUDAN", "CHUDAN"],
    ] as const) {
      const o = new CsaObserver({ summaryGuard: false });
      feedText(o, `LOGIN:me OK\n${summaryText()}START:x\n#TIME_UP\n${line}\n`);
      expect(o.phase).toBe("GAME_OVER");
      expect(o.gameInfo).toMatchObject({ result, endReason: "#TIME_UP" });
    }
    for (const line of ["#WINNER", "#WIN ", " #WIN", "#win", "#SENNICHITE", "#LOSE,T1", "WIN"]) {
      const o = new CsaObserver({ summaryGuard: false });
      feedText(o, `LOGIN:me OK\n${summaryText()}START:x\n${line}\n`);
      expect(o.phase, line).toBe("PLAYING");
    }
  });

  it("does not treat a result line before START as the end of a game", () => {
    const o = new CsaObserver({ summaryGuard: false });
    feedText(o, "LOGIN:me OK\n#WIN\n");
    expect(o.phase).toBe("WAITING");
    feedText(o, summaryText() + "#WIN\n");
    expect(o.phase).toBe("OFFERED");
  });

  it("handles a rejected login", () => {
    const o = new CsaObserver({ summaryGuard: true });
    feedText(o, "LOGIN:incorrect\n");
    expect(o.phase).toBe("LOGIN_FAILED");
    expect(o.isSafeToAbort()).toBe(true);
  });

  it("handles REJECT after the summary", () => {
    const o = new CsaObserver({ summaryGuard: true });
    feedText(o, "LOGIN:me OK\n" + summaryText());
    expect(o.phase).toBe("OFFERED");
    feedText(o, `REJECT:${GAME_ID} by white\n`);
    expect(o.phase).toBe("REJECTED");
    expect(o.isSafeToAbort()).toBe(true);
    // Terminal: the bridge disconnects on REJECT.
    feedText(o, summaryText());
    expect(o.phase).toBe("REJECTED");
  });

  it("stays GAME_OVER whatever follows", () => {
    const o = new CsaObserver({ summaryGuard: true });
    const { forwarded } = feedText(o, fullGame + summaryText());
    expect(o.phase).toBe("GAME_OVER");
    expect(forwarded).toBe(fullGame + summaryText());
  });
});

describe("isSafeToAbort", () => {
  it("is true only where no game can exist", () => {
    const o = new CsaObserver({ summaryGuard: true });
    const seen: Array<[Phase, boolean]> = [];
    const step = (text: string) => {
      feedText(o, text);
      seen.push([o.phase, o.isSafeToAbort()]);
    };
    seen.push([o.phase, o.isSafeToAbort()]);
    step("LOGIN:me OK\n");
    step("BEGIN Game_Summary\n");
    step(summaryLines().slice(1).join("\n") + "\n");
    step(`START:${GAME_ID}\n`);
    step("+7776FU,T3\n");
    step("#RESIGN\n");
    step("#LOSE\n");
    expect(seen).toEqual([
      ["PRE_LOGIN", true],
      ["WAITING", true],
      ["OFFERED", false],
      ["OFFERED", false],
      ["PLAYING", false],
      ["PLAYING", false],
      ["PLAYING", false],
      ["GAME_OVER", true],
    ]);
  });

  it("is false while a line is incomplete, because it may become a summary", () => {
    const o = new CsaObserver({ summaryGuard: true });
    feedText(o, "LOGIN:me OK\n");
    expect(o.isSafeToAbort()).toBe(true);
    expect(feedText(o, "B").forwarded).toBe("B");
    expect(o.phase).toBe("WAITING");
    expect(o.isSafeToAbort()).toBe(false);
    feedText(o, "EGIN Game_Summary\n");
    expect(o.phase).toBe("OFFERED");
    expect(o.isSafeToAbort()).toBe(false);
  });

  it("becomes safe again after a harmless complete line", () => {
    const o = new CsaObserver({ summaryGuard: true });
    feedText(o, "LOGIN:me OK\n##[LOBBY] hel");
    expect(o.isSafeToAbort()).toBe(false);
    feedText(o, "lo\n");
    expect(o.phase).toBe("WAITING");
    expect(o.isSafeToAbort()).toBe(true);
  });

  it("is looser than the bridge about what starts a game", () => {
    for (const line of ["BEGIN Game_Summary ", "BEGIN Something", " x Game_Summary", "START:abc"]) {
      const o = new CsaObserver({ summaryGuard: true });
      const { forwarded, reject } = feedText(o, `LOGIN:me OK\n${line}\n`);
      expect(o.isSafeToAbort(), line).toBe(false);
      // Not a summary the bridge accepts, so nothing is withheld.
      expect(forwarded).toBe(`LOGIN:me OK\n${line}\n`);
      expect(reject).toBeNull();
      expect(o.holding).toBe(false);
    }
  });

  it("treats a summary before the login reply as a game too", () => {
    const o = new CsaObserver({ summaryGuard: true });
    feedText(o, summaryText());
    expect(o.phase).toBe("OFFERED");
    expect(o.isSafeToAbort()).toBe(false);
  });

  it("is false for good after markUnknown", () => {
    const o = new CsaObserver({ summaryGuard: true });
    feedText(o, "LOGIN:me OK\n");
    o.markUnknown();
    expect(o.phase).toBe("UNKNOWN");
    expect(o.isSafeToAbort()).toBe(false);
    expect(feedText(o, fullGame).forwarded).toBe(fullGame);
    expect(o.phase).toBe("UNKNOWN");
    expect(o.isSafeToAbort()).toBe(false);
  });

  it("throws on an endless line outside a summary, so the relay can mark it unknown", () => {
    const o = new CsaObserver({ summaryGuard: true, maxBufferBytes: 16 });
    feedText(o, "LOGIN:me OK\n");
    expect(() => feedText(o, "x".repeat(17))).toThrow();
  });
});

describe("summary guard", () => {
  it("withholds the summary until END Game_Summary, then releases it unchanged", () => {
    const o = new CsaObserver({ summaryGuard: true });
    expect(feedText(o, "LOGIN:me OK\n").forwarded).toBe("LOGIN:me OK\n");
    expect(o.forwardFirst).toBe(false);
    const lines = summaryLines();
    let released = "";
    for (const line of lines.slice(0, -1)) {
      const r = feedText(o, line + "\n");
      expect(r.forwarded, line).toBe("");
      expect(o.holding).toBe(true);
      expect(o.forwardFirst).toBe(false);
    }
    released = feedText(o, "END Game_Summary\n").forwarded;
    expect(released).toBe(summaryText());
    expect(o.holding).toBe(false);
    expect(o.phase).toBe("OFFERED");
    // From here on the relay delivers first.
    expect(o.forwardFirst).toBe(true);
  });

  it("releases in one piece, keeping bytes before and after in order", () => {
    const o = new CsaObserver({ summaryGuard: true });
    const text = "LOGIN:me OK\n\n" + summaryText() + "\n";
    const result = o.feed(Buffer.from(text));
    expect(result.reject).toBeNull();
    expect(Buffer.concat(result.forward).toString()).toBe(text);
  });

  it("keeps the part of the BEGIN line that was already delivered out of the held bytes", () => {
    const o = new CsaObserver({ summaryGuard: true });
    feedText(o, "LOGIN:me OK\n");
    expect(feedText(o, "BEGIN Game").forwarded).toBe("BEGIN Game");
    const rest = summaryText().slice("BEGIN Game".length);
    const cut = rest.length - 5;
    expect(feedText(o, rest.slice(0, cut)).forwarded).toBe("");
    expect(feedText(o, rest.slice(cut)).forwarded).toBe(rest);
  });

  it("does not withhold anything when disabled", () => {
    const o = new CsaObserver({ summaryGuard: false });
    feedText(o, "LOGIN:me OK\n");
    for (const line of summaryLines()) {
      expect(feedText(o, line + "\n").forwarded).toBe(line + "\n");
      expect(o.holding).toBe(false);
    }
    expect(o.phase).toBe("OFFERED");
  });

  it("accepts side-specific time blocks and a missing Time_Unit", () => {
    for (const timeLines of [
      ["BEGIN Time+", "Total_Time:60", "Increment:1", "END Time+", "BEGIN Time-", "Total_Time:300", "END Time-"],
      ["BEGIN Time", "Total_Time:120", "Increment:2", "END Time", "BEGIN Time-", "Total_Time:300", "END Time-"],
      ["BEGIN Time", "Time_Unit:100msec", "Total_Time:3000", "END Time"],
      ["BEGIN Time", "Time_Unit:1min", "Total_Time:0", "Byoyomi:1", "END Time"],
    ]) {
      const o = new CsaObserver({ summaryGuard: true });
      const text = summaryText({ timeLines });
      const r = feedText(o, "LOGIN:me OK\n" + text);
      expect(r.reject, timeLines.join("|")).toBeNull();
      expect(r.forwarded).toBe("LOGIN:me OK\n" + text);
    }
    const o = new CsaObserver({ summaryGuard: true });
    feedText(o, "LOGIN:me OK\n" + summaryText({ timeLines: ["BEGIN Time", "Total_Time:120", "END Time", "BEGIN Time-", "Total_Time:300", "END Time-"] }));
    expect(o.gameInfo.black.totalTime).toBe(120);
    expect(o.gameInfo.white.totalTime).toBe(300);
  });

  it("rejects summaries the bridge would misread, delivering none of their bytes", () => {
    const cases: Array<[string, string, RegExp]> = [
      ["time outside a Time block", summaryText({ timeLines: ["Total_Time:300", "Increment:2"] }), /Total_Time for black/],
      ["no time at all", summaryText({ timeLines: [] }), /Total_Time for black/],
      ["only one side", summaryText({ timeLines: ["BEGIN Time+", "Total_Time:300", "END Time+"] }), /Total_Time for white/],
      ["non-numeric total", summaryText({ timeLines: ["BEGIN Time", "Total_Time:5min", "END Time"] }), /Total_Time for black/],
      ["negative total", summaryText({ timeLines: ["BEGIN Time", "Total_Time:-1", "END Time"] }), /Total_Time for black/],
      ["unknown unit", summaryText({ timeLines: ["BEGIN Time", "Time_Unit:1hour", "Total_Time:1", "END Time"] }), /Time_Unit for black/],
      ["zero unit", summaryText({ timeLines: ["BEGIN Time", "Time_Unit:0sec", "Total_Time:1", "END Time"] }), /Time_Unit for black/],
      ["no Your_Turn", summaryText().replace("Your_Turn:+\n", ""), /Your_Turn/],
      ["bad Your_Turn", summaryText().replace("Your_Turn:+\n", "Your_Turn:x\n"), /Your_Turn/],
      ["no Game_ID", summaryText().replace(/Game_ID:.*\n/, ""), /Game_ID/],
      ["empty Game_ID", summaryText().replace(/Game_ID:.*\n/, "Game_ID:\n"), /Game_ID/],
    ];
    for (const [name, text, pattern] of cases) {
      for (const feeder of [feedText, feedBytewise]) {
        const o = new CsaObserver({ summaryGuard: true });
        expect(feeder(o, "LOGIN:me OK\n").forwarded).toBe("LOGIN:me OK\n");
        const r = feeder(o, text);
        expect(r.reject, name).toMatch(pattern);
        if (feeder === feedText) {
          expect(r.forwarded, name).toBe("");
        } else {
          // Bytes of the first line may have gone out before it was complete,
          // but never anything after "BEGIN Game_Summary".
          expect("BEGIN Game_Summary".startsWith(r.forwarded), name).toBe(true);
        }
        expect(o.isSafeToAbort()).toBe(false);
      }
    }
  });

  it("counts moves in the Position block", () => {
    const o = new CsaObserver({ summaryGuard: true });
    const r = feedText(o, "LOGIN:me OK\n" + summaryText({ positionMoves: ["+7776FU,T0", "-3334FU,T0", "+2726FU", "T0", "'comment"] }));
    expect(r.reject).toBeNull();
    expect(o.gameInfo.positionMoves).toBe(3);
  });

  it("rejects an oversized summary instead of buffering without limit", () => {
    const o = new CsaObserver({ summaryGuard: true, maxBufferBytes: 256 });
    feedText(o, "LOGIN:me OK\n");
    const r = feedText(o, summaryText());
    expect(r.reject).toMatch(/too large|too long/);
    expect(r.forwarded).toBe("");
  });

  it("isValidTimeUnit matches what the bridge can read", () => {
    for (const ok of ["1sec", "100msec", "1min", "10sec"]) {
      expect(isValidTimeUnit(ok)).toBe(true);
    }
    for (const bad of ["", "sec", "0sec", "1hour", "1 sec", "1.5sec", "-1sec", "1SEC"]) {
      expect(isValidTimeUnit(bad)).toBe(false);
    }
  });
});
