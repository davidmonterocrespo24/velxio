/**
 * Per-board seed code — what a freshly placed board starts with in the editor.
 *
 * The editor's family defaults (Arduino `LED_BUILTIN` blink, Pico `Pin(25)`
 * blink, Raspberry Pi `RPi.GPIO` script) do not run on a board that has no
 * such LED and its own vendor library: a placed M5Stack / UNIHIKER / Badger
 * used to open with code that could not work on it. A board declares its own
 * seed through ProBoardDef.defaultFiles, and addBoard / setBoardLanguageMode
 * must prefer it over the family default.
 *
 * Pure Vitest unit tests — no QEMU, no network, no DOM.
 */

import { describe, it, expect, beforeEach } from 'vitest';
import { registerProBoards, getBoardSeedFiles } from '../lib/proBoardRegistry';
import { useEditorStore } from '../store/useEditorStore';
import { useSimulatorStore } from '../store/useSimulatorStore';
import {
  BOARD_KIND_FQBN,
  BOARD_ONBOARD_LEDS,
  isPiBoardKind,
  type BoardKind,
} from '../types/board';
import { boardPinToNumber } from '../utils/boardPinMapping';

const SEEDED_ARDUINO = '// seeded arduino sketch';
const SEEDED_MPY = '# seeded micropython';
const SEEDED_PY = '# seeded guest script';

/** The boards of this repository, before the test boards join the maps. */
const OWN_KINDS = Object.keys(BOARD_ONBOARD_LEDS) as BoardKind[];

registerProBoards([
  {
    kind: 'seed-test-esp32',
    label: 'Seed Test ESP32',
    fqbn: 'esp32:esp32:esp32',
    description: 'test board that ships its own seed code',
    tag: 'velxio-seed-test-esp32',
    size: { w: 100, h: 100 },
    supportsMicroPython: true,
    esp32Family: 'esp32',
    defaultLibraries: ['SeedLib'],
    defaultFiles: {
      arduino: [{ name: 'sketch.ino', content: SEEDED_ARDUINO }],
      micropython: [{ name: 'main.py', content: SEEDED_MPY }],
    },
  },
  {
    kind: 'seed-test-linux',
    label: 'Seed Test Linux SBC',
    fqbn: null,
    description: 'test QEMU-Linux board that ships its own guest script',
    tag: 'velxio-seed-test-linux',
    size: { w: 100, h: 100 },
    piFamily: true,
    defaultFiles: { python: [{ name: 'script.py', content: SEEDED_PY }] },
  },
  {
    kind: 'seed-test-plain',
    label: 'Seed Test Plain',
    fqbn: 'esp32:esp32:esp32',
    description: 'test board with no seed of its own',
    tag: 'velxio-seed-test-plain',
    size: { w: 100, h: 100 },
    supportsMicroPython: true,
    esp32Family: 'esp32',
  },
  // The ESP32-C5 kits: no Arduino core knows the chip.
  {
    kind: 'seed-test-no-arduino',
    label: 'Seed Test No Arduino',
    fqbn: null,
    description: 'test board that opens in MicroPython, with a seed',
    tag: 'velxio-seed-test-no-arduino',
    size: { w: 100, h: 100 },
    supportsMicroPython: true,
    esp32Family: 'esp32-c5',
    defaultFiles: { micropython: [{ name: 'main.py', content: SEEDED_MPY }] },
  },
  {
    kind: 'seed-test-no-arduino-plain',
    label: 'Seed Test No Arduino Plain',
    fqbn: null,
    description: 'test board that opens in MicroPython, with no seed of its own',
    tag: 'velxio-seed-test-no-arduino-plain',
    size: { w: 100, h: 100 },
    supportsMicroPython: true,
    esp32Family: 'esp32-c5',
  },
]);

const groupFiles = (groupId: string) => useEditorStore.getState().getGroupFiles(groupId);

describe('getBoardSeedFiles', () => {
  it('returns the board’s own files for a declared mode', () => {
    expect(getBoardSeedFiles('seed-test-esp32', 'arduino')?.[0].content).toBe(SEEDED_ARDUINO);
    expect(getBoardSeedFiles('seed-test-esp32', 'micropython')?.[0].content).toBe(SEEDED_MPY);
    expect(getBoardSeedFiles('seed-test-linux', 'python')?.[0].content).toBe(SEEDED_PY);
  });

  it('returns undefined for an undeclared mode or an unknown board', () => {
    expect(getBoardSeedFiles('seed-test-esp32', 'espidf')).toBeUndefined();
    expect(getBoardSeedFiles('seed-test-plain', 'arduino')).toBeUndefined();
    expect(getBoardSeedFiles('arduino-uno', 'arduino')).toBeUndefined();
  });
});

