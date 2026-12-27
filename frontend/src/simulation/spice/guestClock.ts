/**
 * A board's own clock, as the circuit layer and the parts read it.
 *
 * The pad edges carry it (connectMcuEdgesToService), so the service can place
 * a burst of edges by guest time, and the ADC bridge reads it at each
 * conversion, so a one-shot capture is sampled at the guest time since the
 * edge that began it (connectAnalogInputsToMcu).
 */

/**
 * The board's own clock in milliseconds, or null when the engine keeps none
 * that can be read here (a board on the server). Read on every edge, so it
 * stays a few property lookups and a division. In this order:
 *
 *  - `getGuestMicros()`, the engines behind a bridge;
 *  - `getCurrentNanos()`, the clock of the engines that have one, right at
 *    every edge. The cycles that such an engine reports may move once a frame
 *    (the XIAO boards), and leave out the time its core slept (the RP2350);
 *  - `getCurrentCycles()` with `getClockHz()`, the AVR.
 */
export function guestMsOf(sim: unknown): number | null {
  const s = sim as
    | {
        getGuestMicros?: () => number;
        getCurrentNanos?: () => number;
        getCurrentCycles?: () => number;
        getClockHz?: () => number;
      }
    | null
    | undefined;
  if (!s) return null;
  if (typeof s.getGuestMicros === 'function') {
    const us = s.getGuestMicros();
    if (Number.isFinite(us) && us >= 0) return us / 1000;
  }
  if (typeof s.getCurrentNanos === 'function') {
    const ns = s.getCurrentNanos();
    if (Number.isFinite(ns) && ns >= 0) return ns / 1e6;
  }
  if (typeof s.getCurrentCycles === 'function' && typeof s.getClockHz === 'function') {
    const cycles = s.getCurrentCycles();
    const hz = s.getClockHz();
    if (Number.isFinite(cycles) && cycles >= 0 && Number.isFinite(hz) && hz > 0) {
      return (cycles / hz) * 1000;
    }
  }
  return null;
}
