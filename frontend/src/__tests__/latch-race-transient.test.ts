/**
 * A latch whose inputs change together runs its whole transient
 * (velxio/velxio-prod#251).
 *
 * The book's case: S̄ = NAND(G1, NOT G2) and R̄ = OR(G1, G2) into two
 * cross-coupled NANDs, G1 a 50 Hz square wave and G2 a 100 Hz one, so
 * every 20 ms both rise at once. The gates are behavioural sources with no
 * time in them, and the loop of two had nothing to integrate: at the first
 * of those edges ngspice found no next step and stopped at 20.0 ms of
 * 80 ms ("Timestep too small ... trouble with node n2_yi"). A real gate's
 * output drives the input of the gate it feeds (TI SN74HC00: Ci 3 pF
 * typical), and a gate on a loop now drives that load (gateLoad.ts). It is
 * no time constant to wait for: the deck keeps the window it had.
 *
 * What the latch does at the edges where its inputs race is the gates'
 * business (they have no delay, so the NOT never lags); what it must do
 * whatever the race is SET while S̄ is low (G1 high, G2 low) and RESET
 * while R̄ is low (both low).
 */
import { describe, expect, it } from 'vitest';
import { buildInputFromStore } from '../simulation/spice/storeAdapter';
import { buildNetlist } from '../simulation/spice/NetlistBuilder';
import { runNetlist } from '../simulation/spice/runNetlist';
import { TRANSIENT_SHORTFALL_PREFIX } from '../simulation/spice/transientShortfall';

type Part = { id: string; metadataId: string; properties: Record<string, unknown> };
const square = (id: string, frequency: number): Part => ({
  id,
  metadataId: 'signal-generator',
  properties: { waveform: 'square', frequency, amplitude: 2.5, offset: 2.5 },
});
const gate = (id: string, kind: string): Part => ({ id, metadataId: `logic-gate-${kind}`, properties: {} });

/** The issue's project (sr-latch-hazard.vlx), wire for wire. */
const PARTS: Part[] = [
  square('G1', 50),
  square('G2', 100),
  gate('U1', 'not'),
  gate('U2', 'nand'),
  gate('U3', 'or'),
  gate('N2', 'nand'),
  gate('N1', 'nand'),
  { id: 'VM1', metadataId: 'instr-voltmeter', properties: {} },
];
const LINKS: Array<[string, string, string, string]> = [
  ['G1', 'SIG', 'U2', 'A'],
  ['G2', 'SIG', 'U1', 'A'],
  ['U1', 'Y', 'U2', 'B'],
  ['G1', 'SIG', 'U3', 'A'],
  ['G2', 'SIG', 'U3', 'B'],
  ['G2', 'GND', 'G1', 'GND'],
  ['U2', 'Y', 'N1', 'A'],
  ['U3', 'Y', 'N2', 'B'],
  ['N1', 'Y', 'N2', 'A'],
  ['N2', 'Y', 'N1', 'B'],
  ['N1', 'Y', 'VM1', 'V+'],
  ['G1', 'GND', 'VM1', 'V-'],
];

function deck(parts: Part[] = PARTS) {
  const wires = LINKS.map(([a, pa, b, pb], i) => ({
    id: `w${i + 1}`,
    start: { componentId: a, pinName: pa, x: 0, y: 0 },
    end: { componentId: b, pinName: pb, x: 0, y: 0 },
  }));
  const input = buildInputFromStore({ components: parts, wires, boards: [] } as never);
  return buildNetlist(input).netlist;
}

/** The net a part's gate drives (its 1 MOhm load card). */
function outputNet(netlist: string, id: string): string {
  const m = new RegExp(`^R_${id}_load (\\S+) 0 1Meg$`, 'm').exec(netlist);
  if (!m) throw new Error(`no output net for ${id}`);
  return m[1]!;
}

