/**
 * An op-amp with V+ and V- left unwired runs on the canvas, from the logic
 * rail and ground, and the check before Run said "connect it to a supply or
 * it won't work" (the seven op-amp examples of the gallery showed it). It now
 * says what the simulation does and what a real part would do
 * (velxio/velxio-prod#252). A module that really stops still gets the old text.
 */
import { describe, it, expect } from 'vitest';
import { verifyCircuit } from '../simulation/verify/circuitVerifier';
import type { BuildNetlistInput } from '../simulation/spice/types';
import type { Wire } from '../types/wire';

const w = (id: string, a: [string, string], b: [string, string]) =>
  ({ id, start: { componentId: a[0], pinName: a[1] }, end: { componentId: b[0], pinName: b[1] } }) as Wire;

describe('an op-amp without its supply pins wired (#252)', () => {
  it('says it runs from the rail, and that a real one would not', { timeout: 30_000 }, async () => {
    const input: BuildNetlistInput = {
      components: [
        { id: 'G1', metadataId: 'signal-generator', properties: { waveform: 'dc', offset: 1, amplitude: 0, frequency: 1 } },
        { id: 'U1', metadataId: 'opamp-lm358', properties: {} },
        { id: 'R1', metadataId: 'resistor', properties: { value: '10k' } },
      ],
      wires: [
        w('w1', ['G1', 'SIG'], ['U1', 'IN+']),
        w('w2', ['U1', 'OUT'], ['U1', 'IN-']),
        w('w3', ['U1', 'OUT'], ['R1', '1']),
        w('w4', ['R1', '2'], ['G1', 'GND']),
      ],
      boards: [],
      analysis: { kind: 'op' },
    };
    const result = await verifyCircuit(input);
    const msgs = result.warnings.filter((x) => x.code === 'missing-connection' && x.componentId === 'U1').map((x) => x.message);
    expect(msgs, JSON.stringify(result.warnings)).toHaveLength(2);
    expect(msgs[0]).toBe(
      "LM358 op-amp U1's V+ pin isn't wired: the simulation runs it from the 5.0 V default rail, but a real one would have no supply. Wire V+ to the supply it should run from.",
    );
    expect(msgs[1]).toMatch(/V- pin isn't wired: the simulation ties it to ground/);
    expect(msgs.join(' ')).not.toMatch(/won't work/);
  });
});
