/**
 * A chip whose pins go to two or three boards works on each of them.
 *
 * It used to attach to one: the board of the first wire drawn. A pin wired to
 * another board moved the pin of that number on the one it was attached to, so
 * an inverter with IN on an Uno's 7 and OUT on a Pico's GP4 drove the Uno's 4,
 * and with the wires drawn in the other order read the Pico's GP7.
 *
 * The boards here run real sketches (spi-console.ino) on avr8js and rp2040js,
 * and what is asked is what those sketches read.
 */
import { describe, expect, it } from 'vitest';
import { PartSimulationRegistry } from '../simulation/parts/PartSimulationRegistry';
import { getBoardPinManager, useSimulatorStore } from '../store/useSimulatorStore';
import { boardsBench, type Circuit, type Edge } from './helpers/boardsBench';

const INVERTER = { wasm: 'fixtures/chipbus/inverter.wasm', pins: ['IN', 'OUT'] };
const OTHER = 'board-buses/fixtures/chips-other-chips/';
const UNO = 'arduino-uno';
const PICO = 'raspberry-pi-pico';

const build = boardsBench();

describe('a chip with pins on two boards', () => {
  const inWire: Circuit['wires'][number] = ['A.7', 'inv.IN'];
  const outWire: Circuit['wires'][number] = ['inv.OUT', 'B.GP4'];

  it.each([
    ['the input wired first, the Uno started first', [inWire, outWire], 'AB'],
    ['the input wired first, the Pico started first', [inWire, outWire], 'BA'],
    ['the output wired first, the Uno started first', [outWire, inWire], 'AB'],
    ['the output wired first, the Pico started first', [outWire, inWire], 'BA'],
  ] as Array<[string, Circuit['wires'], string]>)('reads one and drives the other: %s', async (_name, wires, start) => {
    const { board } = await build({ boards: [UNO, PICO], chips: [{ id: 'inv', ...INVERTER }], wires, start });
    const [uno, pico] = [board('A'), board('B')];
    await uno.cmd('h 7');
    expect(await pico.cmd('r 4')).toBe('0');
    const wrong = [uno.edges(4), pico.edges(7)];
    for (const [cmd, read] of [['l 7', '1'], ['h 7', '0'], ['l 7', '1']]) {
      await uno.cmd(cmd);
      expect(await pico.cmd('r 4')).toBe(read);
    }
    expect(wrong).toEqual([[], []]);
  });

  it('reads the Pico and drives the Uno', async () => {
    const { board } = await build({
      boards: [UNO, PICO],
      chips: [{ id: 'inv', ...INVERTER }],
      wires: [
        ['A.3', 'inv.OUT'],
        ['B.GP5', 'inv.IN'],
      ],
    });
    for (const [cmd, read] of [['h 5', '0'], ['l 5', '1'], ['h 5', '0']]) {
      await board('B').cmd(cmd);
      expect(await board('A').cmd('r 3')).toBe(read);
    }
  });

  it('drives a pin of each of three boards at once', async () => {
    const { board } = await build({
      boards: [UNO, PICO, UNO],
      chips: [{ id: 'inv', ...INVERTER }],
      wires: [
        ['A.7', 'inv.IN'],
        ['inv.OUT', 'B.GP4'],
        ['inv.OUT', 'C.6'],
        ['inv.OUT', 'A.8'],
      ],
    });
    for (const [cmd, read] of [['h 7', '0'], ['l 7', '1'], ['h 7', '0']]) {
      await board('A').cmd(cmd);
      expect([await board('A').cmd('r 8'), await board('B').cmd('r 4'), await board('C').cmd('r 6')]).toEqual([read, read, read]);
    }
  });
});

