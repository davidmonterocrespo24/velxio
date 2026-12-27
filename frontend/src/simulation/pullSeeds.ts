/**
 * The level a simulator puts on a pin itself the moment the firmware turns its
 * pull on (INPUT_PULLUP reads HIGH at once instead of 0 until the first
 * solve), so the SPICE input connector knows that level was not the circuit's
 * (velxio/velxio-prod#259).
 *
 * The connector holds a level inside the input hysteresis band, and it used
 * to skip a pin with no history there, or one its memory already had at the
 * other level: either way the seeded one stood. A pull-up that the circuit
 * holds at 2.548 V on a 5 V ATmega (band 2.1-2.6 V) read HIGH, where a chip
 * whose pin rises from 0 V stays LOW; and a switch closed to ground read open
 * for good on a board that turned the pull-up on after the circuit had been
 * solved. The first solve after a seed decides the pin by the band from where
 * it was before (LOW without history) and pushes that level even when the
 * connector's memory already agrees with it.
 */

const seeded = new WeakMap<object, Map<number, boolean>>();

/**
 * The pads that the circuit holds firmly (BuildNetlistResult.netHold), with the
 * level of each, as the connector found them in the last solve: on ground or on
 * a supply by a wire, a closed contact or a resistor. A pull of tens of kohm
 * moves none of them and there is no solve to wait for: a mode strap, or a
 * button held down, that setup() reads right after pinMode(INPUT_PULLUP) is LOW
 * on the board.
 */
const straps = new WeakMap<object, ReadonlyMap<number, boolean>>();

export function noteStraps(sim: object, pads: ReadonlyMap<number, boolean>): void {
  straps.set(sim, pads);
}

/** What noteStraps was told last of one pad. */
export function strapOf(sim: object, pin: number): boolean | undefined {
  return straps.get(sim)?.get(pin);
}

/** The level `pin` of `sim` is to be put at as its pull comes on: `high`, the pull's own, unless the circuit holds the pad. */
export function seedPull(sim: object, pin: number, high: boolean): boolean {
  const strap = strapOf(sim, pin);
  if (strap !== undefined) return strap;
  notePullSeed(sim, pin, high);
  return high;
}

/** `sim` set `pin` to its pull's level on its own. */
export function notePullSeed(sim: object, pin: number, high = true): void {
  let pins = seeded.get(sim);
  if (!pins) {
    pins = new Map();
    seeded.set(sim, pins);
  }
  pins.set(pin, high);
}

/** Whether `level` is what `pin` was seeded with, and no solve has decided the pin since. */
export function isPullSeed(sim: object, pin: number, level: boolean): boolean {
  return seeded.get(sim)?.get(pin) === level;
}

/** The level `pin` was seeded with, if it was, forgetting it: one solve decides it. */
export function takePullSeed(sim: object, pin: number): boolean | undefined {
  const pins = seeded.get(sim);
  const high = pins?.get(pin);
  pins?.delete(pin);
  return high;
}