describe('a latch whose inputs change together (#251)', () => {
  it('drives the input of the gate it feeds on the loop, and only there', () => {
    const netlist = deck();
    const q = outputNet(netlist, 'N1');
    const qb = outputNet(netlist, 'N2');
    expect(netlist).toMatch(new RegExp(`^Cin_N1 ${q} 0 3p$`, 'm'));
    expect(netlist).toMatch(new RegExp(`^Cin_N2 ${qb} 0 3p$`, 'm'));
    // The gates in front of the latch feed no loop: no load, as before.
    expect(netlist).not.toMatch(/^Cin_U\d /m);
    // No start-up to skip: a 3 pF load behind the gate's output stage
    // (45 Ohm, outputStage.ts) settles in a nanosecond.
    expect(netlist).toMatch(/^\.tran 5\.000e-4 8\.000e-2$/m);
  });

  it('runs the whole 80 ms, and SETs and RESETs in every period', { timeout: 120_000 }, async () => {
    const netlist = deck();
    const q = outputNet(netlist, 'N1');
    const r = await runNetlist(netlist);
    expect(r.warnings.filter((w) => w.startsWith(TRANSIENT_SHORTFALL_PREFIX) || /too small/i.test(w))).toEqual([]);
    const time = r.vec('time') as number[];
    expect(time[time.length - 1]).toBeCloseTo(0.08, 6);
    const v = r.vec(`v(${q})`) as number[];
    const at = (s: number): number => {
      const i = time.findIndex((t) => t >= s);
      return v[i]!;
    };
    for (let period = 0; period < 4; period++) {
      const t0 = period * 0.02;
      // G1 high, G2 low: S̄ low, the latch is SET.
      expect(at(t0 + 0.0075), `Q at ${(t0 + 0.0075) * 1e3} ms`).toBeGreaterThan(4.9);
      // Both low: R̄ low, the latch is RESET.
      expect(at(t0 + 0.0175), `Q at ${(t0 + 0.0175) * 1e3} ms`).toBeLessThan(0.1);
      // Between them it holds one level or the other, never in between.
      for (const mid of [0.0025, 0.0125]) {
        const x = at(t0 + mid);
        expect(x < 0.1 || x > 4.9, `Q at ${(t0 + mid) * 1e3} ms is ${x}`).toBe(true);
      }
    }
  });
});

// The input load is for the loops that hold a state. One that inverts an odd
// number of times oscillates with it at about a gigahertz, and a transient of
// a fraction of a second across it ran for minutes until the solver was out
// of memory, where it used to answer at once (review of 2026-12-12).
describe('a loop of gates that can oscillate', () => {
  const build = (parts: Part[], links: Array<[string, string, string, string]>) =>
    buildNetlist(
      buildInputFromStore({
        components: parts,
        wires: links.map(([a, pa, b, pb], i) => ({
          id: `w${i + 1}`,
          start: { componentId: a, pinName: pa, x: 0, y: 0 },
          end: { componentId: b, pinName: pb, x: 0, y: 0 },
        })),
        boards: [],
      } as never),
    ).netlist;
  /** Solve it and say how long that took: an answer or a refusal, either at once. */
  const seconds = async (netlist: string): Promise<number> => {
    const t0 = Date.now();
    await runNetlist(netlist).catch(() => null);
    return (Date.now() - t0) / 1000;
  };

  it('a ring a clock gates (a NAND and two inverters) has no input load, and is answered at once', { timeout: 300_000 }, async () => {
    const netlist = build(
      [square('G1', 10), gate('N', 'nand'), gate('I1', 'not'), gate('I2', 'not'), { id: 'VM1', metadataId: 'instr-voltmeter', properties: {} }],
      [
        ['G1', 'SIG', 'N', 'A'],
        ['N', 'Y', 'I1', 'A'],
        ['I1', 'Y', 'I2', 'A'],
        ['I2', 'Y', 'N', 'B'],
        ['I2', 'Y', 'VM1', 'V+'],
        ['G1', 'GND', 'VM1', 'V-'],
      ],
    );
    expect(netlist).toMatch(/^\.tran /m);
    expect(netlist).not.toMatch(/^Cin_/m);
    // Its outputs still stand behind their resistance, and are seeded.
    expect(netlist).toMatch(/^R_N_ro /m);
    expect(await seconds(netlist)).toBeLessThan(20);
  });

  it('a Schmitt inverter fed back on itself, beside a generator', { timeout: 300_000 }, async () => {
    const netlist = build(
      [
        square('G1', 10),
        { id: 'VS', metadataId: 'power-supply', properties: { mode: 'dc', voltage: 5, currentLimit: 1 } },
        { id: 'U', metadataId: 'ic-74hc14', properties: {} },
        { id: 'R', metadataId: 'resistor', properties: { value: '220' } },
        { id: 'L', metadataId: 'led', properties: { color: 'red' } },
      ],
      [
        ['VS', 'SIG', 'U', 'VCC'],
        ['U', 'GND', 'VS', 'GND'],
        ['G1', 'GND', 'VS', 'GND'],
        ['G1', 'SIG', 'U', '2A'],
        ['U', '1Y', 'U', '1A'],
        ['U', '1Y', 'R', '1'],
        ['R', '2', 'L', 'A'],
        ['L', 'C', 'VS', 'GND'],
      ],
    );
    expect(netlist).not.toMatch(/^Cin_/m);
    expect(await seconds(netlist)).toBeLessThan(20);
  });

  it('an XOR on a loop inverts or not by its other input: no input load either', () => {
    const netlist = build(
      [square('G1', 10), gate('X', 'xor'), gate('B', 'and')],
      [
        ['G1', 'SIG', 'X', 'A'],
        ['X', 'Y', 'B', 'A'],
        ['G1', 'SIG', 'B', 'B'],
        ['B', 'Y', 'X', 'B'],
      ],
    );
    expect(netlist).not.toMatch(/^Cin_/m);
  });
});
