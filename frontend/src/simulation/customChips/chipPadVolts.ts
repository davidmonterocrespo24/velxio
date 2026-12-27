/**
 * The voltages the chips of this tab hold on a board's pads (vx_pin_dac_write),
 * by the board's PinManager and the pad's pin.
 *
 * The netlist has no card for a chip pin on a board's pad, so the solve has no
 * say on such a pad: beside a resistor it gives the voltage the pad would have
 * without the chip, and alone on the pad the chip leaves a net nothing drives.
 * connectAnalogInputsToMcu took either for the truth: the first voltage it
 * wrote over the chip's, the second it took for a pad nothing feeds any more.
 * It reads the chip's voltage here instead, for as long as the chip holds the
 * pad: until a digital write or a mode change takes it back, or the chip goes.
 *
 * No imports on purpose: the chip runtime writes it, the solve feed reads it.
 */
const byPins = new WeakMap<object, Map<number, Map<string, number>>>();

/** `driver` (a chip's pin) holds `pin` at `volts`. */
export function holdPadVolts(pins: object, pin: number, driver: string, volts: number): void {
  let pads = byPins.get(pins);
  if (!pads) byPins.set(pins, (pads = new Map()));
  let drivers = pads.get(pin);
  if (!drivers) pads.set(pin, (drivers = new Map()));
  // Last, for heldPadVolts, whoever else is on the pad.
  drivers.delete(driver);
  drivers.set(driver, volts);
}

/** `driver` lets go of `pin`. */
export function dropPadVolts(pins: object, pin: number, driver: string): void {
  const pads = byPins.get(pins);
  const drivers = pads?.get(pin);
  if (!drivers?.delete(driver)) return;
  if (drivers.size === 0) pads!.delete(pin);
}

/** The voltage a chip holds on `pin`, the last one written when two of them do. */
export function heldPadVolts(pins: object, pin: number): number | undefined {
  return [...(byPins.get(pins)?.get(pin)?.values() ?? [])].at(-1);
}
