/**
 * A pad that the program drove and lets go of is none of the board's outputs
 * (velxio/velxio-prod#818).
 *
 * The netlist has a source for every output pad (collectPinStates), and the
 * connector that puts the circuit's levels on the inputs leaves an output
 * alone. A pad that stayed in that set after pinMode(INPUT) kept a source at
 * the level of its latch: a line pulled low and let go of stayed at 0 V for
 * everybody on it, and the pad itself never read the circuit again.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AVRSimulator } from '../simulation/AVRSimulator';
import { PinManager } from '../simulation/PinManager';
import type { CircuitSimulationService } from '../simulation/spice/CircuitSimulationService';
import { connectMcuEdgesToService } from '../simulation/spice/connectMcuEdgesToService';
import {
  setElectricalResolveHook,
  type ResolveReason,
} from '../simulation/spice/electricalResolveHook';
import { useElectricalStore } from '../store/useElectricalStore';
import { getBoardPinManager, useSimulatorStore } from '../store/useSimulatorStore';

afterEach(() => setElectricalResolveHook(null));

/** A pin manager, and what it asked of the circuit: the reason of each request. */
function manager() {
  const asked: Array<ResolveReason | undefined> = [];
  setElectricalResolveHook((reason) => void asked.push(reason));
  return { pm: new PinManager(), asked };
}

const outputs = (pm: PinManager) => [...pm.getOutputPins()].sort((a, b) => a - b);

describe('a pad of an AVR port, by its DDR bit', () => {
  /** PORTD with `ddr` and `port`, as the port tells it on a write to either register. */
  const portD = (pm: PinManager, ddr: number, port: number, before = port) =>
    pm.updatePort('PORTD', port, before, undefined, ddr, 0);

  it('leaves the outputs as its DDR bit goes to 0, with the latch as it was', () => {
    const { pm, asked } = manager();
    portD(pm, 0b1100, 0b0100);
    expect(outputs(pm)).toEqual([2, 3]);
    asked.length = 0;
    portD(pm, 0b1000, 0b0100);
    expect(outputs(pm)).toEqual([3]);
    expect(pm.peekPad(2)).toMatchObject({ drive: 'z', pull: 1 });
    // It left the outputs, and its pull-up came on.
    expect(asked).toEqual(['pads', 'pads']);
    // The same registers again are no news.
    portD(pm, 0b1000, 0b0100);
    expect(asked).toEqual(['pads', 'pads']);
  });

  it('is an output again as the program drives it again', () => {
    const { pm, asked } = manager();
    portD(pm, 0b0100, 0);
    portD(pm, 0, 0);
    asked.length = 0;
    portD(pm, 0b0100, 0);
    expect(outputs(pm)).toEqual([2]);
    expect(pm.peekPad(2)?.drive).toBe('low');
    expect(asked).toEqual(['pads']);
  });

  it('is an input that was never driven: nothing to let go of, and its pull alone to tell', () => {
    const { pm, asked } = manager();
    const told = vi.fn();
    pm.onPinConfigChange(2, told);
    portD(pm, 0, 0b0100); // pinMode(2, INPUT_PULLUP)
    portD(pm, 0, 0b0100);
    portD(pm, 0, 0, 0b0100); // pinMode(2, INPUT): the pull goes off, and no level moves
    expect(outputs(pm)).toEqual([]);
    expect(asked).toEqual(['pads', 'pads']);
    expect(told).toHaveBeenCalledTimes(2);
  });

  it('has left the outputs by the time the simulator is asked to place its pull', () => {
    const { pm } = manager();
    const placed: Array<[number, number, boolean]> = [];
    pm.onPullChange = (pin, pull) => {
      placed.push([pin, pull, pm.getOutputPins().has(pin)]);
      return false;
    };
    portD(pm, 0b0100, 0b0100); // OUTPUT and HIGH
    portD(pm, 0, 0b0100); // its DDR bit alone: INPUT_PULLUP
    expect(placed).toEqual([[2, 1, false]]);
  });

  it('tells who paints from the pad, once the pad channel has it as let go of', () => {
    const { pm } = manager();
    const seen: Array<[string | undefined, boolean]> = [];
    pm.onPinConfigChange(2, () => seen.push([pm.peekPad(2)?.drive, pm.getOutputPins().has(2)]));
    portD(pm, 0b0100, 0);
    seen.length = 0;
    portD(pm, 0, 0);
    expect(seen).toEqual([['z', false]]);
  });
});

