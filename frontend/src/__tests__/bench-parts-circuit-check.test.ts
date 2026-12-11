/**
 * The Circuit check on the bench circuits of the parts that are in the solve
 * only with no board (simulation/benchParts): a circuit that works draws no
 * finding, an overdriven die is found as an LED's is, and a display's die
 * straight across a supply is the overload it is on the bench.
 */
import { describe, it, expect } from 'vitest';
import { verifyCircuit } from '../simulation/verify/circuitVerifier';
import type { BuildNetlistInput } from '../simulation/spice/types';

type Comp = BuildNetlistInput['components'][number];
type Wire = BuildNetlistInput['wires'][number];

let n = 0;
const w = (a: [string, string], b: [string, string]): Wire => ({
  id: `w${++n}`,
  start: { componentId: a[0], pinName: a[1] },
  end: { componentId: b[0], pinName: b[1] },
});
const part = (id: string, metadataId: string, properties: Record<string, unknown> = {}): Comp => ({
  id,
  metadataId,
  properties,
});
const psu = (voltage = 5) => part('psu', 'power-supply', { mode: 'dc', voltage, currentLimit: 1 });

async function findings(components: Comp[], wires: Wire[]): Promise<string[]> {
  const r = await verifyCircuit({ components, wires, boards: [], analysis: { kind: 'op' } }, {});
  return [...r.errors.map((f) => `error ${f.code}`), ...r.warnings.map((f) => `warning ${f.code}`)];
}

describe('the Circuit check on a bench', () => {
  // Each circuit that works is paired with one only the part's model can
  // fault: with the part out of the netlist both would pass clean.
  it('a buzzer across its supply works, and overloads a supply set under what it draws', { timeout: 60_000 }, async () => {
    const across = (currentLimit: number) =>
      findings(
        [part('psu', 'power-supply', { mode: 'dc', voltage: 5, currentLimit }), part('bz', 'buzzer')],
        [w(['psu', 'SIG'], ['bz', '2']), w(['bz', '1'], ['psu', 'GND'])],
      );
    expect(await across(1)).toEqual([]);
    expect(await across(0.02)).toContain('error source-overload');
  });

  it('an LED behind a DIP position, closed or open', { timeout: 60_000 }, async () => {
    const circuit = (values: number[]) =>
      findings(
        [psu(), part('dip', 'dip-switch-8', { values }), part('r', 'resistor', { value: '220' }), part('led', 'led', { color: 'red' })],
        [
          w(['psu', 'SIG'], ['dip', '1a']),
          w(['dip', '1b'], ['r', '1']),
          w(['r', '2'], ['led', 'A']),
          w(['led', 'C'], ['psu', 'GND']),
        ],
      );
    expect(await circuit([1, 0, 0, 0, 0, 0, 0, 0])).toEqual([]);
    expect(await circuit([0, 0, 0, 0, 0, 0, 0, 0])).toEqual([]);
  });

  it('an LED with no resistor behind a DIP position is found with the position closed, not with it open', { timeout: 60_000 }, async () => {
    const circuit = (values: number[]) =>
      findings(
        [psu(), part('dip', 'dip-switch-8', { values }), part('led', 'led', { color: 'red' })],
        [w(['psu', 'SIG'], ['dip', '1a']), w(['dip', '1b'], ['led', 'A']), w(['led', 'C'], ['psu', 'GND'])],
      );
    const closed = await circuit([1, 0, 0, 0, 0, 0, 0, 0]);
    expect(closed.some((f) => f === 'error led-overcurrent' || f === 'error unstable-solve')).toBe(true);
    expect(await circuit([0, 0, 0, 0, 0, 0, 0, 0])).toEqual([]);
  });

  describe('a display segment', () => {
    const segment = (ohms: string | null, voltage = 5, properties: Record<string, unknown> = { common: 'cathode' }) =>
      findings(
        [psu(voltage), ...(ohms ? [part('r', 'resistor', { value: ohms })] : []), part('seg', '7segment', properties)],
        ohms
          ? [w(['psu', 'SIG'], ['r', '1']), w(['r', '2'], ['seg', 'A']), w(['seg', 'COM.1'], ['psu', 'GND'])]
          : [w(['psu', 'SIG'], ['seg', 'A']), w(['seg', 'COM.1'], ['psu', 'GND'])],
      );

    it('behind its resistor works', { timeout: 60_000 }, async () => {
      expect(await segment('220')).toEqual([]);
    });

    it('behind too small a resistor is over the 20 mA of a die, as an LED is', { timeout: 60_000 }, async () => {
      // 5 V, 47 ohm: about 66 mA, under what trips the supply or the resistor.
      expect(await segment('47')).toEqual(['error led-overcurrent']);
    });

    it('is named once, for the segment that carries the most', { timeout: 60_000 }, async () => {
      const r = await verifyCircuit(
        {
          components: [psu(), part('r', 'resistor', { value: '47' }), part('r2', 'resistor', { value: '100' }), part('seg', '7segment', { digits: 2 })],
          wires: [
            w(['psu', 'SIG'], ['r', '1']),
            w(['r', '2'], ['seg', 'A']),
            w(['psu', 'SIG'], ['r2', '1']),
            w(['r2', '2'], ['seg', 'B']),
            w(['seg', 'DIG2'], ['psu', 'GND']),
          ],
          boards: [],
          analysis: { kind: 'op' },
        },
        {},
      );
      const found = r.errors.filter((f) => f.code === 'led-overcurrent');
      expect(found).toHaveLength(1);
      expect(found[0]!.componentId).toBe('seg');
      expect(found[0]!.message).toContain('segment A of digit 2');
    });

    it('straight across the supply overloads it, and is said to have nothing limiting it', { timeout: 60_000 }, async () => {
      const found = await segment(null, 3.3);
      expect(found).toContain('error source-overload');
      expect(found.some((f) => f === 'error led-overcurrent' || f === 'error unstable-solve')).toBe(true);
    });

    it('with a board on the canvas has no dies, and no finding for them', { timeout: 60_000 }, async () => {
      const r = await verifyCircuit(
        {
          components: [part('r', 'resistor', { value: '47' }), part('seg', '7segment')],
          wires: [w(['uno', '5V'], ['r', '1']), w(['r', '2'], ['seg', 'A']), w(['seg', 'COM.1'], ['uno', 'GND'])],
          boards: [{ id: 'uno', vcc: 5, pins: {}, groundPinNames: ['GND'], vccPinNames: ['5V'] }],
          analysis: { kind: 'op' },
        },
        {},
      );
      expect(r.errors.filter((f) => f.componentId === 'seg')).toEqual([]);
    });
  });
});
