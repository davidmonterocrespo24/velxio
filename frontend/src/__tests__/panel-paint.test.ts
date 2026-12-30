/**
 * When a display part puts its panel's memory on the canvas (PanelPaint), and
 * the walk of a memory write through its window (walkWindow).
 *
 * The clock here is the fake timers' one, and a browser that shows 60 frames a
 * second is a timer on it. "Painted" is what a page would show: a list of the
 * moments at which the part was asked to put its memory on the canvas.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { PanelPaint } from '../simulation/displays/panelPaint';
import {
  walkWindow,
  type PixelMap,
  type PixelWindow,
} from '../simulation/displays/pixelWindow';

const FRAME = 1000 / 60;
/** An ILI9341: 240 x 320. */
const GLASS = 240 * 320;

let paints: number[] = [];
let paint: PanelPaint;
/** Whether there is a canvas to paint on. */
let canvas = true;

/** The browser's animation frames, on the fake clock (whole milliseconds). */
function browserFrames(): void {
  vi.stubGlobal('requestAnimationFrame', (cb: (t: number) => void) =>
    setTimeout(() => cb(performance.now()), nextFrame() - performance.now()),
  );
  vi.stubGlobal('cancelAnimationFrame', (id: ReturnType<typeof setTimeout>) => clearTimeout(id));
}
/** The browser's frame that a moment belongs to, and the start of the next one. */
const frameOf = (t: number) => Math.floor((t + 0.5) / FRAME);
const nextFrame = () => {
  let t = performance.now() + 1;
  while (frameOf(t) === frameOf(performance.now())) t++;
  return t;
};

beforeEach(() => {
  vi.useFakeTimers();
  browserFrames();
  paints = [];
  canvas = true;
  paint = new PanelPaint({
    pixels: GLASS,
    paint: () => {
      if (!canvas) return false;
      paints.push(performance.now());
      return true;
    },
  });
});

