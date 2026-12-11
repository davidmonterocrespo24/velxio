/**
 * A flip-flop circuit with no board keeps its pushbuttons, its DIP switch and
 * its 7-segment display on the digital engine.
 *
 * A flip-flop exists on this engine alone, so a part the engine does not know
 * sends the circuit to ngspice with its flip-flops dead
 * (digitalgate-bench-parts.test.ts). A pushbutton for the clock, a DIP switch
 * for the data and a display for the count are what a counter on the bench is
 * built from: here a pushbutton is one contact, a DIP switch eight, and a
 * display a sink that lights the segments whose die has both its ends held.
 */
import { describe, it, expect, beforeEach } from 'vitest';
import { resetBusNets } from '../simulation/customChips/busNets';
import {
  buildDigitalNetwork,
  isAllDigital,
  type DigitalComponent,
  type DigitalWire,
} from '../simulation/digital/digitalGateEngine';

beforeEach(() => resetBusNets());

const W = (a: string, ap: string, b: string, bp: string): DigitalWire => ({
  start: { componentId: a, pinName: ap },
  end: { componentId: b, pinName: bp },
});
const part = (id: string, metadataId: string, properties: Record<string, unknown> = {}): DigitalComponent => ({
  id,
  metadataId,
  properties,
});
const psu = part('psu', 'power-supply', { mode: 'dc', voltage: 5, currentLimit: 1, frequency: 50 });
const ffD = part('ff', 'flip-flop-d');
const led = part('led', 'led', { color: 'red' });

/** D on the rail; Q -> LED -> 220 ohm -> return. The clock is the caller's. */
const latched: DigitalWire[] = [
  W('psu', 'SIG', 'ff', 'D'),
  W('ff', 'Q', 'led', 'A'),
  W('led', 'C', 'r', '1'),
  W('r', '2', 'psu', 'GND'),
];
const r220 = part('r', 'resistor-220');

describe('a pushbutton as the clock of a flip-flop', () => {
  /** Rail -> button -> CLK, with 10 k from CLK to the return. */
  const clockedHigh = (legs: [string, string] = ['1.l', '2.l'], kind = 'pushbutton') => ({
    comps: [psu, ffD, led, r220, part('btn', kind), part('pd', 'resistor-10k')],
    wires: [
      ...latched,
      W('psu', 'SIG', 'btn', legs[0]),
      W('btn', legs[1], 'ff', 'CLK'),
      W('ff', 'CLK', 'pd', '1'),
      W('pd', '2', 'psu', 'GND'),
    ],
  });

  it('the circuit is this engine\'s, and a press clocks D in', () => {
    const { comps, wires } = clockedHigh();
    expect(isAllDigital(comps, true)).toBe(true);
    const net = buildDigitalNetwork(comps, wires);
    expect(net.ok).toBe(true);
    expect(net.readLed('led')).toBe(0);
    net.setContacts('btn', [true]);
    expect(net.readLed('led'), 'the press is the rising edge').toBe(1);
    net.setContacts('btn', [false]);
    expect(net.readLed('led'), 'Q holds when the button is let go').toBe(1);
    expect(net.readNet(net.netOf('ff', 'CLK')!), 'and the pull-down takes the clock back').toBe(0);
  });

  it('either leg of a terminal is that terminal, and the small button is the same switch', () => {
    for (const legs of [['1.r', '2.r'], ['1.l', '2.r'], ['2.l', '1.r']] as Array<[string, string]>) {
      resetBusNets();
      const { comps, wires } = clockedHigh(legs, 'pushbutton-6mm');
      expect(isAllDigital(comps, true)).toBe(true);
      const net = buildDigitalNetwork(comps, wires);
      net.setContacts('btn', [true]);
      expect(net.readLed('led'), legs.join(' to ')).toBe(1);
    }
  });

  it('the two legs of one terminal are joined inside the button, pressed or not', () => {
    // The rail enters on one leg and leaves for D on the other leg of the
    // same terminal: D sits on the rail with the button up.
    const comps = [psu, ffD, led, r220, part('btn', 'pushbutton'), part('clk', 'slide-switch', { value: 0 })];
    const wires = [
      W('psu', 'SIG', 'btn', '1.l'),
      W('btn', '1.r', 'ff', 'D'),
      W('psu', 'SIG', 'clk', '3'),
      W('clk', '2', 'ff', 'CLK'),
      W('ff', 'Q', 'led', 'A'),
      W('led', 'C', 'r', '1'),
      W('r', '2', 'psu', 'GND'),
    ];
    const net = buildDigitalNetwork(comps, wires);
    net.setSwitch('clk', 1);
    expect(net.readLed('led')).toBe(1);
  });

  it('a button to ground under a pull-up clocks on its release', () => {
    const comps = [psu, ffD, led, r220, part('btn', 'pushbutton'), part('pu', 'resistor-10k')];
    const wires = [
      ...latched,
      W('psu', 'SIG', 'pu', '1'),
      W('pu', '2', 'ff', 'CLK'),
      W('ff', 'CLK', 'btn', '1.l'),
      W('btn', '2.l', 'psu', 'GND'),
    ];
    const net = buildDigitalNetwork(comps, wires);
    const clk = net.netOf('ff', 'CLK')!;
    expect(net.readNet(clk), 'pulled up at rest').toBe(1);
    net.setContacts('btn', [true]);
    expect(net.readNet(clk), 'the press takes it to ground').toBe(0);
    expect(net.readLed('led')).toBe(0);
    net.setContacts('btn', [false]);
    expect(net.readLed('led'), 'the release is the rising edge').toBe(1);
  });

  it('a button saved pressed starts closed', () => {
    const { comps, wires } = clockedHigh();
    const pressed = comps.map((c) => (c.id === 'btn' ? part('btn', 'pushbutton', { pressed: true }) : c));
    const net = buildDigitalNetwork(pressed, wires);
    expect(net.readNet(net.netOf('ff', 'CLK')!)).toBe(1);
  });
});

