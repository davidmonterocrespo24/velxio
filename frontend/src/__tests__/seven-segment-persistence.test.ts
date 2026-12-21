/**
 * Persistence of vision for the 7-segment display
 * (simulation/parts/sevenSegPersistence.ts, and its use in
 * simulation/parts/ChipParts.ts), on a fake guest clock.
 *
 * The first half drives the integrator alone, the way the part drives it: the
 * light of the levels that held is accounted before every change. The second
 * half attaches the real '7segment' part to a fake board whose bus binding
 * carries that clock, with a resolver per pin, and reads what the element
 * shows: the poll that closes a window no edge closes, the detach and the
 * re-attach, the seed, the owners, the colon, and a board with no clock or
 * one that is not running.
 * seven-segment-multiplex.test.ts runs the same physics on a real Uno.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import {
  LIT_FLOOR,
  LIT_RELATIVE,
  SevenSegPersistence,
  WINDOW_S,
  type PersistenceClock,
  type PersistenceStep,
} from '../simulation/parts/sevenSegPersistence';
import { PartSimulationRegistry } from '../simulation/parts/PartSimulationRegistry';
import '../simulation/parts/ChipParts';
import { PinManager } from '../simulation/PinManager';
import { useSimulatorStore } from '../store/useSimulatorStore';
import { useElectricalStore } from '../store/useElectricalStore';
import { sevenSegmentSenseKey } from '../simulation/benchParts';

const HZ = 16_000_000;
const US = HZ / 1e6;
const MS = HZ / 1e3;

class FakeClock implements PersistenceClock {
  t = 0;
  hz = HZ;
  now(): number {
    return this.t;
  }
  clockHz(): number {
    return this.hz;
  }
}

/** Segments A..G, DP on bits 0..7. */
const bits = (p: number) => Array.from({ length: 8 }, (_, i) => (p >> i) & 1);
/** 1, 2., 3, 4. */
const PATTERNS = [0x06, 0x5b | 0x80, 0x4f, 0x66];
const SHOWN_1234 = PATTERNS.flatMap(bits);

/**
 * A display's live levels and its integrator, as the part drives it: the
 * light is accounted before each change (advance) and at the wall-clock poll
 * (poll).
 */
class Rig {
  readonly clock = new FakeClock();
  readonly segments = [0, 0, 0, 0, 0, 0, 0, 0];
  readonly selected: boolean[];
  readonly shown: number[][];
  readonly p: SevenSegPersistence;
  readonly steps: PersistenceStep[] = [];
  /** Every window that closed, as the element shows it. */
  readonly frames: number[][] = [];

  constructor(digits = 4) {
    this.selected = new Array<boolean>(digits).fill(false);
    this.shown = Array.from({ length: digits }, () => new Array<number>(8).fill(0));
    this.p = new SevenSegPersistence(digits, this.clock);
    this.p.restart();
  }

  private record(step: PersistenceStep): PersistenceStep {
    this.steps.push(step);
    if (step === 'closed') this.frames.push(this.shown.flat());
    return step;
  }
  private account(): void {
    this.record(this.p.advance(this.segments, this.selected, this.shown));
  }
  segment(i: number, lit: number | boolean): void {
    this.account();
    this.segments[i] = lit ? 1 : 0;
  }
  /** Every segment written at the present cycle, A first. */
  pattern(p: number): void {
    bits(p).forEach((b, i) => this.segment(i, b));
  }
  select(d: number, on: boolean): void {
    this.account();
    this.selected[d] = on;
  }
  poll(): PersistenceStep {
    return this.record(this.p.poll(this.segments, this.selected, this.shown));
  }
  wait(cycles: number): void {
    this.clock.t += cycles;
  }
  flat(): number[] {
    return this.shown.flat();
  }
  /** Refresh `digits` digits from PATTERNS, `hold` cycles each, blanking at one cycle between them, for `total` cycles. */
  multiplex(digits: number, hold: number, total: number): void {
    for (let k = 0, t = 0; t < total; k++, t += hold) {
      const d = k % digits;
      for (let o = 0; o < digits; o++) this.select(o, false);
      this.pattern(PATTERNS[d]);
      this.select(d, true);
      this.wait(hold);
    }
  }
}

// ── The integrator ───────────────────────────────────────────────────────────

