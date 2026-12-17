/** Time sources, injectable so tests can move the wall clock. */
export type Clock = {
  /** Wall-clock time in epoch milliseconds. Used only for floodgate slots. */
  now(): number;
  /** Monotonic milliseconds. Used for every timeout. */
  mono(): number;
};

export const systemClock: Clock = {
  now: () => Date.now(),
  mono: () => performance.now(),
};