describe('the time of a line between two boards', () => {
  it('keeps the edges of two lines as far apart as they were made', async () => {
    const buffer = { wasm: `${OTHER}buffer.wasm`, pins: ['IN', 'OUT'] };
    const { board } = await build({
      boards: [UNO, PICO],
      chips: [
        { id: 'data', ...buffer },
        { id: 'clock', ...buffer },
      ],
      wires: [
        ['A.7', 'data.IN'],
        ['data.OUT', 'B.GP4'],
        ['A.8', 'clock.IN'],
        ['clock.OUT', 'B.GP5'],
      ],
    });
    const [uno, pico] = [board('A'), board('B')];
    await uno.cmd('l 7');
    await uno.cmd('l 8');
    const made = [uno.edges(7), uno.edges(8)];
    const heard = [pico.edges(4), pico.edges(5)];
    await uno.cmd('s 7 8 A5');
    /** Every edge of the lines, by when it came, from the first one on. */
    const told = (lines: Edge[][]) => {
      const all = lines.flatMap((line, i) => line.map(([us, level]) => ({ us, line: i, level })));
      all.sort((a, b) => a.us - b.us);
      return all.map((e) => ({ ...e, us: e.us - all[0].us }));
    };
    const [out, back] = [told(made), told(heard)];
    expect(out.length).toBeGreaterThan(16);
    expect(back.map(({ line, level }) => [line, level])).toEqual(out.map(({ line, level }) => [line, level]));
    expect(Math.max(...back.map((e, i) => Math.abs(e.us - out[i].us)))).toBeLessThan(1);
  });

  // `b` writes MOSI, raises SCK and reads MISO with nothing in between.
  it.each([
    ['the first board', 'A', ['A.7', 'A.8', 'B.GP4'], 'b 13 7 8 A5'],
    ['the second board', 'B', ['B.GP5', 'B.GP4', 'A.3'], 'b 6 5 4 A5'],
  ] as Array<[string, string, Array<`${string}.${string}`>, string]>)(
    'has none between a chip and the board with its input and its output: %s',
    async (_name, letter, [input, output, far], bytes) => {
      const { board } = await build({
        boards: [UNO, PICO],
        chips: [{ id: 'inv', ...INVERTER }],
        wires: [
          [far, 'inv.OUT'],
          [input, 'inv.IN'],
          [output, 'inv.OUT'],
        ],
      });
      expect(await board(letter).cmd(bytes)).toBe('5A');
    },
  );
});

describe('a 74HC595 clocked by one board, with its outputs on another', () => {
  const circuit: Circuit = {
    boards: [UNO, PICO],
    chips: [{ id: 'sr', part: '74hc595' }],
    wires: [
      ['A.11', 'sr.DS'],
      ['A.13', 'sr.SHCP'],
      ['A.9', 'sr.STCP'],
      ...Array.from({ length: 8 }, (_, i): [`${string}.${string}`, `${string}.${string}`] => [`sr.Q${i}`, `B.GP${2 + i}`]),
    ],
  };
  const outputs = 'q 2 3 4 5 6 7 8 9';

  it('takes a shiftOut and latches it', async () => {
    const { board } = await build(circuit);
    for (const byte of ['A5', '3C']) {
      await board('A').cmd('l 9');
      await board('A').cmd(`s 11 13 ${byte}`);
      await board('A').cmd('h 9');
      expect(await board('B').cmd(outputs)).toBe(byte);
    }
  });

  it('takes a byte of the hardware SPI and latches that one', async () => {
    const { board } = await build(circuit);
    await board('A').cmd('l 9');
    await board('A').cmd('t A5');
    await board('A').cmd('h 9');
    // Shifted in and not latched: the latch before it is still A5's.
    await board('A').cmd('t 3C');
    expect(await board('B').cmd(outputs)).toBe('A5');
    await board('A').cmd('l 9');
    await board('A').cmd('h 9');
    expect(await board('B').cmd(outputs)).toBe('3C');
  });
});

