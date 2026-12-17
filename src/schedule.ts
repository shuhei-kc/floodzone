/**
 * Server selection. Pure functions only: no clock, no I/O.
 *
 * floodgate pairs everyone who is waiting at fixed minutes of every hour.
 * Japan Standard Time is UTC+9 with no daylight saving, so "minute m of every
 * hour" is the same instant in UTC and in JST. All arithmetic here is on epoch
 * milliseconds and never depends on the time zone of the machine.
 */

const MINUTE_MS = 60_000;
const HOUR_MS = 3_600_000;

export type ScheduleConfig = {
  floodgateEnabled: boolean;
  shogizoneEnabled: boolean;
  /** Minutes of the hour (0-59) at which floodgate pairs players. */
  slotMinutes: readonly number[];
  /** Go to floodgate when the next usable slot is at most this far away. */
  joinWithinMs: number;
  /** A slot closer than this is skipped: engine start-up and login would not make it. */
  minLeadMs: number;
};

export type Decision =
  | { target: "floodgate"; slotAtMs: number; reason: string }
  | { target: "shogizone"; reason: string };

export function validateScheduleConfig(cfg: ScheduleConfig): void {
  if (!cfg.floodgateEnabled && !cfg.shogizoneEnabled) {
    throw new RangeError("at least one of floodgate and shogizone must be enabled");
  }
  if (cfg.slotMinutes.length === 0) {
    throw new RangeError("slotMinutes must not be empty");
  }
  for (const m of cfg.slotMinutes) {
    if (!Number.isInteger(m) || m < 0 || m > 59) {
      throw new RangeError(`slotMinutes must contain integers from 0 to 59, got ${m}`);
    }
  }
  if (!Number.isFinite(cfg.joinWithinMs) || cfg.joinWithinMs < 0) {
    throw new RangeError("joinWithinMs must be a non-negative number");
  }
  if (!Number.isFinite(cfg.minLeadMs) || cfg.minLeadMs < 0 || cfg.minLeadMs > HOUR_MS) {
    throw new RangeError("minLeadMs must be between 0 and one hour");
  }
}

/**
 * The first slot `s` with `s - nowMs >= minLeadMs`.
 * Slots repeat every hour and minLeadMs is at most one hour, so looking at the
 * current hour and the next two always finds one.
 */
export function nextSlot(nowMs: number, slotMinutes: readonly number[], minLeadMs: number): number {
  if (!Number.isFinite(nowMs)) {
    throw new RangeError("nowMs must be a finite number");
  }
  const hourStart = Math.floor(nowMs / HOUR_MS) * HOUR_MS;
  let best = Number.POSITIVE_INFINITY;
  for (let hour = 0; hour <= 2; hour += 1) {
    for (const minute of slotMinutes) {
      const slot = hourStart + hour * HOUR_MS + minute * MINUTE_MS;
      if (slot - nowMs >= minLeadMs && slot < best) {
        best = slot;
      }
    }
  }
  if (!Number.isFinite(best)) {
    throw new RangeError("no floodgate slot found; check slotMinutes and minLeadMs");
  }
  return best;
}

function formatSlot(slotAtMs: number): string {
  // HH:MM in JST, the time zone floodgate users think in.
  return new Date(slotAtMs + 9 * HOUR_MS).toISOString().slice(11, 16) + " JST";
}

/** Decides which server the next session should use. */
export function decide(nowMs: number, cfg: ScheduleConfig): Decision {
  validateScheduleConfig(cfg);
  if (!cfg.floodgateEnabled) {
    return { target: "shogizone", reason: "floodgate is disabled" };
  }
  const slotAtMs = nextSlot(nowMs, cfg.slotMinutes, cfg.minLeadMs);
  const waitSeconds = Math.round((slotAtMs - nowMs) / 1000);
  if (!cfg.shogizoneEnabled) {
    return {
      target: "floodgate",
      slotAtMs,
      reason: `shogizone is disabled; next slot ${formatSlot(slotAtMs)} in ${waitSeconds}s`,
    };
  }
  if (slotAtMs - nowMs <= cfg.joinWithinMs) {
    return {
      target: "floodgate",
      slotAtMs,
      reason: `next slot ${formatSlot(slotAtMs)} in ${waitSeconds}s`,
    };
  }
  return {
    target: "shogizone",
    reason: `next usable floodgate slot ${formatSlot(slotAtMs)} is ${waitSeconds}s away`,
  };
}
