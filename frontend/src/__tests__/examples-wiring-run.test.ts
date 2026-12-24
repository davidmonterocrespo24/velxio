// @vitest-environment jsdom
/**
 * The gallery examples whose wiring was repaired on 2026-12-22 do what their
 * text says: the sensor is read, the LED follows the program, the loopback
 * matches, the rotor turns. Three had their sensor on another pin than the
 * program's, seven an LED no program drove, three a driver with no supply.
 *
 * The firmware is the example's own sketch, built with the product's cores (its
 * flags too: on a Pico the simulator's build has `Serial` on UART0). The first
 * test holds each fixture to the example's code; a program that changes needs
 * its image built again. The circuit is the example as loadExample puts it on
 * the canvas: every part is attached to the pins its own wires lead to.
 *
 * The I2C examples of the seven run in board-buses/examples-i2c-real-parts.test.ts.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { exampleProjects } from '../data/examples';
import { traceDetailed } from '../simulation/PinTrace';
import type { AVRSimulator } from '../simulation/AVRSimulator';
import type { RP2040Simulator } from '../simulation/RP2040Simulator';
import { PartSimulationRegistry } from '../simulation/parts';
import { dispatchSensorUpdate } from '../simulation/SensorUpdateRegistry';
import { getBoardSimulator, useSimulatorStore } from '../store/useSimulatorStore';
import { loadExample } from '../utils/loadExample';

const FIXTURES = `${process.cwd()}/src/__tests__`;
const file = (id: string, ext: string) =>
  `${FIXTURES}/${id === 'pico-multi-protocol' ? 'board-buses/fixtures/examples-i2c' : 'fixtures/examples-wiring'}/${id}/${id}.ino${ext}`;

const frames = new Map<number, FrameRequestCallback>();
let nextFrame = 0;
let clockMs = 0;
let cleanups: Array<() => void> = [];

beforeEach(() => {
  vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) => {
    frames.set(++nextFrame, cb);
    return nextFrame;
  });
  vi.stubGlobal('cancelAnimationFrame', (id: number) => void frames.delete(id));
  vi.spyOn(console, 'log').mockImplementation(() => {});
});

afterEach(() => {
  for (const undo of cleanups.reverse()) undo();
  cleanups = [];
  frames.clear();
  document.body.innerHTML = '';
  const { boards, removeBoard } = useSimulatorStore.getState();
  for (const b of boards) removeBoard(b.id);
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const exampleOf = (id: string) => exampleProjects.find((e) => e.id === id)!;
const codeOf = (id: string) => exampleOf(id).code || exampleOf(id).boards![0]!.code!;

/** The example on the canvas, its parts attached, its board running. */
async function run(id: string) {
  await loadExample(exampleOf(id));
  const store = useSimulatorStore.getState();
  const boardId = store.boards[0]!.id;
  const uno = store.boards[0]!.boardKind === 'arduino-uno';
  const sim = getBoardSimulator(boardId) as AVRSimulator | RP2040Simulator;
  store.compileBoardProgram(boardId, uno ? readFileSync(file(id, '.hex'), 'utf8') : readFileSync(file(id, '.bin')).toString('base64'));

  const parts: Record<string, HTMLElement & Record<string, unknown>> = {};
  for (const c of store.components) {
    const el = document.createElement(PART_TAGS[c.metadataId] ?? `wokwi-${c.metadataId}`);
    parts[c.id] = Object.assign(el, c.properties, { id: c.id }) as never;
    document.body.append(el);
  }
  for (const c of store.components) {
    const logic = PartSimulationRegistry.get(c.metadataId);
    if (!logic?.attachEvents || c.metadataId === 'custom-chip') continue;
    const pinOf = (pin: string) => traceDetailed(useSimulatorStore.getState(), c.id, pin, 0).arduinoPin;
    const detach = logic.attachEvents(parts[c.id]!, sim as never, pinOf, c.id);
    if (detach) cleanups.push(detach);
  }

  let out = '';
  sim.onSerialData = (ch: string) => void (out += ch);
  sim.start();
  cleanups.push(() => sim.stop());
  return {
    sim,
    parts,
    /** Lets the board run until it has printed `what` after now, and gives what it printed. */
    until(what: RegExp, maxFrames = 700): string {
      const from = out.length;
      for (let i = 0; i < maxFrames && !what.test(out.slice(from)); i++) {
        clockMs += 16;
        const due = [...frames.values()];
        frames.clear();
        for (const cb of due) cb(clockMs);
      }
      const printed = out.slice(from);
      expect(printed).toMatch(what);
      return printed;
    },
  };
}
const PART_TAGS: Record<string, string> = { a4988: 'velxio-a4988' };