describe('the integrator, on a fake guest clock', () => {
  it('is set as the eye sees a display: a 25 ms window, a 0.2 % floor, 10 % of the brightest', () => {
    expect({ WINDOW_S, LIT_FLOOR, LIT_RELATIVE }).toEqual({ WINDOW_S: 0.025, LIT_FLOOR: 0.002, LIT_RELATIVE: 0.1 });
  });

  for (const order of ['the segments first', 'the selects first'] as const) {
    it(`a state of no length never shows: one latch edge moves segments and selects, ${order}`, () => {
      const rig = new Rig();
      rig.pattern(PATTERNS[0]);
      rig.select(0, true);
      let current = 0;
      for (let k = 0; k < 60; k++) {
        rig.wait(2 * MS);
        const next = (current + 1) % 4;
        // All at one cycle, one output at a time, as a latch's outputs reach the part.
        if (order === 'the segments first') {
          rig.pattern(PATTERNS[next]);
          rig.select(current, false);
          rig.select(next, true);
        } else {
          rig.select(current, false);
          rig.select(next, true);
          rig.pattern(PATTERNS[next]);
        }
        current = next;
      }
      expect(rig.steps).toContain('closed');
      expect(rig.flat()).toEqual(SHOWN_1234);
    });
  }

  it('a ghost of a few microseconds does not show: the next segments written before the deselect', () => {
    const rig = new Rig();
    rig.pattern(PATTERNS[0]);
    rig.select(0, true);
    let current = 0;
    for (let k = 0; k < 60; k++) {
      rig.wait(2 * MS);
      const next = (current + 1) % 4;
      // A digitalWrite every 4 us: the current digit carries the next one's
      // first segment for 36 us a refresh. Three refreshes a window make
      // 0.43 % of it, above the floor: the brightest segment's share hides it.
      bits(PATTERNS[next]).forEach((b, i) => {
        rig.segment(i, b);
        rig.wait(4 * US);
      });
      rig.select(current, false);
      rig.wait(4 * US);
      rig.select(next, true);
      current = next;
    }
    expect((3 * 36 * US) / (WINDOW_S * HZ)).toBeGreaterThan(LIT_FLOOR);
    expect(rig.flat()).toEqual(SHOWN_1234);
  });

  it('a glimmer of a few microseconds a window is no light, even with nothing brighter', () => {
    const rig = new Rig(1);
    rig.select(0, true);
    for (let k = 0; k < 4; k++) {
      rig.segment(0, 1);
      rig.wait(20 * US);
      rig.segment(0, 0);
      rig.wait(25 * MS);
    }
    expect(rig.steps).toContain('closed');
    expect(rig.flat()).toEqual(bits(0));
  });

  it('a digit the sketch stops refreshing holds through one window and goes dark at the second', () => {
    const rig = new Rig();
    const refresh = (digits: number[], ms: number) => {
      for (let t = 0; t < ms; t += 2) {
        const d = digits[(t / 2) % digits.length];
        for (const other of [0, 1, 2, 3]) rig.select(other, false);
        rig.pattern(PATTERNS[d]);
        rig.select(d, true);
        rig.wait(2 * MS);
      }
    };
    // Digit 3 (the fourth) is refreshed last at 62-64 ms, in the window that
    // closes at 75 ms.
    refresh([0, 1, 2, 3], 64);
    rig.poll();
    expect(rig.flat()).toEqual(SHOWN_1234);
    // The window from 75 to 100 ms does not refresh it: it holds.
    refresh([0, 1, 2], 36);
    expect(rig.poll()).toBe('closed');
    expect(rig.flat()).toEqual(SHOWN_1234);
    // The window from 100 to 125 ms does not either: dark.
    refresh([0, 1, 2], 26);
    expect(rig.poll()).toBe('closed');
    expect(rig.flat()).toEqual([...SHOWN_1234.slice(0, 24), ...bits(0)]);
  });

  it('a display that comes round slower than a window shows every digit in every window: 8 digits at 4 ms, a 32 ms refresh', () => {
    // 0..7, as a sketch that waits 4 ms per digit shows them.
    const EIGHT = [0x3f, 0x06, 0x5b, 0x4f, 0x66, 0x6d, 0x7d, 0x07];
    const rig = new Rig(8);
    for (let k = 0; k < 100; k++) {
      const d = k % 8;
      for (let o = 0; o < 8; o++) rig.select(o, false);
      rig.pattern(EIGHT[d]);
      rig.select(d, true);
      rig.wait(4 * MS);
    }
    // A window sees about six of the eight digits; the first two windows
    // have no window before them to hold from.
    expect(rig.frames.length).toBeGreaterThan(10);
    for (const frame of rig.frames.slice(2)) expect(frame).toEqual(EIGHT.flatMap(bits));
  });

  it('a display that comes round slower than that flickers: 4 digits at 25 ms, a 100 ms refresh, each dark for a window between its refreshes', () => {
    const rig = new Rig();
    rig.multiplex(4, 25 * MS, 1000 * MS);
    for (let d = 0; d < 4; d++) {
      const rows = rig.frames.map((f) => f.slice(d * 8, d * 8 + 8));
      expect(rows.some((row) => row.every((b) => b === 0))).toBe(true);
      expect(rows.some((row) => row.join() === bits(PATTERNS[d]).join())).toBe(true);
    }
  });

  it('a digit refreshed blank shows blank: the hold is for digits the window did not refresh', () => {
    const rig = new Rig();
    rig.multiplex(4, 2 * MS, 64 * MS);
    rig.poll();
    expect(rig.flat()).toEqual(SHOWN_1234);
    // Digit 0 keeps its turn in the refresh with every segment off, as a
    // sketch blanks a leading zero.
    for (let k = 0; k < 32; k++) {
      const d = k % 4;
      for (let o = 0; o < 4; o++) rig.select(o, false);
      rig.pattern(d === 0 ? 0 : PATTERNS[d]);
      rig.select(d, true);
      rig.wait(2 * MS);
    }
    rig.poll();
    expect(rig.flat()).toEqual([...bits(0), ...SHOWN_1234.slice(8)]);
  });

  it('a static display shows after one window, and not before', () => {
    const rig = new Rig();
    rig.pattern(PATTERNS[2]);
    rig.select(2, true);
    rig.wait(WINDOW_S * HZ - 1);
    expect(rig.poll()).toBe('open');
    expect(rig.flat()).toEqual(new Array(32).fill(0));
    rig.wait(1);
    expect(rig.poll()).toBe('closed');
    expect(rig.flat()).toEqual([...bits(0), ...bits(0), ...bits(PATTERNS[2]), ...bits(0)]);
  });

  it('equal low duty on every segment (a dimmed display) still shows', () => {
    const rig = new Rig();
    let current = 0;
    for (let k = 0; k < 60; k++) {
      // Each digit lit 100 us of its 2 ms: 1.25 % of the time for every segment.
      rig.pattern(PATTERNS[current]);
      rig.select(current, true);
      rig.wait(100 * US);
      rig.select(current, false);
      rig.wait(1900 * US);
      current = (current + 1) % 4;
    }
    expect(rig.flat()).toEqual(SHOWN_1234);
  });

  it('the light of a level that changed inside a window shows with it, and alone a whole window later', () => {
    const rig = new Rig(1);
    rig.select(0, true);
    rig.pattern(0x01); // A
    rig.wait(20 * MS);
    rig.pattern(0x02); // B
    rig.wait(10 * MS);
    expect(rig.poll()).toBe('closed');
    // A for 20 ms and B for 5 ms of the first window.
    expect(rig.flat()).toEqual(bits(0x03));
    // One poll long after: the window that held the change closes where it
    // filled, and the whole windows after it are B alone.
    rig.wait(60 * MS);
    expect(rig.poll()).toBe('closed');
    expect(rig.flat()).toEqual(bits(0x02));
  });

  it('a window closes where it fills: A for 20 ms, then B, and the first poll 60 ms later shows B alone', () => {
    const rig = new Rig(1);
    rig.select(0, true);
    rig.pattern(0x01); // A
    rig.wait(20 * MS);
    rig.pattern(0x02); // B
    rig.wait(60 * MS);
    expect(rig.poll()).toBe('closed');
    // Had the whole 80 ms gone into the one window that closes, A's 20 ms
    // would be a quarter of it and show next to B.
    expect(rig.flat()).toEqual(bits(0x02));
  });

  it('a clock that goes back (the board rebooted) opens a fresh window: nothing before it shows', () => {
    const rig = new Rig(1);
    rig.select(0, true);
    rig.pattern(0x01); // A for 20 ms
    rig.wait(20 * MS);
    expect(rig.poll()).toBe('open');
    // Rebooted: the counter starts again from a few cycles.
    rig.clock.t = 1000;
    rig.pattern(0x02); // B from here
    rig.wait(WINDOW_S * HZ - 1);
    expect(rig.poll()).toBe('open');
    rig.wait(1);
    expect(rig.poll()).toBe('closed');
    // Without the reboot, A's 20 ms and B's 5 ms would share one window and both show.
    expect(rig.flat()).toEqual(bits(0x02));
  });

  it('with no rate (no SoC yet) nothing is timed, and the time before the rate is not counted', () => {
    const rig = new Rig(1);
    rig.clock.hz = 0;
    rig.select(0, true);
    rig.pattern(0x01);
    rig.wait(100 * MS);
    expect(rig.poll()).toBe('untimed');
    expect(rig.steps.every((s) => s === 'untimed')).toBe(true);
    expect(rig.flat()).toEqual(bits(0));
    // The SoC is up: a fresh window from here.
    rig.clock.hz = HZ;
    expect(rig.poll()).toBe('open');
    rig.wait(10 * MS);
    expect(rig.poll()).toBe('open');
    rig.wait(15 * MS);
    expect(rig.poll()).toBe('closed');
    expect(rig.flat()).toEqual(bits(0x01));
  });

  it('a clock that throws or reads NaN is no clock', () => {
    const p = new SevenSegPersistence(1, {
      now: () => NaN,
      clockHz: () => HZ,
    });
    const q = new SevenSegPersistence(1, {
      now: () => 0,
      clockHz: () => {
        throw new Error('no SoC');
      },
    });
    const shown = [[0, 0, 0, 0, 0, 0, 0, 0]];
    expect(p.restart()).toBe(false);
    expect(p.advance([1, 0, 0, 0, 0, 0, 0, 0], [true], shown)).toBe('untimed');
    expect(q.advance([1, 0, 0, 0, 0, 0, 0, 0], [true], shown)).toBe('untimed');
  });

  it('a clock that stands still while the pins move gives no time: untimed until it moves, then a fresh window', () => {
    const rig = new Rig(1);
    rig.select(0, true);
    rig.pattern(0x01); // A
    rig.wait(30 * MS);
    expect(rig.poll()).toBe('closed');
    expect(rig.p.timing()).toBe(true);
    // From here the clock reads the same while the pins keep moving (a
    // stand-in clock that kept its count when the guest rebooted): the next
    // poll finds edges and no time.
    rig.pattern(0x02); // B
    expect(rig.poll()).toBe('untimed');
    expect(rig.p.timing()).toBe(false);
    rig.pattern(0x04); // C: an edge at the same reading is untimed too
    expect(rig.steps.at(-1)).toBe('untimed');
    expect(rig.poll()).toBe('untimed');
    // The clock moves again: a fresh window from there, C alone in it.
    rig.wait(1);
    expect(rig.poll()).toBe('open');
    rig.wait(WINDOW_S * HZ);
    expect(rig.poll()).toBe('closed');
    expect(rig.flat()).toEqual(bits(0x04));
  });

  it('a clock that stands still with no pin moving is a static display, not a stall', () => {
    const rig = new Rig(1);
    rig.select(0, true);
    rig.pattern(0x01);
    rig.wait(10 * MS);
    expect(rig.poll()).toBe('open');
    // A board that runs no guest time between polls, and moves no pin.
    for (let i = 0; i < 4; i++) expect(rig.poll()).toBe('open');
    rig.wait(15 * MS);
    expect(rig.poll()).toBe('closed');
    expect(rig.flat()).toEqual(bits(0x01));
  });

  it('the first poll of a fresh window never reads a stall: the pins it saw moved at the window start', () => {
    const rig = new Rig(1);
    rig.select(0, true);
    rig.pattern(0x01);
    // No time yet: the edges and the poll share the restart's cycle.
    expect(rig.poll()).toBe('open');
    rig.wait(WINDOW_S * HZ);
    expect(rig.poll()).toBe('closed');
    expect(rig.flat()).toEqual(bits(0x01));
  });
});

