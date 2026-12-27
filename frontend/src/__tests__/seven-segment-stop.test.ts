/**
 * Stop cuts a 7-segment display's power: once the board stops, the display
 * is dark (simulation/parts/ChipParts.ts).
 *
 * useSimulatorStore.stopBoard resets the board's pins first
 * (PinManager.hardResetPinStates: every pad released, every level forgotten)
 * while the board still runs, and only then stops the engine
 * (AVRSimulator.reset, which stops it and rebuilds the CPU). On a board with a
 * guest clock the display shows windows of guest time, so the reset's edges
 * alone change nothing on it; the board stopping ends the windows, and from
 * then on the display shows what its pins hold: nothing drives them, nothing
 * lights.
 *
 * Each case runs a real Uno (avr8js behind AVRSimulator) on the
 * sevenseg-direct-mux fixture (segments on D2..D9, digit selects on A0..A3,
 * 1, 2., 3, 4 at 2 ms a digit), with the real '7segment' part attached as
 * DynamicComponent attaches it (a resolver for every pin, the board as the
 * simulator), replays stopBoard's order, and reads the element's `values`.
 * frame() is 1 ms of guest time.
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
vi.spyOn(console, 'log').mockImplementation(() => {});
vi.spyOn(console, 'info').mockImplementation(() => {});

const HEX = readFileSync(
  fileURLToPath(new URL('./board-buses/fixtures/sevenseg-direct-mux/uno/sevenseg-direct-mux.ino.hex', import.meta.url)),
  'utf-8',
);

const BOARD = 'uno-7seg';
const SEGMENTS = ['A', 'B', 'C', 'D', 'E', 'F', 'G', 'DP'];
const DIGITS = ['DIG1', 'DIG2', 'DIG3', 'DIG4'];
/** The sketch's 1, 2., 3, 4 (segments A..G, DP on bits 0..7), as the element holds it. */
const SHOWN_1234 = [0x06, 0x5b | 0x80, 0x4f, 0x66].flatMap((p) => SEGMENTS.map((_, i) => (p >> i) & 1));

type Part = { id: string; metadataId: string; x: number; y: number; properties: Record<string, unknown> };
type Wire = { id: string; start: { componentId: string; pinName: string }; end: { componentId: string; pinName: string } };
let state: { components: Part[]; wires: Wire[]; boards: Array<{ id: string; boardKind: string }> } = {
  components: [],
  wires: [],
  boards: [],
};
busRegistry.setResolver(createStoreNetResolver(() => state as never));

