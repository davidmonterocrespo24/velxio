/**
 * The start-up's time constant looks through an ammeter (velxio/velxio-prod#247).
 * The ammeter's 1 mOhm shunt counted as the resistance an end of a coil or a
 * capacitor sees: 100 mH in series with an ammeter looked like a 100 s time
 * constant (the start-up ran its whole budget, 5 s, for a 10 ms circuit), and
 * a capacitor behind an ammeter like 1 ns (no start-up at all).
 */
import { describe, it, expect } from 'vitest';
import { buildNetlist } from '../simulation/spice/NetlistBuilder';
import { largestTimeConstant } from '../simulation/spice/settleTime';
import type { Wire } from '../types/wire';

const w = (id: string, a: [string, string], b: [string, string]) =>
  ({ id, start: { componentId: a[0], pinName: a[1] }, end: { componentId: b[0], pinName: b[1] } }) as Wire;

const tauOf = (components: Array<{ id: string; metadataId: string; properties: Record<string, unknown> }>, wires: Wire[]) => {
  const { netlist } = buildNetlist({ components, wires, boards: [], analysis: { kind: 'op' } });
  return largestTimeConstant(netlist.split('\n').filter((l) => l && !l.startsWith('*') && !l.startsWith('.')));
};

const gen = { id: 'G1', metadataId: 'signal-generator', properties: { waveform: 'sine', frequency: 1000, amplitude: 1, offset: 0 } };

describe('the time constant through an ammeter (#247)', () => {
  it('a 10 kOhm / 1 uF filter with an ammeter between R and C is 10 ms', () => {
    const tau = tauOf(
      [gen, { id: 'R1', metadataId: 'resistor', properties: { value: '10k' } }, { id: 'A1', metadataId: 'instr-ammeter', properties: {} }, { id: 'C1', metadataId: 'capacitor', properties: { value: '1u' } }],
      [w('w1', ['G1', 'SIG'], ['R1', '1']), w('w2', ['R1', '2'], ['A1', 'A+']), w('w3', ['A1', 'A-'], ['C1', '1']), w('w4', ['C1', '2'], ['G1', 'GND'])],
    );
    expect(tau).toBeCloseTo(10e-3, 5);
  });

  it('100 mH and 10 Ohm with an ammeter in the loop is 10 ms', () => {
    const tau = tauOf(
      [
        { id: 'PS1', metadataId: 'power-supply', properties: { voltage: 5 } },
        { id: 'L1', metadataId: 'inductor', properties: { value: '100m' } },
        { id: 'A1', metadataId: 'instr-ammeter', properties: {} },
        { id: 'R1', metadataId: 'resistor', properties: { value: '10' } },
      ],
      [w('w1', ['PS1', 'SIG'], ['L1', '1']), w('w2', ['L1', '2'], ['A1', 'A+']), w('w3', ['A1', 'A-'], ['R1', '1']), w('w4', ['R1', '2'], ['PS1', 'GND'])],
    );
    expect(tau).toBeCloseTo(10e-3, 5);
  });

  it('the same filter without the ammeter is unchanged', () => {
    const tau = tauOf(
      [gen, { id: 'R1', metadataId: 'resistor', properties: { value: '10k' } }, { id: 'C1', metadataId: 'capacitor', properties: { value: '1u' } }],
      [w('w1', ['G1', 'SIG'], ['R1', '1']), w('w2', ['R1', '2'], ['C1', '1']), w('w3', ['C1', '2'], ['G1', 'GND'])],
    );
    expect(tau).toBeCloseTo(10e-3, 5);
  });
});
