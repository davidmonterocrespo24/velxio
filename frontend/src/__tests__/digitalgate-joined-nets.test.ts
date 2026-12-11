/**
 * What closed switches and contacts join is one node.
 *
 * A closed contact, and the selected leg of a slide switch, is a wire. The
 * engine used to copy to each side of one what the other side resolved to,
 * and to copy again when a net changed LEVEL. A net that goes from floating
 * to held LOW, or is let go again, changes no level, so through two of them
 * in series the far one kept the copy it had made: the low side of a display
 * returning through two DIP positions depended on which was closed first,
 * stayed after one was opened, and a stale LOW behind a third contact beat a
 * pull-up at a flip-flop's input. A ring of closed contacts held a level
 * after what drove it let go.
 *
 * The nets a closed element joins are now resolved as one, from the drivers
 * of all of them.
 */
import { describe, it, expect, beforeEach, vi } from 'vitest';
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
/** Only makes the canvas this engine's. */
const ff = part('ff', 'flip-flop-d');
const A = (values: number[]) => values[0];

describe('two contacts in series are a wire while both are closed', () => {
  /** Segment A on the rail; the display's common to the return through DIP
   *  positions 1 and 2 in series (1 is the one next to the display). */
  const display = () => ({
    comps: [psu, ff, part('seg', '7segment'), part('dip', 'dip-switch-8')],
    wires: [
      W('psu', 'SIG', 'seg', 'A'),
      W('seg', 'COM.1', 'dip', '1a'),
      W('dip', '1b', 'dip', '2a'),
      W('dip', '2b', 'psu', 'GND'),
    ],
  });

  it('whichever is closed first', () => {
    for (const order of [[0, 1], [1, 0]]) {
      resetBusNets();
      const { comps, wires } = display();
      expect(isAllDigital(comps, true)).toBe(true);
      const net = buildDigitalNetwork(comps, wires);
      const stand = [false, false];
      expect(A(net.readSevenSegment('seg'))).toBe(0);
      stand[order[0]!] = true;
      net.setContacts('dip', stand);
      expect(A(net.readSevenSegment('seg')), `only position ${order[0]! + 1} closed`).toBe(0);
      stand[order[1]!] = true;
      net.setContacts('dip', stand);
      expect(A(net.readSevenSegment('seg')), `closed ${order[0]! + 1} then ${order[1]! + 1}`).toBe(1);
    }
  });

  it('and open again when either is opened', () => {
    for (const opened of [0, 1]) {
      resetBusNets();
      const { comps, wires } = display();
      const net = buildDigitalNetwork(comps, wires);
      net.setContacts('dip', [true, true]);
      expect(A(net.readSevenSegment('seg'))).toBe(1);
      const stand = [true, true];
      stand[opened] = false;
      net.setContacts('dip', stand);
      expect(A(net.readSevenSegment('seg')), `position ${opened + 1} opened`).toBe(0);
    }
  });

  it('saved closed, they are closed whatever the order of the parts', () => {
    const { wires } = display();
    const closed = part('dip', 'dip-switch-8', { values: [1, 1, 0, 0, 0, 0, 0, 0] });
    for (const comps of [
      [psu, ff, part('seg', '7segment'), closed],
      [closed, part('seg', '7segment'), ff, psu],
    ]) {
      resetBusNets();
      expect(A(buildDigitalNetwork(comps, wires).readSevenSegment('seg'))).toBe(1);
    }
  });

  it('a contact and a slide switch in series, the same', () => {
    const comps = [psu, ff, part('seg', '7segment'), part('btn', 'pushbutton'), part('sw', 'slide-switch', { value: 0 })];
    const wires = [
      W('psu', 'SIG', 'seg', 'A'),
      W('seg', 'COM.1', 'btn', '1.l'),
      W('btn', '2.l', 'sw', '2'),
      W('sw', '3', 'psu', 'GND'),
    ];
    const net = buildDigitalNetwork(comps, wires);
    net.setContacts('btn', [true]);
    expect(A(net.readSevenSegment('seg')), 'the switch is on its other throw').toBe(0);
    net.setSwitch('sw', 1);
    expect(A(net.readSevenSegment('seg'))).toBe(1);
    net.setSwitch('sw', 0);
    expect(A(net.readSevenSegment('seg')), 'the switch let go').toBe(0);
    net.setSwitch('sw', 1);
    net.setContacts('btn', [false]);
    expect(A(net.readSevenSegment('seg')), 'the button let go').toBe(0);
  });
});

