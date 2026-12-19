/**
 * A logic output has the output stage of the silicon (outputStage.ts).
 *
 * A 74HC gate's output, and a chip's driven pad, were ideal voltage sources
 * in the deck: an LED with no series resistor on one drew what the diode law
 * gave, and the Circuit check named it (a saved project: segment A of a
 * 7-segment display, 527 mA from a 74HC output). A real output sags near its
 * level and runs out of current further from it: TI SN74HC00 (SCLS181H)
 * gives VOH 4.3 V typical at -4 mA from 4.5 V, and a dead short at 5 V
 * carries a few tens of milliamperes.
 *
 * What it must do:
 *   - an LED with no resistor on a 5 V output carries tens of milliamperes,
 *     less on 3.3 V, and more on the 74HC595's bus-driver outputs;
 *   - a circuit of gates on a clock runs its whole transient: the first
 *     version limited the current with a behavioural source, and 69 of 160
 *     random clocked circuits stopped at their first edge (review of
 *     2026-12-12);
 *   - a custom chip's pad holds its level, as it always has: it stands for
 *     whatever its author wrote;
 *   - behind a resistor it carries what the datasheet's VOH gives at that
 *     current, close to what an ideal source gave;
 *   - the levels it hands the next gate stay valid;
 *   - the Circuit check's pre-flight still takes a board pin a gate drives
 *     for an input, and a gate output wired to ground is still reported.
 */
import { afterEach, describe, expect, it } from 'vitest';
import { buildNetlist } from '../simulation/spice/NetlistBuilder';
import { buildInputFromStore } from '../simulation/spice/storeAdapter';
import { findSourceConflicts } from '../simulation/verify/circuitVerifier';
import { buildPreflightSnapshot } from '../simulation/verify/verifyFromStore';
import { clearChipDrives, setChipPinDrive } from '../simulation/customChips/chipPinDrives';
import { sevenSegmentSenseKey } from '../simulation/benchParts';
import '../simulation/parts/ChipParts';
import { runNetlist } from './helpers/testSolver';
import type { Wire } from '../types/wire';

type Part = { id: string; metadataId: string; properties: Record<string, unknown> };
const w = (id: string, a: [string, string], b: [string, string]) =>
  ({ id, start: { componentId: a[0], pinName: a[1] }, end: { componentId: b[0], pinName: b[1] } }) as Wire;
const dc = (id: string, v: number): Part => ({
  id,
  metadataId: 'signal-generator',
  properties: { waveform: 'dc', offset: v, amplitude: 0, frequency: 1 },
});
const part = (id: string, metadataId: string, properties: Record<string, unknown> = {}): Part => ({
  id,
  metadataId,
  properties,
});
const led = (id: string) => part(id, 'led', { color: 'red' });

async function solve(components: Part[], wires: Wire[]) {
  const built = buildNetlist({ components, wires, boards: [], analysis: { kind: 'op' } });
  const r = await runNetlist(built.netlist);
  const volts = (key: string): number => {
    const net = built.pinNetMap.get(key);
    if (!net) throw new Error(`${key} is on no net`);
    return net === '0' ? 0 : r.dcValue(`v(${net})`);
  };
  const amps = (branch: string): number => Math.abs(r.dcValue(`i(${branch})`));
  return { netlist: built.netlist, volts, amps };
}

/**
 * A 74HC04 on a `supply` volt source, input 1A low, so 1Y is HIGH, with a red
 * LED from 1Y to ground behind `ohms` (none: straight on the pin).
 */
async function inverterIntoLed(supply: number, ohms?: number, metadataId = 'ic-74hc04') {
  const components = [dc('VS', supply), part('U1', metadataId), led('L1')];
  const wires = [
    w('w1', ['VS', 'SIG'], ['U1', 'VCC']),
    w('w2', ['U1', 'GND'], ['VS', 'GND']),
    w('w3', ['U1', '1A'], ['VS', 'GND']),
    w('w4', ['L1', 'C'], ['VS', 'GND']),
  ];
  if (ohms === undefined) wires.push(w('w5', ['U1', '1Y'], ['L1', 'A']));
  else {
    components.push(part('R1', 'resistor', { value: String(ohms) }));
    wires.push(w('w5', ['U1', '1Y'], ['R1', '1']), w('w6', ['R1', '2'], ['L1', 'A']));
  }
  const s = await solve(components, wires);
  return { ...s, i: s.amps('v_l1_sense'), y: s.volts('U1:1Y') };
}

