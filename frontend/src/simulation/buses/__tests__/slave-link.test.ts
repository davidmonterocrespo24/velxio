/**
 * slaveLink: a board that is the slave of another is run on to each event of
 * its master's bus. Both clocks are plain numbers here.
 */
import { describe, expect, it, vi } from 'vitest';

import { I2cSlaveLink, SlaveTime, SpiSlaveLink } from '../slaveLink';
import type { GuestClock, I2cPeripheralPort, SpiPeripheralPort } from '../types';

const HZ = 1_000_000;

/** A master that stands at a cycle of its 1 MHz, and a slave that notes every time it is run. */
function boards() {
  const master = { cycle: 1000, hz: HZ };
  const clock: GuestClock = {
    now: () => master.cycle,
    clockHz: () => master.hz,
    scheduleEdge: () => {},
    at: () => () => {},
  };
  const slave = { at: 0, runs: [] as number[] };
  const guest = {
    seconds: () => slave.at,
    run: (seconds: number) => {
      slave.runs.push(Math.round(seconds * 1e9) / 1e3); // us
      slave.at += seconds;
    },
  };
  return { master, slave, guest, time: new SlaveTime(clock, guest) };
}

describe('SlaveTime', () => {
  it('runs the slave for the time its master took since the last event', () => {
    const { master, slave, time } = boards();
    time.catchUp(); // the first event says where the two stand
    master.cycle += 20;
    time.catchUp();
    master.cycle += 300;
    time.catchUp();
    time.catchUp(); // and nothing for two at the same moment
    expect(slave.runs).toEqual([20, 300]);
  });

  it('counts what the slave ran by itself, and gives the next event its whole time again', () => {
    const { master, slave, time } = boards();
    time.catchUp();
    slave.at += 0.016; // a frame of its own
    master.cycle += 10_000;
    time.catchUp();
    expect(slave.runs).toEqual([]);
    master.cycle += 5; // between two bytes of a transaction
    time.catchUp();
    expect(slave.runs).toEqual([5]);
    slave.at += 0.016;
    master.cycle += 16_250;
    time.catchUp();
    expect(slave.runs).toEqual([5, 250]);
  });

  it('takes the frames of a block one after the other, whatever the clock says', () => {
    const { master, slave, time } = boards();
    time.catchUp();
    for (let i = 0; i < 4; i++) {
      time.catchUp();
      slave.at += 8e-6; // the frame itself
      time.passed(8e-6);
    }
    expect(slave.runs).toEqual([]);
    master.cycle += 32 + 7; // the block, and a pause after it
    time.catchUp();
    expect(slave.runs).toEqual([7]);
  });

  it('gives no more than 50 ms to a slave that stood still for longer', () => {
    const { master, slave, time } = boards();
    time.catchUp();
    master.cycle += 3 * HZ;
    time.catchUp();
    expect(slave.runs).toEqual([50_000]);
  });

  it('starts over when either board does, and with a clock that cannot be read', () => {
    const { master, slave, time } = boards();
    time.catchUp();
    master.cycle = 40; // reset
    time.catchUp();
    master.cycle += 10;
    time.catchUp();
    expect(slave.runs).toEqual([10]);
    slave.at = 0;
    master.cycle += 10;
    time.catchUp();
    master.hz = 0;
    master.cycle += 10;
    time.catchUp();
    expect(slave.runs).toEqual([10]);
    time.reset();
    master.hz = HZ;
    master.cycle += 10;
    time.catchUp();
    expect(slave.runs).toEqual([10]);
  });

  it('knows how far ahead the slave is, until its own frames take it too far', () => {
    const { master, slave, time } = boards();
    expect(time.ahead()).toBeNull(); // no event yet
    time.catchUp();
    expect(time.ahead()).toBe(0);
    slave.at += 0.016;
    expect(time.ahead()).toBeCloseTo(0.016, 9);
    master.cycle += 6000;
    expect(time.ahead()).toBeCloseTo(0.01, 9);
    master.cycle += 20_000; // behind: a level it makes lands at once
    expect(time.ahead()).toBe(0);
    slave.at += 0.1;
    expect(time.ahead()).toBeNull();
  });
});

