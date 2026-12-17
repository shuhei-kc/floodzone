import { describe, expect, it } from "vitest";
import { decide, nextSlot, validateScheduleConfig, type ScheduleConfig } from "../../src/schedule.js";

const MIN = 60_000;
const SEC = 1_000;
/** 2026-12-18T00:00:00Z, i.e. 09:00 JST. */
const HOUR0 = Date.UTC(2026, 11, 18, 0, 0, 0);

const base: ScheduleConfig = {
  floodgateEnabled: true,
  shogizoneEnabled: true,
  slotMinutes: [0, 30],
  joinWithinMs: 5 * MIN,
  minLeadMs: 60 * SEC,
};

describe("nextSlot", () => {
  it("returns the slot itself when it is exactly minLead away", () => {
    expect(nextSlot(HOUR0 + 29 * MIN, [0, 30], 60 * SEC)).toBe(HOUR0 + 30 * MIN);
  });

  it("skips a slot that is closer than minLead", () => {
    expect(nextSlot(HOUR0 + 29 * MIN + 1, [0, 30], 60 * SEC)).toBe(HOUR0 + 60 * MIN);
  });

  it("returns a slot at this very instant when minLead is 0", () => {
    expect(nextSlot(HOUR0 + 30 * MIN, [0, 30], 0)).toBe(HOUR0 + 30 * MIN);
  });

  it("crosses the hour", () => {
    expect(nextSlot(HOUR0 + 31 * MIN, [0, 30], 60 * SEC)).toBe(HOUR0 + 60 * MIN);
    expect(nextSlot(HOUR0 + 59 * MIN + 30 * SEC, [0, 30], 60 * SEC)).toBe(HOUR0 + 90 * MIN);
  });

  it("handles a single slot per hour and unsorted minutes", () => {
    expect(nextSlot(HOUR0 + 1 * MIN, [0], 60 * SEC)).toBe(HOUR0 + 60 * MIN);
    expect(nextSlot(HOUR0 + 10 * MIN, [45, 15], 60 * SEC)).toBe(HOUR0 + 15 * MIN);
    expect(nextSlot(HOUR0 + 20 * MIN, [45, 15], 60 * SEC)).toBe(HOUR0 + 45 * MIN);
  });

  it("works with a minLead of a full hour", () => {
    expect(nextSlot(HOUR0 + 1, [0], 3_600_000)).toBe(HOUR0 + 2 * 3_600_000);
  });
});

describe("decide", () => {
  it("chooses floodgate exactly at joinWithin and shogizone one millisecond earlier", () => {
    const slot = HOUR0 + 30 * MIN;
    expect(decide(slot - 5 * MIN, base)).toMatchObject({ target: "floodgate", slotAtMs: slot });
    expect(decide(slot - 5 * MIN - 1, base)).toMatchObject({ target: "shogizone" });
  });

  it("chooses floodgate exactly at minLead and shogizone one millisecond later", () => {
    const slot = HOUR0 + 30 * MIN;
    expect(decide(slot - 60 * SEC, base)).toMatchObject({ target: "floodgate", slotAtMs: slot });
    // Too late for this slot; the next one is half an hour away.
    expect(decide(slot - 60 * SEC + 1, base)).toMatchObject({ target: "shogizone" });
  });

  it("chooses shogizone right after a slot", () => {
    expect(decide(HOUR0 + 3 * MIN, base)).toMatchObject({ target: "shogizone" });
  });

  it("joins the top-of-the-hour slot across the hour boundary", () => {
    expect(decide(HOUR0 + 57 * MIN, base)).toMatchObject({
      target: "floodgate",
      slotAtMs: HOUR0 + 60 * MIN,
    });
  });

  it("always chooses floodgate when shogizone is disabled", () => {
    const cfg = { ...base, shogizoneEnabled: false };
    expect(decide(HOUR0 + 3 * MIN, cfg)).toMatchObject({
      target: "floodgate",
      slotAtMs: HOUR0 + 30 * MIN,
    });
  });

  it("always chooses shogizone when floodgate is disabled", () => {
    const cfg = { ...base, floodgateEnabled: false };
    expect(decide(HOUR0 + 29 * MIN, cfg)).toMatchObject({ target: "shogizone" });
  });

  it("does not depend on the machine's time zone", () => {
    const original = process.env.TZ;
    const results: string[] = [];
    try {
      for (const tz of ["UTC", "Asia/Tokyo", "America/St_Johns", "Asia/Kolkata", "Australia/Lord_Howe"]) {
        process.env.TZ = tz;
        const row: string[] = [];
        for (let m = 0; m < 120; m += 1) {
          row.push(JSON.stringify(decide(HOUR0 + m * MIN + 17 * SEC, base)));
        }
        results.push(row.join("\n"));
      }
    } finally {
      if (original === undefined) {
        delete process.env.TZ;
      } else {
        process.env.TZ = original;
      }
    }
    expect(new Set(results).size).toBe(1);
    expect(decide(HOUR0 + 26 * MIN, base).reason).toContain("09:30 JST");
  });

  it("over a whole hour, floodgate is chosen exactly in the windows before each slot", () => {
    let floodgateSeconds = 0;
    for (let s = 0; s < 3600; s += 1) {
      const d = decide(HOUR0 + s * SEC, base);
      const minute = s / 60;
      const expected = (minute >= 25 && minute <= 29) || (minute >= 55 && minute <= 59);
      expect(d.target === "floodgate", `second ${s}`).toBe(expected);
      if (d.target === "floodgate") {
        floodgateSeconds += 1;
      }
    }
    expect(floodgateSeconds).toBe(2 * (4 * 60 + 1));
  });
});

describe("validateScheduleConfig", () => {
  it("rejects impossible settings", () => {
    expect(() => validateScheduleConfig({ ...base, floodgateEnabled: false, shogizoneEnabled: false })).toThrow();
    expect(() => validateScheduleConfig({ ...base, slotMinutes: [] })).toThrow();
    expect(() => validateScheduleConfig({ ...base, slotMinutes: [60] })).toThrow();
    expect(() => validateScheduleConfig({ ...base, slotMinutes: [1.5] })).toThrow();
    expect(() => validateScheduleConfig({ ...base, minLeadMs: -1 })).toThrow();
    expect(() => validateScheduleConfig({ ...base, minLeadMs: 3_600_001 })).toThrow();
    expect(() => validateScheduleConfig({ ...base, joinWithinMs: Number.NaN })).toThrow();
    expect(() => decide(Number.NaN, base)).toThrow();
  });
});
