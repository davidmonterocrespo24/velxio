/**
 * A 74HC chip runs from its VCC and GND pins when they are wired
 * (velxio/velxio-prod#265): its gates took the board's rail (5 V with no
 * board) whatever the pins said, so a 74HC08 on 3.3 V put out 5.000 V and a
 * chip whose supply was off worked. Left unwired, the rail still powers it.
 */
import { describe, it, expect } from 'vitest';
import { buildNetlist } from '../simulation/spice/NetlistBuilder';
import { runNetlist } from './helpers/testSolver';
import type { Wire } from '../types/wire';

const w = (id: string, a: [string, string], b: [string, string]) =>
  ({ id, start: { componentId: a[0], pinName: a[1] }, end: { componentId: b[0], pinName: b[1] } }) as Wire;
const dc = (id: string, v: number) => ({ id, metadataId: 'signal-generator', properties: { waveform: 'dc', offset: v, amplitude: 0, frequency: 1 } });

async function andOut(supply: 'wired-3v3' | 'unwired' | 'unpowered', part = 'ic-74hc08'): Promise<number> {
  const components = [dc('VS', 3.3), { id: 'U1', metadataId: part, properties: {} }, { id: 'RL', metadataId: 'resistor', properties: { value: '100k' } }];
  const wires = [
    w('w1', ['VS', 'SIG'], ['U1', '1A']),
    w('w2', ['VS', 'SIG'], ['U1', '1B']),
    w('w3', ['U1', '1Y'], ['RL', '1']),
    w('w4', ['RL', '2'], ['VS', 'GND']),
  ];
  if (supply === 'wired-3v3') wires.push(w('w5', ['VS', 'SIG'], ['U1', 'VCC']), w('w6', ['U1', 'GND'], ['VS', 'GND']));
  if (supply === 'unpowered') {
    // A supply switched to 0 V on VCC. (VCC on a net that nothing at all
    // holds joins the logic rail, the rule every part's VCC pin follows
    // since #102.)
    components.push(dc('V0', 0));
    wires.push(w('w5', ['U1', 'VCC'], ['V0', 'SIG']), w('w6', ['V0', 'GND'], ['VS', 'GND']), w('w7', ['U1', 'GND'], ['VS', 'GND']));
  }
  const { netlist, pinNetMap } = buildNetlist({ components, wires, boards: [], analysis: { kind: 'op' } });
  const r = await runNetlist(netlist);
  return r.dcValue(`v(${pinNetMap.get('U1:1Y')})`);
}

describe('74HC supply pins (#265)', () => {
  it('a 74HC08 on 3.3 V puts out 3.3 V', { timeout: 30_000 }, async () => {
    expect(await andOut('wired-3v3')).toBeCloseTo(3.3, 1);
  });

  it('with its supply pins unwired it still runs from the rail', { timeout: 30_000 }, async () => {
    expect(await andOut('unwired')).toBeCloseTo(5, 1);
  });

  it('with VCC on a 0 V supply it puts out nothing', { timeout: 30_000 }, async () => {
    expect(Math.abs(await andOut('unpowered'))).toBeLessThan(0.05);
  });
});

describe('the 74HC14 Schmitt inverter on its own pins (#265)', () => {
  async function inv(vin: number): Promise<number> {
    const { netlist, pinNetMap } = buildNetlist({
      components: [dc('VS', 3.3), dc('VI', vin), { id: 'U1', metadataId: 'ic-74hc14', properties: {} }, { id: 'RL', metadataId: 'resistor', properties: { value: '100k' } }],
      wires: [
        w('w1', ['VI', 'SIG'], ['U1', '1A']),
        w('w2', ['U1', '1Y'], ['RL', '1']),
        w('w3', ['RL', '2'], ['VS', 'GND']),
        w('w4', ['VS', 'SIG'], ['U1', 'VCC']),
        w('w5', ['U1', 'GND'], ['VS', 'GND']),
        w('w6', ['VI', 'GND'], ['VS', 'GND']),
      ],
      boards: [],
      analysis: { kind: 'op' },
    });
    const r = await runNetlist(netlist);
    return r.dcValue(`v(${pinNetMap.get('U1:1Y')})`);
  }

  it('inverts between 0 V and its 3.3 V supply', { timeout: 30_000 }, async () => {
    expect(await inv(0)).toBeCloseTo(3.3, 1);
    expect(await inv(3.3)).toBeCloseTo(0, 1);
  });
});
