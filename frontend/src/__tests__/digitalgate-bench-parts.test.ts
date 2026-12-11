/**
 * A circuit with a flip-flop stays on the digital engine with the parts a
 * bench circuit is built from.
 *
 * A flip-flop exists on this engine alone: ngspice has no model of one. And
 * small things sent a circuit to ngspice: the bench supply as the rail in
 * place of a DC generator, a "220 ohm" resistor of the catalogue in place of
 * the plain one, a 74HC package in place of single gates, a breadboard under
 * the parts. There the gates still worked and the flip-flop did nothing: Q
 * never moved, with nothing to say why.
 *
 * With a flip-flop on a canvas that has no board, those parts are what they
 * stand for (a rail, a resistor, gates, wires) and the circuit is this
 * engine's. Without a flip-flop it stays on ngspice, where it works as it
 * did; and so does any canvas with a board, where these parts are the board's
 * circuit and ngspice is where its pins meet them.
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
/** The bench supply as the picker drops it: DC, 5 V. */
const psu = (volts = 5, mode = 'dc'): DigitalComponent => ({
  id: 'psu',
  metadataId: 'power-supply',
  properties: { mode, voltage: volts, currentLimit: 1, frequency: 50 },
});
const sw = (id: string, v: 0 | 1 = 0): DigitalComponent => ({ id, metadataId: 'slide-switch', properties: { value: v } });
const ffD: DigitalComponent = { id: 'ff', metadataId: 'flip-flop-d' };
const led: DigitalComponent = { id: 'led', metadataId: 'led', properties: { color: 'red' } };
const r220: DigitalComponent = { id: 'r', metadataId: 'resistor-220', properties: {} };

/** psu -> two switches -> D and CLK of a D flip-flop; Q -> LED -> 220 ohm -> return. */
const latchWires: DigitalWire[] = [
  W('psu', 'SIG', 'clk', '3'),
  W('clk', '2', 'ff', 'CLK'),
  W('psu', 'SIG', 'd', '3'),
  W('d', '2', 'ff', 'D'),
  W('ff', 'Q', 'led', 'A'),
  W('led', 'C', 'r', '1'),
  W('r', '2', 'psu', 'GND'),
];