afterEach(() => {
  paint.dispose();
  expect(vi.getTimerCount(), 'a panel that is gone leaves a timer behind').toBe(0);
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

const now = () => performance.now();
const aFrameLater = () => vi.advanceTimersByTime(17);
/** A window of the glass, written from its start to its end. */
function picture(x0 = 0, x1 = 239, y0 = 0, y1 = 319): void {
  paint.begins(x0, x1, y0, y1);
  paint.wrote((x1 - x0 + 1) * (y1 - y0 + 1));
}

describe('a picture that is complete', () => {
  it('is painted where the next one begins, and not again', () => {
    picture();
    vi.advanceTimersByTime(12);
    expect(paints, 'its own end says nothing: more may be drawn on it').toEqual([]);
    const next = now();
    picture();
    expect(paints).toEqual([next]);
    // The last one of all: when it is quiet.
    vi.advanceTimersByTime(500);
    expect(paints).toHaveLength(2);
    expect(paints[1] - next).toBeGreaterThanOrEqual(16);
    expect(paints[1] - next).toBeLessThanOrEqual(20);
  });

  it('is painted over what a timer painted of it in the same frame of the browser', () => {
    vi.advanceTimersByTime(nextFrame() - now());
    const first = frameOf(now()) + 6; // 100 ms are six frames
    paint.begins(0, 239, 0, 319);
    for (let k = 0; k < 51; k++, vi.advanceTimersByTime(2)) paint.wrote(1500);
    expect(paints.map(frameOf), 'a tenth of a second: what there is of it').toEqual([first]);
    paint.wrote(300); // the end of it, 2 ms later
    paint.begins(0, 239, 0, 319);
    expect(paints.map(frameOf)).toEqual([first, first]);
  });

  it('is painted before the next one is written over it, if it is only a part of the glass', () => {
    const part = () => {
      paint.begins(0, 239, 40, 239);
      paint.wrote(240 * 200);
    };
    part();
    expect(paints).toHaveLength(0);
    part();
    expect(paints).toHaveLength(1);
    aFrameLater();
    // Cut short: the cursor never leaves the window.
    paint.begins(0, 239, 40, 239);
    expect(paints).toHaveLength(2);
    paint.wrote(30000);
    aFrameLater();
    paint.begins(0, 239, 40, 239);
    expect(paints).toHaveLength(3);
  });

  it('may come in two halves: neither of them is one', () => {
    for (let k = 0; k < 6; k++) {
      for (const [y0, y1] of [[0, 159], [160, 319]]) {
        const before = paints.length;
        paint.begins(0, 239, y0, y1);
        // The lower half is written over a picture that the glass never showed whole.
        if (y0 === 160) expect(paints.length).toBe(before);
        paint.wrote(240 * 160);
        expect(paints.length - before).toBeLessThanOrEqual(y0 === 0 && k > 0 ? 1 : 0);
        vi.advanceTimersByTime(12);
      }
    }
    expect(paints).toHaveLength(5);
  });

  it('may be drawn in columns: it ends where the first one comes again', () => {
    const at: number[] = [];
    for (let frame = 0; frame < 4; frame++) {
      for (let x = 0; x < 320; x++) {
        const before = paints.length;
        paint.begins(x, x, 0, 199);
        if (paints.length > before) at.push(x);
        paint.wrote(200);
        if (x % 32 === 31) vi.advanceTimersByTime(4); // 40 ms for a picture
      }
    }
    // The fourth is not over yet: nobody knows that it is the last.
    expect(at).toEqual([0, 0, 0]);
    expect(paints).toHaveLength(3);
    vi.advanceTimersByTime(24);
    expect(paints).toHaveLength(4);
  });

  it('may be sent in strips, with something small drawn twice in between', () => {
    const strips = () => {
      for (let y = 0; y < 320; y += 40) {
        paint.begins(0, 239, y, y + 39);
        paint.wrote(240 * 40);
      }
      // A counter wiped and written again in the same window: too little since
      // the picture ended to be one.
      for (let k = 0; k < 2; k++) {
        paint.begins(4, 27, 4, 11);
        paint.wrote(24 * 8);
      }
    };
    strips();
    expect(paints.length).toBe(0);
    aFrameLater();
    strips();
    expect(paints.length).toBe(1);
    aFrameLater();
    strips();
    expect(paints.length).toBe(2);
  });

  it('is told by the windows of this picture, not by those of the one before', () => {
    const more = (pixels: number, ms: number) => {
      for (let t = 0; t < ms; t += 2, vi.advanceTimersByTime(2)) paint.wrote(pixels / (ms / 2));
    };
    /** A part of the glass that begins with a title, and has a counter in it
     *  early in one picture and late in the next. */
    const part = (before: number, after: number) => {
      paint.begins(0, 239, 0, 39);
      more(before, 20);
      paint.begins(100, 139, 60, 67);
      more(after, 20);
    };
    part(10000, 28000);
    part(35000, 4000);
    expect(paints, 'where the second begins, and not at its counter').toEqual([40]);
  });

  it('is still known when thousands of points were drawn before it', () => {
    for (let k = 0; k < 3000; k++) {
      paint.begins(k % 240, k % 240, Math.floor(k / 240), Math.floor(k / 240));
      paint.wrote(1);
    }
    vi.advanceTimersByTime(30);
    expect(paints).toHaveLength(1);
    const part = () => {
      paint.begins(0, 239, 100, 219);
      for (let k = 0; k < 12; k++, vi.advanceTimersByTime(3)) paint.wrote(2400);
    };
    const began = now();
    for (let k = 0; k < 4; k++) part();
    expect(paints.slice(1).map((t) => t - began)).toEqual([36, 72, 108]);
  });
});

describe('what is no picture', () => {
  it('is painted when the bus has gone quiet: a sprite wiped and drawn again never shows without itself', () => {
    const drawn = { sprite: false };
    const seen: boolean[] = [];
    const p = new PanelPaint({ pixels: GLASS, paint: () => (seen.push(drawn.sprite), true) });
    for (let step = 0; step < 40; step++) {
      drawn.sprite = false; // the background over the place where it was
      p.begins(step, step + 31, 50, 81);
      p.wrote(1024);
      drawn.sprite = true;
      p.begins(step, step + 31, 50, 81);
      p.wrote(1024);
      vi.advanceTimersByTime(25);
    }
    p.dispose();
    expect(seen).toHaveLength(40);
    expect(seen.every((sprite) => sprite), 'the glass was shown without the sprite').toBe(true);
  });

  it('is painted 16 to 20 ms after the last of it', () => {
    paint.wrote(10);
    vi.advanceTimersByTime(10);
    paint.wrote(10); // still going
    vi.advanceTimersByTime(15);
    expect(paints).toHaveLength(0);
    vi.advanceTimersByTime(6);
    expect(paints).toHaveLength(1);
  });

  it('is seen being drawn: a point every 3 ms is on the canvas a tenth of a second later at the latest', () => {
    const waiting: number[] = [];
    let longest = 0;
    let shown = 0;
    for (let k = 0; k < 400; k++) {
      paint.begins(k % 240, k % 240, 7, 7);
      paint.wrote(1);
      waiting.push(now());
      vi.advanceTimersByTime(3);
      if (paints.length > shown) {
        shown = paints.length;
        longest = Math.max(longest, paints[shown - 1] - waiting[0]);
        waiting.length = 0;
      }
    }
    expect(longest).toBeGreaterThanOrEqual(100);
    expect(longest).toBeLessThanOrEqual(104);
    expect(shown).toBeGreaterThanOrEqual(11);
  });

  it('is painted although the picture before it was, in the same moment', () => {
    picture();
    paint.begins(0, 239, 0, 319);
    paint.wrote(5000); // and the program stops there
    vi.advanceTimersByTime(30);
    expect(paints).toHaveLength(2);
  });
});

/**
 * loop() { fillScreen(BLACK); draw something; delay(rest); }: by far the most
 * usual way to move a thing on a display. The wipe goes over the glass in
 * `wipe` ms and over what was drawn, which is in the middle, after half of it.
 */
function wipeAndDraw(wipe: number, rest: number, area: [number, number, number, number] = [0, 239, 0, 319]) {
  let drawn = false;
  let canvasHas = false;
  let onCanvas = 0;
  let inMemory = 0;
  let total = 0;
  const p = new PanelPaint({ pixels: GLASS, paint: () => ((canvasHas = drawn), true) });
  const step = () => {
    vi.advanceTimersByTime(1);
    total++;
    if (canvasHas) onCanvas++;
    if (drawn) inMemory++;
  };
  const [x0, x1, y0, y1] = area;
  for (let t = 0; t < 6000; ) {
    p.begins(x0, x1, y0, y1);
    for (let k = 0; k < wipe; k++, t++) {
      if (k * 2 >= wipe) drawn = false;
      p.wrote(((x1 - x0 + 1) * (y1 - y0 + 1)) / wipe);
      step();
    }
    drawn = true;
    p.begins(100, 139, 140, 179);
    p.wrote(1600);
    for (let k = 0; k < 2 + rest; k++, t++) step();
  }
  p.dispose();
  return { onCanvas: onCanvas / total, inMemory: inMemory / total };
}

describe('what is drawn on a glass that was wiped for it', () => {
  // The memory of the panel is what a real one shows. A wipe and a drawing of
  // a hundred milliseconds and a little more is the case in which the tenth of
  // a second runs out just before the picture is complete.
  const wipes = [8, 14, 16, 31, 60, 90, 97, 99, 103, 110, 160, 360];
  it.each(wipes)('is seen as much as on a real panel: a wipe of %i ms, without a pause', (wipe) => {
    const { onCanvas, inMemory } = wipeAndDraw(wipe, 0);
    expect(onCanvas).toBeGreaterThan(inMemory - 0.05);
  });

  it.each([5, 15, 50, 100])('and with a pause of %i ms after it', (rest) => {
    const { onCanvas, inMemory } = wipeAndDraw(31, rest);
    expect(onCanvas).toBeGreaterThan(inMemory - 0.05);
  });

  it('is seen on a part of the glass that is wiped for it, too', () => {
    const { onCanvas, inMemory } = wipeAndDraw(31, 0, [0, 239, 40, 319]);
    expect(onCanvas).toBeGreaterThan(inMemory - 0.05);
  });

  it('does not flash with the empty glass when the program waits after it', () => {
    // From the first picture on: the first wipe of all is 33 ms of nothing.
    expect(wipeAndDraw(31, 100).onCanvas).toBeGreaterThan(0.98);
  });

  it('is seen too when it is thousands of points', () => {
    let drawn = false;
    const seen: boolean[] = [];
    const p = new PanelPaint({ pixels: GLASS, paint: () => (seen.push(drawn), true) });
    for (let loop = 0; loop < 20; loop++) {
      p.begins(0, 239, 0, 319);
      drawn = false;
      for (let k = 0; k < 31; k++, vi.advanceTimersByTime(1)) p.wrote(GLASS / 31);
      drawn = true;
      for (let k = 0; k < 3000; k++) {
        p.begins(k % 240, k % 240, Math.floor(k / 240), Math.floor(k / 240));
        p.wrote(1);
      }
      vi.advanceTimersByTime(9);
    }
    p.dispose();
    expect(seen).toHaveLength(19);
    expect(seen.every((points) => points), 'the empty glass was shown').toBe(true);
  });
});

describe('a paint', () => {
  it('comes at most once between two animation frames, and what is complete is not lost for it', () => {
    // A picture every 5 ms: three for a frame of the browser.
    for (let k = 0; k < 60; k++) {
      picture();
      vi.advanceTimersByTime(5);
    }
    const last = now() - 5;
    const byFrame = new Map<number, number>();
    for (const t of paints) byFrame.set(frameOf(t), (byFrame.get(frameOf(t)) ?? 0) + 1);
    expect(Math.max(...byFrame.values())).toBe(1);
    // One in every frame of the 300 ms: none is left out either.
    expect(paints.length).toBeGreaterThanOrEqual(17);
    vi.advanceTimersByTime(40);
    expect(paints.at(-1)!, 'the last picture of all').toBeGreaterThanOrEqual(last);
  });

  it('comes by the timers in a tab that gets no animation frames', () => {
    vi.stubGlobal('requestAnimationFrame', () => 1);
    vi.stubGlobal('cancelAnimationFrame', () => {});
    for (let k = 0; k < 40; k++) {
      picture();
      vi.advanceTimersByTime(20);
    }
    // 800 ms: the first where the second begins, then ten a second.
    expect(paints.length).toBeGreaterThanOrEqual(7);
    expect(paints.length).toBeLessThanOrEqual(9);
    picture();
    vi.advanceTimersByTime(120);
    expect(paint.owes).toBe(false);
  });

  it('needs no animation frames at all: without them every picture is painted', () => {
    vi.stubGlobal('requestAnimationFrame', undefined);
    for (let k = 0; k < 5; k++) picture();
    expect(paints, 'the fifth is not over yet').toHaveLength(4);
    vi.advanceTimersByTime(24);
    expect(paints).toHaveLength(5);
  });

  it('waits for a canvas, without keeping the tab busy', () => {
    canvas = false;
    picture();
    expect(paint.owes).toBe(true);
    const arms = vi.spyOn(globalThis, 'setTimeout');
    vi.advanceTimersByTime(10000);
    expect(arms.mock.calls.length).toBeLessThan(160);
    canvas = true;
    vi.advanceTimersByTime(104);
    expect(paints).toHaveLength(1);
    arms.mockRestore();
  });

  it('is not made of a memory that was cleared', () => {
    paint.wrote(5000);
    paint.cleared();
    vi.advanceTimersByTime(500);
    expect(paints).toHaveLength(0);
    // Nor do the windows from before the reset end a picture after it.
    paint.begins(0, 239, 40, 239);
    paint.wrote(30000);
    paint.cleared();
    paint.wrote(30000);
    paint.begins(0, 239, 40, 239);
    expect(paints).toHaveLength(0);
  });

  it('costs a pixel no clock and no timer of its own', () => {
    paint.begins(0, 239, 0, 319);
    paint.wrote(1);
    const clock = vi.spyOn(performance, 'now');
    const arms = vi.spyOn(globalThis, 'setTimeout');
    for (let k = 0; k < 1000; k++) paint.wrote(1);
    expect(clock).not.toHaveBeenCalled();
    expect(arms).not.toHaveBeenCalled();
    clock.mockRestore();
    arms.mockRestore();
  });
});

// ── The walk through a window ───────────────────────────────────────────────

/** Small whole numbers in a fixed order. */
function dice(seed: number): (sides: number) => number {
  let s = seed;
  return (sides) => {
    s = (Math.imul(s, 1103515245) + 12345) & 0x7fffffff;
    return Math.floor((s / 0x80000000) * sides);
  };
}

/** The controller, pixel by pixel. */
function onePixel(w: PixelWindow, map: PixelMap): number | null | 'out' {
  if (w.x > w.x1 || w.y > w.y1) return 'out';
  const on = w.x >= map.minX && w.x <= map.maxX && w.y >= map.minY && w.y <= map.maxY;
  const at = on ? map.origin + w.x * map.stepX + w.y * map.stepY : null;
  w.x++;
  if (w.x > w.x1) {
    w.x = w.x0;
    w.y++;
  }
  return at;
}

describe('walkWindow', () => {
  it('goes the way of a controller that is asked for every pixel', () => {
    const roll = dice(3);
    const maps: PixelMap[] = [
      { origin: 0, stepX: 1, stepY: 20, minX: 0, maxX: 19, minY: 0, maxY: 29 },
      { origin: 599, stepX: -1, stepY: -20, minX: 0, maxX: 19, minY: 0, maxY: 29 },
      { origin: 580, stepX: -20, stepY: 1, minX: 0, maxX: 29, minY: 0, maxY: 19 },
      { origin: 19, stepX: 20, stepY: -1, minX: 0, maxX: 29, minY: 0, maxY: 19 },
      // A glass that is a part of the memory: cursors on every side of it.
      { origin: -(6 * 10 + 4), stepX: 1, stepY: 10, minX: 4, maxX: 13, minY: 6, maxY: 17 },
    ];
    let runs = 0;
    let pixels = 0;
    for (let k = 0; k < 3000; k++) {
      const map = maps[roll(maps.length)];
      const x0 = roll(24) - 2;
      const y0 = roll(24) - 2;
      // One pixel wide a third of the time, and now and then a window of nothing.
      const x1 = x0 + (roll(3) === 0 ? 0 : roll(26) - 1);
      const y1 = y0 + roll(26) - 1;
      const w: PixelWindow = { x0, x1, y0, y1, x: x0 + roll(4), y: y0 + roll(4) };
      const model = { ...w };
      for (let block = 0; block < 4; block++) {
        const count = roll(90);
        const want: Array<[number, number]> = [];
        let passed = 0;
        for (let i = 0; i < count; i++) {
          const at = onePixel(model, map);
          if (at === 'out') break;
          passed++;
          if (at !== null) want.push([i, at]);
        }
        const got: Array<[number, number]> = [];
        const done = walkWindow(w, map, count, (first, n, at, step) => {
          runs++;
          for (let i = 0; i < n; i++) got.push([first + i, at + i * step]);
        });
        expect(got).toEqual(want);
        expect(done).toBe(passed);
        expect(w).toEqual(model);
        pixels += got.length;
      }
    }
    expect(pixels).toBeGreaterThan(50000);
    // And in runs, which is what it is for.
    expect(pixels / runs).toBeGreaterThan(4);
  });

  it('takes a column in one run', () => {
    const runs: number[][] = [];
    const w: PixelWindow = { x0: 7, x1: 7, y0: 0, y1: 199, x: 7, y: 0 };
    const map: PixelMap = { origin: 0, stepX: 1, stepY: 240, minX: 0, maxX: 239, minY: 0, maxY: 319 };
    expect(walkWindow(w, map, 500, (...run) => runs.push(run))).toBe(200);
    expect(runs).toEqual([[0, 200, 7, 240]]);
  });
});
