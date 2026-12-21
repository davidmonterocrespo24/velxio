/**
 * A 7-segment display pin nothing drives passes no current: it selects no
 * digit and lights no segment (simulation/parts/sevenSegPins.ts,
 * simulation/parts/ChipParts.ts).
 *
 * A board pad the guest released (an input) or never configured (every pad
 * comes out of reset an input) is such a pin, and so is a select pin no wire
 * reaches. The level channel cannot tell: a pin nobody ever drove reads LOW
 * there, the level a common cathode is selected on. The part reads the pad's
 * drive where the engine reports it, and a pin no channel has said anything
 * about is open.
 *
 * The first cases run a real Uno (avr8js behind AVRSimulator) on the
 * sevenseg-tristate-mux fixture with the real '7segment' part attached as
 * DynamicComponent attaches it; the others attach the part to a real
 * PinManager, with DynamicComponent's resolvers and without them.
 */
import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest';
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

const bits = (p: number) => Array.from({ length: 8 }, (_, i) => (p >> i) & 1);
const DARK = bits(0);
type Display = { values: number[]; digits: number; common: string };

// ── On a real Uno ────────────────────────────────────────────────────────────

const HEX = readFileSync(
  fileURLToPath(new URL('./board-buses/fixtures/sevenseg-tristate-mux/uno/sevenseg-tristate-mux.ino.hex', import.meta.url)),
  'utf-8',
);
const BOARD = 'uno-7seg';
const SEGMENTS = ['A', 'B', 'C', 'D', 'E', 'F', 'G', 'DP'];
const DIGITS = ['DIG1', 'DIG2', 'DIG3', 'DIG4'];
const state = {
  components: [{ id: 'seg', metadataId: '7segment', x: 0, y: 0, properties: { digits: 4, common: 'cathode' } }],
  wires: [
    ...SEGMENTS.map((s, i) => ({ id: `s${i}`, start: { componentId: BOARD, pinName: String(2 + i) }, end: { componentId: 'seg', pinName: s } })),
    ...DIGITS.map((d, i) => ({ id: `d${i}`, start: { componentId: BOARD, pinName: `A${i}` }, end: { componentId: 'seg', pinName: d } })),
  ],
  boards: [{ id: BOARD, boardKind: 'arduino-uno' }],
};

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
  vi.useRealTimers();
  useSimulatorStore.setState({ boards: [], components: [], wires: [] } as never);
  useElectricalStore.getState().reset();
  busRegistry.clear();
});

/** Run the fixture on a real Uno with the display attached as DynamicComponent attaches it. */
function boot(): { seg: Display; cmd: (line: string) => string } {
  busRegistry.setResolver(createStoreNetResolver(() => state as never));
  busRegistry.netlistChanged();
  const sim = new AVRSimulator(new PinManager(), 'uno');
  busRegistry.bindBoard(BOARD, sim);
  cleanups.push(() => busRegistry.unbindBoard(BOARD));
  sim.loadHex(HEX);
  let out = '';
  sim.onSerialData = (ch: string) => {
    out += ch;
  };
  cleanups.push(() => sim.stop());
  const seg: Display = { values: new Array(32).fill(0), digits: 4, common: 'cathode' };
  const tracer = (idOrPin: string, maybePin?: string): number | null =>
    traceDetailed(state as never, maybePin !== undefined ? idOrPin : 'seg', maybePin ?? idOrPin, 0).arduinoPin;
  cleanups.push(
    PartSimulationRegistry.get('7segment')!.attachEvents!(
      seg as unknown as HTMLElement,
      sim as never,
      (pad) => tracer(pad),
      'seg',
      (pinName: string) =>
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
        ),
    ),
  );
  sim.start();
  for (let i = 0; i < 3000 && !out.includes('READY'); i++) frame();
  expect(out).toContain('READY');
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
  return { seg, cmd };
}

async function shownAfter(el: Display, ms: number): Promise<number[]> {
  for (let i = 0; i < ms; i++) frame();
  await new Promise((r) => setTimeout(r, 60));
  return [...el.values];
}