describe('a flip-flop circuit built from bench parts', () => {
  it('fed from the bench supply, its LED behind a 220 ohm preset: it is this engine\'s, and it latches', () => {
    const comps = [psu(), sw('clk'), sw('d'), ffD, led, r220];
    expect(isAllDigital(comps, true)).toBe(true);
    const net = buildDigitalNetwork(comps, latchWires);
    expect(net.ok).toBe(true);
    const pulse = () => {
      net.setSwitch('clk', 1);
      net.setSwitch('clk', 0);
    };
    expect(net.readLed('led')).toBe(0);
    net.setSwitch('d', 1);
    pulse();
    expect(net.readLed('led'), 'D = 1 clocked in: Q lights the LED').toBe(1);
    net.setSwitch('d', 0);
    expect(net.readLed('led'), 'Q holds until the next edge').toBe(1);
    pulse();
    expect(net.readLed('led')).toBe(0);
  });

  it('a supply set under the gates\' threshold is a LOW rail', () => {
    // D sits on the rail through its switch: HIGH on 5 V, LOW on 2 V.
    const level = (volts: number) => {
      resetBusNets();
      const net = buildDigitalNetwork([psu(volts), sw('clk'), sw('d', 1), ffD, led, r220], latchWires);
      expect(net.ok).toBe(true);
      return net.readNet(net.netOf('ff', 'D')!);
    };
    expect(level(5)).toBe(1);
    expect(level(2)).toBe(0);
  });

  it('a 74HC08 of the catalogue gates D: its gates are gates here', () => {
    const comps = [psu(), sw('clk'), sw('a'), sw('b'), { id: 'u1', metadataId: 'ic-74hc08' }, ffD, led, r220];
    const wires = [
      W('psu', 'SIG', 'clk', '3'),
      W('clk', '2', 'ff', 'CLK'),
      W('psu', 'SIG', 'a', '3'),
      W('a', '2', 'u1', '1A'),
      W('psu', 'SIG', 'b', '3'),
      W('b', '2', 'u1', '1B'),
      W('u1', '1Y', 'ff', 'D'),
      W('u1', 'VCC', 'psu', 'SIG'),
      W('u1', 'GND', 'psu', 'GND'),
      W('ff', 'Q', 'led', 'A'),
      W('led', 'C', 'r', '1'),
      W('r', '2', 'psu', 'GND'),
    ];
    expect(isAllDigital(comps, true)).toBe(true);
    const net = buildDigitalNetwork(comps, wires);
    const pulse = () => {
      net.setSwitch('clk', 1);
      net.setSwitch('clk', 0);
    };
    net.setSwitch('a', 1);
    pulse();
    expect(net.readLed('led'), '1 AND 0').toBe(0);
    net.setSwitch('b', 1);
    pulse();
    expect(net.readLed('led'), '1 AND 1').toBe(1);
  });

  it('a 74HC package is powered as the netlist powers it: off only with its VCC held LOW', () => {
    // A 74HC04 with its input LOW puts out HIGH while it is powered. VCC sits
    // on the common of a switch between ground (0) and the rail (1).
    const comps = [psu(), sw('pwr'), sw('clk'), { id: 'u1', metadataId: 'ic-74hc04' }, ffD, led, r220];
    const wires = (vcc: DigitalWire[]) => [
      ...vcc,
      W('u1', 'GND', 'psu', 'GND'),
      W('u1', '1A', 'psu', 'GND'),
      W('u1', '1Y', 'ff', 'D'),
      W('psu', 'SIG', 'clk', '3'),
      W('clk', '2', 'ff', 'CLK'),
      W('ff', 'Q', 'led', 'A'),
      W('led', 'C', 'r', '1'),
      W('r', '2', 'psu', 'GND'),
    ];
    const net = buildDigitalNetwork(
      comps,
      wires([W('pwr', '1', 'psu', 'GND'), W('pwr', '3', 'psu', 'SIG'), W('pwr', '2', 'u1', 'VCC')]),
    );
    const D = net.netOf('ff', 'D')!;
    expect(net.readNet(D), 'VCC on ground: no HIGH out of the inverter').toBe(0);
    net.setSwitch('pwr', 1);
    expect(net.readNet(D), 'VCC on the rail: NOT 0').toBe(1);
    net.setSwitch('pwr', 0);
    expect(net.readNet(D), 'and off again').toBe(0);
    // A VCC pin on a net nothing holds is on the logic rail in the netlist
    // (its VCC hint), and so it is here; so is one left unwired.
    resetBusNets();
    const hinted = buildDigitalNetwork([...comps, { id: 'j', metadataId: 'junction' }], wires([W('u1', 'VCC', 'j', 'J')]));
    expect(hinted.readNet(hinted.netOf('ff', 'D')!)).toBe(1);
    resetBusNets();
    const unwired = buildDigitalNetwork(comps, wires([]));
    expect(unwired.readNet(unwired.netOf('ff', 'D')!)).toBe(1);
  });

  it('through a breadboard: the holes of a strip are one node, two strips are not', () => {
    const comps = [psu(), sw('clk'), sw('d', 1), ffD, led, r220, { id: 'bb', metadataId: 'breadboard' }];
    const wires = [
      W('psu', 'SIG', 'clk', '3'),
      W('clk', '2', 'ff', 'CLK'),
      W('psu', 'SIG', 'd', '3'),
      W('d', '2', 'ff', 'D'),
      // Q into one hole of column 10, the LED out of another hole of it.
      W('ff', 'Q', 'bb', '10t.a'),
      W('bb', '10t.c', 'led', 'A'),
      W('led', 'C', 'r', '1'),
      W('r', '2', 'psu', 'GND'),
    ];
    expect(isAllDigital(comps, true)).toBe(true);
    const net = buildDigitalNetwork(comps, wires);
    net.setSwitch('clk', 1);
    expect(net.readLed('led')).toBe(1);
    // The next column is another strip: an LED there is on no driven net.
    const apart = wires.map((w) => (w.start.pinName === '10t.c' ? W('bb', '11t.c', 'led', 'A') : w));
    resetBusNets();
    const other = buildDigitalNetwork(comps, apart);
    other.setSwitch('clk', 1);
    expect(other.readLed('led')).toBe(0);
  });

  it('the supply wired by the + and - names its element may carry is the same rail', () => {
    const wires = latchWires.map((w) => {
      const end = (e: DigitalWire['start']) =>
        e.componentId === 'psu' ? { componentId: 'psu', pinName: e.pinName === 'SIG' ? '+' : '\u2212' } : e;
      return { start: end(w.start), end: end(w.end) };
    });
    const net = buildDigitalNetwork([psu(), sw('clk'), sw('d', 1), ffD, led, r220], wires);
    expect(net.ok).toBe(true);
    net.setSwitch('clk', 1);
    expect(net.readLed('led')).toBe(1);
  });

  it('a breadboard rail is one node along its length', () => {
    // The supply into one end of the top + rail, D out of the other end.
    const comps = [psu(), sw('clk'), ffD, led, r220, { id: 'bb', metadataId: 'breadboard' }];
    const wires = [
      W('psu', 'SIG', 'bb', 'tp.1'),
      W('bb', 'tp.25', 'ff', 'D'),
      W('bb', 'tp.12', 'clk', '3'),
      W('clk', '2', 'ff', 'CLK'),
      W('ff', 'Q', 'led', 'A'),
      W('led', 'C', 'r', '1'),
      W('r', '2', 'psu', 'GND'),
    ];
    const net = buildDigitalNetwork(comps, wires);
    expect(net.readNet(net.netOf('ff', 'D')!)).toBe(1);
    net.setSwitch('clk', 1);
    expect(net.readLed('led')).toBe(1);
  });

  it('a 74HC package fed through a resistor from the rail is powered: a pull-up is a HIGH', () => {
    const comps = [psu(), { id: 'u1', metadataId: 'ic-74hc04' }, { id: 'rp', metadataId: 'resistor-1k' }, ffD, sw('clk')];
    const wires = [
      W('psu', 'SIG', 'rp', '1'),
      W('rp', '2', 'u1', 'VCC'),
      W('u1', 'GND', 'psu', 'GND'),
      W('u1', '1A', 'psu', 'GND'),
      W('u1', '1Y', 'ff', 'D'),
      W('psu', 'SIG', 'clk', '3'),
      W('clk', '2', 'ff', 'CLK'),
    ];
    const net = buildDigitalNetwork(comps, wires);
    expect(net.readNet(net.netOf('ff', 'D')!)).toBe(1);
  });
});

