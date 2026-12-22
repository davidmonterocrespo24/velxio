/**
 * Whose level a MISO pad has around a software SPI bus. A chip drives the line
 * while it is selected and has something to say, and is off it otherwise: the
 * pad is then the circuit's or its own pull's again, though nobody pushes that
 * level a second time (connectDigitalInputsToMcu pushes a level when it changes).
 *
 * The board pins are the real PinManager, and the guest's input register is
 * what the last injection (driveInput) put there.
 */
import { afterEach, describe, expect, it } from 'vitest';
import { BusRegistry } from '../registry';
import { boardPinsFromPinManager, inputDoors } from '../boardPins';
import { PinManager } from '../../PinManager';
import { resetBusNets, setCircuitLevels } from '../../customChips/busNets';
import type { NetResolver, SpiDevice, SpiDeviceDescriptor } from '../types';

const [SCK, MOSI, MISO, CS] = [13, 11, 12, 10];
const LEGS: Record<string, number> = { SCK, MOSI, MISO, CS };

const resolver: NetResolver = {
  resolve: (ref) => ({
    kind: 'board',
    boardId: 'uno',
    pin: ref.kind === 'board' ? ref.pin : LEGS[ref.pinName],
  }),
  boardKind: () => 'test-uno-soft-spi',
  boards: () => ['uno'],
};

function board() {
  const pm = new PinManager();
  const input = new Map<number, boolean>();
  const sim = {
    pinManager: pm,
    setPinState: (pin: number, level: boolean) => {
      input.set(pin, level);
      pm.triggerPinChange(pin, level, 'external');
    },
    releasePinState: (pin: number) => {
      const { pull } = pm.getPad(pin);
      if (pull !== 0) sim.setPinState(pin, pull === 1);
    },
  };
  let injected = 0;
  const doors = inputDoors(sim);
  const reg = new BusRegistry();
  reg.setResolver(resolver);
  reg.bindEngine('uno', {
    pins: {
      ...boardPinsFromPinManager(pm),
      ...doors,
      driveInput: (pin, level) => {
        injected++;
        doors.driveInput(pin, level);
      },
    },
    spi: [],
  });
  const write = (pin: number, level: boolean) => pm.triggerPinChange(pin, level, 'mcu');
  write(CS, true);
  write(SCK, false);
  return {
    miso: () => input.get(MISO),
    /** How many levels the bus has put on the board's pads. */
    injected: () => injected,
    select: () => write(CS, false),
    deselect: () => write(CS, true),
    clock: (bits: number) => {
      for (let i = 0; i < bits; i++) {
        write(SCK, true);
        write(SCK, false);
      }
    },
    /** A solve with another level on the pad, as the connector tells it: to the nets, and to the guest. */
    circuit: (level: boolean) => {
      setCircuitLevels(pm, new Map([[MISO, level]]));
      sim.setPinState(MISO, level);
    },
    pull: (pull: 0 | 1 | 2) => pm.reportPad(MISO, 'z', pull, 0),
    chip: (device: SpiDevice, desc: Partial<SpiDeviceDescriptor> = {}) =>
      reg.attachSpi(
        { owner: 'chip', pins: { sck: 'SCK', mosi: 'MOSI', miso: 'MISO', cs: 'CS' }, ...desc },
        device,
      ),
  };
}

/** A chip that sends these bytes over and over, null for one it is off the line in. */
function sends(...bytes: Array<number | null>): SpiDevice {
  let at = 0;
  return {
    select: () => (at = 0),
    transfer: () => bytes[at++ % bytes.length],
    peekMiso: () => bytes[at % bytes.length],
  };
}

afterEach(() => resetBusNets());

describe('the MISO pad of a software SPI bus', () => {
  it('is not touched by a selected chip that drives nothing', () => {
    const b = board();
    b.chip(sends(null));
    b.circuit(false);
    b.select();
    expect(b.miso()).toBe(false);
    b.clock(8);
    expect(b.miso()).toBe(false);
    b.deselect();
    expect(b.miso()).toBe(false);
    expect(b.injected()).toBe(0);
  });

  it.each([false, true])('goes back to the level of the circuit at the deselect (%s)', (level) => {
    const b = board();
    b.chip(sends(level ? 0x00 : 0xff));
    b.circuit(level);
    b.select();
    b.clock(3);
    expect(b.miso()).toBe(!level);
    b.deselect();
    expect(b.miso()).toBe(level);
  });

  it('is the circuit of now that has it back, not the one of before', () => {
    const b = board();
    b.chip(sends(0xff));
    b.circuit(true);
    b.select();
    b.circuit(false);
    b.clock(1);
    expect(b.miso()).toBe(true);
    b.deselect();
    expect(b.miso()).toBe(false);
  });

  it.each([
    ['up', 1, true],
    ['down', 2, false],
  ] as const)('with no circuit on it, is at the level of its own pull (%s)', (_name, pull, level) => {
    const b = board();
    b.chip(sends(level ? 0x00 : 0xff));
    b.pull(pull);
    b.select();
    expect(b.miso()).toBe(!level);
    b.deselect();
    expect(b.miso()).toBe(level);
  });

  it('is let go of in the middle of a transaction too, and taken again', () => {
    const b = board();
    b.chip(sends(null, 0xff));
    b.circuit(false);
    b.select();
    const levels = [];
    for (let byte = 0; byte < 4; byte++) {
      // the edge that shifts the first bit of a byte out is the last of the byte before
      levels.push(b.miso());
      b.clock(8);
    }
    expect(levels).toEqual([false, true, false, true]);
  });

  it('has nothing on it at the select of a chip that shifts first (CPHA 1)', () => {
    const b = board();
    b.chip(sends(0xff), { modes: [1] });
    b.circuit(false);
    b.select();
    expect(b.miso()).toBe(false);
    b.clock(1);
    expect(b.miso()).toBe(true);
    b.deselect();
    expect(b.miso()).toBe(false);
  });

  it('is let go of when a selected chip leaves the board', () => {
    const b = board();
    const chip = b.chip(sends(0xff));
    b.circuit(false);
    b.select();
    expect(b.miso()).toBe(true);
    chip.dispose();
    expect(b.miso()).toBe(false);
  });
});
