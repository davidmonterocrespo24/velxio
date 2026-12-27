/**
 * The interconnect links the pads of one line, whatever makes them one: a wire
 * from board to board, a breadboard both are plugged into, a jumper from a
 * board to itself. A link lasts as long as its line: what the store says of
 * the circuit in between (a board changes with each line it prints) leaves it
 * alone, and the edges in flight keep their spacing.
 *
 * On real AVR firmware (fixtures/softserial and fixtures/open-drain), stepped in
 * the 16 ms bursts of the frame loop, and on machine code written here.
 */
import { afterEach, describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { AVRSimulator } from '../simulation/AVRSimulator';
import { PinManager } from '../simulation/PinManager';
import {
  bindBoard,
  getRouteCount,
  joinedPads,
  resetInterconnect,
  setInterconnectRuntime,
  unbindBoard,
  updateWires,
} from '../simulation/Interconnect';
import type { Wire } from '../types/wire';
import { avrImage } from './helpers/avrImage';

const fixture = (path: string) =>
  readFileSync(fileURLToPath(new URL(`./fixtures/${path}.hex`, import.meta.url)), 'utf8');

const FRAME = 16_000_000 * 0.016;
/** Stepping some seconds of guest time takes long on a busy box, and nothing here is about wall time. */
const STEPPED = 120_000;

/** `uno0:3` is a pad of a board, `bb:5t.a` a hole of the breadboard. */
const wire = (from: string, to: string, i: number): Wire => {
  const end = (at: string) => {
    const [componentId, pinName] = at.split(':');
    return { componentId, pinName, x: 0, y: 0 };
  };
  return { id: `w${i}`, start: end(from), end: end(to), waypoints: [], color: '#000' };
};
const BREADBOARD = [{ id: 'bb', metadataId: 'breadboard', x: 0, y: 0, properties: {} }];

/** Unos `uno0`, `uno1`... running these images, on a canvas with a breadboard. */
function bench(images: string[]) {
  resetInterconnect();
  const unos = images.map((hex, i) => {
    const pm = new PinManager();
    const sim = new AVRSimulator(pm, 'uno');
    sim.loadHex(hex);
    return { id: `uno${i}`, pm, sim };
  });
  const uno = (id: string) => unos.find((u) => u.id === id);
  let drawn: Wire[] = [];
  let parts = BREADBOARD;
  setInterconnectRuntime({
    getBoardSimulator: (id) => uno(id)?.sim,
    getBoardPinManager: (id) => uno(id)?.pm,
    getBoardBridge: () => undefined,
    getEsp32Bridge: () => undefined,
    getStm32Bridge: () => undefined,
    getChipNetState: () => ({
      wires: drawn,
      components: parts,
      boards: unos.map(({ id }) => ({ id, boardKind: 'arduino-uno' })),
    }),
  });
  for (const { id } of unos) bindBoard(id, 'arduino-uno');
  return {
    unos,
    draw: (...wires: Array<[string, string]>) => {
      drawn = wires.map(([a, b], i) => wire(a, b, i));
      updateWires(drawn);
    },
    /** The canvas lists these parts, or as yet none. */
    list: (listed: typeof BREADBOARD | undefined) => {
      parts = listed as typeof BREADBOARD;
      updateWires(drawn);
    },
    /** The boards in turn, a frame each, up to `ms` of their time. `between` runs every so many cycles of a frame. */
    run(ms: number, between?: () => void, every = FRAME) {
      for (let end = FRAME; end <= ms * 16_000; end += FRAME) {
        for (const { sim } of unos) {
          for (let at = end - FRAME + every; at <= end; at += every) {
            while (sim.getCurrentCycles() < at) sim.step();
            between?.();
          }
        }
      }
    },
  };
}

/** What rx.ino says it read. */
const received = (printed: string) =>
  String.fromCharCode(...[...printed.matchAll(/Byte: (\d+) \| HEX/g)].map((m) => Number(m[1])));

afterEach(() => resetInterconnect());

describe('SoftwareSerial between two Unos', () => {
  it.each([
    [
      'on a breadboard',
      [
        ['uno0:11', 'bb:5t.a'],
        ['bb:5t.c', 'uno1:10'],
      ],
    ],
    [
      'on a wire, with the ground on another',
      [
        ['uno0:11', 'uno1:10'],
        ['uno0:GND', 'uno1:GND'],
      ],
    ],
  ] as Array<[string, Array<[string, string]>]>)(
    '%s: the line arrives, whatever the store says of the circuit meanwhile',
    (_where, wires) => {
      const { unos, draw, run } = bench([fixture('softserial/tx40'), fixture('softserial/rx')]);
      let printed = '';
      unos[1].sim.onSerialData = (ch: string) => (printed += ch);
      draw(...wires);
      // The store tells of a change some ten times a frame, with the wires it had or a copy of them.
      run(1_300, () => draw(...wires), FRAME / 10);
      expect(received(printed)).toBe('0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZab\r\n');
    },
    STEPPED,
  );
});

describe('an open-drain line of three Unos', () => {
  it.each([
    [
      'on one row of a breadboard',
      [
        ['uno0:2', 'bb:7t.a'],
        ['uno1:2', 'bb:7t.b'],
        ['bb:7t.e', 'uno2:2'],
      ],
    ],
    [
      'wired to one of them',
      [
        ['uno0:2', 'uno1:2'],
        ['uno0:2', 'uno2:2'],
      ],
    ],
  ] as Array<[string, Array<[string, string]>]>)(
    '%s: each pad changes twice a pulse, and the line goes quiet',
    (_where, wires) => {
      const { unos, draw, run } = bench(
        ['od-pulse', 'od-listen', 'od-listen'].map((f) => fixture(`open-drain/${f}`)),
      );
      draw(...wires);
      expect(getRouteCount()).toBe(3);
      const changes = unos.map(() => 0);
      unos.forEach(({ pm, sim }, i) =>
        pm.onPinChange(2, () => {
          if (sim.getCurrentCycles() >= 50 * 16_000) changes[i]++;
        }),
      );
      run(1_300);
      expect(changes[0]).toBeGreaterThanOrEqual(4);
      expect(changes).toEqual(changes.map(() => changes[0]));
    },
    STEPPED,
  );
});

describe('a jumper from a board to itself', () => {
  it('has the level on the other pin at the next instruction', () => {
    const { unos, draw } = bench([
      avrImage([
        0x9a53, // sbi DDRD, 3
        0x9a5b, // sbi PORTD, 3
        0x0000, // nop, for the synchronizer
        0xb109, // in r16, PIND
        0x985b, // cbi PORTD, 3
        0x0000,
        0xb119, // in r17, PIND
        0xcfff, // rjmp .-2
      ]),
    ]);
    draw(['uno0:3', 'uno0:2']);
    const { sim } = unos[0];
    for (let i = 0; i < 10; i++) sim.step();
    const { data } = (sim as unknown as { cpu: { data: Uint8Array } }).cpu;
    expect([data[16] & 4, data[17] & 4]).toEqual([4, 0]);
  });
});

describe('what is on a line', () => {
  /** An Uno that does nothing. */
  const idle = avrImage([0xcfff]);

  it('no pad on a supply or on ground is linked to another there', () => {
    const { draw } = bench([idle, idle]);
    draw(['uno0:2', 'bb:bn.1'], ['uno1:2', 'bb:bn.5'], ['uno0:GND', 'bb:bn.9']);
    expect(getRouteCount()).toBe(0);
    draw(['uno0:2', 'bb:bn.1'], ['uno1:2', 'bb:bn.5']);
    expect(getRouteCount()).toBe(1);
  });

  it('a canvas that lists no parts yet links by its wires alone', () => {
    const { draw, list } = bench([idle, idle]);
    list(undefined);
    draw(['uno0:2', 'uno1:2'], ['uno0:3', 'bb:7t.a'], ['uno1:3', 'bb:7t.b']);
    expect(getRouteCount()).toBe(1);
    list(BREADBOARD);
    expect(getRouteCount()).toBe(2);
  });

  it('a link goes with its wire or its board, and comes back with them', () => {
    const { unos, draw } = bench([idle, idle]);
    const line: [string, string][] = [
      ['uno0:2', 'bb:7t.a'],
      ['uno1:4', 'bb:7t.b'],
    ];
    const level = () => {
      unos[0].pm.triggerPinChange(2, !unos[0].pm.getPinState(2), 'mcu');
      for (let i = 0; i < 200_000; i++) unos[1].sim.step(); // past the anchor
      return unos[1].pm.getPinState(4) === unos[0].pm.getPinState(2);
    };
    draw(...line);
    expect(level()).toBe(true);
    expect(joinedPads('uno1', 4)).toEqual([{ boardId: 'uno0', pin: 2, pinName: '2' }]);
    draw(line[0]);
    expect(level()).toBe(false);
    expect(joinedPads('uno1', 4)).toEqual([]);
    draw(...line);
    level();
    expect(level()).toBe(true);
    unbindBoard('uno1');
    expect(getRouteCount()).toBe(0);
    bindBoard('uno1', 'arduino-uno');
    draw(...line);
    expect(level()).toBe(true);
  });

  it('a pull that comes on is no edge for another board, and one let go of low is', () => {
    const { unos, draw } = bench([
      avrImage([
        0x9a5a, // sbi PORTD, 2: the pull-up
        0xcfff,
      ]),
      idle,
      avrImage([
        0x9a52, // sbi DDRD, 2: low
        0x9852, // cbi DDRD, 2: let go of
        0x9a5a, // sbi PORTD, 2
        0xcfff,
      ]),
    ]);
    const { pm } = unos[1];
    pm.triggerPinChange(2, false);
    let heard: boolean[] = [];
    pm.onPinChange(2, (_p, level) => heard.push(level));
    draw(['uno0:2', 'uno1:2']);
    const step = (i: number, n: number) => {
      while (n-- > 0) unos[i].sim.step();
    };
    step(0, 4);
    step(1, 200_000);
    expect(unos[0].pm.getPinState(2)).toBe(true);
    expect(heard).toEqual([]);
    for (const i of [1, 2]) unos[i].pm.triggerPinChange(2, true); // a pull-up on the line
    heard = [];
    draw(['uno2:2', 'uno1:2']);
    step(2, 5);
    step(1, 200_000);
    expect(heard).toEqual([false, true]);
  });
});
