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
  const slave = {
    at: 0,
    runs: [] as number[],
    run: (seconds: number) => {
      slave.runs.push(Math.round(seconds * 1e9) / 1e3); // us
      slave.at += seconds;
    },
  };
  const guest = { seconds: () => slave.at, run: (seconds: number) => slave.run(seconds) };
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

  it('has what a run went past its end taken off the next one', () => {
    const { master, slave, time } = boards();
    const run = slave.run;
    slave.run = (seconds) => run(seconds + 2e-6); // the last instruction
    time.catchUp();
    for (let i = 0; i < 4; i++) {
      master.cycle += 20;
      time.follow();
    }
    expect(slave.at).toBeCloseTo(82e-6, 9);
    expect(slave.runs).toEqual([22, 20, 20, 20]);
  });

  it('has its master wait for as long as an answer took it, and has gained nothing by it', () => {
    const { master, slave, time } = boards();
    time.follow();
    const answer = (us: number) => time.answer(() => void (slave.at += us * 1e-6));
    answer(30);
    expect(time.holds()).toBe(true);
    master.cycle += 10;
    time.catchUp(); // a level of the master's on another wire
    master.cycle += 10;
    time.follow();
    expect([time.holds(), slave.runs]).toEqual([true, []]);
    expect(time.lands()).toBeCloseTo(60e-6, 9);
    master.cycle += 10;
    expect(time.holds()).toBe(false);
    master.cycle += 5;
    time.follow();
    expect(slave.runs).toEqual([5]);
    // One that cannot wait goes on, and is owed 50 ms at the most when the next comes
    for (let i = 0; i < 3; i++) answer(40_000);
    master.cycle += 89_990;
    expect(time.holds()).toBe(true);
    master.cycle += 10;
    expect(time.holds()).toBe(false);
  });

  it('leaves a slave that is ahead where it is until its master gets there, but for an event', () => {
    const { master, slave, time } = boards();
    time.catchUp();
    slave.at += 70e-6; // its interrupt, after that event
    for (let i = 0; i < 5; i++) {
      master.cycle += 20;
      time.follow();
    }
    expect(slave.runs).toEqual([10, 20]);
    slave.at += 0.016;
    master.cycle += 20;
    time.follow();
    expect(slave.runs).toEqual([10, 20]);
    time.catchUp(); // the two stand together again
    master.cycle += 20;
    time.follow();
    expect(slave.runs).toEqual([10, 20, 20]);
  });

  it('does not make up for what a slave did not run, held or busy', () => {
    const { master, slave, time } = boards();
    const { run } = slave;
    time.catchUp();
    slave.run = () => {};
    for (let i = 0; i < 100; i++) {
      master.cycle += 20;
      time.follow();
    }
    slave.run = run;
    master.cycle += 20;
    time.follow();
    expect(slave.runs).toEqual([20]);
  });

  it('says when a level of the slave lands: as late as any, however far the master has gone on', () => {
    const { master, slave, time } = boards();
    time.catchUp();
    expect(time.lands()).toBeNull(); // a master that does not take it along: nothing to tell by
    time.follow();
    // The master runs 40 us, then the slave: it makes a level every 10 us.
    for (let slice = 0; slice < 3; slice++) {
      master.cycle += 40;
      slave.run = () => {
        for (let i = 0; i < 4; i++) {
          slave.at += 10e-6;
          expect(master.cycle / HZ + time.lands()! - slave.at).toBeCloseTo(0.001 + 50e-6, 9);
        }
      };
      time.follow();
    }
    slave.at += 0.016; // a frame of its own
    expect(time.lands()).toBeCloseTo(0.01605, 9);
    slave.at += 0.1;
    expect(time.lands()).toBeNull();
  });
});

