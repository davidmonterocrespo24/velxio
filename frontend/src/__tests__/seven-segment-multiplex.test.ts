/**
 * A multiplexed 4-digit 7-segment display on a real Uno
 * (simulation/parts/ChipParts.ts, simulation/parts/sevenSegPersistence.ts).
 *
 * Each case runs a real Uno (avr8js behind AVRSimulator) on a sketch built with
 * the production toolchain, with the real '74hc595' parts (the sn74hc595 chip
 * model) and the real '7segment' part attached the way DynamicComponent
 * attaches them: pins resolved by the wire walk over the circuit stated here,
 * a resolver for every pin of the display (createDefaultPinResolver), and the
 * board itself as the simulator, guest clock included. frame() is 1 ms of
 * guest time. What is read is the element's `values`, what the canvas draws.
 *
 * A real display shows each digit's own pattern. What the part must not
 * show as a ghost (another digit's segments on a digit):
 *  - two 74HC595 latched by one STCP edge, segments on one and digit selects
 *    on the other: the part hears one chip's outputs before the other's, so
 *    for an instant of no length the old digit is still selected with the
 *    next digit's segments. Which digit sees that depends on the order the
 *    chips were attached in (the order their outputs move), so both are run.
 *  - direct drive writing the next digit's segments a few microseconds before
 *    it deselects the current digit: each digit holds the next one's pattern
 *    for those microseconds.
 *  - the canvas's by-name echo of the same pins (SimulatorCanvas through
 *    pinStateEcho) with a sketch that blanks every digit before writing the
 *    next one: the echo's fallback selects digit 0 when a segment moves with
 *    no digit selected.
 * And with the common's polarity (a cathode is selected on LOW, an anode on
 * HIGH), each sketch drives the display the way it would drive a real one.
 *
 * Sketches: fixtures/sevenseg-595-mux, fixtures/sevenseg-direct-mux.
 */
import { describe, it, expect, vi, afterEach } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { AVRSimulator } from '../simulation/AVRSimulator';
import { PinManager } from '../simulation/PinManager';
import { PartSimulationRegistry } from '../simulation/parts/PartSimulationRegistry';
import '../simulation/parts/ChipParts';
import { useSimulatorStore } from '../store/useSimulatorStore';
import { useElectricalStore } from '../store/useElectricalStore';
import { busRegistry } from '../simulation/buses/registry';
import { createStoreNetResolver } from '../simulation/buses/storeResolver';
import { traceDetailed } from '../simulation/PinTrace';
import { createDefaultPinResolver } from '../simulation/PinResolver';
import { pinStateEchoHandler } from '../components/simulator/pinStateEcho';

// ── Frame clock ──────────────────────────────────────────────────────────────
// The simulator runs its production loop off requestAnimationFrame; here every
// frame() is 1 ms of guest time.
const frameCallbacks = new Map<number, FrameRequestCallback>();
let frameId = 0;
let frameClockMs = 0;
vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) => {
  frameCallbacks.set(++frameId, cb);
  return frameId;
});
vi.stubGlobal('cancelAnimationFrame', (id: number) => {
  frameCallbacks.delete(id);
});
if (typeof (globalThis as { document?: unknown }).document === 'undefined') {
  vi.stubGlobal('document', { getElementById: () => null, activeElement: null });
}
function frame(): void {
  frameClockMs += 1;
  const due = [...frameCallbacks.values()];
  frameCallbacks.clear();
  for (const cb of due) cb(frameClockMs);
}
// The CPU's frame log and the chips' notes, kept off the test output.
vi.spyOn(console, 'log').mockImplementation(() => {});
vi.spyOn(console, 'info').mockImplementation(() => {});

// ── Fixtures ─────────────────────────────────────────────────────────────────
const fixture = (p: string) => fileURLToPath(new URL(`./board-buses/fixtures/${p}`, import.meta.url));
const MUX595_HEX = readFileSync(fixture('sevenseg-595-mux/uno/sevenseg-595-mux.ino.hex'), 'utf-8');
const DIRECT_HEX = readFileSync(fixture('sevenseg-direct-mux/uno/sevenseg-direct-mux.ino.hex'), 'utf-8');

class SketchConsole {
  private out = '';
  private readonly sim: AVRSimulator;
  constructor(sim: AVRSimulator) {
    this.sim = sim;
    sim.onSerialData = (ch: string) => {
      this.out += ch;
    };
  }

  get length(): number {
    return this.out.length;
  }

  waitFor(text: string, from = 0, maxFrames = 3000): void {
    const seen = () => this.out.indexOf(text, from) >= 0;
    for (let i = 0; i < maxFrames && !seen(); i++) frame();
    if (!seen()) throw new Error(`sketch never printed ${text}; got ${JSON.stringify(this.out.slice(from))}`);
  }

  /** Type one command line; returns the sketch's answer (the text after '='). */
  cmd(line: string, maxFrames = 400): string {
    const mark = this.out.length;
    this.sim.serialWrite(`${line}\n`);
    for (let i = 0; i < maxFrames; i++) {
      const m = /=([^\r\n]*)\r?\n/.exec(this.out.slice(mark));
      if (m) return m[1].trim();
      frame();
    }
    throw new Error(`no answer to "${line}"; got ${JSON.stringify(this.out.slice(mark))}`);
  }
}

