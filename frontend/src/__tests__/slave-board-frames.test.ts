/**
 * Two Unos in the app, one the SPI or I2C slave of the other: the real store,
 * wires, interconnect and frame loops. A whole transaction of the master's goes
 * by in one of its frames, so the bus has to run the slave on in the middle of
 * it. Transactions of several bytes, a line beside the bus and two boards that
 * are each other's slaves are the overlay's to test
 * (pro boards/__tests__/slave-board-transactions.test.ts), where the images of
 * the sketches are.
 */
import { afterEach, describe, expect, it } from 'vitest';

import type { AVRSimulator } from '../simulation/AVRSimulator';
import { getBoardSimulator, useSimulatorStore } from '../store/useSimulatorStore';
import { unoPairs } from './helpers/unoPairs';

const { pair, show, notes } = unoPairs();
const BUS = ['13', '12', '11'];

/** `sent=n back=m` of the master: the slave answers each byte + 100 with the next one. */
const rounds = (out: string) =>
  [...out.matchAll(/^sent=(\d+) back=(\d+)\r$/gm)].map((m) => m.slice(1).map(Number));

describe('an Uno as the SPI slave of another, frame by frame', () => {
  it('answers each byte with the next one, and is not run faster than the screen for it', async () => {
    const { master, slave } = await pair('spi_slave_master', 'spi_slave_responder', [...BUS, '10']);
    await show(10);
    const before = slave.sim.getCurrentCycles();
    await show(25);
    const ms = (slave.sim.getCurrentCycles() - before) / 16_000;
    expect(ms).toBeGreaterThan(395);
    expect(ms).toBeLessThan(416); // a frame over, at most
    const all = rounds(master.out());
    expect(all.length).toBeGreaterThan(50);
    for (const [sent, back] of all.slice(1)) expect(back).toBe((sent - 1 + 100) & 0xff);
    expect(notes).toEqual([]);
  });

  it('is selected through a resistor', async () => {
    const { master } = await pair('spi_slave_master', 'spi_slave_responder', BUS, {
      part: 'resistor',
      to: 'master',
      pin: '10',
    });
    await show(20);
    expect(notes).toEqual([]);
    expect(master.out()).toMatch(/sent=5 back=104/);
  });

  it.each([
    ['unwired', undefined],
    ['tied to a supply', { to: 'slave', pin: '5V' } as const],
  ])('is never selected with its SS %s, and its monitor says so', async (_what, ss) => {
    const { master, slave } = await pair('spi_slave_master', 'spi_slave_responder', BUS, ss);
    await show(20);
    expect(notes.map((n) => [n.code, n.boardId])).toEqual([['spi-cs-floating', slave.id]]);
    expect(notes[0].message).toMatch(/SPI slave.*its SS is wired to no pin/);
    expect(new Set(rounds(master.out()).map(([, back]) => back))).toEqual(new Set([255]));
    expect(slave.out()).not.toMatch(/got=/);
  });

  it.each([
    ['a wire', undefined],
    ['a resistor', 'resistor'],
  ] as const)('is always selected with its SS tied to ground by %s', async (_what, part) => {
    const ss = { part, to: 'slave', pin: 'GND' } as const;
    const { master, slave } = await pair('spi_slave_master', 'spi_slave_responder', BUS, ss);
    await show(20);
    expect(notes).toEqual([]);
    expect(master.out()).toMatch(/sent=5 back=104/);
    expect(slave.out()).toMatch(/got=5 n=5/);
  });
});

describe('an Uno that is the slave of another, on a host that is too slow', () => {
  afterEach(() => (getBoardSimulator('arduino-uno') as AVRSimulator).setSpeed(1)); // the store keeps it

  const cycles = ({ sim }: { sim: { getCurrentCycles(): number } }) => sim.getCurrentCycles();

  it('keeps to the pace of its master, and to its own once that is stopped', async () => {
    const { master, slave } = await pair('i2c_slave_master', 'i2c_slave_responder', ['A4', 'A5']);
    await show(10);
    master.sim.setSpeed(0.25); // what the host has left for it
    const [m, s] = [cycles(master), cycles(slave)];
    await show(60);
    const ran = (cycles(slave) - s) / 16_000;
    expect((cycles(master) - m) / 16_000).toBeCloseTo((60 * 16) / 4, -1);
    expect(Math.abs(ran - (60 * 16) / 4)).toBeLessThan(17); // a frame, at most
    const errors = [...master.out().matchAll(/ err=(\d+) got=(\d+)/g)].map((r) =>
      r.slice(1).join(),
    );
    expect(new Set(errors)).toEqual(new Set(['0,2']));

    useSimulatorStore.getState().stopBoard(master.id);
    await show(10); // held for a moment, for all it knows
    const alone = cycles(slave);
    await show(30);
    expect((cycles(slave) - alone) / 16_000).toBeCloseTo(30 * 16, -1);
  });
});

describe('an Uno as the I2C slave of another, frame by frame', () => {
  it('has worked out its answer to a write when the read comes', async () => {
    const { master } = await pair('i2c_slave_master', 'i2c_slave_responder', ['A4', 'A5']);
    await show(20);
    const line = /^n=(\d+) err=(\d+) got=(\d+) a=(-?\d+) b=(-?\d+)\r$/gm;
    const all = [...master.out().matchAll(line)].map((m) => m.slice(1).map(Number));
    expect(all.length).toBeGreaterThan(10);
    for (const [n, err, got, sum, writes] of all) {
      expect([err, got, sum, writes]).toEqual([0, 2, (3 * n + 3) & 0xff, n]);
    }
    expect(notes).toEqual([]);
  });

  it('answers while its program waits for a conversion the circuit is still being solved for', async () => {
    const { master, slave } = await pair('i2c_slave_master', 'i2c_slave_responder', ['A4', 'A5']);
    await show(10);
    for (let i = 0; i < 5; i++) {
      const release = slave.sim.holdGuest();
      await show(1);
      release();
      await show(2);
    }
    const all = [...master.out().matchAll(/ err=(\d+) got=(\d+)/g)].map((m) => m.slice(1).join());
    expect(all.length).toBeGreaterThan(20);
    expect(new Set(all)).toEqual(new Set(['0,2']));
  });
});