describe('contacts in parallel', () => {
  /**
   * Rail -> master slide switch -> A; two contacts side by side from A to B;
   * 10 k from B to the return; an LED on B. The flip-flop only makes the
   * canvas this engine's.
   */
  const sideBySide = (second: DigitalComponent, secondPads: [string, string]) => ({
    comps: [
      psu,
      ffD,
      led,
      part('master', 'slide-switch', { value: 1 }),
      part('b1', 'pushbutton', { pressed: true }),
      second,
      part('pd', 'resistor-10k'),
    ],
    wires: [
      W('psu', 'SIG', 'ff', 'D'),
      W('psu', 'SIG', 'master', '2'),
      W('master', '3', 'b1', '1.l'),
      W('master', '3', second.id, secondPads[0]),
      W('b1', '2.l', 'led', 'A'),
      W(second.id, secondPads[1], 'led', 'A'),
      W('led', 'C', 'psu', 'GND'),
      W('led', 'A', 'pd', '1'),
      W('pd', '2', 'psu', 'GND'),
    ],
  });

  it('two closed buttons side by side let go of the level when what drove it does', () => {
    const { comps, wires } = sideBySide(part('b2', 'pushbutton', { pressed: true }), ['1.l', '2.l']);
    expect(isAllDigital(comps, true)).toBe(true);
    const net = buildDigitalNetwork(comps, wires);
    expect(net.ok).toBe(true);
    expect(net.readLed('led'), 'fed through both').toBe(1);
    net.setSwitch('master', 0);
    expect(net.readLed('led'), 'the rail is gone: the pull-down has the net').toBe(0);
    net.setSwitch('master', 1);
    expect(net.readLed('led')).toBe(1);
    // One let go, the other still carries it; both let go, nothing does.
    net.setContacts('b1', [false]);
    expect(net.readLed('led')).toBe(1);
    net.setContacts('b2', [false]);
    expect(net.readLed('led')).toBe(0);
    net.setContacts('b1', [true]);
    expect(net.readLed('led')).toBe(1);
  });

  it('a button across a closed DIP position is the same', () => {
    const { comps, wires } = sideBySide(part('dip', 'dip-switch-8', { values: [0, 0, 1, 0, 0, 0, 0, 0] }), ['3a', '3b']);
    const net = buildDigitalNetwork(comps, wires);
    expect(net.ok).toBe(true);
    expect(net.readLed('led')).toBe(1);
    net.setSwitch('master', 0);
    expect(net.readLed('led')).toBe(0);
    net.setSwitch('master', 1);
    net.setContacts('b1', [false]);
    expect(net.readLed('led'), 'the DIP position still carries it').toBe(1);
    net.setContacts('dip', [false, false, false]);
    expect(net.readLed('led')).toBe(0);
  });
});

