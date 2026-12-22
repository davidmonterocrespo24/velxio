// @vitest-environment jsdom
/**
 * Whose time the scope shows (velxio/velxio-prod#530): each run of a board from
 * its own zero, and the rows of two boards side by side.
 *
 * Before:
 *  - A board's clock counts from zero again at each Run, and its channels kept
 *    the samples of the run before, all of them later than the new clock: until
 *    the new run had lasted as long as the old one, the screen showed the old
 *    trace at the same times.
 *  - Every board counts from its own start. The screen ended at the clock
 *    furthest ahead, so the rows of a board that started half a second later
 *    stood still at every time base below that.
 *  - A board behind a bridge was on the page's clock, whatever ran behind it.
 *
 * The panel is rendered as in oscilloscope-long-timebase.test.ts.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { createElement, act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { Oscilloscope } from '../components/simulator/Oscilloscope';
import { useOscilloscopeStore } from '../store/useOscilloscopeStore';
import {
  useSimulatorStore,
  getBoardSimulator,
  boardScopeClockMs,
  Esp32BridgeShim,
} from '../store/useSimulatorStore';
import { BridgeScopeFeed, type BridgeScope } from '../simulation/externalPinScope';
import { PinManager } from '../simulation/PinManager';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const W = 800;
const ROW_H = 60;
const HIGH_Y = Math.round(ROW_H * 0.15);
const LOW_Y = Math.round(ROW_H * 0.85);
const UNO = 'arduino-uno'; // the store's first board

/** Where the drawing code puts a trace's edges: its strokes from one level to the other. */
class RecordingContext {
  edges: number[] = [];
  private path: number[] = [];
  private at: { x: number; y: number } | null = null;
  strokeStyle = '';
  fillStyle = '';
  lineWidth = 1;
  font = '';
  textAlign = 'left';
  clearRect(): void {
    this.edges = [];
  }
  beginPath(): void {
    this.path = [];
    this.at = null;
  }
  moveTo(x: number, y: number): void {
    this.at = { x, y };
  }
  lineTo(x: number, y: number): void {
    const a = this.at;
    const levels = a && [a.y, y].sort((m, n) => m - n).join() === [HIGH_Y, LOW_Y].join();
    if (a && a.x === x && levels) this.path.push(Math.round(x));
    this.at = { x, y };
  }
  stroke(): void {
    this.edges.push(...this.path);
  }
  fillText(): void {}
  setLineDash(): void {}
  scale(): void {}
  setTransform(): void {}
}

const contexts = new Map<HTMLCanvasElement, RecordingContext>();
const frames = new Map<number, FrameRequestCallback>();
const clocks: Record<string, number> = {};
let frameId = 0;
let host: HTMLDivElement;
let root: Root;

beforeEach(() => {
  contexts.clear();
  frames.clear();
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockImplementation(function (
    this: HTMLCanvasElement,
  ) {
    const ctx = contexts.get(this) ?? new RecordingContext();
    contexts.set(this, ctx);
    return ctx as unknown as CanvasRenderingContext2D;
  } as never);
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(
    () =>
      ({
        x: 0,
        y: 0,
        left: 0,
        top: 0,
        right: W,
        bottom: ROW_H,
        width: W,
        height: ROW_H,
      }) as DOMRect,
  );
  vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) => {
    frames.set(++frameId, cb);
    return frameId;
  });
  vi.stubGlobal('cancelAnimationFrame', (id: number) => {
    frames.delete(id);
  });
  useOscilloscopeStore.getState().resetChannels();
  useOscilloscopeStore.setState({ open: true, running: true, timeDivMs: 1 });
  useOscilloscopeStore.getState().setTriggerMode('auto');
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
  for (const id of Object.keys(clocks)) {
    setRunning(id, false);
    delete (getBoardSimulator(id) as { scopeClockMs?: unknown } | undefined)?.scopeClockMs;
    delete clocks[id];
  }
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