describe('a common cathode whose select pin the sketch does not drive, on a real Uno', () => {
  it('select pins never configured (A2, A3 inputs since reset): DIG3 and DIG4 stay dark', async () => {
    const { seg } = boot();
    for (let i = 0; i < 60; i++) frame();
    expect(await shownAfter(seg, 40)).toEqual([...bits(0x06), ...bits(0x5b), ...DARK, ...DARK]);
  });

  it('digits deselected by switching the common to INPUT: each digit shows its own pattern', async () => {
    const { seg, cmd } = boot();
    expect(cmd('z')).toBe('z');
    for (let i = 0; i < 60; i++) frame();
    expect(await shownAfter(seg, 40)).toEqual([...bits(0x06), ...bits(0x5b), ...bits(0x4f), ...bits(0x66)]);
  });
});

// ── On a pin manager ─────────────────────────────────────────────────────────

describe('a display pin nothing drives, on a board pin manager', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    // A board on the canvas: the pins own the display.
    useSimulatorStore.setState({ boards: [{ id: 'uno', boardKind: 'arduino-uno' }] } as never);
  });

  /** Attach as DynamicComponent does (a default resolver per pin), `wired` mapping display pins to board pins. */
  function attach(el: Display, pm: PinManager, wired: Record<string, number>): () => void {
    const tracer = (idOrPin: string, maybePin?: string): number | null => wired[maybePin ?? idOrPin] ?? null;
    const getPinResolver = (pin: string) =>
      createDefaultPinResolver(
        'seg',
        pin,
        {
          components: [],
          boards: [],
          wires: [],
          ownerBoard: null,
          ownerBoardVcc: 5,
          subscribeArduinoPin: (p, cb) => pm.onPinChange(p, cb),
          readArduinoPin: (p) => pm.getPinState(p),
        },
        tracer,
      );
    const off = PartSimulationRegistry.get('7segment')!.attachEvents!(
      el as unknown as HTMLElement,
      { pinManager: pm } as never,
      (pad) => tracer(pad),
      'seg',
      getPinResolver as never,
    );
    cleanups.push(off);
    return off;
  }

  /** Attach with no resolvers: the part reads the pin manager itself (harnesses, older builds). */
  function attachLegacy(el: Display, pm: PinManager, wired: Record<string, number>): () => void {
    const off = PartSimulationRegistry.get('7segment')!.attachEvents!(
      el as unknown as HTMLElement,
      { pinManager: pm } as never,
      (pad) => wired[pad] ?? null,
      'seg',
    );
    cleanups.push(off);
    return off;
  }

  it("a common anode's segment pin the sketch never configured, or released, is dark", () => {
    const pm = new PinManager();
    /** A pad the guest drives, on both channels, as the AVR and RP2040 report it. */
    const drive = (pin: number, high: boolean) => {
      pm.reportPad(pin, high ? 'high' : 'low', 0, 0);
      pm.triggerPinChange(pin, high, 'mcu');
    };
    drive(14, true); // DIG1 selected
    drive(3, false); // B lit
    const el: Display = { values: new Array(32).fill(0), digits: 4, common: 'anode' };
    attach(el, pm, { A: 2, B: 3, DIG1: 14 });
    vi.advanceTimersByTime(20);
    // A (D2) was never configured: dark, though a common anode lights on LOW.
    expect(el.values.slice(0, 8)).toEqual(bits(0x02));
    // pinMode(B, INPUT): an input lights nothing, whatever its latch holds.
    pm.reportPad(3, 'z', 0, 0);
    vi.advanceTimersByTime(20);
    expect(el.values.slice(0, 8)).toEqual(DARK);
  });

  it('a select pin the sketch never drove selects nothing, and one it drives selects its digit', () => {
    const pm = new PinManager();
    pm.triggerPinChange(2, true, 'mcu'); // A lit
    const el: Display = { values: new Array(32).fill(0), digits: 4, common: 'cathode' };
    attach(el, pm, { A: 2, DIG1: 14, DIG2: 15 });
    vi.advanceTimersByTime(20);
    expect(el.values).toEqual(new Array(32).fill(0));
    pm.triggerPinChange(15, false, 'mcu');
    vi.advanceTimersByTime(20);
    expect(el.values.slice(8, 16)).toEqual(bits(0x01));
    expect(el.values.slice(0, 8)).toEqual(DARK);
  });

  it('on an engine that reports directions (the ESP32 bridges): an output selects with no level reported, and an input does not', () => {
    const pm = new PinManager();
    pm.triggerPinChange(2, true, 'mcu'); // A lit
    const el: Display = { values: new Array(32).fill(0), digits: 4, common: 'cathode' };
    attach(el, pm, { A: 2, B: 3, C: 4, DIG1: 14, DIG2: 15 });
    vi.advanceTimersByTime(20);
    expect(el.values.slice(0, 16)).toEqual([...DARK, ...DARK]);
    // pinMode(OUTPUT) on DIG1's pad: it comes out of reset LOW, and a write
    // of the same level reports nothing.
    pm.setPinDirection(14, 1);
    vi.advanceTimersByTime(20);
    expect(el.values.slice(0, 8)).toEqual(bits(0x01));
    // DIG2 driven LOW while B lights, then released with pinMode(INPUT)
    // before C lights: no current through it from then on.
    pm.triggerPinChange(15, false, 'mcu');
    pm.setPinDirection(15, 1);
    pm.triggerPinChange(3, true, 'mcu');
    pm.setPinDirection(15, 0);
    pm.triggerPinChange(4, true, 'mcu');
    vi.advanceTimersByTime(20);
    // No board clock here: a deselected digit keeps what it showed last
    // (A, B), and the selected one follows every segment (A, B, C).
    expect(el.values.slice(0, 16)).toEqual([...bits(0x07), ...bits(0x03)]);
  });

  it('a select pin unwired between two runs leaves its digit dark', () => {
    const el: Display = { values: new Array(32).fill(0), digits: 4, common: 'cathode' };
    const pm = new PinManager();
    // Run 1: A on D2, DIG1 on A0 (14), DIG2 on A1 (15). The sketch shows A on
    // both digits.
    let off = attach(el, pm, { A: 2, DIG1: 14, DIG2: 15 });
    pm.triggerPinChange(15, false, 'mcu');
    pm.triggerPinChange(14, false, 'mcu');
    pm.triggerPinChange(2, true, 'mcu');
    vi.advanceTimersByTime(20);
    expect(el.values.slice(0, 16)).toEqual([...bits(0x01), ...bits(0x01)]);
    // Stop, and DIG2's wire is removed while stopped; Run attaches again.
    pm.hardResetPinStates();
    off();
    off = attach(el, pm, { A: 2, DIG1: 14 });
    pm.triggerPinChange(14, true, 'mcu'); // DIG1 deselected
    pm.triggerPinChange(2, true, 'mcu'); // A lit on its pin
    vi.advanceTimersByTime(20);
    // DIG2 carries no current: dark, whatever it showed before.
    expect(el.values.slice(8, 16)).toEqual(DARK);
  });

  it('with no resolvers, a cathode select held LOW before the attach selects its digit, and one never driven does not', () => {
    const pm = new PinManager();
    pm.triggerPinChange(14, false, 'mcu'); // DIG1 held LOW since before the attach
    pm.triggerPinChange(2, true, 'mcu'); // A
    const el: Display = { values: new Array(32).fill(0), digits: 4, common: 'cathode' };
    attachLegacy(el, pm, { A: 2, B: 3, DIG1: 14, DIG2: 15 });
    // B lit after the attach: the selected digit shows A, held since before
    // it, and B.
    pm.triggerPinChange(3, true, 'mcu');
    vi.advanceTimersByTime(20);
    expect(el.values.slice(0, 8)).toEqual(bits(0x03));
    // DIG2 (A1) was never driven: not selected, dark.
    expect(el.values.slice(8, 16)).toEqual(DARK);
  });
});
