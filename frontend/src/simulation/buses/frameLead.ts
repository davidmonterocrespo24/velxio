/**
 * How far ahead a line between two boards has to land its edges: the boards
 * run in turn, a display frame of guest time each, so the receiver has run a
 * whole frame before the sender makes the next edge. On a host that draws at
 * 60 Hz that is a sixtieth of a second and a little; on one that draws at 25,
 * more than twice that. The frames of the last second say it.
 */

const LEAST_S = 0.02;
const MOST_S = 0.055;
/** Over the longest frame seen: they do not all last the same. */
const MARGIN = 1.1;
const SPAN_MS = 1000;

export class FrameLead {
  private handle: number | null = null;
  private last = NaN;
  private frames: Array<{ at: number; ms: number }> = [];
  private readonly onFrame: () => void;

  constructor(onFrame: () => void) {
    this.onFrame = onFrame;
  }

  /** The lead, in seconds. */
  seconds(): number {
    let longest = 0;
    for (const f of this.frames) if (f.ms > longest) longest = f.ms;
    return Math.min(MOST_S, Math.max(LEAST_S, (MARGIN * longest) / 1000));
  }

  /** Watch the frames while there are lines to time, and only then. */
  watch(on: boolean): void {
    if (typeof requestAnimationFrame !== 'function' || on === (this.handle !== null)) return;
    if (on) {
      this.handle = requestAnimationFrame(this.frame);
      return;
    }
    if (typeof cancelAnimationFrame === 'function') cancelAnimationFrame(this.handle!);
    this.handle = null;
    this.last = NaN;
    this.frames = [];
  }

  private readonly frame = (at: number): void => {
    if (this.handle === null) return;
    this.handle = requestAnimationFrame(this.frame);
    if (at > this.last) this.frames.push({ at, ms: at - this.last });
    this.last = at;
    this.frames = this.frames.filter((f) => at - f.at < SPAN_MS);
    this.onFrame();
  };
}
