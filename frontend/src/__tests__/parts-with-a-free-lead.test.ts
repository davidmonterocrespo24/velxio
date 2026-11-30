/**
 * Parts with a lead left unwired stay in the circuit, as on a bench:
 * - a bipolar transistor's junctions still conduct between the two leads
 *   that are wired (velxio/velxio-prod#249): the night light without its
 *   lower base resistor left the LED at 0 nA in the dark, where Q1 conducts
 *   through base-emitter;
 * - the NTC module without GND reads VCC through its fixed resistor at OUT
 *   (velxio/velxio-prod#260): it dropped out whole and OUT read 0 V.
 */
import { describe, it, expect } from 'vitest';
import { buildNetlist } from '../simulation/spice/NetlistBuilder';
import { runNetlist } from './helpers/testSolver';
import type { BuildNetlistInput } from '../simulation/spice/types';
import type { Wire } from '../types/wire';

const w = (id: string, a: [string, string], b: [string, string]) =>
  ({ id, start: { componentId: a[0], pinName: a[1] }, end: { componentId: b[0], pinName: b[1] } }) as Wire;

async function volts(input: BuildNetlistInput, pin: string): Promise<number> {
  const { netlist, pinNetMap } = buildNetlist(input);
  const r = await runNetlist(netlist);
  const net = pinNetMap.get(pin)!;
  return net === '0' ? 0 : r.dcValue(`v(${net})`);
}

describe('parts with a lead left unwired', () => {
  it('a 2N2222 with its collector free still clamps its base at a junction drop (#249)', { timeout: 30_000 }, async () => {
    // 9 V (a grounded source) -> 10 kOhm -> B, E -> GND, C unwired.
    const vb = await volts(
      {
        components: [
          { id: 'B1', metadataId: 'signal-generator', properties: { waveform: 'dc', offset: 9, amplitude: 0, frequency: 1 } },
          { id: 'R1', metadataId: 'resistor', properties: { value: '10k' } },
          { id: 'Q1', metadataId: 'bjt-2n2222', properties: {} },
        ],
        wires: [w('w1', ['B1', 'SIG'], ['R1', '1']), w('w2', ['R1', '2'], ['Q1', 'B']), w('w3', ['Q1', 'E'], ['B1', 'GND'])],
        boards: [],
        analysis: { kind: 'op' },
      },
      'Q1:B',
    );
    expect(vb).toBeGreaterThan(0.5);
    expect(vb).toBeLessThan(0.9);
  });

  it('a 2N2222 with two leads free is left out', () => {
    const { netlist } = buildNetlist({
      components: [
        { id: 'B1', metadataId: 'signal-generator', properties: { waveform: 'dc', offset: 9, amplitude: 0, frequency: 1 } },
        { id: 'Q1', metadataId: 'bjt-2n2222', properties: {} },
      ],
      wires: [w('w1', ['B1', 'SIG'], ['Q1', 'B'])],
      boards: [],
      analysis: { kind: 'op' },
    });
    expect(netlist).not.toMatch(/^Q_Q1\b/m);
  });

  it('the NTC module without GND reads VCC at OUT (#260)', { timeout: 30_000 }, async () => {
    const out = await volts(
      {
        components: [
          { id: 'B1', metadataId: 'signal-generator', properties: { waveform: 'dc', offset: 9, amplitude: 0, frequency: 1 } },
          { id: 'T1', metadataId: 'ntc-temperature-sensor', properties: {} },
          { id: 'R9', metadataId: 'resistor', properties: { value: '1Meg' } },
        ],
        wires: [w('w1', ['B1', 'SIG'], ['T1', 'VCC']), w('w2', ['T1', 'OUT'], ['R9', '1']), w('w3', ['R9', '2'], ['B1', 'GND'])],
        boards: [],
        analysis: { kind: 'op' },
      },
      'T1:OUT',
    );
    // 9 V through the 10 kOhm pull-up into a 1 MOhm load: about 8.9 V.
    expect(out).toBeGreaterThan(8.8);
  });
});