/** An SPI slave port that notes what it is asked, and answers each frame with the number in `answer`. */
function spiPort(over: Partial<SpiPeripheralPort> = {}) {
  const calls: string[] = [];
  const port = {
    answer: 0xa5 as number | null,
    pins: { sck: 1, mosi: 2, miso: 3, ss: 4 },
    guest: { seconds: () => 0, run: () => {} },
    onChange: () => {},
    config: () => ({ enabled: true }),
    exchange: (mosi: number, bits: number, seconds: number): number | null => {
      calls.push(`${mosi.toString(16)}/${bits} in ${+(seconds * 1e6).toFixed(3)}us`);
      return port.answer;
    },
    peek: (): number | null => port.answer,
    deselect: () => void calls.push('deselect'),
    ...over,
  };
  return { port, calls };
}

describe('SpiSlaveLink', () => {
  it('gives a frame the time its bits take at the clock of the master', () => {
    const { time } = boards();
    const { port, calls } = spiPort();
    let hz = 2_000_000;
    const link = new SpiSlaveLink(port, time, { hz: () => hz, mosi: true });
    expect(link.transfer(0x3c, 8)).toBe(0xa5);
    link.transfer(0x1234, 16);
    hz = 0; // bit by bit: it has gone by
    link.transfer(0x3c, 8);
    expect(calls).toEqual(['3c/8 in 4us', '1234/16 in 8us', '3c/8 in 0us']);
  });

  it('runs the slave on in the pause between two frames', () => {
    const { master, slave, guest, time } = boards();
    const { port } = spiPort({
      guest,
      exchange: (_mosi, _bits, seconds) => {
        slave.at += seconds;
        return 0;
      },
    });
    const link = new SpiSlaveLink(port, time, { hz: () => 1_000_000, mosi: true });
    link.select();
    link.transfer(1, 8);
    master.cycle += 8 + 20;
    link.transfer(2, 8);
    master.cycle += 8 + 3;
    link.deselect();
    expect(slave.runs).toEqual([20, 3]);
  });

  it('turns the bits round for a slave set up to send the lowest one first', () => {
    const { time } = boards();
    const { port, calls } = spiPort();
    const link = new SpiSlaveLink(port, time, { hz: () => 0, mosi: true, lsbFirst: true });
    port.answer = 0x80;
    expect(link.transfer(0x01, 8)).toBe(0x01);
    expect(link.peekMiso()).toBe(0x01);
    expect(calls).toEqual(['80/8 in 0us']);
  });

  it('hears ones with no wire on MOSI, and says nothing when the slave leaves MISO alone', () => {
    const { time } = boards();
    const { port, calls } = spiPort();
    const link = new SpiSlaveLink(port, time, { hz: () => 0, mosi: false });
    port.answer = null;
    expect(link.transfer(0x12, 8)).toBeNull();
    expect(link.transfer(0x12, 16)).toBeNull();
    expect(link.peekMiso()).toBeNull();
    expect(calls).toEqual(['ff/8 in 0us', 'ffff/16 in 0us']);
  });

  it('moves the SS pad of the slave with the select, when the slave has caught up', () => {
    const { master, slave, guest, time } = boards();
    const { port } = spiPort({ guest });
    const seen: string[] = [];
    const ss = (level: boolean) => seen.push(`${level} at ${Math.round(slave.at * 1e6)}`);
    const link = new SpiSlaveLink(port, time, { hz: () => 0, mosi: true, ss });
    link.select();
    master.cycle += 90;
    link.deselect();
    expect(seen).toEqual(['false at 0', 'true at 90']);
  });
});

it('I2cSlaveLink runs the slave on before each event of the transaction', () => {
  const { master, slave, guest, time } = boards();
  const target = {
    start: vi.fn(() => true),
    write: vi.fn(() => true),
    read: vi.fn(() => 7),
    stop: vi.fn(),
  };
  const port: I2cPeripheralPort = {
    pins: { sda: 1, scl: 2 },
    guest,
    target,
    addresses: () => [8],
    onChange: () => {},
  };
  const link = new I2cSlaveLink(port, time);
  expect(link.start(8, false)).toBe(true);
  master.cycle += 90;
  expect(link.write(5)).toBe(true);
  master.cycle += 90;
  link.stop();
  master.cycle += 2000; // delay(2): the slave works on what it was asked
  expect(link.start(8, true)).toBe(true);
  expect(link.read()).toBe(7);
  expect(slave.runs).toEqual([90, 90, 2000]);
  expect(target.write).toHaveBeenCalledWith(5);
});