describe('a pad that an engine reports one by one', () => {
  it('leaves the outputs as it is reported let go of, and comes back with its next level', () => {
    const { pm, asked } = manager();
    pm.reportPad(5, 'high', 0, 0);
    pm.triggerPinChange(5, true, 'mcu');
    expect(outputs(pm)).toEqual([5]);
    asked.length = 0;

    pm.reportPad(5, 'z', 1, 1);
    expect(outputs(pm)).toEqual([]);
    expect(asked).toEqual(['pads']);
    pm.reportPad(5, 'z', 1, 2);
    pm.reportPad(5, 'z', 0, 3); // its pull alone
    expect(asked).toEqual(['pads']);

    pm.reportPad(5, 'low', 0, 4);
    pm.triggerPinChange(5, false, 'mcu');
    expect(outputs(pm)).toEqual([5]);
    expect(asked).toEqual(['pads', 'pads']);
  });

  it('comes back at the level it had, which is no edge', () => {
    const { pm } = manager();
    pm.reportPad(5, 'high', 0, 0);
    pm.triggerPinChange(5, true, 'mcu');
    pm.reportPad(5, 'z', 0, 1);
    pm.reportPad(5, 'high', 0, 2);
    pm.triggerPinChange(5, true, 'mcu');
    expect(outputs(pm)).toEqual([5]);
  });

  it('comes back by the direction that made it one, said before or not', () => {
    const { pm } = manager();
    pm.setPinDirection(5, 1);
    pm.reportPad(5, 'high', 0, 0);
    pm.reportPad(5, 'z', 0, 1);
    expect(outputs(pm)).toEqual([]);
    expect(pm.getPinDirection(5)).toBeUndefined();
    pm.setPinDirection(5, 1);
    expect(outputs(pm)).toEqual([5]);
  });

  it('tells who paints from the pad, after the pad channel', () => {
    const { pm } = manager();
    pm.reportPad(5, 'low', 0, 0);
    pm.triggerPinChange(5, false, 'mcu');
    const seen: Array<string | undefined> = [];
    pm.onPinConfigChange(5, () => seen.push(pm.peekPad(5)?.drive));
    pm.reportPad(5, 'z', 0, 1);
    expect(seen).toEqual(['z']);
  });

  it('stays an output that the guest never drove: the duty of something else on it', () => {
    const { pm, asked } = manager();
    pm.updatePwm(5, 0.5);
    pm.reportPad(5, 'z', 0, 0);
    expect(outputs(pm)).toEqual([5]);
    expect(asked).toEqual([]);
  });
});

describe('what a pad that is taken or let go of asks of the circuit', () => {
  it('says that it is about the pads, by every door', () => {
    const { pm, asked } = manager();
    pm.triggerPinChange(1, true, 'mcu'); // the first level of a pad
    pm.setPinDirection(2, 1);
    pm.setPinDirection(2, 0);
    pm.updatePort('PORTB', 0, 0, undefined, 0b1, 0); // pinMode(8, OUTPUT)
    pm.updatePort('PORTB', 0, 0, undefined, 0, 0);
    expect(asked).toEqual(['pads', 'pads', 'pads', 'pads', 'pads']);
    // The pull of an input is a resistor of the netlist: on, on again, and off.
    asked.length = 0;
    pm.setPinPull(5, 1);
    pm.setPinPull(5, 1);
    pm.setPinPull(5, 0);
    expect(asked).toEqual(['pads', 'pads']);
  });

  it('says no more than that it wants a solve for what is no pad taken or let go of', () => {
    const { pm, asked } = manager();
    pm.setPinVolts(25, { volts: 1.2, buffered: true });
    expect(asked).toEqual([undefined]);
  });

  it('says it for a reset, which lets go of every pad, and nothing when there was none', () => {
    const { pm, asked } = manager();
    pm.hardResetPinStates();
    expect(asked).toEqual([]);
    // The netlist has a source of a pad that the board drove.
    pm.triggerPinChange(5, true, 'mcu');
    asked.length = 0;
    pm.hardResetPinStates();
    expect(outputs(pm)).toEqual([]);
    expect(asked).toEqual(['pads']);
    // And a resistor for the pull of an input.
    pm.setPinPull(6, 1);
    asked.length = 0;
    pm.hardResetPinStates();
    expect(asked).toEqual(['pads']);
    pm.hardResetPinStates();
    expect(asked).toEqual(['pads']);
  });
});