describe('a LOW that was passed on is gone when the contact that passed it opens', () => {
  it('a pull-up decides again on a net a chain held LOW', () => {
    // D to the return through C1 then C2; a 10 k pull-up reaches D through C3.
    const comps = [
      psu,
      ff,
      part('c1', 'pushbutton'),
      part('c2', 'pushbutton'),
      part('c3', 'pushbutton'),
      part('pu', 'resistor-10k'),
    ];
    const wires = [
      W('ff', 'D', 'c1', '1.l'),
      W('c1', '2.l', 'c2', '1.l'),
      W('c2', '2.l', 'psu', 'GND'),
      W('psu', 'SIG', 'pu', '1'),
      W('pu', '2', 'c3', '1.l'),
      W('c3', '2.l', 'ff', 'D'),
    ];
    const net = buildDigitalNetwork(comps, wires);
    const d = net.netOf('ff', 'D')!;
    net.setContacts('c2', [true]);
    net.setContacts('c1', [true]);
    expect(net.readNet(d), 'on the return through both').toBe(0);
    net.setContacts('c2', [false]);
    net.setContacts('c3', [true]);
    expect(net.readNet(d), 'the return is gone and the pull-up is on').toBe(1);
    net.setContacts('c2', [true]);
    expect(net.readNet(d), 'the return beats the pull-up').toBe(0);
  });

  it('a ring of closed contacts lets go when what drives it does', () => {
    // Three nets in a ring of three closed contacts; the rail reaches one of
    // them through a master switch, a pull-down sits on another.
    const comps = [
      psu,
      ff,
      part('master', 'slide-switch', { value: 1 }),
      part('ab', 'pushbutton', { pressed: true }),
      part('bc', 'pushbutton', { pressed: true }),
      part('ca', 'pushbutton', { pressed: true }),
      part('pd', 'resistor-10k'),
    ];
    const wires = [
      W('psu', 'SIG', 'master', '3'),
      W('master', '2', 'ab', '1.l'),
      W('ab', '2.l', 'bc', '1.l'),
      W('bc', '2.l', 'ca', '1.l'),
      W('ca', '2.l', 'ab', '1.l'),
      W('bc', '2.l', 'ff', 'D'),
      W('ff', 'D', 'pd', '1'),
      W('pd', '2', 'psu', 'GND'),
    ];
    const net = buildDigitalNetwork(comps, wires);
    const d = net.netOf('ff', 'D')!;
    expect(net.readNet(d)).toBe(1);
    net.setSwitch('master', 0);
    expect(net.readNet(d), 'the rail is gone: the ring holds nothing').toBe(0);
    net.setSwitch('master', 1);
    expect(net.readNet(d)).toBe(1);
  });
});

describe('the nets of one node move together', () => {
  it('a flip-flop clocked from two nets a closed contact joins takes no edge that never was', () => {
    // A slide switch puts net X on the rail or lets it go to its pull-down;
    // a closed button joins X and Y. XOR(X, Y) is LOW at all times, since
    // they are one node: a flip-flop clocked from it must never toggle.
    const comps = [
      psu,
      part('sw', 'slide-switch', { value: 0 }),
      part('btn', 'pushbutton', { pressed: true }),
      part('pd', 'resistor-10k'),
      part('x', 'logic-gate-xor'),
      part('t', 'flip-flop-t'),
      part('led', 'led'),
    ];
    const wires = [
      W('psu', 'SIG', 'sw', '3'),
      W('sw', '2', 'btn', '1.l'),
      W('sw', '2', 'pd', '1'),
      W('pd', '2', 'psu', 'GND'),
      W('sw', '2', 'x', 'A'),
      W('btn', '2.l', 'x', 'B'),
      W('x', 'Y', 't', 'CLK'),
      W('psu', 'SIG', 't', 'T'),
      W('t', 'Q', 'led', 'A'),
      W('led', 'C', 'psu', 'GND'),
    ];
    expect(isAllDigital(comps, true)).toBe(true);
    const net = buildDigitalNetwork(comps, wires);
    expect(net.readLed('led')).toBe(0);
    for (let i = 0; i < 6; i++) {
      net.setSwitch('sw', i % 2 === 0 ? 1 : 0);
      expect(net.readNet(net.netOf('x', 'A')!)).toBe(net.readNet(net.netOf('x', 'B')!));
      expect(net.readLed('led'), `after toggle ${i + 1}`).toBe(0);
    }
  });

  it('a gate output passes through a closed contact, both ways of its level', () => {
    // NOT(switch) -> button -> LED: the LED follows the gate through the
    // closed button, HIGH and LOW.
    const comps = [
      psu,
      ff,
      part('sw', 'slide-switch', { value: 0 }),
      part('pd', 'resistor-10k'),
      part('n', 'logic-gate-not'),
      part('btn', 'pushbutton', { pressed: true }),
      part('led', 'led'),
    ];
    const wires = [
      W('psu', 'SIG', 'sw', '3'),
      W('sw', '2', 'n', 'A'),
      W('sw', '2', 'pd', '1'),
      W('pd', '2', 'psu', 'GND'),
      W('n', 'Y', 'btn', '1.l'),
      W('btn', '2.l', 'led', 'A'),
      W('led', 'C', 'psu', 'GND'),
    ];
    const net = buildDigitalNetwork(comps, wires);
    expect(net.readLed('led')).toBe(1);
    net.setSwitch('sw', 1);
    expect(net.readLed('led')).toBe(0);
    net.setSwitch('sw', 0);
    expect(net.readLed('led')).toBe(1);
    net.setContacts('btn', [false]);
    expect(net.readLed('led')).toBe(0);
  });
});