// ── The circuit ──────────────────────────────────────────────────────────────
const BOARD = 'uno-7seg';
type Part = { id: string; metadataId: string; x: number; y: number; properties: Record<string, unknown> };
type Wire = { id: string; start: { componentId: string; pinName: string }; end: { componentId: string; pinName: string } };
type W = [string, string, string, string];
let state: { components: Part[]; wires: Wire[]; boards: Array<{ id: string; boardKind: string }> } = {
  components: [],
  wires: [],
  boards: [],
};
busRegistry.setResolver(createStoreNetResolver(() => state as never));

const part = (id: string, metadataId: string, properties: Record<string, unknown> = {}): Part => ({
  id,
  metadataId,
  x: 0,
  y: 0,
  properties,
});

function circuit(parts: Part[], wires: W[]): void {
  state = {
    components: parts,
    wires: wires.map(([a, ap, b, bp], i) => ({
      id: `w${i}`,
      start: { componentId: a, pinName: ap },
      end: { componentId: b, pinName: bp },
    })),
    boards: [{ id: BOARD, boardKind: 'arduino-uno' }],
  };
  busRegistry.netlistChanged();
}

const cleanups: Array<() => void> = [];
afterEach(() => {
  while (cleanups.length) {
    try {
      cleanups.pop()!();
    } catch {
      /* a part that throws on teardown must not hide the next test */
    }
  }
  frameCallbacks.clear();
  state = { components: [], wires: [], boards: [] };
  useSimulatorStore.setState({ components: [], wires: [] } as never);
  useElectricalStore.getState().reset();
  busRegistry.clear();
  busRegistry.setResolver(createStoreNetResolver(() => state as never));
});

function uno(hex: string): { sim: AVRSimulator; con: SketchConsole } {
  const sim = new AVRSimulator(new PinManager(), 'uno');
  busRegistry.bindBoard(BOARD, sim);
  cleanups.push(() => busRegistry.unbindBoard(BOARD));
  sim.loadHex(hex);
  const con = new SketchConsole(sim);
  cleanups.push(() => sim.stop());
  return { sim, con };
}

/** Press Run: the frame loop starts and setup() runs to its READY. */
function run(sim: AVRSimulator, con: SketchConsole): void {
  const mark = con.length;
  sim.start();
  con.waitFor('READY', mark);
}

/** Attach the '74hc595' part the way DynamicComponent does. */
function attach595(sim: AVRSimulator, id: string): void {
  const off = PartSimulationRegistry.get('74hc595')!.attachEvents!(
    { id } as unknown as HTMLElement,
    sim as never,
    (pad) => traceDetailed(state as never, id, pad, 0).arduinoPin,
    id,
  );
  cleanups.push(off);
}

type Display = { values: number[]; digits: number; common: string };

/** Attach the '7segment' part as DynamicComponent does: a resolver for every pin, the board as the simulator. */
function attach7seg(sim: AVRSimulator, id: string, common: 'cathode' | 'anode'): Display {
  const el: Display = { values: new Array(32).fill(0), digits: 4, common };
  // DynamicComponent's getArduinoPin: one argument from a part, two from the resolver.
  const tracer = (idOrPin: string, maybePin?: string): number | null =>
    traceDetailed(state as never, maybePin !== undefined ? idOrPin : id, maybePin ?? idOrPin, 0).arduinoPin;
  const getPinResolver = (pinName: string) =>
    createDefaultPinResolver(
      id,
      pinName,
      {
        components: state.components as never,
        boards: state.boards as never,
        wires: state.wires as never,
        ownerBoard: null,
        ownerBoardVcc: 5,
        subscribeArduinoPin: (pin, cb) => sim.pinManager.onPinChange(pin, cb),
        readArduinoPin: (pin) => sim.pinManager.getPinState(pin),
      },
      tracer,
    );
  const off = PartSimulationRegistry.get('7segment')!.attachEvents!(
    el as unknown as HTMLElement,
    sim as never,
    (pad) => tracer(pad),
    id,
    getPinResolver,
  );
  cleanups.push(off);
  return el;
}

/**
 * What the display shows after `ms` more of guest time: the windows of guest
 * time close as the sketch runs, then the display's wall-clock poll and the
 * throttled write (at most one every 8 ms) get their turn.
 */
async function shownAfter(el: Display, ms: number): Promise<number[]> {
  for (let i = 0; i < ms; i++) frame();
  await new Promise((r) => setTimeout(r, 60));
  return [...el.values];
}

const SEGMENTS = ['A', 'B', 'C', 'D', 'E', 'F', 'G', 'DP'];
const Q = ['Q0', 'Q1', 'Q2', 'Q3', 'Q4', 'Q5', 'Q6', 'Q7'];
const DIGITS = ['DIG1', 'DIG2', 'DIG3', 'DIG4'];