describe('the level of a pad, as the circuit is told of it', () => {
  /** An Uno with D2 and D3 in a circuit, and what its connector hands the circuit. */
  function wired() {
    const service = {
      handleMcuEdge: vi.fn(),
      handlePadTaken: vi.fn(),
      notePadChange: vi.fn(),
      tick: vi.fn(),
    };
    useSimulatorStore.getState().addBoard('arduino-uno', 0, 0, 'u');
    useElectricalStore.setState({
      pinNetMap: new Map([
        ['u:2', 'n0'],
        ['u:3', 'n1'],
      ]),
    });
    const stop = connectMcuEdgesToService(service as unknown as CircuitSimulationService);
    return {
      pm: getBoardPinManager('u')!,
      /** Each level told since the last look: the pad, the level, whose it is. */
      told: () =>
        service.handleMcuEdge.mock.calls
          .splice(0)
          .map(
            (call) =>
              `${call[1]} ${call[2] ? 'high' : 'low'}, ${call[6] ? 'driven' : 'not driven'}`,
          ),
      /** Each pad told as taken since the last look, with the level it is driven at. */
      taken: () =>
        service.handlePadTaken.mock.calls
          .splice(0)
          .map((call) => `${call[1]} ${call[2] ? 'high' : 'low'}`),
      /** Each new duty told since the last look: the board and the pad. */
      duties: () =>
        service.notePadChange.mock.calls.splice(0).map((call) => `${call[0]} ${call[2]}`),
      end() {
        stop();
        useSimulatorStore.getState().removeBoard('u');
        useElectricalStore.getState().reset();
      },
    };
  }
  const portD = (pm: PinManager, ddr: number, port: number, before: number) =>
    pm.updatePort('PORTD', port, before, undefined, ddr, 0);
  const D2 = 0b0100;

  it("is the board's while the board drives the pad, and the latch of an input is not", () => {
    const { pm, told, end } = wired();
    try {
      portD(pm, D2, D2, 0);
      expect(told()).toEqual(['2 high, driven']);
      // pinMode(INPUT), as the core does it: the direction, then the latch.
      portD(pm, 0, D2, D2);
      expect(told()).toEqual([]);
      portD(pm, 0, 0, D2);
      expect(told()).toEqual(['2 low, not driven']);
      // Driven again, its level is the board's again.
      portD(pm, D2, D2, 0);
      expect(told()).toEqual(['2 high, driven']);
    } finally {
      end();
    }
  });

  it("is the board's by the door of an engine that reports its pads one by one", () => {
    const { pm, told, end } = wired();
    try {
      // What something outside put on a pin that the board never drove.
      pm.triggerPinChange(3, true);
      expect(told()).toEqual(['3 high, not driven']);
      pm.reportPad(3, 'low', 0, 1);
      pm.triggerPinChange(3, false, 'mcu');
      expect(told()).toEqual(['3 low, driven']);
      pm.reportPad(3, 'z', 0, 2);
      pm.triggerPinChange(3, true);
      expect(told()).toEqual(['3 high, not driven']);
    } finally {
      end();
    }
  });

  it('is told of a pad that is taken, at the level it is driven at, edge or no edge', () => {
    const { pm, told, taken, end } = wired();
    try {
      // pinMode(OUTPUT) on a pin that reads LOW: no level moves, and no edge tells of it.
      portD(pm, D2, 0, 0);
      expect(taken()).toEqual(['2 low']);
      expect(told()).toEqual([]);
      // A level of a pad that is driven is an edge, and no take.
      portD(pm, D2, D2, 0);
      expect(taken()).toEqual([]);
      expect(told()).toEqual(['2 high, driven']);
      // Made an input, its latch cleared, and driven again: LOW, where its source is HIGH.
      portD(pm, 0, D2, D2);
      portD(pm, 0, 0, D2);
      expect(taken()).toEqual([]);
      told();
      portD(pm, D2, 0, 0);
      expect(taken()).toEqual(['2 low']);
      expect(told()).toEqual([]);
      // Taken at the other level than its pin has, it is told as that one.
      portD(pm, 0, 0, 0);
      portD(pm, 0, D2, 0);
      portD(pm, D2, D2, D2);
      expect(taken()).toEqual(['2 high']);
    } finally {
      end();
    }
  });

  it('is told of it once by the door of an engine that reports its pads one by one', () => {
    const { pm, taken, end } = wired();
    try {
      // As the Pico's does it: the pad, the level (none moves here), the direction.
      pm.reportPad(3, 'low', 0, 1);
      pm.triggerPinChange(3, false, 'mcu');
      pm.setPinDirection(3, 1);
      expect(taken()).toEqual(['3 low']);
      pm.reportPad(3, 'high', 0, 2);
      pm.triggerPinChange(3, true, 'mcu');
      expect(taken()).toEqual([]);
      pm.setPinDirection(3, 0);
      pm.reportPad(3, 'z', 0, 3);
      expect(taken()).toEqual([]);
      pm.reportPad(3, 'high', 0, 4);
      pm.triggerPinChange(3, true, 'mcu');
      pm.setPinDirection(3, 1);
      expect(taken()).toEqual(['3 high']);
    } finally {
      end();
    }
  });

  it('is told of it by the direction of an engine that reports no pad, at the level of its pin', () => {
    const { pm, taken, end } = wired();
    try {
      pm.setPinDirection(3, 1);
      expect(taken()).toEqual(['3 low']);
      pm.triggerPinChange(3, true, 'mcu');
      // The same direction again, and a pull on a pad that is an output, are no take.
      pm.setPinDirection(3, 1);
      pm.setPinPull(3, 1);
      expect(taken()).toEqual([]);
      // Let go of, moved by something outside, and taken again.
      pm.setPinDirection(3, 0);
      pm.triggerPinChange(3, false);
      expect(taken()).toEqual([]);
      pm.setPinDirection(3, 1);
      expect(taken()).toEqual(['3 low']);
    } finally {
      end();
    }
  });

  it('is told of no take by a pad that was an output when the circuit changed', () => {
    const { pm, taken, end } = wired();
    try {
      pm.setPinDirection(3, 1);
      expect(taken()).toEqual(['3 low']);
      // Every netlist has its own map of the pins, and the connector listens
      // anew at each: to a pad that is an output by then.
      useElectricalStore.setState({ pinNetMap: new Map(useElectricalStore.getState().pinNetMap) });
      pm.setPinPull(3, 1);
      pm.setPinDirection(3, 1);
      expect(taken()).toEqual([]);
    } finally {
      end();
    }
  });

  it('is told of no pad that a timer has, whose duty is its own news', () => {
    const { pm, taken, end } = wired();
    try {
      pm.updatePwm(3, 0.5);
      portD(pm, 0b1000, 0, 0);
      expect(taken()).toEqual([]);
    } finally {
      end();
    }
  });

  it('is told whose duty it is that changed', () => {
    const { pm, duties, end } = wired();
    try {
      pm.updatePwm(3, 0.5);
      pm.updatePwm(3, 0.75);
      expect(duties()).toEqual(['u 3', 'u 3']);
    } finally {
      end();
    }
  });
});