describe('a DIP switch for the data and the clock', () => {
  /** Rail -> switch 1 -> D, rail -> switch 2 -> CLK, each with a pull-down. */
  const wired = (values: unknown, a = 'a', b = 'b') => ({
    comps: [
      psu, ffD, led, r220,
      part('dip', 'dip-switch-8', values === undefined ? {} : { values }),
      part('pd1', 'resistor-10k'),
      part('pd2', 'resistor-10k'),
    ],
    wires: [
      W('psu', 'SIG', 'dip', `1${a}`),
      W('dip', `1${b}`, 'ff', 'D'),
      W('ff', 'D', 'pd1', '1'),
      W('pd1', '2', 'psu', 'GND'),
      W('psu', 'SIG', 'dip', `2${a}`),
      W('dip', `2${b}`, 'ff', 'CLK'),
      W('ff', 'CLK', 'pd2', '1'),
      W('pd2', '2', 'psu', 'GND'),
      W('ff', 'Q', 'led', 'A'),
      W('led', 'C', 'r', '1'),
      W('r', '2', 'psu', 'GND'),
    ],
  });

  it('each position is its own contact', () => {
    const { comps, wires } = wired(undefined);
    expect(isAllDigital(comps, true)).toBe(true);
    const net = buildDigitalNetwork(comps, wires);
    expect(net.ok).toBe(true);
    const d = net.netOf('ff', 'D')!;
    expect(net.readNet(d)).toBe(0);
    net.setContacts('dip', [true]);
    expect(net.readNet(d), 'switch 1 puts D on the rail').toBe(1);
    expect(net.readLed('led'), 'and clocks nothing').toBe(0);
    net.setContacts('dip', [true, true]);
    expect(net.readLed('led'), 'switch 2 is the clock').toBe(1);
    net.setContacts('dip', [false, false]);
    expect(net.readNet(d)).toBe(0);
    expect(net.readLed('led'), 'Q holds').toBe(1);
  });

  it('starts where its saved value leaves it, in either spelling of its pins', () => {
    const { comps, wires } = wired('1,0,0,0,0,0,0,0', 'A', 'B');
    const net = buildDigitalNetwork(comps, wires);
    expect(net.readNet(net.netOf('ff', 'D')!)).toBe(1);
    expect(net.readNet(net.netOf('ff', 'CLK')!)).toBe(0);
  });
});

