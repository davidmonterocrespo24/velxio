/**
 * The digital engine lights an LED with both its ends held.
 *
 * An LED conducts from its anode to its cathode. The engine read the anode
 * net alone, which is right while the cathode is on ground and wrong for the
 * rest: an LED from the rail to a gate's output (lit while the output is LOW)
 * was lit for good, one whose cathode returns through a pushbutton was lit
 * with the button up, and one with its cathode in the air was lit too. A
 * flip-flop circuit with a pushbutton or a DIP switch runs on this engine,
 * so those are circuits people build on it.
 */
import { describe, it, expect, beforeEach } from 'vitest';
import { resetBusNets } from '../simulation/customChips/busNets';
import {
  buildDigitalNetwork,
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
const rail = part('gen', 'signal-generator', { waveform: 'dc', offset: 5 });
const led = (id = 'led') => part(id, 'led', { color: 'red' });
const sw = (id: string, value = 0) => part(id, 'slide-switch', { value });
/** A switch that puts its common on the rail at 1, with a pull-down on it. */
const input = (id: string): { comps: DigitalComponent[]; wires: DigitalWire[] } => ({
  comps: [sw(id), part(`${id}pd`, 'resistor')],
  wires: [W('gen', 'SIG', id, '3'), W(id, '2', `${id}pd`, '1'), W(`${id}pd`, '2', 'gen', 'GND')],
});

describe('an LED on a gate output', () => {
  const circuit = (cathode: DigitalWire[], extra: DigitalComponent[] = []) => {
    const a = input('a');
    return {
      comps: [rail, ...a.comps, part('g', 'logic-gate-buffer'), led(), ...extra],
      wires: [...a.wires, W('a', '2', 'g', 'A'), W('g', 'Y', 'led', 'A'), ...cathode],
    };
  };

  it('with its cathode on ground follows the output', () => {
    const { comps, wires } = circuit([W('led', 'C', 'gen', 'GND')]);
    const net = buildDigitalNetwork(comps, wires);
    expect(net.readLed('led')).toBe(0);
    net.setSwitch('a', 1);
    expect(net.readLed('led')).toBe(1);
  });

  it('with its cathode on ground through a resistor, the same: a pull holds it', () => {
    const { comps, wires } = circuit([W('led', 'C', 'r', '1'), W('r', '2', 'gen', 'GND')], [part('r', 'resistor')]);
    const net = buildDigitalNetwork(comps, wires);
    net.setSwitch('a', 1);
    expect(net.readLed('led')).toBe(1);
  });

  it('with its cathode in the air it is dark', () => {
    const { comps, wires } = circuit([]);
    const net = buildDigitalNetwork(comps, wires);
    net.setSwitch('a', 1);
    expect(net.readNet(net.netOf('led', 'A')!)).toBe(1);
    expect(net.readLed('led')).toBe(0);
  });

  it('with its cathode on the rail it is dark', () => {
    const { comps, wires } = circuit([W('led', 'C', 'gen', 'SIG')]);
    const net = buildDigitalNetwork(comps, wires);
    net.setSwitch('a', 1);
    expect(net.readLed('led')).toBe(0);
  });

  it('asked for the anode alone it is lit in all three, as it was', () => {
    for (const cathode of [[], [W('led', 'C', 'gen', 'SIG')], [W('led', 'C', 'gen', 'GND')]]) {
      resetBusNets();
      const { comps, wires } = circuit(cathode);
      const net = buildDigitalNetwork(comps, wires, undefined, { ledsByAnodeAlone: true });
      net.setSwitch('a', 1);
      expect(net.readLed('led')).toBe(1);
    }
  });
});

describe('an LED from the rail to a gate output', () => {
  it('is lit while the output is LOW', () => {
    // Rail -> resistor -> LED -> output of a buffer.
    const a = input('a');
    const comps = [rail, ...a.comps, part('g', 'logic-gate-buffer'), part('r', 'resistor'), led()];
    const wires = [
      ...a.wires,
      W('a', '2', 'g', 'A'),
      W('gen', 'SIG', 'r', '1'),
      W('r', '2', 'led', 'A'),
      W('led', 'C', 'g', 'Y'),
    ];
    const net = buildDigitalNetwork(comps, wires);
    expect(net.readLed('led'), 'the output is LOW: current flows into it').toBe(1);
    net.setSwitch('a', 1);
    expect(net.readLed('led'), 'the output is HIGH: no voltage across the LED').toBe(0);
    net.setSwitch('a', 0);
    expect(net.readLed('led')).toBe(1);
  });
});

describe('an LED that returns through a contact', () => {
  /** Rail -> resistor -> LED -> pushbutton -> ground. The flip-flop only
   *  makes the canvas this engine's, as a pushbutton needs. */
  const comps = [
    part('psu', 'power-supply', { mode: 'dc', voltage: 5 }),
    part('ff', 'flip-flop-d'),
    part('r', 'resistor-220'),
    led(),
    part('btn', 'pushbutton'),
  ];
  const wires = [
    W('psu', 'SIG', 'r', '1'),
    W('r', '2', 'led', 'A'),
    W('led', 'C', 'btn', '1.l'),
    W('btn', '2.l', 'psu', 'GND'),
  ];

  it('is dark with the button up, lit while it is held, dark again on release', () => {
    const net = buildDigitalNetwork(comps, wires);
    expect(net.readLed('led')).toBe(0);
    net.setContacts('btn', [true]);
    expect(net.readLed('led')).toBe(1);
    net.setContacts('btn', [false]);
    expect(net.readLed('led')).toBe(0);
  });

  it('through two buttons in series, lit only while both are held', () => {
    const two = [...comps, part('btn2', 'pushbutton')];
    const chained = [
      W('psu', 'SIG', 'r', '1'),
      W('r', '2', 'led', 'A'),
      W('led', 'C', 'btn', '1.l'),
      W('btn', '2.l', 'btn2', '1.l'),
      W('btn2', '2.l', 'psu', 'GND'),
    ];
    const net = buildDigitalNetwork(two, chained);
    net.setContacts('btn', [true]);
    expect(net.readLed('led'), 'the far one is up').toBe(0);
    net.setContacts('btn2', [true]);
    expect(net.readLed('led')).toBe(1);
    net.setContacts('btn2', [false]);
    expect(net.readLed('led'), 'the far one let go').toBe(0);
  });
});

describe('LEDs in series', () => {
  it('light together while the top of the string is HIGH and its bottom LOW', () => {
    const a = input('a');
    const comps = [rail, ...a.comps, part('g', 'logic-gate-buffer'), led('top'), led('bottom')];
    const wires = [
      ...a.wires,
      W('a', '2', 'g', 'A'),
      W('g', 'Y', 'top', 'A'),
      W('top', 'C', 'bottom', 'A'),
      W('bottom', 'C', 'gen', 'GND'),
    ];
    const net = buildDigitalNetwork(comps, wires);
    expect([net.readLed('top'), net.readLed('bottom')]).toEqual([0, 0]);
    net.setSwitch('a', 1);
    expect([net.readLed('top'), net.readLed('bottom')]).toEqual([1, 1]);
  });

  it('a string that ends in the air is dark', () => {
    const comps = [rail, led('top'), led('bottom')];
    const wires = [W('gen', 'SIG', 'top', 'A'), W('top', 'C', 'bottom', 'A')];
    const net = buildDigitalNetwork([...comps, part('g', 'logic-gate-buffer')], wires);
    expect([net.readLed('top'), net.readLed('bottom')]).toEqual([0, 0]);
  });

  it('two LEDs back to back do not light each other', () => {
    // Anode to anode on a net nothing holds, cathodes on ground.
    const comps = [rail, led('one'), led('two'), part('g', 'logic-gate-buffer')];
    const wires = [W('one', 'A', 'two', 'A'), W('one', 'C', 'gen', 'GND'), W('two', 'C', 'gen', 'GND')];
    const net = buildDigitalNetwork(comps, wires);
    expect([net.readLed('one'), net.readLed('two')]).toEqual([0, 0]);
  });
});

describe('ground by name, as the netlist has it', () => {
  it('an LED that returns to the GND pin of a 74HC package is on ground', () => {
    // The package's GND is wired to the LED and to nothing else: in the
    // netlist a part's pin named GND is node 0, so the LED conducts there.
    const comps = [
      part('psu', 'power-supply', { mode: 'dc', voltage: 5 }),
      part('ff', 'flip-flop-d'),
      part('u1', 'ic-74hc04'),
      part('r', 'resistor-220'),
      led(),
    ];
    const wires = [W('psu', 'SIG', 'r', '1'), W('r', '2', 'led', 'A'), W('led', 'C', 'u1', 'GND')];
    const net = buildDigitalNetwork(comps, wires);
    expect(net.readLed('led')).toBe(1);
    // A pin with another name on the same package is no ground.
    resetBusNets();
    const other = buildDigitalNetwork(comps, [W('psu', 'SIG', 'r', '1'), W('r', '2', 'led', 'A'), W('led', 'C', 'u1', '6A')]);
    expect(other.readLed('led')).toBe(0);
  });
});

describe('a string of LEDs through a contact', () => {
  /** Rail -> top LED -> pushbutton -> bottom LED -> ground. */
  const psu = part('psu', 'power-supply', { mode: 'dc', voltage: 5 });
  const comps = [psu, part('ff', 'flip-flop-d'), led('top'), part('btn', 'pushbutton'), led('bottom')];
  const wires = [
    W('psu', 'SIG', 'top', 'A'),
    W('top', 'C', 'btn', '1.l'),
    W('btn', '2.l', 'bottom', 'A'),
    W('bottom', 'C', 'psu', 'GND'),
  ];

  it('both light while the contact is closed, and neither while it is open', () => {
    const net = buildDigitalNetwork(comps, wires);
    expect([net.readLed('top'), net.readLed('bottom')]).toEqual([0, 0]);
    net.setContacts('btn', [true]);
    expect([net.readLed('top'), net.readLed('bottom')]).toEqual([1, 1]);
    net.setContacts('btn', [false]);
    expect([net.readLed('top'), net.readLed('bottom')]).toEqual([0, 0]);
  });

  it('an LED a closed contact shorts is dark, and the string goes on through the contact', () => {
    // A third LED across the button: lit in the string while the button is
    // up, shorted while it is held.
    const shorted = [...comps, led('mid')];
    const across = [...wires, W('mid', 'A', 'btn', '1.l'), W('mid', 'C', 'btn', '2.l')];
    const net = buildDigitalNetwork(shorted, across);
    expect([net.readLed('top'), net.readLed('mid'), net.readLed('bottom')]).toEqual([1, 1, 1]);
    net.setContacts('btn', [true]);
    expect([net.readLed('top'), net.readLed('mid'), net.readLed('bottom')]).toEqual([1, 0, 1]);
  });

  it('under a clock each one is lit for the share of the time the string conducts', () => {
    const clock = part('clk', 'signal-generator', { waveform: 'square', frequency: 100, amplitude: 2.5, offset: 2.5 });
    const clocked = [psu, part('ff', 'flip-flop-d'), clock, led('top'), part('btn', 'pushbutton', { pressed: true }), led('bottom')];
    const fromClock = [
      W('clk', 'GND', 'psu', 'GND'),
      W('clk', 'SIG', 'top', 'A'),
      W('top', 'C', 'btn', '1.l'),
      W('btn', '2.l', 'bottom', 'A'),
      W('bottom', 'C', 'psu', 'GND'),
    ];
    const net = buildDigitalNetwork(clocked, fromClock);
    net.advance(0.1);
    expect(net.ledDuty('top')).toBeCloseTo(0.5, 6);
    expect(net.ledDuty('bottom'), 'the LED past the contact follows the clock too').toBeCloseTo(0.5, 6);
  });
});

describe('under a clock an LED is as bright as the share of the time it was lit', () => {
  const clock = part('clk', 'signal-generator', { waveform: 'square', frequency: 100, amplitude: 2.5, offset: 2.5 });

  it('an LED from the rail to the clock is lit while the clock is LOW', () => {
    const comps = [rail, clock, part('g', 'logic-gate-buffer'), part('r', 'resistor'), led()];
    const wires = [
      W('clk', 'GND', 'gen', 'GND'),
      W('clk', 'SIG', 'g', 'A'),
      W('gen', 'SIG', 'r', '1'),
      W('r', '2', 'led', 'A'),
      W('led', 'C', 'g', 'Y'),
    ];
    const net = buildDigitalNetwork(comps, wires);
    expect(net.hasClocks).toBe(true);
    // A quarter of a period: the clock is HIGH throughout, the LED dark.
    net.advance(0.0025);
    expect(net.ledDuty('led')).toBe(0);
    // Ten whole periods: lit half of the time.
    net.advance(0.0025 + 0.1);
    expect(net.ledDuty('led')).toBeCloseTo(0.5, 6);
  });

  it('an LED let go between two windows is dark in the next one', () => {
    // Clock -> LED -> pushbutton -> ground: lit half the time while the
    // button is held, and not at all once it is released. The release
    // changes no level on any net.
    const comps = [
      part('psu', 'power-supply', { mode: 'dc', voltage: 5 }),
      part('ff', 'flip-flop-d'),
      clock,
      led(),
      part('btn', 'pushbutton', { pressed: true }),
    ];
    const wires = [
      W('clk', 'GND', 'psu', 'GND'),
      W('clk', 'SIG', 'led', 'A'),
      W('led', 'C', 'btn', '1.l'),
      W('btn', '2.l', 'psu', 'GND'),
    ];
    const net = buildDigitalNetwork(comps, wires);
    net.advance(0.1);
    expect(net.ledDuty('led')).toBeCloseTo(0.5, 6);
    net.setContacts('btn', [false]);
    net.advance(0.2);
    expect(net.ledDuty('led')).toBe(0);
    net.setContacts('btn', [true]);
    net.advance(0.3);
    expect(net.ledDuty('led')).toBeCloseTo(0.5, 6);
  });
});