/** The test holds `id`'s clock: an own property beats the engine's method. */
function clock(id: string, ms: number): void {
  clocks[id] = ms;
  (getBoardSimulator(id) as unknown as { scopeClockMs: () => number }).scopeClockMs = () =>
    clocks[id]!;
}

function setRunning(id: string, running: boolean): void {
  useSimulatorStore.setState((s) => ({
    boards: s.boards.map((b) => (b.id === id ? { ...b, running } : b)),
  }));
}

/** A channel on pin 13 of `id`, HIGH from `at`. */
function channel(id: string, at: number): string {
  const s = useOscilloscopeStore.getState();
  s.addChannel(id, 13, 'D13', 5);
  s.pushSample(`osc-ch-${id}-13`, at, true);
  return `osc-ch-${id}-13`;
}

const times = (channelId: string) =>
  useOscilloscopeStore.getState().samples[channelId]!.map((s) => s.timeMs);

function frame(): void {
  act(() => {
    const due = [...frames.values()];
    frames.clear();
    for (const cb of due) cb(0);
  });
}

/** Where row `index` has its edges, in pixels of the 800 the ten divisions take. */
function edgesAt(index: number): number[] {
  const canvas = host.querySelectorAll('.osc-channel-row')[index]!.querySelector('canvas')!;
  return contexts.get(canvas as HTMLCanvasElement)!.edges;
}

describe('a run of a board starts a new trace', () => {
  it('drops what its channels hold of the run before, and keeps what its pads were given at zero', () => {
    const id = channel(UNO, 500);
    const s = useOscilloscopeStore.getState();
    s.pushSample(id, 4000, false);
    // The program is loaded, its clock at zero: the circuit holds the pad HIGH.
    s.pushSample(id, 0, true);
    useSimulatorStore.getState().startBoard(UNO);
    clocks[UNO] = 0;
    expect(times(id)).toEqual([0]);
  });

  it('leaves the other boards alone, and lets go of a trigger only the old run had fired', () => {
    const s = useOscilloscopeStore.getState();
    const uno = channel(UNO, 500);
    s.addChannel('another-board', 13, 'D13', 5);
    s.pushSample('osc-ch-another-board-13', 700, true);
    s.setTriggerMode('normal');
    s.pushSample(uno, 800, false);
    s.pushSample(uno, 900, true);
    expect(useOscilloscopeStore.getState().triggeredAtMs).toBe(900);

    s.boardStarted('another-board');
    expect(times(uno)).toEqual([500, 800, 900]);
    expect(useOscilloscopeStore.getState().triggeredAtMs).toBe(900);

    s.boardStarted(UNO);
    expect(times(uno)).toEqual([]);
    expect(useOscilloscopeStore.getState()).toMatchObject({
      triggeredAtMs: null,
      triggerStatus: 'armed',
    });
  });

  it.each([
    ['Pause ends', () => useOscilloscopeStore.getState().setCapturing(true)],
    ['a Single capture is armed again', () => useOscilloscopeStore.getState().rearmTrigger()],
    ['the trigger mode is chosen', () => useOscilloscopeStore.getState().setTriggerMode('normal')],
  ])('keeps a paused picture until %s', (_when, goOn) => {
    const id = channel(UNO, 500);
    const s = useOscilloscopeStore.getState();
    s.setCapturing(false);
    s.boardStarted(UNO);
    s.pushSample(id, 20, true); // paused: nothing is taken
    expect(times(id)).toEqual([500]);
    goOn();
    expect(times(id)).toEqual([]);
    s.pushSample(id, 30, true);
    expect(times(id)).toEqual([30]);
    s.setCapturing(false);
    s.setCapturing(true); // no run began meanwhile
    expect(times(id)).toEqual([30]);
  });
});