// ── Refresh patterns ────────────────────────────────────────────────────────

describe('the integrator, on refresh patterns a real display shows one way', () => {
  it('a refresh period equal to the window (4 x 6.25 ms) shows every digit in every window', () => {
    const rig = new Rig(4);
    rig.multiplex(4, 6.25 * MS, 500 * MS);
    expect(rig.frames.length).toBeGreaterThan(15);
    for (const f of rig.frames.slice(1)) expect(f).toEqual(SHOWN_1234);
  });

  it('a slow 25 Hz refresh of two digits (20 ms each) shows both digits in every window', () => {
    const rig = new Rig(2);
    rig.multiplex(2, 20 * MS, 500 * MS);
    const both = [...bits(PATTERNS[0]), ...bits(PATTERNS[1])];
    expect(rig.frames.length).toBeGreaterThan(15);
    for (const f of rig.frames.slice(1)) expect(f).toEqual(both);
  });

  it('a display blinking 250 ms on, 250 ms off is lit in the on windows and dark in the off ones', () => {
    const rig = new Rig(1);
    rig.select(0, true);
    for (let k = 0; k < 4; k++) {
      rig.pattern(PATTERNS[2]);
      for (let i = 0; i < 25; i++) {
        rig.wait(10 * MS);
        rig.poll();
      }
      rig.pattern(0);
      for (let i = 0; i < 25; i++) {
        rig.wait(10 * MS);
        rig.poll();
      }
    }
    const lit = bits(PATTERNS[2]).join();
    const dark = bits(0).join();
    // 40 windows a second: each half second is ten, all on or all off.
    const shown = rig.frames.map((f) => (f.join() === lit ? 'on' : f.join() === dark ? 'off' : 'mixed'));
    expect(shown.slice(0, 40)).toEqual(Array.from({ length: 40 }, (_, i) => (Math.floor(i / 10) % 2 === 0 ? 'on' : 'off')));
  });

  it('a ghost of 300 us a refresh (a dim ghost on a real display) shows', () => {
    const rig = new Rig(4);
    let current = 0;
    rig.pattern(PATTERNS[0]);
    rig.select(0, true);
    for (let k = 0; k < 60; k++) {
      rig.wait(1700 * US);
      const next = (current + 1) % 4;
      // The next digit's segments 300 us before the current digit is deselected.
      rig.pattern(PATTERNS[next]);
      rig.wait(300 * US);
      rig.select(current, false);
      rig.select(next, true);
      current = next;
    }
    rig.poll();
    // Each digit shows its own pattern and the next digit's.
    expect(rig.frames.at(-1)).toEqual(PATTERNS.flatMap((p, d) => bits(p | PATTERNS[(d + 1) % 4])));
  });
});

