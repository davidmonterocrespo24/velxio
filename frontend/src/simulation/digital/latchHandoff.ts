/**
 * The levels the digital gate engine left on the gates' outputs, for the
 * analog engine to start from (velxio/velxio-prod#250).
 *
 * A board-less circuit of gates runs on the digital engine until a part it
 * cannot model joins it (a voltmeter, a resistor network), and then on
 * ngspice. The two powered a fresh SR latch up in opposite states (the
 * digital engine settles N2 first and leaves Q = 0; the analog deck seeds
 * the first gate of each loop low, Q = 1), and neither handed its state to
 * the other: adding a voltmeter to a latch flipped Q, removing it flipped it
 * back. The digital engine now records each gate output here as it settles,
 * keyed as the analog deck's latch memory is (`<componentId>:<pin>`), with
 * the canvas it belongs to (the store's hydrationSeq), and the analog
 * engine seeds a latch it has no memory of from it.
 */

const levels = new Map<string, 0 | 1>();
let levelsSeq: number | null = null;

/** Record the gate outputs of the canvas loaded as `hydrationSeq`. */
export function recordGateOutputs(hydrationSeq: number, outputs: ReadonlyMap<string, 0 | 1>): void {
  if (levelsSeq !== hydrationSeq) levels.clear();
  levelsSeq = hydrationSeq;
  for (const [key, level] of outputs) levels.set(key, level);
}

/** The digital engine's last level of a gate output on this canvas, if any. */
export function gateOutputLevel(hydrationSeq: number, key: string): 0 | 1 | undefined {
  return levelsSeq === hydrationSeq ? levels.get(key) : undefined;
}

/** For tests. */
export function clearGateOutputs(): void {
  levels.clear();
  levelsSeq = null;
}
