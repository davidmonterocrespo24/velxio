/**
 * An analog output on the timeline of the pads: a sine at 44.1 kHz is 1455
 * voltages in a window of 33 ms, and the solver has time for a few of them.
 */
import { describe, it, expect } from 'vitest';
import {
  ANALOG_LEVELS,
  MAX_EDGES_PER_WINDOW,
  PadTimeline,
  type WindowResult,
} from '../simulation/spice/PadTimeline';

const WINDOW = 33;
const FRAME = 16.5;
const RATE = 44.1;
/** Twelve bits of 3.3 V. */
const code = (volts: number) => (Math.round((volts / 3.3) * 4095) / 4095) * 3.3;
const sine =
  (hz: number, amplitude = 1.5) =>
  (ms: number) =>
    code(1.65 + amplitude * Math.sin((2 * Math.PI * hz * ms) / 1000));

/** Two windows' worth of frames, each of which runs its guest time in 4 ms of wall time and then rests. */
function play(
  volts: (ms: number) => number,
  {
    rate = RATE,
    clock = true,
    extra,
  }: {
    rate?: number;
    clock?: boolean;
    extra?: (tl: PadTimeline, ms: number, wall: number) => void;
  } = {},
) {
  const tl = new PadTimeline([volts(0), 0], 0);
  const windows: WindowResult[] = [];
  for (let frame = 0; frame < 4; frame++) {
    const from = frame * FRAME;
    for (let n = 0; n < FRAME * rate; n++) {
      const ms = from + n / rate;
      const wallMs = from + (4 * n) / (FRAME * rate);
      extra?.(tl, ms, wallMs);
      tl.record({
        index: 0,
        volts: volts(ms),
        wallMs,
        guestMs: clock ? ms : null,
        board: 'f4',
        analog: true,
      });
    }
    if (frame % 2) windows.push(tl.close((frame + 1) * FRAME));
  }
  return windows;
}
const over = (w: WindowResult, of: (levels: number[]) => number) =>
  w.states.reduce((sum, s) => sum + of(s.levels) * s.ms, 0) /
  w.states.reduce((sum, s) => sum + s.ms, 0);
/** The states that the solver has to do once for the whole wave: the one it stops at is another in each window. */
const lasting = (w: WindowResult) => w.states.filter((s) => s.ms > 0);

describe('a wave of an analog output', () => {
  it.each([100, 440, 1000, 15_000])(
    '%i Hz: a few states, with the mean of the wave and nearly its power',
    (hz) => {
      const wave = sine(hz);
      const [, w] = play(wave) as [WindowResult, WindowResult];
      expect(lasting(w).length).toBeLessThanOrEqual(ANALOG_LEVELS);
      expect(w.states.reduce((sum, s) => sum + s.ms, 0)).toBeCloseTo(WINDOW, 6);
      // Of whole periods, but for the ends of a window of 33 ms.
      const samples = Array.from({ length: 1455 }, (_, n) => wave(WINDOW + n / RATE));
      const mean = samples.reduce((a, b) => a + b) / samples.length;
      expect(Math.abs(over(w, ([v]) => v!) - mean)).toBeLessThan(0.01);
      const power = samples.reduce((a, b) => a + (b - mean) ** 2, 0) / samples.length;
      const shown = over(w, ([v]) => (v! - mean) ** 2);
      expect(shown).toBeGreaterThan(0.9 * power);
      expect(shown).toBeLessThan(1.01 * power);
    },
  );

  it('gives the next window the same states: they are solved already', () => {
    const keys = play(sine(1000)).map((w) =>
      lasting(w)
        .map((s) => s.key)
        .sort(),
    );
    expect(keys[1]).toEqual(keys[0]);
  });

  it('ends on the voltage that the pin is at then, which is what an ADC samples', () => {
    for (const hz of [3, 440]) {
      const windows = play(sine(hz));
      windows.forEach((w, i) => {
        const samples = Math.ceil(FRAME * RATE);
        expect(w.latest.levels[0]).toBe(sine(hz)((2 * i + 1) * FRAME + (samples - 1) / RATE));
        expect(w.states).toContain(w.latest);
      });
    }
  });

  it('is weighed by the clock of its board: the voltage a frame ends on does not stand till the next', () => {
    // Up in a frame's 16.5 ms, at once down again: each level lasts as long as any other.
    const [w] = play((ms) => code((3 * (ms % FRAME)) / FRAME)) as [WindowResult];
    for (const s of lasting(w)) expect(s.ms / WINDOW).toBeCloseTo(1 / ANALOG_LEVELS, 1);
    // With no clock the last voltage of each frame has the rest of the frame too.
    const [blind] = play((ms) => code((3 * (ms % FRAME)) / FRAME), { clock: false }) as [
      WindowResult,
    ];
    expect(Math.max(...blind.states.map((s) => s.ms))).toBeGreaterThan(0.7 * WINDOW);
  });

  it('leaves another pad its own time', () => {
    // A digital pin beside it that is HIGH for a quarter of each 2 ms.
    let level = 0;
    const [, w] = play(sine(1000), {
      extra: (tl, ms, wallMs) => {
        const now = ms % 2 < 0.5 ? 3.3 : 0;
        if (now !== level)
          tl.record({ index: 1, volts: (level = now), wallMs, guestMs: ms, board: 'f4' });
      },
    }) as [WindowResult, WindowResult];
    expect(over(w, (levels) => (levels[1]! > 0 ? 1 : 0))).toBeCloseTo(0.25, 1);
    expect(over(w, ([v]) => v!)).toBeCloseTo(1.65, 1);
    expect(lasting(w).length).toBeLessThanOrEqual(2 * ANALOG_LEVELS);
  });

  it('past the edges that a window keeps it still ends where the pin is', () => {
    const [w] = play(sine(1000), { rate: 200 }) as [WindowResult];
    expect(w.overflowed).toBe(true);
    expect(w.edges).toBe(MAX_EDGES_PER_WINDOW);
    expect(lasting(w).length).toBeLessThanOrEqual(ANALOG_LEVELS);
    expect(w.latest.levels[0]).toBe(sine(1000)(FRAME + (Math.ceil(FRAME * 200) - 1) / 200));
  });
});

describe('an analog output that a program sets now and then', () => {
  const step = (volts: number, wallMs: number, guestMs: number | null = null) => ({
    index: 0,
    volts,
    wallMs,
    guestMs,
    board: 'f4',
    analog: true,
  });

  it('is at each voltage it was given, for as long as it was', () => {
    const tl = new PadTimeline([0.05], 0);
    tl.record(step(1.234567, 10));
    tl.record(step(2.5, 20));
    expect(tl.close(WINDOW).states.map((s) => [s.key, s.ms])).toEqual([
      ['0.05', 10],
      ['1.234567', 10],
      ['2.5', 13],
    ]);
    // It stands still: the whole of the next window.
    expect(tl.close(2 * WINDOW).states).toEqual([{ key: '2.5', levels: [2.5], ms: WINDOW }]);
  });

  it('the voltage it was last given stands till the close, though the guest has not run since', () => {
    const tl = new PadTimeline([0], 0);
    tl.record(step(1, 10, 100));
    tl.record(step(2, 10.1, 105));
    expect(tl.close(WINDOW).states.map((s) => [s.key, +s.ms.toFixed(3)])).toEqual([
      ['0', 5.1],
      ['1', 5],
      ['2', 22.9],
    ]);
  });
});