describe('a frame of the slave', () => {
  const us = (seconds: number | null) => (seconds === null ? null : Math.round(seconds * 1e6));

  it('goes to where its master is, and no further', () => {
    const { master, slave, time } = boards();
    expect(time.left()).toBeNull(); // nothing between them yet
    time.catchUp();
    master.cycle += 700;
    expect(us(time.left())).toBe(700);
    slave.at += 700e-6;
    master.cycle += 40;
    expect(us(time.left())).toBe(40);
    slave.at += 90e-6; // its interrupt ran on
    expect(us(time.left())).toBe(0);
  });

  it('is of 50 ms at the most, and what the slave did not run it does not make up for', () => {
    const { master, slave, time } = boards();
    time.catchUp();
    master.cycle += 3 * HZ; // the tab was hidden, say, and the master in a worker went on
    expect(us(time.left())).toBe(50_000);
    slave.at += 0.05;
    expect(us(time.left())).toBe(0);
    master.cycle += 16_000;
    expect(us(time.left())).toBe(16_000);
  });

  it('is its own beside a master that is stopped, and not beside one that is held for a moment', () => {
    const { master, slave, time } = boards();
    time.catchUp();
    master.cycle += 100;
    for (let i = 0; i < 10; i++) expect(us(time.left())).toBe(100);
    expect(time.left()).toBeNull();
    slave.at += 3;
    master.cycle += 20; // it runs again
    expect(time.left()).toBeNull();
    time.catchUp(); // and here they stand together
    master.cycle += 20;
    expect(us(time.left())).toBe(20);
    expect(slave.runs).toEqual([]);
  });
});

describe("two boards that are each other's slaves", () => {
  function pair() {
    const board = () => {
      const time = { at: 0.001, runs: [] as number[] };
      const clock: GuestClock = {
        now: () => time.at * HZ,
        clockHz: () => HZ,
        scheduleEdge: () => {},
        at: () => () => {},
      };
      const guest = {
        seconds: () => time.at,
        run: (seconds: number) => {
          time.runs.push(Math.round(seconds * 1e6));
          time.at += seconds;
        },
      };
      return Object.assign(time, { clock, guest });
    };
    const [a, b] = [board(), board()];
    const [ab, ba] = [new SlaveTime(a.clock, b.guest), new SlaveTime(b.clock, a.guest)];
    ab.tie(ba);
    ab.follow();
    return { a, b, ab, ba };
  }

  it('stand to each other as the last event left them, whichever of the two had it', () => {
    const { a, b, ab, ba } = pair();
    b.at += 100e-6; // its interrupt ran on
    ab.catchUp(); // the event finds it there
    ba.follow();
    expect([a.runs, b.runs]).toEqual([[], []]);
    b.at += 20e-6;
    ba.follow();
    expect([a.runs, b.runs]).toEqual([[20], []]);
    // Two frames that a handed over at once: b has had them, and a has them to come
    for (let i = 0; i < 2; i++) {
      ab.catchUp();
      b.at += 8e-6;
      ab.passed(8e-6);
    }
    ba.catchUp();
    expect([a.runs, b.runs]).toEqual([[20, 16], []]);
    ab.answer(() => void (b.at += 30e-6));
    ba.catchUp();
    expect([a.runs, b.runs]).toEqual([[20, 16, 30], []]);
    expect(ab.holds()).toBe(false);
  });

  it('catch up by little steps, and no further than an event of their own', () => {
    const { a, b, ab, ba } = pair();
    a.at += 170e-6;
    ab.follow();
    expect(b.runs).toEqual([50, 50, 50, 20]);
    const { run } = b.guest;
    b.guest.run = (seconds) => {
      run(seconds);
      if (b.runs.length === 6) ba.catchUp();
    };
    a.at += 500e-6;
    ab.follow();
    expect(b.runs.slice(4)).toEqual([50, 50]);
    ab.follow(); // that event was where a is
    expect([a.runs, b.runs.length]).toEqual([[], 6]);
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
    holds: vi.fn(() => false),
    boardReset: vi.fn(),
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
  // SCL held low, and let go once the slave has gone on
  target.holds.mockReturnValueOnce(true);
  expect(link.holds(90e-6)).toBe(true);
  master.cycle += 10;
  expect(link.holds(90e-6)).toBe(false);
  expect(target.holds).toHaveBeenLastCalledWith(90e-6);
  expect(slave.runs).toEqual([90, 90, 2000, 10]);
});