/** The sketches' 1, 2., 3, 4 (segments A..G, DP on bits 0..7), as the element holds it. */
const SHOWN_1234 = [0x06, 0x5b | 0x80, 0x4f, 0x66].flatMap((p) => SEGMENTS.map((_, i) => (p >> i) & 1));

/** Four reads, ~37 ms of guest time apart (against an 8 ms refresh and 25 ms windows): every one must be right. */
async function expectSteady(el: Display, label: string): Promise<void> {
  // Past the first window, which can hold the instant the sketch changed mode.
  for (let i = 0; i < 60; i++) frame();
  for (let read = 0; read < 4; read++) {
    expect({ label, read, values: await shownAfter(el, 37) }).toEqual({ label, read, values: SHOWN_1234 });
  }
}

// ── Two 74HC595 on one latch ─────────────────────────────────────────────────

describe('a 4-digit display multiplexed through two 74HC595 latched together', () => {
  /** srS: segments on Q0..Q7 (first in the chain); srD: DIG1..DIG4 on Q0..Q3. */
  function mux595(common: 'cathode' | 'anode'): void {
    circuit(
      [part('srS', '74hc595'), part('srD', '74hc595'), part('seg', '7segment', { digits: 4, common })],
      [
        [BOARD, '2', 'srS', 'DS'],
        [BOARD, '3', 'srS', 'SHCP'],
        [BOARD, '3', 'srD', 'SHCP'],
        [BOARD, '4', 'srS', 'STCP'],
        [BOARD, '4', 'srD', 'STCP'],
        ['srS', 'Q7S', 'srD', 'DS'],
        [BOARD, '5V', 'srS', 'VCC'],
        [BOARD, 'GND.1', 'srS', 'GND'],
        [BOARD, '5V', 'srD', 'VCC'],
        [BOARD, 'GND.1', 'srD', 'GND'],
        ...Q.map((q, i): W => ['srS', q, 'seg', SEGMENTS[i]]),
        ...DIGITS.map((dig, i): W => ['srD', Q[i], 'seg', dig]),
      ],
    );
  }

  const orders: Array<[string, string[]]> = [
    ['the segment chip attached first (its outputs move first)', ['srS', 'srD']],
    ['the digit chip attached first (its outputs move first)', ['srD', 'srS']],
  ];
  for (const common of ['cathode', 'anode'] as const) {
    for (const [order, ids] of orders) {
      it(`common ${common}, ${order}: every digit shows its own pattern`, async () => {
        mux595(common);
        const { sim, con } = uno(MUX595_HEX);
        for (const id of ids) attach595(sim, id);
        const seg = attach7seg(sim, 'seg', common);
        run(sim, con);
        if (common === 'anode') expect(con.cmd('a')).toBe('a');
        await expectSteady(seg, `${common}, ${order}`);
      });
    }
  }
});

// ── Straight from the board's pins ───────────────────────────────────────────

describe('a 4-digit display multiplexed straight from the board pins', () => {
  /** Segments A..DP on D2..D9, DIG1..DIG4 on A0..A3. */
  const DIRECT: W[] = [
    ...SEGMENTS.map((s, i): W => [BOARD, String(2 + i), 'seg', s]),
    ...DIGITS.map((dig, i): W => [BOARD, `A${i}`, 'seg', dig]),
  ];

  for (const common of ['cathode', 'anode'] as const) {
    it(`common ${common}: the next digit's segments written before the deselect leave no ghost`, async () => {
      circuit([part('seg', '7segment', { digits: 4, common })], DIRECT);
      const { sim, con } = uno(DIRECT_HEX);
      const seg = attach7seg(sim, 'seg', common);
      run(sim, con);
      if (common === 'anode') expect(con.cmd('a')).toBe('a');
      await expectSteady(seg, common);
    });
  }

  it("with the canvas's by-name echo of the same pins, blanking between digits leaves digit 0 its own pattern", async () => {
    circuit([part('seg', '7segment', { digits: 4, common: 'cathode' })], DIRECT);
    const { sim, con } = uno(DIRECT_HEX);
    const seg = attach7seg(sim, 'seg', 'cathode');
    // What SimulatorCanvas subscribes for a part wired straight to board pins:
    // the generic echo, which hands each level to the part's onPinStateChange
    // under the part's own pin name.
    for (const [, , , pinName] of DIRECT) {
      const pin = traceDetailed(state as never, 'seg', pinName, 0).arduinoPin!;
      expect(pin).toBeGreaterThanOrEqual(0);
      cleanups.push(
        sim.pinManager.onPinChange(
          pin,
          pinStateEchoHandler({
            componentId: 'seg',
            metadataId: '7segment',
            componentPinName: pinName,
            wireConnected: true,
            hasGndWire: () => false,
            isKnownPart: () => true,
            ownsVisualsAnyway: () => false,
            getLogic: (metadataId) => PartSimulationRegistry.get(metadataId),
            updateComponentState: () => {},
            getElement: () => seg as unknown as HTMLElement,
          }),
        ),
      );
    }
    run(sim, con);
    expect(con.cmd('b')).toBe('b');
    await expectSteady(seg, 'blank, with the echo');
  });
});