describe('what stays on ngspice', () => {
  it('the same bench parts with no flip-flop: the gates are modelled there and the circuit works as it did', () => {
    const and: DigitalComponent = { id: 'g', metadataId: 'logic-gate-and' };
    expect(isAllDigital([psu(), sw('a'), sw('b'), and, led, r220], true)).toBe(false);
    // The supply alone is enough to keep it there, with the plain resistor.
    expect(isAllDigital([psu(), sw('a'), sw('b'), and, led, { id: 'r', metadataId: 'resistor' }], true)).toBe(false);
  });

  it('a canvas with a board: these parts are the board\'s circuit, and its pins meet them in ngspice', () => {
    // An Arduino beside a breadboard, a 74HC00 and a flip-flop: the package
    // has no model but its netlist one, and this engine knows no board pin.
    const onBoard = [sw('clk'), ffD, led, r220, { id: 'u1', metadataId: 'ic-74hc00' }, { id: 'bb', metadataId: 'breadboard' }];
    expect(isAllDigital(onBoard, true)).toBe(true);
    expect(isAllDigital(onBoard, false)).toBe(false);
    // Asked with nothing said of the boards, the answer is the careful one.
    expect(isAllDigital(onBoard)).toBe(false);
  });

  it('the bench supply set to AC is a waveform, not a rail', () => {
    expect(isAllDigital([psu(5, 'ac'), sw('clk'), sw('d'), ffD, led, r220], true)).toBe(false);
  });

  it('a flip-flop beside a part this engine does not know (a transistor, a capacitor)', () => {
    expect(isAllDigital([psu(), sw('clk'), ffD, led, r220, { id: 'q1', metadataId: 'bjt-2n2222' }], true)).toBe(false);
    expect(isAllDigital([psu(), sw('clk'), ffD, led, r220, { id: 'c1', metadataId: 'capacitor' }], true)).toBe(false);
  });
});
