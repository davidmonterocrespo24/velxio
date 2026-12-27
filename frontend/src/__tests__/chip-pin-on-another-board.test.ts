/**
 * A chip with a pin on another board than the one it lives on leaves the pin of
 * that number on its own board alone, and lives on the board its signals are on.
 *
 * It used to attach to the board of the first wire drawn, and a pin wired to
 * another one moved, or read, the pin of that number there: an inverter with IN
 * on an Uno's 7 and OUT on a Pico's GP4 drove the Uno's 4, and with the wires
 * drawn in the other order read the Pico's GP7.
 *
 * The boards run a real sketch (spi-console.ino) on avr8js and rp2040js. What
 * takes a level to the other board is installed from outside (buses/boardLines).
 */
import { describe, expect, it } from 'vitest';
import { PartSimulationRegistry } from '../simulation/parts/PartSimulationRegistry';
import { boardsBench, type Circuit } from './helpers/boardsBench';

const INVERTER = { wasm: 'fixtures/chipbus/inverter.wasm', pins: ['IN', 'OUT'] };
const UNO = 'arduino-uno';
const PICO = 'raspberry-pi-pico';

const build = boardsBench();

describe('a chip with pins on two boards', () => {
  const inWire: Circuit['wires'][number] = ['A.7', 'inv.IN'];
  const outWire: Circuit['wires'][number] = ['inv.OUT', 'B.GP4'];

  it.each([
    ['the input wired first', [inWire, outWire]],
    ['the output wired first', [outWire, inWire]],
  ] as Array<[string, Circuit['wires']]>)(
    'leaves alone the pins it is not wired to that have the same number: %s',
    async (_name, wires) => {
      const { board } = await build({ boards: [UNO, PICO], chips: [{ id: 'inv', ...INVERTER }], wires });
      const [uno, pico] = [board('A'), board('B')];
      const moved = uno.edges(4); // OUT is on the Pico's 4
      for (const cmd of ['h 7', 'l 7', 'h 7']) await uno.cmd(cmd);
      expect(moved).toEqual([]);
      const read = pico.edges(4); // IN is on the Uno's 7
      for (const cmd of ['h 7', 'l 7', 'h 7']) await pico.cmd(cmd);
      expect(read).toEqual([]);
    },
  );

  // `b` writes MOSI, raises SCK and reads MISO with nothing in between.
  it.each([
    ['the first board', 'A', ['A.7', 'A.8', 'B.GP4'], 'b 13 7 8 A5'],
    ['the second board', 'B', ['B.GP5', 'B.GP4', 'A.3'], 'b 6 5 4 A5'],
  ] as Array<[string, string, Array<`${string}.${string}`>, string]>)(
    'answers with no delay the board that has its input and its output: %s',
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