/** The display (`digits` of them) wired by [board pad, display pin] pairs, segments on D2..D9. */
function circuit(digits: number, common: 'cathode' | 'anode', selects: Array<[string, string]>): void {
  const pairs: Array<[string, string]> = [...SEGMENTS.map((s, i): [string, string] => [String(2 + i), s]), ...selects];
  state = {
    components: [{ id: 'seg', metadataId: '7segment', x: 0, y: 0, properties: { digits, common } }],
    wires: pairs.map(([pad, pin], i) => ({
      id: `w${i}`,
      start: { componentId: BOARD, pinName: pad },
      end: { componentId: 'seg', pinName: pin },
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
      /* keep tearing down */
    }
  }
  frameCallbacks.clear();
  state = { components: [], wires: [], boards: [] };
  useSimulatorStore.setState({ components: [], wires: [] } as never);
  useElectricalStore.getState().reset();
  busRegistry.clear();
  busRegistry.setResolver(createStoreNetResolver(() => state as never));
});

type Display = { values: number[]; digits: number; common: string };
type Board = { sim: AVRSimulator; seg: Display; run: () => void; cmd: (line: string) => string };

/** Load the sketch on a real Uno and attach the display the circuit holds, as DynamicComponent does. */
function boot(digits: number, common: 'cathode' | 'anode'): Board {
  const sim = new AVRSimulator(new PinManager(), 'uno');
  busRegistry.bindBoard(BOARD, sim);
  cleanups.push(() => busRegistry.unbindBoard(BOARD));
  sim.loadHex(HEX);
  let out = '';
  sim.onSerialData = (ch: string) => {
    out += ch;
  };
  cleanups.push(() => sim.stop());
  const seg: Display = { values: new Array(digits * 8).fill(0), digits, common };
  const tracer = (idOrPin: string, maybePin?: string): number | null =>
    traceDetailed(state as never, maybePin !== undefined ? idOrPin : 'seg', maybePin ?? idOrPin, 0).arduinoPin;
  const getPinResolver = (pinName: string) =>
    createDefaultPinResolver(
      'seg',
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
  cleanups.push(
    PartSimulationRegistry.get('7segment')!.attachEvents!(
      seg as unknown as HTMLElement,
      sim as never,
      (pad) => tracer(pad),
      'seg',
      getPinResolver,
    ),
  );
  /** Press Run: setup() runs to its READY. */
  const run = () => {
    const mark = out.length;
    sim.start();
    for (let i = 0; i < 3000 && out.indexOf('READY', mark) < 0; i++) frame();
    expect(out.indexOf('READY', mark)).toBeGreaterThanOrEqual(0);
  };
  const cmd = (line: string): string => {
    const mark = out.length;
    sim.serialWrite(`${line}\n`);
    for (let i = 0; i < 400; i++) {
      const m = /=([^\r\n]*)\r?\n/.exec(out.slice(mark));
      if (m) return m[1].trim();
      frame();
    }
    throw new Error(`no answer to ${line}`);
  };
  return { sim, seg, run, cmd };
}

/** What the display shows after `ms` more of guest time, the poll and the throttled write given their turn. */
async function shownAfter(el: Display, ms: number): Promise<number[]> {
  for (let i = 0; i < ms; i++) frame();
  await new Promise((r) => setTimeout(r, 60));
  return [...el.values];
}

/** What useSimulatorStore.stopBoard does to an AVR board, in its order. */
async function stop(sim: AVRSimulator, el: Display): Promise<number[]> {
  sim.pinManager.hardResetPinStates();
  sim.reset();
  expect(sim.isRunning()).toBe(false);
  await new Promise((r) => setTimeout(r, 100));
  return [...el.values];
}

const dark = (digits: number) => new Array(digits * 8).fill(0);

describe('Stop cuts the power: the display is dark once the board stops', () => {
  it('a 4-digit common cathode multiplexed from A0..A3, and Run again shows it again', async () => {
    circuit(4, 'cathode', DIGITS.map((d, i): [string, string] => [`A${i}`, d]));
    const { sim, seg, run } = boot(4, 'cathode');
    run();
    expect(await shownAfter(seg, 100)).toEqual(SHOWN_1234);
    expect(await stop(sim, seg)).toEqual(dark(4));
    run();
    expect(await shownAfter(seg, 100)).toEqual(SHOWN_1234);
  });

  it('a 4-digit common anode multiplexed from A0..A3', async () => {
    circuit(4, 'anode', DIGITS.map((d, i): [string, string] => [`A${i}`, d]));
    const { sim, seg, run, cmd } = boot(4, 'anode');
    run();
    expect(cmd('a')).toBe('a');
    expect(await shownAfter(seg, 100)).toEqual(SHOWN_1234);
    expect(await stop(sim, seg)).toEqual(dark(4));
  });

  it('a 4-digit display whose DIG1 is on GND, the other digits not wired', async () => {
    circuit(4, 'cathode', [['GND.1', 'DIG1']]);
    const { sim, seg, run } = boot(4, 'cathode');
    run();
    const running = await shownAfter(seg, 100);
    // Digit 1 always selected and lit by the sketch; the others carry no current.
    expect(running.slice(0, 8).some(Boolean)).toBe(true);
    expect(running.slice(8)).toEqual(dark(3));
    expect(await stop(sim, seg)).toEqual(dark(4));
  });

  it('a single digit whose common is on GND', async () => {
    circuit(1, 'cathode', [['GND.1', 'COM.1']]);
    const { sim, seg, run } = boot(1, 'cathode');
    run();
    expect((await shownAfter(seg, 100)).some(Boolean)).toBe(true);
    expect(await stop(sim, seg)).toEqual(dark(1));
  });

  it("a single digit whose common is not wired (every digit shows), as the gallery's counter wires it", async () => {
    // The gallery's "Uno: 7-Segment Counter" wires its common to a pin name
    // the part does not have, so no select pin is wired.
    circuit(1, 'cathode', []);
    const { sim, seg, run } = boot(1, 'cathode');
    run();
    expect((await shownAfter(seg, 100)).some(Boolean)).toBe(true);
    expect(await stop(sim, seg)).toEqual(dark(1));
  });
});