/** The same LED behind `ohms` on an ideal `supply` volt source: what the deck gave before. */
async function idealIntoLed(supply: number, ohms: number): Promise<number> {
  const s = await solve(
    [dc('VS', supply), part('R1', 'resistor', { value: String(ohms) }), led('L1')],
    [w('w1', ['VS', 'SIG'], ['R1', '1']), w('w2', ['R1', '2'], ['L1', 'A']), w('w3', ['L1', 'C'], ['VS', 'GND'])],
  );
  return s.amps('v_l1_sense');
}

describe('a 74HC output limits what a bare LED draws', () => {
  it('on 5 V: tens of milliamperes, not hundreds', { timeout: 30_000 }, async () => {
    // (5 V - the LED's 2.1 V) / 45 ohm. A real output saturates under that
    // (its rating is 25 mA); the stage is its resistance and no more.
    const { i } = await inverterIntoLed(5);
    expect(i).toBeGreaterThan(0.055);
    expect(i).toBeLessThan(0.075);
  });

  it('a gate part with no supply pins has the same output', { timeout: 30_000 }, async () => {
    const s = await solve(
      [dc('VS', 5), part('G1', 'logic-gate-not'), led('L1')],
      [w('w1', ['G1', 'A'], ['VS', 'GND']), w('w2', ['G1', 'Y'], ['L1', 'A']), w('w3', ['L1', 'C'], ['VS', 'GND'])],
    );
    const i = s.amps('v_l1_sense');
    expect(i).toBeGreaterThan(0.055);
    expect(i).toBeLessThan(0.075);
  });

  it('on 3.3 V the output is weaker', { timeout: 30_000 }, async () => {
    const at5 = (await inverterIntoLed(5)).i;
    const { i } = await inverterIntoLed(3.3);
    // 78 ohm on 3.3 V: (3.3 V - 1.9 V) / 78 ohm.
    expect(i).toBeGreaterThan(0.012);
    expect(i).toBeLessThan(0.022);
    expect(i).toBeLessThan(at5 / 2);
  });

  it('the reported case: a 7-segment segment straight on a 74HC00 output', { timeout: 30_000 }, async () => {
    // Board-less, so the display is dies in the solve. 1A and 1B low: 1Y high.
    const s = await solve(
      [dc('VS', 5), part('U1', 'ic-74hc00'), part('D1', '7segment', { common: 'cathode', color: 'red' })],
      [
        w('w1', ['VS', 'SIG'], ['U1', 'VCC']),
        w('w2', ['U1', 'GND'], ['VS', 'GND']),
        w('w3', ['U1', '1A'], ['VS', 'GND']),
        w('w4', ['U1', '1B'], ['VS', 'GND']),
        w('w5', ['U1', '1Y'], ['D1', 'A']),
        w('w6', ['D1', 'COM.1'], ['VS', 'GND']),
      ],
    );
    const i = s.amps(sevenSegmentSenseKey('D1', 0, 'A'));
    expect(i).toBeGreaterThan(0.055);
    expect(i).toBeLessThan(0.075);
  });
});

