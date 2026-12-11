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
 *
 * A canvas that OPENS on ngspice (saved with a voltmeter already on the
 * latch) never ran on the digital engine, so there was nothing to hand on
 * and the deck seeded the latch by its own rule: the same project opened
 * with Q = 1 with the voltmeter and Q = 0 without it (velxio/velxio-prod#284).
 * digitalPowerUpLevels() settles that circuit on the digital engine, without
 * its probes, so the analog deck starts where the digital engine would.
 */

import { buildDigitalNetwork, isAllDigital, type DigitalComponent, type DigitalWire } from './digitalGateEngine';
import { PinManager } from '../PinManager';
import { logicGateLinks } from '../spice/componentToSpice';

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

/**
 * Each gate output's level after the digital engine powers the circuit up,
 * keyed like the analog deck's latch memory (`<componentId>:<pin>`). The
 * probes the digital engine has no model for and that change no logic level
 * are taken out first: a voltmeter (an input across two nets) is dropped,
 * and an ammeter (in series) becomes the wire it is to the logic. Empty when
 * anything else in the circuit is not a digital part: then the deck's own
 * power-up rule decides, as before.
 */
export function digitalPowerUpLevels(
  components: readonly DigitalComponent[],
  wires: readonly DigitalWire[],
): Map<string, 0 | 1> {
  const out = new Map<string, 0 | 1>();
  const parts = components.filter((c) => c.metadataId !== 'instr-voltmeter' && c.metadataId !== 'instr-ammeter');
  if (!parts.some((c) => logicGateLinks(c.metadataId ?? '')) || !isAllDigital(parts as DigitalComponent[])) return out;
  const through = components
    .filter((c) => c.metadataId === 'instr-ammeter')
    .map(
      (c) =>
        ({
          id: `${c.id}__through`,
          start: { componentId: c.id, pinName: 'A+' },
          end: { componentId: c.id, pinName: 'A-' },
        }) as DigitalWire,
    );
  const net = buildDigitalNetwork(parts as DigitalComponent[], [...wires, ...through] as DigitalWire[], new PinManager());
  if (!net.ok) return out;
  for (const c of parts) {
    for (const gate of logicGateLinks(c.metadataId ?? '') ?? []) {
      const n = net.netOf(c.id, gate.output);
      if (n !== undefined) out.set(`${c.id}:${gate.output}`, net.readNet(n));
    }
  }
  return out;
}