describe('a 7-segment display on a flip-flop\'s outputs', () => {
  const clk = part('clk', 'slide-switch', { value: 0 });
  /** D on the rail, the clock on a switch; the caller wires the display. */
  const base: DigitalWire[] = [
    W('psu', 'SIG', 'ff', 'D'),
    W('psu', 'SIG', 'clk', '3'),
    W('clk', '2', 'ff', 'CLK'),
  ];
  const seg = (properties: Record<string, unknown> = {}) => part('seg', '7segment', properties);
  const A = (values: number[], digit = 0) => values[digit * 8];
  const B = (values: number[], digit = 0) => values[digit * 8 + 1];

  it('a common cathode lights the segment Q holds HIGH, and only with its common on the return', () => {
    const comps = [psu, ffD, clk, seg(), r220];
    const wires = [...base, W('ff', 'Q', 'r', '1'), W('r', '2', 'seg', 'A'), W('seg', 'COM.1', 'psu', 'GND')];
    expect(isAllDigital(comps, true)).toBe(true);
    const net = buildDigitalNetwork(comps, wires);
    expect(net.ok).toBe(true);
    expect(net.sevenSegmentIds).toEqual(['seg']);
    expect(net.readSevenSegment('seg')).toEqual([0, 0, 0, 0, 0, 0, 0, 0]);
    net.setSwitch('clk', 1);
    expect(net.readSevenSegment('seg')).toEqual([1, 0, 0, 0, 0, 0, 0, 0]);

    resetBusNets();
    const open = buildDigitalNetwork(comps, wires.slice(0, -1));
    open.setSwitch('clk', 1);
    expect(A(open.readSevenSegment('seg')), 'no common, no current').toBe(0);
  });

  it('its second common pin is the same common', () => {
    const comps = [psu, ffD, clk, seg()];
    const net = buildDigitalNetwork(comps, [...base, W('ff', 'Q', 'seg', 'A'), W('seg', 'COM.2', 'psu', 'GND')]);
    net.setSwitch('clk', 1);
    expect(A(net.readSevenSegment('seg'))).toBe(1);
  });

  it('a common anode lights the segment held LOW', () => {
    // Common on the rail, A on Qbar and B on Q: before the edge Qbar is HIGH
    // and Q LOW, so B is lit; after it, A.
    const comps = [psu, ffD, clk, seg({ common: 'anode' })];
    const wires = [...base, W('psu', 'SIG', 'seg', 'COM.1'), W('ff', 'Qbar', 'seg', 'A'), W('ff', 'Q', 'seg', 'B')];
    const net = buildDigitalNetwork(comps, wires);
    expect([A(net.readSevenSegment('seg')), B(net.readSevenSegment('seg'))]).toEqual([0, 1]);
    net.setSwitch('clk', 1);
    expect([A(net.readSevenSegment('seg')), B(net.readSevenSegment('seg'))]).toEqual([1, 0]);
  });

  it('a die with both ends at the same level is dark: a common at the wrong end lights nothing', () => {
    // A common cathode with its common on the rail: the segment Q holds HIGH
    // has no voltage across its die, and the one held LOW is reversed.
    const cathode = buildDigitalNetwork(
      [psu, ffD, clk, seg()],
      [...base, W('psu', 'SIG', 'seg', 'COM.1'), W('ff', 'Q', 'seg', 'A'), W('ff', 'Qbar', 'seg', 'B')],
    );
    expect(cathode.readSevenSegment('seg')).toEqual([0, 0, 0, 0, 0, 0, 0, 0]);
    cathode.setSwitch('clk', 1);
    expect(cathode.readSevenSegment('seg')).toEqual([0, 0, 0, 0, 0, 0, 0, 0]);
    // A common anode with its common on the return, the same.
    resetBusNets();
    const anode = buildDigitalNetwork(
      [psu, ffD, clk, seg({ common: 'anode' })],
      [...base, W('seg', 'COM.1', 'psu', 'GND'), W('ff', 'Q', 'seg', 'A'), W('ff', 'Qbar', 'seg', 'B')],
    );
    expect(anode.readSevenSegment('seg')).toEqual([0, 0, 0, 0, 0, 0, 0, 0]);
    anode.setSwitch('clk', 1);
    expect(anode.readSevenSegment('seg')).toEqual([0, 0, 0, 0, 0, 0, 0, 0]);
  });

  it('of two digits, the one whose common is held lights', () => {
    const comps = [psu, ffD, clk, seg({ digits: 2 })];
    const net = buildDigitalNetwork(comps, [...base, W('ff', 'Q', 'seg', 'A'), W('seg', 'DIG2', 'psu', 'GND')]);
    net.setSwitch('clk', 1);
    const values = net.readSevenSegment('seg');
    expect(values).toHaveLength(16);
    expect([A(values, 0), A(values, 1)]).toEqual([0, 1]);
  });
});