describe('the pins of an ATmega328P, through its registers', () => {
  const [PINB, DDRB, PORTB] = [0x23, 0x24, 0x25];
  const D8 = 1;

  function uno() {
    const { pm, asked } = manager();
    const sim = new AVRSimulator(pm, 'uno');
    sim.loadHex(':00000001FF\n');
    const { cpu } = sim as unknown as {
      cpu: { writeData(addr: number, value: number): void; readData(addr: number): number };
    };
    return {
      pm,
      asked,
      write: (addr: number, value: number) => cpu.writeData(addr, value),
      d8: () => cpu.readData(PINB) & D8,
    };
  }

  it('pinMode(INPUT_PULLUP) on a pin that was an output LOW reads HIGH at once', () => {
    const { pm, write, d8 } = uno();
    write(DDRB, D8);
    expect(d8()).toBe(0);
    // As the core does it: the DDR bit, then the latch.
    write(DDRB, 0);
    write(PORTB, D8);
    expect(outputs(pm)).toEqual([]);
    expect(pm.getPinPull(8)).toBe(1);
    expect(d8()).toBe(1);
  });

  it('an output HIGH whose DDR bit goes to 0 has its pull-up from there, and reads it', () => {
    const { pm, write, d8 } = uno();
    write(PORTB, D8);
    write(DDRB, D8);
    write(DDRB, 0);
    expect(outputs(pm)).toEqual([]);
    expect(pm.getPinPull(8)).toBe(1);
    expect(d8()).toBe(1);
  });

  it('a pin driven, let go of and driven again is an output with the level of its latch', () => {
    const { pm, write, d8 } = uno();
    write(DDRB, D8);
    write(DDRB, 0);
    write(PORTB, D8);
    write(DDRB, D8);
    expect(outputs(pm)).toEqual([8]);
    expect(pm.peekPad(8)?.drive).toBe('high');
    expect(pm.getPinState(8)).toBe(true);
    expect(d8()).toBe(1);
  });
});