describe('a net let go at the level it showed', () => {
  it('a 74HC package whose VCC a switch takes off ground is powered again, and off when it is put back', () => {
    // VCC on the common of a switch whose one wired throw is ground. Held
    // LOW the package is off; let go, the pin is on the logic rail as the
    // netlist has it (its VCC hint). Neither move changes the level the pin
    // shows, which is LOW both ways.
    const comps = [psu, ff, part('pwr', 'slide-switch', { value: 0 }), part('u1', 'ic-74hc04')];
    const wires = [
      W('pwr', '1', 'psu', 'GND'),
      W('pwr', '2', 'u1', 'VCC'),
      W('u1', 'GND', 'psu', 'GND'),
      W('u1', '1A', 'psu', 'GND'),
      W('u1', '1Y', 'ff', 'D'),
    ];
    const net = buildDigitalNetwork(comps, wires);
    const d = net.netOf('ff', 'D')!;
    expect(net.readNet(d), 'VCC on ground').toBe(0);
    net.setSwitch('pwr', 1);
    expect(net.readNet(d), 'VCC let go: NOT 0').toBe(1);
    net.setSwitch('pwr', 0);
    expect(net.readNet(d), 'VCC on ground again').toBe(0);
  });
});

describe('a 74HC package whose supply is behind a switch', () => {
  const pkg = (wired: 'rail' | 'pullup' | 'ground') => {
    const comps = [psu, ff, part('pwr', 'slide-switch', { value: 1 }), part('u1', 'ic-74hc04'), part('r', 'resistor-10k')];
    const wires = [
      W('pwr', '2', 'u1', 'VCC'),
      W('u1', 'GND', 'psu', 'GND'),
      W('u1', '1A', 'psu', 'GND'),
      W('u1', '1Y', 'ff', 'D'),
    ];
    if (wired === 'rail') wires.push(W('pwr', '3', 'psu', 'SIG'));
    if (wired === 'pullup') wires.push(W('pwr', '3', 'r', '1'), W('r', '2', 'psu', 'SIG'));
    if (wired === 'ground') wires.push(W('pwr', '3', 'psu', 'GND'));
    return buildDigitalNetwork(comps, wires);
  };

  it('is off while the switch that joins its VCC to the rail is open, as the netlist has it', () => {
    // The netlist's reach goes through the open leg (a 1 G resistor), so the
    // VCC pin takes no hint: the package is cut off, not on a hidden rail.
    const net = pkg('rail');
    const d = net.netOf('ff', 'D')!;
    expect(net.readNet(d), 'switch closed: powered, NOT 0').toBe(1);
    net.setSwitch('pwr', 0);
    expect(net.readNet(d), 'switch open: cut off').toBe(0);
    net.setSwitch('pwr', 1);
    expect(net.readNet(d), 'closed again').toBe(1);
  });

  it('through a pull-up to the rail as well', () => {
    resetBusNets();
    const net = pkg('pullup');
    const d = net.netOf('ff', 'D')!;
    expect(net.readNet(d)).toBe(1);
    net.setSwitch('pwr', 0);
    expect(net.readNet(d)).toBe(0);
  });

  it('a switch that can only join it to ground leaves the hint: powered while open', () => {
    resetBusNets();
    const net = pkg('ground');
    const d = net.netOf('ff', 'D')!;
    expect(net.readNet(d), 'on ground: off').toBe(0);
    net.setSwitch('pwr', 0);
    expect(net.readNet(d), 'let go: the hint').toBe(1);
  });
});

describe('a contact from the rail to the return', () => {
  it('is a fight on both nets while closed, and nothing on them is lit', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const comps = [psu, ff, part('btn', 'pushbutton'), part('seg', '7segment'), part('led', 'led')];
    const wires = [
      W('psu', 'SIG', 'btn', '1.l'),
      W('btn', '2.l', 'psu', 'GND'),
      W('psu', 'SIG', 'seg', 'A'),
      W('seg', 'COM.1', 'psu', 'GND'),
      W('psu', 'SIG', 'led', 'A'),
      W('led', 'C', 'psu', 'GND'),
    ];
    const net = buildDigitalNetwork(comps, wires);
    expect(A(net.readSevenSegment('seg'))).toBe(1);
    expect(net.readLed('led')).toBe(1);
    net.setContacts('btn', [true]);
    expect(A(net.readSevenSegment('seg')), 'the supply is shorted').toBe(0);
    expect(net.readLed('led')).toBe(0);
    net.setContacts('btn', [false]);
    expect(A(net.readSevenSegment('seg'))).toBe(1);
    expect(net.readLed('led')).toBe(1);
    warn.mockRestore();
  });
});