describe('behind a resistor the LED carries what the datasheet VOH gives', () => {
  it('220 ohm: the output sags about half a volt, as VOH does at 12 mA', { timeout: 30_000 }, async () => {
    const { i, y } = await inverterIntoLed(5, 220);
    const ideal = await idealIntoLed(5, 220);
    // 45 ohm at 5 V (VOH 4.3 V at -4 mA from 4.5 V, scaled): 11.9 mA against 14.4.
    expect(i).toBeGreaterThan(0.011);
    expect(i).toBeLessThan(0.013);
    expect(i / ideal).toBeGreaterThan(0.78);
    expect(i / ideal).toBeLessThan(0.9);
    // The drop over the output is its resistance times the current.
    expect((5 - y) / i).toBeGreaterThan(44.5);
    expect((5 - y) / i).toBeLessThan(45.5);
  });

  it('330 ohm and 1 kohm move less', { timeout: 30_000 }, async () => {
    const r330 = (await inverterIntoLed(5, 330)).i / (await idealIntoLed(5, 330));
    const r1k = (await inverterIntoLed(5, 1000)).i / (await idealIntoLed(5, 1000));
    expect(r330).toBeGreaterThan(0.84);
    expect(r330).toBeLessThan(0.92);
    expect(r1k).toBeGreaterThan(0.95);
  });
});

describe('the levels a loaded output hands the next gate stay valid', () => {
  it('HIGH into an LED behind 220 ohm and an input; LOW sinking one from VCC', { timeout: 30_000 }, async () => {
    // 1Y high drives an LED and 2A; 2Y low sinks an LED from VCC and feeds 3A.
    const s = await solve(
      [
        dc('VS', 5),
        part('U1', 'ic-74hc04'),
        part('R1', 'resistor', { value: '220' }),
        part('R2', 'resistor', { value: '220' }),
        led('L1'),
        led('L2'),
      ],
      [
        w('w1', ['VS', 'SIG'], ['U1', 'VCC']),
        w('w2', ['U1', 'GND'], ['VS', 'GND']),
        w('w3', ['U1', '1A'], ['VS', 'GND']),
        w('w4', ['U1', '1Y'], ['R1', '1']),
        w('w5', ['R1', '2'], ['L1', 'A']),
        w('w6', ['L1', 'C'], ['VS', 'GND']),
        w('w7', ['U1', '1Y'], ['U1', '2A']),
        w('w8', ['VS', 'SIG'], ['R2', '1']),
        w('w9', ['R2', '2'], ['L2', 'A']),
        w('w10', ['L2', 'C'], ['U1', '2Y']),
        w('w11', ['U1', '2Y'], ['U1', '3A']),
        w('w12', ['U1', '3Y'], ['U1', '4A']),
        w('w13', ['U1', '4Y'], ['U1', '5A']),
      ],
    );
    // VIH 3.15 V and VIL 1.35 V at 4.5 V (SCLS181H 6.3); a 74HC output under
    // a 12 mA load is far inside both.
    expect(s.volts('U1:1Y')).toBeGreaterThan(4.3);
    expect(s.volts('U1:2Y')).toBeLessThan(0.7);
    expect(s.amps('v_l2_sense')).toBeGreaterThan(0.01);
    // The unloaded gates down the chain sit on the rails.
    expect(s.volts('U1:3Y')).toBeGreaterThan(4.99);
    expect(s.volts('U1:4Y')).toBeLessThan(0.01);
  });
});