describe('a 7-segment display under a clock', () => {
  const seg = (properties: Record<string, unknown> = {}) => part('seg', '7segment', properties);
  const clock = part('clk', 'signal-generator', { waveform: 'square', frequency: 100, amplitude: 2.5, offset: 2.5 });

  it('a scanned display has every digit lit for its share of the time', () => {
    // A T flip-flop halves the clock; its Q and Qbar select the two digits
    // in turn (a common cathode's digit is lit while its common is LOW).
    const comps = [psu, clock, part('t', 'flip-flop-t'), seg({ digits: 2 })];
    const wires = [
      W('clk', 'GND', 'psu', 'GND'),
      W('clk', 'SIG', 't', 'CLK'),
      W('psu', 'SIG', 't', 'T'),
      W('psu', 'SIG', 'seg', 'A'),
      W('t', 'Q', 'seg', 'DIG1'),
      W('t', 'Qbar', 'seg', 'DIG2'),
    ];
    expect(isAllDigital(comps, true)).toBe(true);
    const net = buildDigitalNetwork(comps, wires);
    expect(net.hasClocks).toBe(true);
    // Eight clock periods: four of the flip-flop's.
    net.advance(0.08);
    const share = net.segmentDuty('seg');
    expect(share).toHaveLength(16);
    expect(share[0]).toBeCloseTo(0.5, 6);
    expect(share[8]).toBeCloseTo(0.5, 6);
    expect(share[1], 'segment B is not wired').toBe(0);
    // At any one instant a single digit is selected.
    const now = net.readSevenSegment('seg');
    expect(now[0]! + now[8]!).toBe(1);
  });

  it('before any time has passed, the share is what the segment shows now', () => {
    const comps = [psu, ffD, seg()];
    const net = buildDigitalNetwork(comps, [W('psu', 'SIG', 'seg', 'A'), W('seg', 'COM.1', 'psu', 'GND')]);
    expect(net.segmentDuty('seg')).toEqual([1, 0, 0, 0, 0, 0, 0, 0]);
  });
});

describe('the colon of a clock display', () => {
  const clk = part('clk', 'slide-switch', { value: 0 });
  const base: DigitalWire[] = [W('psu', 'SIG', 'ff', 'D'), W('psu', 'SIG', 'clk', '3'), W('clk', '2', 'ff', 'CLK')];
  const seg = (properties: Record<string, unknown>) => part('seg', '7segment', properties);

  it('is a die between CLN and COM: lit while Q holds CLN HIGH and COM is on the return', () => {
    const comps = [psu, ffD, clk, seg({ digits: 4 })];
    const net = buildDigitalNetwork(comps, [...base, W('ff', 'Q', 'seg', 'CLN'), W('seg', 'COM', 'psu', 'GND')]);
    expect(net.readColon('seg')).toBe(false);
    net.setSwitch('clk', 1);
    expect(net.readColon('seg')).toBe(true);
  });

  it('on a common anode it is lit the other way round', () => {
    const comps = [psu, ffD, clk, seg({ digits: 4, common: 'anode' })];
    const net = buildDigitalNetwork(comps, [...base, W('ff', 'Q', 'seg', 'CLN'), W('psu', 'SIG', 'seg', 'COM')]);
    expect(net.readColon('seg')).toBe(true);
    net.setSwitch('clk', 1);
    expect(net.readColon('seg')).toBe(false);
  });

  it('a display whose colon is not wired has none to show', () => {
    const one = buildDigitalNetwork([psu, ffD, seg({ digits: 4 })], [W('psu', 'SIG', 'seg', 'CLN')]);
    expect(one.readColon('seg'), 'no COM').toBeNull();
    resetBusNets();
    const single = buildDigitalNetwork([psu, ffD, seg({})], [W('psu', 'SIG', 'seg', 'A'), W('seg', 'COM.1', 'psu', 'GND')]);
    expect(single.readColon('seg'), 'a single display has no colon').toBeNull();
  });
});

describe('a display drawn with more digits than it has commons', () => {
  it('has the pins of a single one: both COM pins are its one common, and every digit shows it', () => {
    const comps = [psu, ffD, part('seg', '7segment', { digits: 6 })];
    const net = buildDigitalNetwork(comps, [W('psu', 'SIG', 'seg', 'A'), W('seg', 'COM.2', 'psu', 'GND')]);
    const values = net.readSevenSegment('seg');
    expect(values).toHaveLength(48);
    expect(values.map((v, i) => (v ? i : -1)).filter((i) => i >= 0)).toEqual([0, 8, 16, 24, 32, 40]);
  });
});

describe('where these parts do not make a circuit this engine\'s', () => {
  const comps = [psu, ffD, led, r220, part('btn', 'pushbutton'), part('dip', 'dip-switch-8'), part('seg', '7segment')];

  it('with a board on the canvas the circuit is the board\'s', () => {
    expect(isAllDigital(comps, true)).toBe(true);
    expect(isAllDigital(comps, false)).toBe(false);
  });

  it('with gates and no flip-flop it stays on ngspice, where it works as it did', () => {
    const gates = comps.map((c) => (c.id === 'ff' ? part('g', 'logic-gate-and') : c));
    expect(isAllDigital(gates, true)).toBe(false);
  });
});