describe('an open-drain line over two boards and a chip', () => {
  const circuit: Circuit = {
    boards: [UNO, PICO],
    chips: [
      { id: 'od', wasm: `${OTHER}open-drain.wasm`, pins: ['TRIG', 'IRQ'], pulls: { IRQ: 'up' }, attrs: { idiom: 1 } },
    ],
    wires: [
      ['A.7', 'od.TRIG'],
      ['A.8', 'od.IRQ'],
      ['od.IRQ', 'B.GP4'],
    ],
  };

  it('is low while any end pulls it, and high by the pull-up when none does', async () => {
    const { board } = await build(circuit);
    const [uno, pico] = [board('A'), board('B')];
    const line = async () => [await uno.cmd('r 8'), await pico.cmd('r 4')];
    await uno.cmd('l 7');
    expect(await line()).toEqual(['1', '1']);
    await uno.cmd('h 7'); // the chip pulls it
    expect(await line()).toEqual(['0', '0']);
    await uno.cmd('l 7');
    expect(await line()).toEqual(['1', '1']);
    await pico.cmd('l 4'); // the Pico does
    expect(await uno.cmd('r 8')).toBe('0');
    expect(await line()).toEqual(['0', '1']); // `r 4` is what lets go of it
    expect(await line()).toEqual(['1', '1']);
    await uno.cmd('l 8'); // the Uno does
    expect(await pico.cmd('r 4')).toBe('0');
    expect(await line()).toEqual(['1', '1']);
  });
});

describe('a part on the output of a chip', () => {
  it('hears it on the board the chip lives on, whichever board feeds the part', async () => {
    const heard: boolean[] = [];
    PartSimulationRegistry.register('level-probe', {
      attachEvents: (_element, simulator, pinOf) =>
        simulator.pinManager.onPinChange(pinOf('SIG')!, (_pin, level) => heard.push(level)),
    });
    const { board } = await build({
      boards: [UNO, PICO],
      chips: [{ id: 'inv', ...INVERTER }],
      parts: [{ id: 'probe', part: 'level-probe' }],
      wires: [
        ['probe.GND', 'A.GND'],
        ['probe.SIG', 'inv.OUT'],
        ['inv.IN', 'B.GP5'],
      ],
    });
    heard.length = 0;
    for (const cmd of ['h 5', 'l 5', 'h 5']) await board('B').cmd(cmd);
    expect(heard).toEqual([false, true, false]);
  });
});

describe('a board that stops, starts over or leaves', () => {
  const circuit: Circuit = {
    boards: [UNO, PICO],
    chips: [{ id: 'inv', ...INVERTER }],
    wires: [
      ['A.7', 'inv.IN'],
      ['inv.OUT', 'B.GP4'],
      ['inv.OUT', 'A.8'],
    ],
  };

  it('hears the chip again after a reset of either and another Run', async () => {
    const { board, start } = await build(circuit);
    const [uno, pico] = [board('A'), board('B')];
    await uno.cmd('h 7');
    expect(await pico.cmd('r 4')).toBe('0');
    await uno.cmd('l 7');
    expect(await pico.cmd('r 4')).toBe('1');
    useSimulatorStore.getState().resetBoard(pico.id);
    start('B');
    expect(await pico.cmd('r 4')).toBe('1');
    useSimulatorStore.getState().resetBoard(uno.id);
    start('A');
    await uno.cmd('h 7');
    expect(await pico.cmd('r 4')).toBe('0');
  });

  it('has the level of a chip that lives on another board from its first instruction', async () => {
    const { board, start } = await build({
      ...circuit,
      wires: [
        ['B.GP5', 'inv.IN'],
        ['inv.OUT', 'B.GP4'],
        ['inv.OUT', 'A.3'],
      ],
    });
    const uno = board('A');
    await board('B').cmd('l 5');
    expect(await uno.cmd('r 3')).toBe('1');
    useSimulatorStore.getState().resetBoard(uno.id);
    start('A');
    expect(await uno.cmd('r 3')).toBe('1');
  });

  it('leaves the chip to the other one when it is removed', async () => {
    const { board, frames } = await build(circuit);
    const [uno, pico] = [board('A'), board('B')];
    await uno.cmd('h 7');
    expect(await uno.cmd('r 8')).toBe('0');
    useSimulatorStore.getState().removeBoard(pico.id);
    await frames(2);
    expect(getBoardPinManager(pico.id)).toBeUndefined();
    await uno.cmd('l 7');
    expect(await uno.cmd('r 8')).toBe('1');
  });
});
