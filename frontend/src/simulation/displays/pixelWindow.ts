/**
 * The pixels of a block into a display's image, a run at a time.
 *
 * A display controller walks the window of a memory write pixel by pixel, line
 * by line, and MADCTL says where in the memory each one goes. A part that works
 * that out for every pixel spends more on it than on the pixel. But for every
 * rotation the place is linear in the cursor: the pixels of one line of the
 * window lie on a straight line in the image too, with the same step from each
 * to the next. So `walkWindow` moves the cursor as the controller does and
 * hands the part these runs, and the part only writes colours.
 */

/** The window of a memory write and the cursor in it, as the controller counts
 *  them. Both ends belong to the window. */
export interface PixelWindow {
  x0: number;
  x1: number;
  y0: number;
  y1: number;
  x: number;
  y: number;
}

/** Where the pixel under the cursor lies in the image. */
export interface PixelMap {
  /** Its index with the cursor at (0, 0), whether or not that is on the glass. */
  origin: number;
  /** What one step of the cursor to the right, and one down, adds to it. */
  stepX: number;
  stepY: number;
  /** The cursors that lie on the glass, both ends included. */
  minX: number;
  maxX: number;
  minY: number;
  maxY: number;
}

/**
 * The map of an image that is the whole glass, `w` by `h` with the panel
 * upright, for the four ways a driver turns what it draws (setRotation 0 to 3):
 *
 *     0  (x, y)                  upright
 *     1  (y, h - 1 - x)          on its side, the cursor runs up the image
 *     2  (w - 1 - x, h - 1 - y)  upside down
 *     3  (w - 1 - y, x)          on its other side
 */
export function turnedMap(w: number, h: number, turn: 0 | 1 | 2 | 3): PixelMap {
  // Every map is written out, and none is spread from what two of them share.
  // A part may ask for its map with every block, tens of thousands of times a
  // second, and Node 20 takes about six microseconds to spread an object and
  // add to it: fifty times what the object costs written out, and more than
  // the pixels of the block. A browser of today spreads it in a tenth of one.
  switch (turn) {
    case 0:
      return { minX: 0, maxX: w - 1, minY: 0, maxY: h - 1, origin: 0, stepX: 1, stepY: w };
    case 1:
      return {
        minX: 0,
        maxX: h - 1,
        minY: 0,
        maxY: w - 1,
        origin: (h - 1) * w,
        stepX: -w,
        stepY: 1,
      };
    case 2:
      return {
        minX: 0,
        maxX: w - 1,
        minY: 0,
        maxY: h - 1,
        origin: w * h - 1,
        stepX: -1,
        stepY: -w,
      };
    case 3:
      return { minX: 0, maxX: h - 1, minY: 0, maxY: w - 1, origin: w - 1, stepX: w, stepY: -1 };
  }
}

/** `count` pixels of the block, from its pixel `first` on, go to the places
 *  `at`, `at + step`, `at + 2 * step` and so on of the image. */
export type PixelRun = (first: number, count: number, at: number, step: number) => void;

/**
 * Move the cursor over the next `count` pixels of its window and hand over each
 * run of them that lies on the glass. The others move the cursor and show
 * nowhere. Ends at the window's end at the latest, with the cursor on the line
 * below it, and moves nothing when the cursor is not in the window. Returns how
 * many pixels it has passed; what becomes of the rest is the controller's own
 * rule (dropped, or written from the window's start again).
 */
export function walkWindow(w: PixelWindow, map: PixelMap, count: number, run: PixelRun): number {
  const { x0, x1, y1 } = w;
  let { x, y } = w;
  if (x > x1 || y > y1) return 0;
  let done = 0;
  // A window one pixel wide is one run from top to bottom, not one for each
  // pixel: the columns that a game draws its walls with.
  if (x0 === x1) {
    done = Math.min(count, y1 - y + 1);
    if (x >= map.minX && x <= map.maxX) {
      const from = Math.max(y, map.minY);
      const to = Math.min(y + done - 1, map.maxY);
      if (from <= to) {
        run(from - y, to - from + 1, map.origin + x * map.stepX + from * map.stepY, map.stepY);
      }
    }
    w.y = y + done;
    return done;
  }
  while (done < count && y <= y1) {
    const n = Math.min(count - done, x1 - x + 1);
    if (y >= map.minY && y <= map.maxY) {
      const from = Math.max(x, map.minX);
      const to = Math.min(x + n - 1, map.maxX);
      if (from <= to) {
        run(done + from - x, to - from + 1, map.origin + from * map.stepX + y * map.stepY, map.stepX);
      }
    }
    done += n;
    x += n;
    if (x > x1) {
      x = x0;
      y++;
    }
  }
  w.x = x;
  w.y = y;
  return done;
}