describe("a chip's driven pad", () => {
  afterEach(() => {
    clearChipDrives('CC1');
    clearChipDrives('SR1');
  });

  it("a 74HC595's Q outputs are bus drivers, and drive harder than a gate", { timeout: 30_000 }, async () => {
    // TI SN74HC595: VOH 4.3 V typical at -6 mA from 4.5 V on QA-QH, 30 ohm at 5 V.
    setChipPinDrive('SR1', 'Q0', 5, 5);
    const s = await solve(
      [part('SR1', '74hc595'), led('L1'), dc('VS', 5)],
      [w('w1', ['SR1', 'Q0'], ['L1', 'A']), w('w2', ['L1', 'C'], ['VS', 'GND'])],
    );
    const i = s.amps('v_l1_sense');
    expect(i).toBeGreaterThan(0.08);
    expect(i).toBeLessThan(0.11);
    expect(i).toBeGreaterThan((await inverterIntoLed(5)).i);
  });

  it('a 74HC595 on 3.3 V drives as one on 3.3 V, beside a 5 V board too', { timeout: 30_000 }, async () => {
    // Its HIGH is its own supply and so is its strength: 52 ohm on 3.3 V.
    setChipPinDrive('SR1', 'Q0', 3.3, 3.3);
    const built = buildNetlist({
      components: [part('SR1', '74hc595'), part('R1', 'resistor', { value: '100' })],
      wires: [w('w1', ['SR1', 'Q0'], ['R1', '1']), w('w2', ['R1', '2'], ['uno', 'GND'])],
      boards: [{ id: 'uno', vcc: 5, pins: {}, groundPinNames: ['GND'], vccPinNames: ['5V'] }],
      analysis: { kind: 'op' },
    });
    expect(built.netlist).toMatch(/^R_SR1_Q0_ro SR1_Q0_o \S+ 52\.1739$/m);
    const r = await runNetlist(built.netlist);
    expect(r.dcValue(`v(${built.pinNetMap.get('SR1:Q0')})`)).toBeCloseTo((3.3 * 100) / 152.1739, 2);
  });

  it('a custom chip pad holds its level whatever it feeds, as it always has', { timeout: 30_000 }, async () => {
    // A chip written as a 3.3 V regulator, into 33 ohm: as a 74HC pin it gave 1.2 V.
    setChipPinDrive('CC1', 'OUT', 3.3, 3.3);
    const s = await solve(
      [part('CC1', 'custom-chip'), part('R1', 'resistor', { value: '33' }), dc('VS', 5)],
      [w('w1', ['CC1', 'OUT'], ['R1', '1']), w('w2', ['R1', '2'], ['VS', 'GND'])],
    );
    expect(s.netlist).toMatch(/^V_CC1_OUT \S+ 0 DC 3\.3$/m);
    expect(s.netlist).not.toMatch(/CC1_OUT_o/);
    expect(s.volts('CC1:OUT')).toBeCloseTo(3.3, 6);
  });
});

