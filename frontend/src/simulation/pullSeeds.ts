/**
 * Pins a simulator set HIGH itself the moment the firmware enabled the
 * internal pull-up (AVRSimulator: INPUT_PULLUP reads HIGH at once instead of
 * 0 until the first solve), so the SPICE input connector knows that level
 * was not the circuit's (velxio/velxio-prod#259).
 *
 * The connector holds a level inside the input hysteresis band, and it used
 * to skip a pin with no history there, or one its memory already had LOW:
 * either way the seeded HIGH stood. A pull-up that the circuit holds at
 * 2.548 V on a 5 V ATmega (band 2.1-2.6 V) read HIGH, where a chip whose pin
 * rises from 0 V stays LOW. The first solve after a seed decides the pin by
 * the band from where it was before (LOW without history) and pushes that
 * level even when the connector's memory already agrees with it.
 */

const seeded = new WeakMap<object, Set<number>>();

/** `sim` set `pin` to its pull-up's level on its own. */
export function notePullSeed(sim: object, pin: number): void {
  let pins = seeded.get(sim);
  if (!pins) {
    pins = new Set();
    seeded.set(sim, pins);
  }
  pins.add(pin);
}

/** Whether `pin` carries such a seed, forgetting it: one solve decides it. */
export function takePullSeed(sim: object, pin: number): boolean {
  const pins = seeded.get(sim);
  return !!pins && pins.delete(pin);
}