describe("a timer's compare unit", () => {
  type Chip = 'uno' | 'mega' | 'tiny85';
  interface Unit {
    pin: number;
    /** The DDR register of the pin's port, and the pin's bit in it. */
    ddr: number;
    bit: number;
    /** A wave of about half on the pin, over 64: [register, value]. */
    timer: Array<[number, number]>;
  }
  const units: Array<[Chip, Unit]> = [
    // OC0A, fast PWM: D6 of an Uno and PB0 of an ATtiny85.
    [
      'uno',
      {
        pin: 6,
        ddr: 0x2a,
        bit: 6,
        timer: [
          [0x47, 127],
          [0x44, 0x83],
          [0x45, 3],
        ],
      },
    ],
    [
      'tiny85',
      {
        pin: 0,
        ddr: 0x37,
        bit: 0,
        timer: [
          [0x49, 127],
          [0x4a, 0x83],
          [0x53, 3],
        ],
      },
    ],
    // OC3A, phase correct to 255: D5 of a Mega.
    [
      'mega',
      {
        pin: 5,
        ddr: 0x2d,
        bit: 3,
        timer: [
          [0x98, 127],
          [0x90, 0x81],
          [0x91, 3],
        ],
      },
    ],
  ];

  it.each(units)('of the %s has its pin only while the pin is an output', (chip, unit) => {
    const pm = new PinManager();
    const sim = new AVRSimulator(pm, chip);
    sim.loadHex(':00000001FF\n');
    const inside = sim as unknown as { cpu: { data: Uint8Array }; pollPwmRegisters(): void };
    const { data } = inside.cpu;
    const duty = () => {
      inside.pollPwmRegisters();
      return pm.getPwmValue(unit.pin);
    };
    for (const [register, value] of unit.timer) data[register] = value;
    // The timer runs with its unit connected, and the pin is an input: no wave on it.
    expect(duty()).toBe(0);
    expect(sim.timerDrives(unit.pin)).toBe(false);
    data[unit.ddr] = 1 << unit.bit; // pinMode(pin, OUTPUT), as analogWrite() does first
    expect(duty()).toBeCloseTo(0.5, 2);
    expect(sim.timerDrives(unit.pin)).toBe(true);
    data[unit.ddr] = 0; // pinMode(pin, INPUT), and the timer runs on
    expect(duty()).toBe(0);
    expect(sim.timerDrives(unit.pin)).toBe(false);
    sim.stop();
  });
});

it('the hook of a page that knows no reasons gets every request', () => {
  const plain = vi.fn();
  setElectricalResolveHook(plain);
  const pm = new PinManager();
  pm.setPinDirection(4, 1);
  expect(plain).toHaveBeenCalledTimes(1);
});
