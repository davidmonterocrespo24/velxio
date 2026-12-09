/**
 * Which ADC pads the circuit solve wrote, per board simulator.
 *
 * A part that writes its own pad (the potentiometer) and the solve
 * (connectAnalogInputsToMcu) can both reach one ADC pad. Where both do, the
 * part steps back: a solve reports the circuit as it was when the solve began,
 * so with two writers the pad goes back and forth while a knob turns.
 *
 * Whether the solve fed a pad is read here, from what its latest pass actually
 * wrote, and not worked out again from the electrical store: the pass skips
 * boards and pads it has no table for (an overlay board that declares no
 * adcPins, such as the XIAO RP2040) and pads its write does not reach. A part
 * that stepped back there would leave the pad with no writer at all, and the
 * knob would freeze at the first solve. When the two disagree, this answers
 * "not fed", which keeps the part writing.
 *
 * No imports on purpose: the parts and the solve feed both read it.
 */

let fedPads = new WeakMap<object, ReadonlySet<number>>();

/** The pads the latest injection pass wrote on this simulator (replaces the last set). */
export function recordSolveFedPads(sim: object, pads: ReadonlySet<number>): void {
  fedPads.set(sim, pads);
}

/** Did the latest solve write `pad` on `sim`? */
export function solveFeedsAdcPad(sim: unknown, pad: number): boolean {
  if (sim === null || typeof sim !== 'object') return false;
  return fedPads.get(sim)?.has(pad) ?? false;
}

/** The solve feed is gone (its connection torn down): no pad is fed. */
export function forgetSolveFedPads(): void {
  fedPads = new WeakMap();
}