describe('a circuit of gates on a clock runs its whole transient', () => {
  const square = (hz: number): Part => ({
    id: 'CK',
    metadataId: 'signal-generator',
    properties: { waveform: 'square', frequency: hz, amplitude: 2.5, offset: 2.5 },
  });
  /** How far the transient of `components` got, as a share of its stop time, with the analysis the app picks. */
  async function reached(components: Part[], wires: Wire[]): Promise<number> {
    const { netlist } = buildNetlist(buildInputFromStore({ components, wires, boards: [] } as never));
    const tran = /^\.tran\s+\S+\s+(\S+)/m.exec(netlist);
    if (!tran) throw new Error('the deck is no transient');
    const r = await runNetlist(netlist);
    const time = r.vec('time') as number[];
    return time[time.length - 1]! / Number(tran[1]);
  }
  /** Gate 1 lights an LED behind 220 ohm; gate 2 feeds gate 3, which switches a 2N2222 through 1 k. */
  const loads: Part[] = [
    part('R1', 'resistor', { value: '220' }),
    led('L1'),
    part('RB', 'resistor', { value: '1000' }),
    part('Q1', 'bjt-2n2222'),
    part('RC', 'resistor', { value: '220' }),
  ];

  for (const hz of [1, 2, 10, 100, 1000]) {
    it(`a 74HC04 on a ${hz} Hz square`, { timeout: 120_000 }, async () => {
      const done = await reached(
        [dc('VS', 5), square(hz), part('U1', 'ic-74hc04'), ...loads],
        [
          w('p1', ['VS', 'SIG'], ['U1', 'VCC']),
          w('p2', ['U1', 'GND'], ['VS', 'GND']),
          w('p3', ['CK', 'GND'], ['VS', 'GND']),
          w('a1', ['CK', 'SIG'], ['U1', '1A']),
          w('a2', ['CK', 'SIG'], ['U1', '2A']),
          w('b1', ['U1', '1Y'], ['R1', '1']),
          w('b2', ['R1', '2'], ['L1', 'A']),
          w('b3', ['L1', 'C'], ['VS', 'GND']),
          w('c1', ['U1', '2Y'], ['U1', '3A']),
          w('c2', ['U1', '3Y'], ['RB', '1']),
          w('c3', ['RB', '2'], ['Q1', 'B']),
          w('c4', ['Q1', 'E'], ['VS', 'GND']),
          w('c5', ['Q1', 'C'], ['RC', '1']),
          w('c6', ['RC', '2'], ['VS', 'SIG']),
        ],
      );
      expect(done).toBeGreaterThan(0.99);
    });
  }

  it('the same circuit of single gate parts', { timeout: 120_000 }, async () => {
    const done = await reached(
      [dc('VS', 5), square(10), part('G1', 'logic-gate-not'), part('G2', 'logic-gate-not'), part('G3', 'logic-gate-not'), ...loads],
      [
        w('p3', ['CK', 'GND'], ['VS', 'GND']),
        w('a1', ['CK', 'SIG'], ['G1', 'A']),
        w('a2', ['CK', 'SIG'], ['G2', 'A']),
        w('b1', ['G1', 'Y'], ['R1', '1']),
        w('b2', ['R1', '2'], ['L1', 'A']),
        w('b3', ['L1', 'C'], ['VS', 'GND']),
        w('c1', ['G2', 'Y'], ['G3', 'A']),
        w('c2', ['G3', 'Y'], ['RB', '1']),
        w('c3', ['RB', '2'], ['Q1', 'B']),
        w('c4', ['Q1', 'E'], ['VS', 'GND']),
        w('c5', ['Q1', 'C'], ['RC', '1']),
        w('c6', ['RC', '2'], ['VS', 'SIG']),
      ],
    );
    expect(done).toBeGreaterThan(0.99);
  });

  it('a 74HC04 on 3.3 V', { timeout: 120_000 }, async () => {
    const done = await reached(
      [dc('VS', 3.3), { ...square(10), properties: { waveform: 'square', frequency: 10, amplitude: 1.65, offset: 1.65 } }, part('U1', 'ic-74hc04'), part('R1', 'resistor', { value: '220' }), led('L1')],
      [
        w('p1', ['VS', 'SIG'], ['U1', 'VCC']),
        w('p2', ['U1', 'GND'], ['VS', 'GND']),
        w('p3', ['CK', 'GND'], ['VS', 'GND']),
        w('a1', ['CK', 'SIG'], ['U1', '1A']),
        w('b1', ['U1', '1Y'], ['U1', '2A']),
        w('b2', ['U1', '2Y'], ['R1', '1']),
        w('b3', ['R1', '2'], ['L1', 'A']),
        w('b4', ['L1', 'C'], ['VS', 'GND']),
      ],
    );
    expect(done).toBeGreaterThan(0.99);
  });
});

describe('what the Circuit check reads from a gate output', () => {
  it("the pre-flight leaves a board pin a gate drives as the input it is", () => {
    const { synthesizedPins } = buildPreflightSnapshot({
      components: [part('g', 'logic-gate-and'), part('r', 'resistor', { value: '220' }), led('l')],
      wires: [
        w('w1', ['uno', '5V'], ['g', 'A']),
        w('w2', ['uno', '5V'], ['g', 'B']),
        w('w3', ['g', 'Y'], ['uno', '4']),
        w('w4', ['uno', '13'], ['r', '1']),
        w('w5', ['r', '2'], ['l', 'A']),
        w('w6', ['l', 'C'], ['uno', 'GND.1']),
      ],
      boards: [{ id: 'uno', boardKind: 'arduino-uno' }],
    });
    expect(synthesizedPins.has('uno:4')).toBe(false);
    expect(synthesizedPins.has('uno:13')).toBe(true);
  });

  it('a gate output wired straight to ground is still a conflict', () => {
    const input = {
      components: [dc('VS', 5), part('g', 'logic-gate-not')],
      wires: [w('w1', ['g', 'A'], ['VS', 'GND']), w('w2', ['g', 'Y'], ['VS', 'GND'])],
      boards: [],
      analysis: { kind: 'op' as const },
    };
    const { netlist } = buildNetlist(input);
    const found = findSourceConflicts(netlist, input);
    expect(found.map((f) => f.code)).toContain('source-conflict');
    expect(found.some((f) => f.componentId === 'g')).toBe(true);
  });
});