describe('the gallery examples with repaired wiring', () => {
  it.each([
    'pico-hcsr04',
    'pico-pir',
    'pico-joystick',
    'pico-serial-led-control',
    'pico-spi-loopback',
    'pico-adc-read',
    'pico-multi-protocol',
    'uno-stepper-a4988',
    'pico-stepper-a4988',
  ])('%s: the firmware is built from the code the gallery shows', (id) => {
    expect(readFileSync(file(id, ''), 'utf8')).toBe(codeOf(id));
  });

  it('pico-hcsr04 measures the distance the sensor is set to', async () => {
    const pico = await run('pico-hcsr04');
    pico.until(/Distance: 2[45] cm/);
    dispatchSensorUpdate('pico-sr1', { distance: 100 });
    pico.until(/Distance: (99|100) cm/);
  });

  it('pico-pir sees the movement', async () => {
    const pico = await run('pico-pir');
    pico.until(/Ready!/);
    dispatchSensorUpdate('pico-pir1', { trigger: true });
    pico.until(/>>> MOTION DETECTED! <<</);
  });

  it('pico-joystick reads its button and both axes', async () => {
    const pico = await run('pico-joystick');
    expect(pico.until(/BTN=[^\n]*\n/)).toMatch(/X=-?[01] {2}Y=-?[01] {2}BTN=---/);
    pico.parts['pico-joy1']!.dispatchEvent(new Event('button-press'));
    pico.until(/BTN=PRESSED/);
  });

  it('pico-serial-led-control: the LED on the canvas follows what is typed', async () => {
    const pico = await run('pico-serial-led-control');
    const led = pico.parts['led-status']!;
    pico.until(/Commands:[^\n]*\n/);
    expect(led.value).toBeFalsy();
    pico.sim.serialWrite('1');
    pico.until(/LED: ON/);
    expect(led.value).toBe(true);
    // The program reads the pin that it drives.
    pico.sim.serialWrite('?');
    pico.until(/LED: ON/);
    pico.sim.serialWrite('0');
    pico.until(/LED: OFF/);
    expect(led.value).toBe(false);
  });

  it('pico-spi-loopback: every byte comes back through the jumper', async () => {
    const pico = await run('pico-spi-loopback');
    const printed = pico.until(/SPI test complete\./);
    expect(printed.match(/\b(MATCH|DIFFER)\b/g)).toEqual(['MATCH', 'MATCH', 'MATCH', 'MATCH', 'MATCH']);
  });

  it('pico-adc-read reads the two potentiometers', async () => {
    const pico = await run('pico-adc-read');
    const knob = pico.parts['pot-a0']!;
    knob.value = '1023';
    knob.dispatchEvent(new Event('input'));
    const printed = pico.until(/A1[^\n]*\n/);
    expect(printed).toMatch(/A0[^\n]*40[89]\d/);
  });

  it('pico-multi-protocol: the SPI byte comes back and the LED blinks', async () => {
    const pico = await run('pico-multi-protocol');
    const led = pico.parts['led-gpio']!;
    let lit = 0;
    let was: unknown = false;
    Object.defineProperty(led, 'value', {
      get: () => was,
      set: (on: unknown) => {
        if (on && !was) lit++;
        was = on;
      },
    });
    expect(pico.until(/\[ADC\]/, 1500)).toMatch(/TX: 0xAB {2}RX: 0xAB/);
    pico.until(/All tests complete|complete|Done/i, 1500);
    expect(lit).toBe(3);
  });

  it.each(['uno-stepper-a4988', 'pico-stepper-a4988'])('%s: the rotor turns', async (id) => {
    const board = await run(id);
    const motor = board.parts.stp1!;
    board.until(/A4988 stepper running/);
    const seen = new Set<number>();
    for (let i = 0; i < 20; i++) {
      clockMs += 16;
      const due = [...frames.values()];
      frames.clear();
      for (const cb of due) cb(clockMs);
      seen.add(Math.round(Number(motor.angle) * 10));
    }
    expect(seen.size).toBeGreaterThan(10);
  });
});