describe('two boards on one screen', () => {
  let pico: string;
  beforeEach(() => {
    useSimulatorStore.getState().addBoard('raspberry-pi-pico', 600, 100);
    pico = useSimulatorStore.getState().boards.at(-1)!.id;
    // The Pico started half a second after the Uno. Each moved its pin half a
    // millisecond ago.
    clock(UNO, 2000);
    clock(pico, 1500);
    channel(UNO, 1999.5);
    channel(pico, 1499.5);
    setRunning(UNO, true);
    setRunning(pico, true);
  });
  afterEach(() => {
    act(() => useSimulatorStore.getState().removeBoard(pico));
    delete clocks[pico];
  });

  it("shows each board's now at the right edge of its row", () => {
    act(() => root.render(createElement(Oscilloscope)));
    frame();
    expect([edgesAt(0), edgesAt(1)]).toEqual([[760], [760]]);
  });

  it('a board that stops stays where it was, and moves on to the left', () => {
    act(() => root.render(createElement(Oscilloscope)));
    frame();
    setRunning(pico, false);
    clocks[UNO] = 2003;
    frame();
    expect([edgesAt(0), edgesAt(1)]).toEqual([[520], [520]]);
  });

  it('a trigger on the board behind holds both rows, however their clocks drift', () => {
    act(() => root.render(createElement(Oscilloscope)));
    frame();
    const s = useOscilloscopeStore.getState();
    act(() => {
      s.setTriggerMode('normal');
      s.setTriggerChannel(`osc-ch-${pico}-13`);
      s.pushSample(`osc-ch-${pico}-13`, 1499.7, false);
      s.pushSample(`osc-ch-${pico}-13`, 1500, true); // the edge that fires: mid screen
    });
    frame();
    const held = [edgesAt(0), edgesAt(1)];
    expect(held).toEqual([[360], [360, 376, 400]]);
    clocks[UNO] = 2060;
    clocks[pico] = 1520;
    frame();
    expect([edgesAt(0), edgesAt(1)]).toEqual(held);
  });
});

describe('a board behind a bridge', () => {
  const PIN = 4;
  function bridge(extra: Partial<BridgeScope>) {
    const samples: Array<[number, boolean, number]> = [];
    const heard: Array<[number, number]> = [];
    const b: BridgeScope = {
      onPinChangeWithTime: (pin, state, timeMs) => samples.push([pin, state, timeMs]),
      scopePadEdge: (pin, timeMs) => {
        // before the sample, not after it
        expect(samples.length).toBe(heard.length);
        heard.push([pin, timeMs]);
      },
      ...extra,
    };
    return { b, samples, heard };
  }

  it("is on the guest's clock when its engine has one", () => {
    let ms: number | null = 12.5;
    const { b, samples, heard } = bridge({ scopeClockMs: () => ms, scopeDrawsHardwareBuses: true });
    const feed = new BridgeScopeFeed(b);
    expect([feed.clockMs(), feed.drawsHardwareBuses]).toEqual([12.5, true]);
    feed.emit(null, PIN, true);
    ms = 13;
    feed.emit(null, PIN, true); // the solver says it again
    feed.emit(null, PIN, false);
    expect(samples).toEqual([
      [PIN, true, 12.5],
      [PIN, false, 13],
    ]);
    expect(heard).toEqual([
      [PIN, 12.5],
      [PIN, 13],
    ]);
  });

  it("is on the page's clock when it has none", () => {
    vi.spyOn(performance, 'now').mockReturnValue(61_000);
    const none = bridge({ scopeClockMs: () => null });
    expect(new BridgeScopeFeed(none.b).clockMs()).toBe(61_000);
    const backend: BridgeScope = { onPinChangeWithTime: null };
    const feed = new BridgeScopeFeed(backend);
    expect([feed.clockMs(), feed.drawsHardwareBuses]).toEqual([61_000, false]);
    feed.emit(null, PIN, true); // and nobody listens
  });

  it("the ESP32's shim says so to the scope", () => {
    const { b } = bridge({ scopeClockMs: () => 7, scopeDrawsHardwareBuses: true });
    const shim = new Esp32BridgeShim(
      Object.assign(b, { boardId: 'e', boardKind: 'esp32' }) as never,
      new PinManager(),
    );
    expect([shim.scopeClockMs(), shim.scopeDrawsHardwareBuses]).toEqual([7, true]);
    expect(boardScopeClockMs('no-such-board')).toBeNull();
  });
});
