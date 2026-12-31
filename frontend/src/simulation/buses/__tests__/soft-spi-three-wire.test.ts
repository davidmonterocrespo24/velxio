/**
 * A three-wire chip and its dummy clock on a software SPI bus.
 *
 * A display controller wired SDA-only (an ST7789 or an ILI9342C with no SDO
 * leg on the board) listens and answers on one data line: the master clocks
 * the command out, turns its pad into an input and clocks the answer in. After
 * RDDID (0x04) the controller lets one clock go by before the first bit of its
 * id. A vendor library that reads the id by toggling GPIOs (M5GFX 0.3's board
 * detection) meets all of that on the wire, bit by bit:
 *
 *   CS low; D/C low; 8 clocks with the command on the line; D/C high; the data
 *   pad to input; 1 clock; then, per bit: read the pad, SCK high, SCK low.
 *
 * The board pins are the real PinManager, and the guest's input register is
 * what the last injection (driveInput) put there.
 */
import { afterEach, describe, expect, it } from 'vitest';
import { BusRegistry } from '../registry';
import { boardPinsFromPinManager, inputDoors } from '../boardPins';
import { PinManager } from '../../PinManager';
import { resetBusNets } from '../../customChips/busNets';
import type { NetResolver, SpiDevice } from '../types';

const [SCK, SDA, CS] = [18, 23, 14];
const LEGS: Record<string, number> = { SCK, MOSI: SDA, CS };
const RDDID = 0x04;

const resolver: NetResolver = {
  resolve: (ref) => ({
    kind: 'board',
    boardId: 'board',
    pin: ref.kind === 'board' ? ref.pin : LEGS[ref.pinName],
  }),
  boardKind: () => 'test-soft-spi-three-wire',
  boards: () => ['board'],
};

/** A panel that answers `id` to RDDID after `dummy` clocks, and nothing else. */
function panel(id: number[], dummy: number): SpiDevice & { heard: number[] } {
  let reading = false;
  let due = 0;
  let at = 0;
  const heard: number[] = [];
  return {
    heard,
    deselect: () => {
      reading = false;
      due = 0;
    },
    transfer: (mosi) => {
      heard.push(mosi);
      if (!reading) {
        reading = mosi === RDDID;
        due = reading ? dummy : 0;
        at = 0;
        return null;
      }
      due = 0;
      return id[at++ % id.length];
    },
    peekMiso: () => (reading ? id[at % id.length] : null),
    readDummyBits: () => due,
  };
}

function board(device: SpiDevice) {
  const pm = new PinManager();
  const input = new Map<number, boolean>();
  const sim = {
    pinManager: pm,
    setPinState: (pin: number, level: boolean) => {
      input.set(pin, level);
      pm.triggerPinChange(pin, level, 'external');
    },
    releasePinState: (pin: number) => {
      input.delete(pin);
    },
  };
  let injected = 0;
  const doors = inputDoors(sim);
  const reg = new BusRegistry();
  reg.setResolver(resolver);
  reg.bindEngine('board', {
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
  reg.attachSpi({ owner: 'panel', pins: { sck: 'SCK', mosi: 'MOSI', cs: 'CS' }, dataOut: 'mosi' }, device);
  const write = (pin: number, level: boolean) => pm.triggerPinChange(pin, level, 'mcu');
  write(CS, true);
  write(SCK, false);
  const clock = () => {
    write(SCK, true);
    write(SCK, false);
  };
  return {
    injected: () => injected,
    /** What the program reads on the data pad: the chip's bit, or the idle 1 of a line nobody holds. */
    sda: () => input.get(SDA) ?? true,
    select: () => write(CS, false),
    deselect: () => write(CS, true),
    /** The master shifts a byte out on the data line, most significant bit first. */
    send: (byte: number) => {
      for (let bit = 7; bit >= 0; bit--) {
        write(SDA, ((byte >> bit) & 1) === 1);
        clock();
      }
    },
    clock,
    /** The master's pad is an input now: it samples each bit ahead of the rising edge. */
    read: (bytes: number) => {
      const out: number[] = [];
      for (let n = 0; n < bytes; n++) {
        let byte = 0;
        for (let bit = 7; bit >= 0; bit--) {
          if (input.get(SDA) ?? true) byte |= 1 << bit;
          clock();
        }
        out.push(byte);
      }
      return out;
    },
  };
}

afterEach(() => resetBusNets());

describe('a three-wire chip on a software SPI bus', () => {
  it('answers on its one data line, after the dummy clock of the read command', () => {
    const chip = panel([0xe3, 0x00, 0x93], 1);
    const b = board(chip);
    b.select();
    b.send(RDDID);
    expect(chip.heard, 'the command reached the chip').toEqual([RDDID]);
    b.clock(); // the dummy clock
    expect(b.read(3)).toEqual([0xe3, 0x00, 0x93]);
    b.deselect();
  });

  it('leaves the line alone while the master writes, and through the dummy clock', () => {
    const b = board(panel([0x00], 1));
    b.select();
    b.send(RDDID);
    expect(b.injected(), 'nothing was put on the line during the command').toBe(0);
    expect(b.sda(), 'nor at the end of it: the dummy clock comes first').toBe(true);
    b.clock();
    expect(b.sda(), 'the first bit of the answer is on the line after the dummy clock').toBe(false);
  });

  it('answers on the next clock when the chip has no dummy clock', () => {
    const b = board(panel([0x85, 0x52], 0));
    b.select();
    b.send(RDDID);
    expect(b.read(2)).toEqual([0x85, 0x52]);
  });

  it('lets go of the line at the deselect, and says nothing to a write that follows', () => {
    const chip = panel([0x00], 1);
    const b = board(chip);
    b.select();
    b.send(RDDID);
    b.clock();
    expect(b.sda()).toBe(false);
    b.deselect();
    expect(b.sda(), 'the line is nobody\'s again').toBe(true);
    const before = b.injected();
    b.select();
    b.send(0x2c);
    b.send(0xff);
    expect(b.injected(), 'a write is not answered').toBe(before);
    expect(chip.heard).toEqual([RDDID, 0x2c, 0xff]);
  });
});