describe('addBoard seeds the board’s own code', () => {
  beforeEach(() => {
    for (const b of [...useSimulatorStore.getState().boards]) {
      useSimulatorStore.getState().removeBoard(b.id);
    }
  });

  it('a placed board with a seed opens on its own sketch, not the blink default', () => {
    const id = useSimulatorStore.getState().addBoard('seed-test-esp32' as BoardKind, 0, 0);
    const files = groupFiles(`group-${id}`);
    expect(files).toHaveLength(1);
    expect(files[0].name).toBe('sketch.ino');
    expect(files[0].content).toBe(SEEDED_ARDUINO);
  });

  it('the seed’s vendor libraries land in the board’s compile manifest', () => {
    const id = useSimulatorStore.getState().addBoard('seed-test-esp32' as BoardKind, 0, 0);
    const board = useSimulatorStore.getState().boards.find((b) => b.id === id);
    expect(board?.libraries).toEqual(['SeedLib']);
  });

  it('a QEMU-Linux board seeds its guest script instead of the RPi.GPIO default', () => {
    const id = useSimulatorStore.getState().addBoard('seed-test-linux' as BoardKind, 0, 0);
    const files = groupFiles(`group-${id}`);
    expect(files[0].name).toBe('script.py');
    expect(files[0].content).toBe(SEEDED_PY);
    expect(files[0].content).not.toContain('RPi.GPIO');
  });

  it('a board without a seed keeps the family default', () => {
    const id = useSimulatorStore.getState().addBoard('seed-test-plain' as BoardKind, 0, 0);
    const files = groupFiles(`group-${id}`);
    expect(files[0].name).toBe('sketch.ino');
    expect(files[0].content).toContain('LED_BUILTIN');
  });
});

/**
 * The pin a write to LED_BUILTIN drives in our builds, or the pin it sends an
 * RGB LED's data to. Read on 2026-12-22 in the variant each FQBN builds with;
 * the plain `esp32` variant defines none and the builder's CMakeLists gives it 2.
 */
const LED_BUILTIN: Partial<Record<BoardKind, number | { rgb: number }>> = {
  'arduino-uno': 13,
  'arduino-nano': 13,
  'arduino-mega': 13,
  'raspberry-pi-pico': 25,
  attiny85: 1,
  esp32: 2,
  'esp32-devkit-c-v4': 2,
  'esp32-cam': 2,
  'wemos-lolin32-lite': 22,
  'esp32-s3': { rgb: 48 },
  'xiao-esp32-s3': 21,
  'arduino-nano-esp32': 48,
  'esp32-c3': { rgb: 8 },
  'aitewinrobot-esp32c3-supermini': { rgb: 8 },
  'stm32-bluepill': 45,
  'stm32-bluepill-f103cb': 45,
  'stm32-blackpill': 45,
  'stm32-blackpill-f401': 45,
  'stm32-f4-discovery': 60,
  // The variants of the others define none, or PNUM_NOT_DEFINED.
};

// A blink that lights nothing is a poor first Run. LED_BUILTIN did not compile on
// the XIAO ESP32-C3, and on six more boards it compiled and nothing lit.
describe('a new board opens with a blink that lights something', () => {
  beforeEach(() => {
    for (const b of [...useSimulatorStore.getState().boards]) {
      useSimulatorStore.getState().removeBoard(b.id);
    }
  });

  // The Pico W's LED hangs from its radio chip and the canvas draws none.
  const kinds = OWN_KINDS.filter((kind) => BOARD_KIND_FQBN[kind] && kind !== 'pi-pico-w');

  it.each(kinds)('%s', (kind) => {
    // By its kind, whatever its id: an agent names the board it adds.
    const ids = [undefined, undefined, `my_${kind.replace(/-/g, '_')}`].map((given) =>
      useSimulatorStore.getState().addBoard(kind, 0, 0, given),
    );
    const [sketch, ...others] = ids.map((id) => groupFiles(`group-${id}`)[0]);
    expect(sketch.name).toBe('sketch.ino');
    for (const other of others) expect(other.content).toBe(sketch.content);

    const leds = BOARD_ONBOARD_LEDS[kind];
    if (sketch.content.includes('LED_BUILTIN')) {
      const builtin = LED_BUILTIN[kind];
      const lit = leds.some((led) =>
        typeof builtin === 'number'
          ? led.kind === 'gpio' && led.pin === builtin
          : led.kind === 'ws2812' && led.pin === builtin?.rgb,
      );
      expect(lit, 'LED_BUILTIN is no LED of this board: give it a sketch in ownBoardSeeds.ts').toBe(true);
      return;
    }
    const [, pad] = /const int LED = (\w+);/.exec(sketch.content)!;
    const pin = boardPinToNumber(kind, pad);
    const about = sketch.content.split('\n').filter((line) => line.startsWith('// '))[1];
    const first = /digitalWrite\(LED, (HIGH|LOW)\)/.exec(sketch.content)![1];
    if (!leds.length) {
      expect(pin).toBeGreaterThan(0);
      expect(about).toBe(`// No LED on this board: wire one through a 220R resistor from ${pad} to GND.`);
      expect(first).toBe('HIGH');
      return;
    }
    const own = leds.find((led) => led.kind === 'gpio' && led.pin === pin);
    expect(own, `${kind} has no LED on ${pad}`).toBeDefined();
    const level = own!.kind === 'gpio' && own!.activeLow ? 'LOW' : 'HIGH';
    const name = /^\d/.test(pad) ? `GPIO${pad}` : pad;
    expect(about).toMatch(new RegExp(`own (?:red )?LED is ${name}, lit while ${level}\\.$`));
    expect(first).toBe(level);
  });

  it('coming back to Arduino from MicroPython gives the same sketch', () => {
    const id = useSimulatorStore.getState().addBoard('xiao-esp32-c3' as BoardKind, 0, 0);
    const first = groupFiles(`group-${id}`)[0].content;
    useSimulatorStore.getState().setBoardLanguageMode(id, 'micropython');
    useSimulatorStore.getState().setBoardLanguageMode(id, 'arduino');
    expect(groupFiles(`group-${id}`)[0].content).toBe(first);
  });
});