// ── The part on a board with a clock ────────────────────────────────────────

type Level = 'HIGH' | 'LOW' | 'FLOATING' | 'CONFLICT';
type Line = { state: Level; listeners: Set<(state: Level) => void> };

describe("the '7segment' part on a board with a guest clock", () => {
  let lines = new Map<string, Line>();
  /** The board's pin manager: in the page the resolvers read it, so it holds what they say. */
  let pm = new PinManager();
  const line = (pin: string): Line => {
    let l = lines.get(pin);
    if (!l) lines.set(pin, (l = { state: 'FLOATING', listeners: new Set() }));
    return l;
  };
  /** What the board puts on a display pin. */
  const drive = (pin: string, state: Level) => {
    const l = line(pin);
    l.state = state;
    if (state === 'HIGH' || state === 'LOW') pm.triggerPinChange(TRACED[pin], state === 'HIGH', 'mcu');
    for (const cb of [...l.listeners]) cb(state);
  };
  const resolverOf = (pin: string) => ({
    getCurrentState: () => line(pin).state,
    getCurrentVoltage: () => null,
    onChange: (cb: (state: Level) => void) => {
      line(pin).listeners.add(cb);
      return () => line(pin).listeners.delete(cb);
    },
  });
  /** Each display pin on a board GPIO of its own. */
  const TRACED: Record<string, number> = {
    A: 2, B: 3, C: 4, D: 5, E: 6, F: 7, G: 8, DP: 9, CLN: 12,
    DIG1: 14, DIG2: 15, DIG3: 16, DIG4: 17, 'COM.1': 14,
  };
  /** A board whose bus binding carries `clock`, as AVRSimulator's does. */
  const board = (clock: FakeClock | null, isRunning?: () => boolean) => ({
    pinManager: pm,
    ...(isRunning ? { isRunning } : {}),
    getBusBinding: () => ({
      pins: {} as never,
      spi: [],
      ...(clock
        ? { clock: { now: () => clock.now(), clockHz: () => clock.clockHz(), scheduleEdge: () => {}, at: () => () => {} } }
        : {}),
    }),
  });
  type El = { values: number[]; digits: number; common?: string; colon?: boolean; colonValue?: boolean };
  const detaches: Array<() => void> = [];
  const attach = (sim: unknown, el: El): (() => void) => {
    const off = PartSimulationRegistry.get('7segment')!.attachEvents!(
      el as unknown as HTMLElement,
      sim as never,
      (pin) => TRACED[pin] ?? null,
      'seg',
      resolverOf as never,
    );
    detaches.push(off);
    return off;
  };
  /** Wall time for the poll (every 20 ms) and the throttled write (8 ms). */
  const settle = () => vi.advanceTimersByTime(60);

  beforeEach(() => {
    vi.useFakeTimers();
    lines = new Map();
    pm = new PinManager();
    // A board on the canvas: the pins own the display.
    useSimulatorStore.setState({ boards: [{ id: 'uno', boardKind: 'arduino-uno' }] } as never);
  });
  afterEach(() => {
    while (detaches.length) detaches.pop()!();
    vi.useRealTimers();
    useSimulatorStore.setState({ boards: [], components: [] } as never);
    useElectricalStore.setState({ branchCurrents: {} } as never);
  });

  it('shows the levels it is attached with at once, before any window closes', () => {
    const clock = new FakeClock();
    drive('DIG1', 'LOW');
    drive('A', 'HIGH');
    const el: El = { values: [], digits: 4 };
    attach(board(clock), el);
    // The throttled write's trailing turn, at most 8 ms away; the clock has not moved.
    vi.advanceTimersByTime(10);
    expect(el.values).toEqual([...bits(0x01), ...bits(0), ...bits(0), ...bits(0)]);
  });

  it('closes the window of a static display with its poll, and no edge', () => {
    const clock = new FakeClock();
    drive('DIG1', 'LOW');
    drive('A', 'HIGH');
    const el: El = { values: [], digits: 4 };
    attach(board(clock), el);
    clock.t = 1 * MS;
    drive('A', 'LOW');
    drive('B', 'HIGH');
    // An edge on a board with a clock writes nothing: the window decides.
    settle();
    expect(el.values.slice(0, 8)).toEqual(bits(0x01));
    clock.t = 60 * MS;
    // The poll is wall-clock: nothing changes until it runs.
    expect(el.values.slice(0, 8)).toEqual(bits(0x01));
    settle();
    expect(el.values.slice(0, 8)).toEqual(bits(0x02));
  });

  it('a detach stops the poll, and a re-attach leaves one poll behind', () => {
    const clock = new FakeClock();
    const sim = board(clock);
    const el: El = { values: [], digits: 4 };
    settle();
    const before = vi.getTimerCount();
    const first = attach(sim, el);
    settle();
    expect(vi.getTimerCount()).toBe(before + 1);
    // Every Run and wire edit attaches again; one that comes before the old
    // detach (or without it) still leaves a single poll.
    const second = attach(sim, el);
    settle();
    expect(vi.getTimerCount()).toBe(before + 1);
    first();
    settle();
    expect(vi.getTimerCount()).toBe(before + 1);
    second();
    settle();
    expect(vi.getTimerCount()).toBe(before);
  });

  it('on a board with no clock, or a clock with no rate yet, every edge applies at once', () => {
    for (const make of [() => ({ pinManager: pm }), () => board(null)]) {
      lines = new Map();
      pm = new PinManager();
      const sim = make();
      drive('DIG2', 'LOW');
      const el: El = { values: [], digits: 4 };
      const off = attach(sim, el);
      drive('C', 'HIGH');
      settle();
      expect(el.values.slice(8, 16)).toEqual(bits(0x04));
      off();
    }
    // A clock whose SoC is not built yet, then is.
    const clock = new FakeClock();
    clock.hz = 0;
    lines = new Map();
    pm = new PinManager();
    drive('DIG2', 'LOW');
    const el: El = { values: [], digits: 4 };
    attach(board(clock), el);
    drive('C', 'HIGH');
    settle();
    expect(el.values.slice(8, 16)).toEqual(bits(0x04));
    clock.hz = HZ;
    clock.t = 1000;
    drive('D', 'HIGH');
    settle();
    // Timed from here: the edge waits for its window.
    expect(el.values.slice(8, 16)).toEqual(bits(0x04));
    clock.t += 30 * MS;
    settle();
    expect(el.values.slice(8, 16)).toEqual(bits(0x0c));
  });

  it('a board that is not running applies every edge at once; once it runs, the windows decide from a fresh one', () => {
    const clock = new FakeClock();
    let running = false;
    drive('DIG1', 'LOW');
    const el: El = { values: [], digits: 4 };
    attach(board(clock, () => running), el);
    // Its clock stands still, and what moves the pins (a chip a button clocks)
    // moves them on the wall clock.
    drive('A', 'HIGH');
    settle();
    expect(el.values.slice(0, 8)).toEqual(bits(0x01));
    drive('A', 'LOW');
    drive('B', 'HIGH');
    settle();
    expect(el.values.slice(0, 8)).toEqual(bits(0x02));
    // Run: the edges wait for their window, which opens with the first one.
    running = true;
    clock.t = 1 * MS;
    drive('B', 'LOW');
    drive('C', 'HIGH');
    settle();
    expect(el.values.slice(0, 8)).toEqual(bits(0x02));
    clock.t = 60 * MS;
    settle();
    expect(el.values.slice(0, 8)).toEqual(bits(0x04));
    // Stopped again: at once.
    running = false;
    drive('D', 'HIGH');
    settle();
    expect(el.values.slice(0, 8)).toEqual(bits(0x0c));
  });

  it('while the circuit shows the display the pins are recorded, not integrated; back to the pins, a fresh window', () => {
    // No board on the canvas: a solve with currents through the display's dies takes it.
    useSimulatorStore.setState({ boards: [] } as never);
    const clock = new FakeClock();
    drive('DIG1', 'LOW');
    drive('A', 'HIGH');
    const el: El = { values: [], digits: 4 };
    attach(board(clock), el);
    useElectricalStore.setState({ branchCurrents: { [sevenSegmentSenseKey('seg', 0, 'B')]: 0.012 } } as never);
    settle();
    expect(el.values.slice(0, 8)).toEqual(bits(0x02));
    // The pins move while the circuit has the display: E for 94 ms.
    clock.t = 5 * MS;
    drive('A', 'LOW');
    drive('E', 'HIGH');
    clock.t = 99 * MS;
    settle();
    expect(el.values.slice(0, 8)).toEqual(bits(0x02));
    drive('E', 'LOW');
    drive('C', 'HIGH');
    // The solve lets go at 100 ms: the pins show what they hold (C), and the
    // next window starts there, so E's 94 ms are no part of it.
    clock.t = 100 * MS;
    useElectricalStore.setState({ branchCurrents: {} } as never);
    settle();
    expect(el.values.slice(0, 8)).toEqual(bits(0x04));
    clock.t = 101 * MS;
    drive('C', 'LOW');
    drive('F', 'HIGH');
    clock.t = 130 * MS;
    settle();
    expect(el.values.slice(0, 8)).toEqual(bits(0x20));
  });

  it('a display whose digit count changes starts its windows over with the new count', () => {
    const clock = new FakeClock();
    drive('COM.1', 'LOW');
    drive('A', 'HIGH');
    const el: El = { values: [], digits: 1 };
    attach(board(clock), el);
    vi.advanceTimersByTime(10);
    expect(el.values).toEqual(bits(0x01));
    clock.t = 10 * MS;
    el.digits = 2;
    // The state is rebuilt with the next edge, its levels and its window
    // with it: they come back as the pins say them again.
    drive('A', 'HIGH');
    drive('B', 'HIGH');
    drive('COM.1', 'LOW');
    clock.t = 70 * MS;
    settle();
    expect(el.values).toEqual([...bits(0x03), ...bits(0)]);
  });

  it('the colon follows its pin at once', () => {
    const clock = new FakeClock();
    drive('CLN', 'LOW');
    const el: El = { values: [], digits: 4, colon: false, colonValue: false };
    attach(board(clock), el);
    expect(el.colonValue).toBe(false);
    drive('CLN', 'HIGH');
    expect({ colon: el.colon, colonValue: el.colonValue }).toEqual({ colon: true, colonValue: true });
    drive('CLN', 'LOW');
    expect(el.colonValue).toBe(false);
  });

  it("an attached display ignores the canvas's by-name echo of its pins, and a detached one hears it", () => {
    const clock = new FakeClock();
    drive('DIG1', 'LOW');
    drive('A', 'HIGH');
    const el: El = { values: [], digits: 4 };
    const off = attach(board(clock), el);
    // No digit is selected but digit 0 by its pin; the echo's fallback would
    // select digit 0 on a segment edge, and DIG2's echo would select digit 1.
    const logic = PartSimulationRegistry.get('7segment')!;
    logic.onPinStateChange!('DIG2', false, el as unknown as HTMLElement);
    logic.onPinStateChange!('G', true, el as unknown as HTMLElement);
    clock.t = 60 * MS;
    settle();
    expect(el.values).toEqual([...bits(0x01), ...bits(0), ...bits(0), ...bits(0)]);
    off();
    detaches.pop();
    logic.onPinStateChange!('DIG2', false, el as unknown as HTMLElement);
    settle();
    expect(el.values.slice(8, 16)).toEqual(bits(0x01));
  });

  const SEGMENTS = ['A', 'B', 'C', 'D', 'E', 'F', 'G', 'DP'];
  const DIGITS = ['DIG1', 'DIG2', 'DIG3', 'DIG4'];
  /**
   * A cathode sketch multiplexing `patterns`, 2 ms a digit, for `ms` of wall
   * time; the clock moves with it or stands still. 'blank' deselects every
   * digit before the next digit's segments; 'overlap' writes them while the
   * current digit is still selected.
   */
  const multiplex = (clock: FakeClock, patterns: number[], ms: number, moves: boolean, order: 'blank' | 'overlap') => {
    for (let t = 0, current = 3; t < ms; t += 2) {
      const next = (current + 1) % 4;
      if (order === 'blank') for (const dig of DIGITS) drive(dig, 'HIGH');
      bits(patterns[next]).forEach((b, i) => drive(SEGMENTS[i], b ? 'HIGH' : 'LOW'));
      if (order === 'overlap') drive(DIGITS[current], 'HIGH');
      drive(DIGITS[next], 'LOW');
      current = next;
      if (moves) clock.t += 2 * MS;
      vi.advanceTimersByTime(2);
    }
  };

  it('a board whose clock stands still while its pins move shows each edge at once, and the windows again once it moves', () => {
    const clock = new FakeClock();
    const el: El = { values: [], digits: 4 };
    attach(board(clock), el);
    multiplex(clock, PATTERNS, 200, true, 'overlap');
    settle();
    expect(el.values).toEqual(SHOWN_1234);
    // A stand-in clock that keeps its count when the guest reboots and counts
    // from 0 again: it reads the same while the rebooted sketch runs. Each
    // edge applies at once (the last window would otherwise stay shown until
    // the new count passed the old one).
    const P5678 = [0x6d, 0x7d, 0x07, 0x7f];
    multiplex(clock, P5678, 100, false, 'blank');
    expect(el.values).toEqual(P5678.flatMap(bits));
    // The clock moves again: windows from there, and the overlap's
    // zero-length ghost (every digit would latch the next one's pattern at
    // once) does not show.
    multiplex(clock, P5678, 200, true, 'overlap');
    settle();
    expect(el.values).toEqual(P5678.flatMap(bits));
  });

  it("a board that stops shows what its pins hold from then on: Stop's reset leaves them undriven, and the display dark", () => {
    const clock = new FakeClock();
    let running = true;
    const el: El = { values: [], digits: 4 };
    attach(board(clock, () => running), el);
    multiplex(clock, PATTERNS, 200, true, 'overlap');
    settle();
    expect(el.values).toEqual(SHOWN_1234);
    // useSimulatorStore.stopBoard: the pins reset while the board still
    // runs, then the engine stops.
    pm.hardResetPinStates();
    running = false;
    settle();
    expect(el.values).toEqual(new Array(32).fill(0));
  });
});
