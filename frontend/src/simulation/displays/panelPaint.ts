/**
 * When a display part puts its panel's memory on the canvas.
 *
 * A real controller scans its memory out to the glass all the time (an ILI9341
 * about 70 times a second out of reset), so the eye sees what the memory holds
 * for as long as a scan, and hardly anything of what it holds for less. A
 * canvas is not scanned: the part paints it, all of it, and a program sends
 * its panel tens of thousands of transfers a second. So the part says what it
 * wrote, and this decides when that is painted:
 *
 *  - A picture that is complete is painted before the first pixel of the next
 *    one is written over it: what is seen is one picture, and not the top of
 *    one above the bottom of another. Only the next one says that it is
 *    complete. A window that is written to its end does not, not even when it
 *    is the whole glass: most programs wipe the glass and then draw on it, and
 *    a wipe that is taken for a picture is all that would be seen of them.
 *    The next one begins with a window that is the whole glass, or with a
 *    window that is begun again (a game that sends a part of the glass or draws
 *    column by column, a toolkit that sends its picture in strips). The second
 *    counts only once a good part of the glass was written since the window was
 *    begun the last time (PICTURE_SHARE): a sprite that is wiped and drawn
 *    again is no picture in between. On the bench that moment is over long
 *    before the scan comes by, and painting it would show it for a whole frame
 *    of the browser.
 *  - Never two of them between two animation frames of the browser, since
 *    nobody could see the first. What was painted in the middle of a picture
 *    does not count: the picture goes over it in the same frame.
 *  - Whatever no other picture follows is painted when nothing more has come
 *    for IDLE_MS, and at the latest MAX_WAIT_MS after its first pixel, so a
 *    program that draws slowly, point by point, is seen drawing.
 *
 * It holds nothing of the panel but counts, and it is told of every pixel by a
 * controller that clocks one byte at a time: `wrote` reads no clock and arms
 * no timer while one is armed.
 */

/** What is written between two beginnings of a window is a picture from this
 *  share of the glass on: a quarter of an ILI9341 is 8 ms on a 40 MHz bus, half
 *  a scan of its glass. */
const PICTURE_SHARE = 1 / 4;

/** The bus was quiet for this long: whatever was being drawn is drawn. */
const IDLE_MS = 16;

/** The longest that a pixel waits for the rest of its picture: a tenth of a
 *  second is about what still looks like it happens at once. */
const MAX_WAIT_MS = 100;

/** How often the quiet is looked for while something waits. Looking costs one
 *  clock read, where a clock read or a timer for every pixel was a third of
 *  the tab's time with a full-screen game. */
const TICK_MS = 4;

/** Windows that are remembered to see one begin again. A program that draws
 *  point by point begins one for every point, and that is no picture: past
 *  this many they are forgotten, for what the program does next. */
const MAX_WINDOWS = 1024;

export interface PanelPaintOptions {
  /** Pixels of the glass. */
  pixels: number;
  /** Put the memory on the canvas. False when there is no canvas to put it on:
   *  what waits goes on waiting. */
  paint: () => boolean;
}

export class PanelPaint {
  private readonly paint: () => boolean;
  private readonly glass: number;
  /** Something was written that the canvas does not show. */
  private waiting = false;
  private timer: ReturnType<typeof setTimeout> | null = null;
  /** When the first of what waits was written, and since when it is quiet. */
  private since = 0;
  private quietFrom = 0;
  /** Counts the writes; `seen` is the count at the last look. */
  private writes = 0;
  private seen = 0;
  /** Pixels written since the last complete picture, and at how many of them
   *  each window was begun. */
  private fresh = 0;
  private readonly begun = new Map<number, number>();
  /** Something was painted since the browser's last animation frame, and
   *  whether that was a complete picture. */
  private shown = false;
  private shownWhole = false;
  private shownAt = 0;
  private frame: number | null = null;

  constructor(options: PanelPaintOptions) {
    this.paint = options.paint;
    this.glass = options.pixels;
  }

  /** Whether the canvas does not show yet what the panel holds. */
  get owes(): boolean {
    return this.waiting;
  }

  /** `pixels` were written to the panel's memory since the last call. */
  wrote(pixels: number): void {
    this.fresh += pixels;
    this.writes++;
    if (this.waiting) return;
    this.waiting = true;
    this.seen = this.writes;
    this.since = this.quietFrom = performance.now();
    if (this.timer === null) this.timer = setTimeout(this.look, TICK_MS);
  }

  /** A memory write begins at the start of this window. Said before its first pixel. */
  begins(x0: number, x1: number, y0: number, y1: number): void {
    // Ten bits for each: two windows that only differ above a thousand pixels
    // would be taken for one, and cost a paint too many.
    const window =
      ((x0 & 0x3ff) * 1024 + (x1 & 0x3ff)) * 1048576 + (y0 & 0x3ff) * 1024 + (y1 & 0x3ff);
    const last = this.begun.get(window);
    if (
      (x1 - x0 + 1) * (y1 - y0 + 1) >= this.glass ||
      (last !== undefined && this.fresh - last >= this.glass * PICTURE_SHARE)
    ) {
      this.complete();
    }
    if (last === undefined && this.begun.size >= MAX_WINDOWS) this.begun.clear();
    this.begun.set(window, this.fresh);
  }

  /** The panel and the canvas were cleared together: nothing waits any more. */
  cleared(): void {
    this.waiting = false;
    this.fresh = 0;
    this.begun.clear();
  }

  dispose(): void {
    this.cleared();
    if (this.timer !== null) clearTimeout(this.timer);
    this.timer = null;
    if (this.frame !== null) cancelAnimationFrame(this.frame);
    this.frame = null;
  }

  private complete(): void {
    this.fresh = 0;
    this.begun.clear();
    // When one was painted for this frame of the browser already, nobody
    // would see this one.
    if (this.waiting && !this.shownWhole && this.show()) this.shownWhole = this.shown;
  }

  private show(): boolean {
    if (!this.paint()) return false;
    this.waiting = false;
    if (typeof requestAnimationFrame !== 'function') return true;
    this.shown = true;
    this.shownAt = performance.now();
    this.frame ??= requestAnimationFrame(this.nextFrame);
    return true;
  }

  private readonly nextFrame = (): void => {
    this.frame = null;
    this.shown = false;
    this.shownWhole = false;
  };

  private readonly look = (): void => {
    this.timer = null;
    if (!this.waiting) return;
    const now = performance.now();
    if (this.writes !== this.seen) {
      this.seen = this.writes;
      this.quietFrom = now;
    }
    if (now - this.quietFrom >= IDLE_MS || now - this.since >= MAX_WAIT_MS) {
      // A tab in the background gets no animation frames, only timers.
      if (!this.shown || now - this.shownAt >= MAX_WAIT_MS) this.show();
      if (!this.waiting) return;
    }
    // Without a canvas there is no hurry.
    const late = now - this.since >= 2 * MAX_WAIT_MS;
    this.timer = setTimeout(this.look, late ? MAX_WAIT_MS : TICK_MS);
  };
}