// An ESP32-C5 opened in MicroPython and held the Arduino blink in a sketch.ino:
// its Run answered that it has no Arduino build. And a second Pico opened with a
// Raspberry Pi's RPi.GPIO script, taken for one by its id.
describe('a new board opens with files of the language it is in', () => {
  beforeEach(() => {
    for (const b of [...useSimulatorStore.getState().boards]) {
      useSimulatorStore.getState().removeBoard(b.id);
    }
  });

  const ENTRY = { arduino: 'sketch.ino', micropython: 'main.py', espidf: 'main.c' };
  const open = (kind: string, given?: string) => {
    const id = useSimulatorStore.getState().addBoard(kind as BoardKind, 0, 0, given);
    const board = useSimulatorStore.getState().boards.find((b) => b.id === id)!;
    return { id, mode: board.languageMode ?? 'arduino', files: groupFiles(`group-${id}`) };
  };

  it.each([...OWN_KINDS, 'seed-test-esp32', 'seed-test-plain'])('%s', (kind) => {
    // The first, the second, and one an agent named.
    const boards = [open(kind), open(kind), open(kind, 'board_b')];
    expect(boards.map(({ files }) => files.map((f) => f.name))).toEqual(
      boards.map(({ mode }) => [isPiBoardKind(kind as BoardKind) ? 'script.py' : ENTRY[mode]]),
    );
    expect(new Set(boards.map(({ files }) => files[0].content)).size).toBe(1);
  });

  it('the MicroPython blink is the one of its chip, whatever the board is called', () => {
    for (const [kind, line] of [
      ['esp32', 'Pin(2, Pin.OUT)'],
      ['raspberry-pi-pico', 'Pin(25, Pin.OUT)'],
    ]) {
      for (const given of [undefined, `board_${line.length}`]) {
        const { id } = open(kind, given);
        useSimulatorStore.getState().setBoardLanguageMode(id, 'micropython');
        expect(groupFiles(`group-${id}`)[0].content, `${kind} as ${id}`).toContain(line);
      }
    }
  });

  it('a board with no Arduino core gets its own main.py, or the family one', () => {
    const own = open('seed-test-no-arduino');
    expect([own.mode, own.files.map((f) => f.name), own.files[0].content]).toEqual([
      'micropython',
      ['main.py'],
      SEEDED_MPY,
    ]);
    const plain = open('seed-test-no-arduino-plain');
    expect([plain.mode, plain.files.map((f) => f.name)]).toEqual(['micropython', ['main.py']]);
    expect(plain.files[0].content).toContain('MicroPython Blink for ESP32');
  });
});

describe('switching language mode re-seeds from the board', () => {
  beforeEach(() => {
    for (const b of [...useSimulatorStore.getState().boards]) {
      useSimulatorStore.getState().removeBoard(b.id);
    }
  });

  it('MicroPython mode uses the board’s own main.py', () => {
    const id = useSimulatorStore.getState().addBoard('seed-test-esp32' as BoardKind, 0, 0);
    useSimulatorStore.getState().setBoardLanguageMode(id, 'micropython');
    const files = groupFiles(`group-${id}`);
    expect(files[0].name).toBe('main.py');
    expect(files[0].content).toBe(SEEDED_MPY);
  });

  it('a seedless ESP32-family overlay board gets the ESP32 blink, not the Pico one', () => {
    // The fallback used to key off 'esp32' appearing in the group id, so an
    // overlay ESP32 whose kind has no 'esp32' in its name (m5stack-core,
    // cardputer-adv) was seeded the Pico's Pin(25) blink — a dead pin there.
    const id = useSimulatorStore.getState().addBoard('seed-test-plain' as BoardKind, 0, 0);
    useSimulatorStore.getState().setBoardLanguageMode(id, 'micropython');
    const files = groupFiles(`group-${id}`);
    expect(files[0].name).toBe('main.py');
    expect(files[0].content).toContain('Pin(2, Pin.OUT)');
  });
});
