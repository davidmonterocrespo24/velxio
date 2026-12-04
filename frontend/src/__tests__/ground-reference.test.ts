/**
 * Where a circuit's ground is.
 * - A circuit powered only by a battery has no ground: every node got
 *   100 MOhm to ground and the current leaked through them, so an open
 *   branch read 42.7 nA where its 1 GOhm contact passes 9.0 nA, and two
 *   ammeters in one loop disagreed (velxio/velxio-prod#258). One reference
 *   per ungrounded group, on the battery's negative terminal, passes none.
 * - Two bench supplies in series for +/-12 V: VN's + on VP's GND. Each GND
 *   pin hinted ground, so VN had both terminals on node 0 and was shorted
 *   (velxio/velxio-prod#253). VN's GND is now its own net, at -12 V.
 */
import { describe, it, expect } from 'vitest';
import { buildNetlist } from '../simulation/spice/NetlistBuilder';
import { runNetlist } from './helpers/testSolver';
import type { BuildNetlistInput } from '../simulation/spice/types';
import type { Wire } from '../types/wire';

const w = (id: string, a: [string, string], b: [string, string]) =>
  ({ id, start: { componentId: a[0], pinName: a[1] }, end: { componentId: b[0], pinName: b[1] } }) as Wire;

async function solve(input: BuildNetlistInput) {
  const built = buildNetlist(input);
  const r = await runNetlist(built.netlist);
  const v = (pin: string) => {
    const net = built.pinNetMap.get(pin)!;
    return net === '0' ? 0 : r.dcValue(`v(${net})`);
  };
  const i = (source: string) => r.dcValue(`i(${source.toLowerCase()})`);
  return { built, v, i };
}

describe('the ground of a battery-only circuit (#258)', () => {
  it('an open contact passes its own leakage, no more', { timeout: 30_000 }, async () => {
    const { i, built } = await solve({
      components: [
        { id: 'B1', metadataId: 'battery-9v', properties: {} },
        { id: 'A1', metadataId: 'instr-ammeter', properties: {} },
        { id: 'R1', metadataId: 'resistor', properties: { value: '1G' } },
      ],
      wires: [w('w1', ['B1', '+'], ['A1', 'A+']), w('w2', ['A1', 'A-'], ['R1', '1']), w('w3', ['R1', '2'], ['B1', '−'])],
      boards: [],
      analysis: { kind: 'op' },
    });
    expect(Math.abs(i('V_A1_sense')) * 1e9).toBeCloseTo(9.0, 1);
    expect(built.netlist.match(/^R_autopull_/gm)?.length).toBe(1);
  });

  it('two ammeters in one loop read the same small current', { timeout: 30_000 }, async () => {
    const { i } = await solve({
      components: [
        { id: 'B1', metadataId: 'battery-9v', properties: {} },
        { id: 'A1', metadataId: 'instr-ammeter', properties: {} },
        { id: 'R1', metadataId: 'resistor', properties: { value: '10Meg' } },
        { id: 'A2', metadataId: 'instr-ammeter', properties: {} },
      ],
      wires: [
        w('w1', ['B1', '+'], ['A1', 'A+']),
        w('w2', ['A1', 'A-'], ['R1', '1']),
        w('w3', ['R1', '2'], ['A2', 'A+']),
        w('w4', ['A2', 'A-'], ['B1', '−']),
      ],
      boards: [],
      analysis: { kind: 'op' },
    });
    expect(i('V_A2_sense')).toBeCloseTo(i('V_A1_sense'), 12);
  });
});

describe('two supplies in series for +/-12 V (#253)', () => {
  it("VN's GND sits at -12 V instead of shorting VN", { timeout: 30_000 }, async () => {
    const { v } = await solve({
      components: [
        { id: 'VP', metadataId: 'power-supply', properties: { voltage: 12 } },
        { id: 'VN', metadataId: 'power-supply', properties: { voltage: 12 } },
        { id: 'RP', metadataId: 'resistor', properties: { value: '10k' } },
        { id: 'RN', metadataId: 'resistor', properties: { value: '10k' } },
      ],
      wires: [
        w('w1', ['VN', 'SIG'], ['VP', 'GND']),
        w('w2', ['VP', 'SIG'], ['RP', '1']),
        w('w3', ['RP', '2'], ['VP', 'GND']),
        w('w4', ['VN', 'GND'], ['RN', '1']),
        w('w5', ['RN', '2'], ['VP', 'GND']),
      ],
      boards: [],
      analysis: { kind: 'op' },
    });
    expect(v('VP:GND')).toBe(0);
    expect(v('VP:SIG')).toBeCloseTo(12, 1);
    expect(v('VN:GND')).toBeCloseTo(-12, 1);
  });

  it('a single supply keeps its GND as ground', () => {
    const { pinNetMap } = buildNetlist({
      components: [
        { id: 'VP', metadataId: 'power-supply', properties: { voltage: 5 } },
        { id: 'R1', metadataId: 'resistor', properties: { value: '1k' } },
      ],
      wires: [w('w1', ['VP', 'SIG'], ['R1', '1']), w('w2', ['R1', '2'], ['VP', 'GND'])],
      boards: [],
      analysis: { kind: 'op' },
    });
    expect(pinNetMap.get('VP:GND')).toBe('0');
  });
});
