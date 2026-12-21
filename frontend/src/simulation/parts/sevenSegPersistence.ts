/**
 * What a multiplexed 7-segment display looks like to the eye, on the board's
 * guest clock.
 *
 * A multiplexed display lights one digit at a time and moves to the next every
 * few milliseconds. The eye integrates the light over tens of milliseconds, so
 * what anyone sees of a segment is the share of the time it was lit, not the
 * state of any one instant. The part hears the outputs that drive it one at a
 * time, even those that move on the same edge (every output of a latch, the
 * bits of one port write), so for an instant it can see the old digit still
 * selected with the next digit's segments. That state lasts no time at all on
 * the guest's clock, and one a sketch holds for a few microseconds lasts far
 * too little to be seen: integrating over a window of guest time weighs every
 * state by how long it held, so neither shows.
 *
 * The window is guest time, never the browser's: a board emulated slower than
 * real time multiplexes slower on the wall clock too, and its display must not
 * flicker for it.
 *
 * When a window closes, a segment of a digit shows lit if its share of the
 * window is at least LIT_FLOOR (a glimmer of a few microseconds per window is
 * no light) and at least LIT_RELATIVE of the share of the brightest segment of
 * the display in that window (next to digits lit for milliseconds, a segment
 * lit for microseconds is a ghost nobody sees, while a display dimmed by a
 * short duty on every digit still shows: all its segments are equally dim).
 *
 * The integration is only as good as the clock. One that stands still while
 * the pins keep moving across a whole poll is not the clock their edges
 * happen on (a page-side stand-in that keeps its count when the guest reboots
 * and restarts its own): it gives every state no time, and no window would
 * ever close. The display is untimed then, until the clock moves again.
 */

/** Guest seconds of light one window integrates. */
export const WINDOW_S = 0.025;
/** The least share of a window a segment must be lit for to show. */
export const LIT_FLOOR = 0.002;
/** The least share, as a fraction of the brightest segment's in the same window. */
export const LIT_RELATIVE = 0.1;

/** Segments per digit: A..G and DP. */
const SEGMENTS = 8;

/** The part of a board's guest clock the display reads (buses/types GuestClock). */
export interface PersistenceClock {
  /** Guest cycles now; in a pin callback, the cycle that edge happened at. */
  now(): number;
  /** Cycles per second; 0 while the board has no SoC to count them. */
  clockHz(): number;
}

/**
 * What advance() or poll() did: 'untimed' when the clock gives no time now (no
 * rate, no reading, or a reading that stands still under moving pins), so an
 * edge has to apply at once; 'open' when the window goes on; 'closed' when it
 * closed, its pattern written and the next one open.
 */
export type PersistenceStep = 'untimed' | 'open' | 'closed';

/**
 * The light of one display over the current window: per digit and segment,
 * the guest cycles it was lit for.
 */
export class SevenSegPersistence {
  readonly digits: number;
  private readonly clock: PersistenceClock;
  /** Cycles each segment of each digit was lit in the window, at [digit * 8 + segment]. */
  private readonly lit: Float64Array;
  /** Cycles the window has accounted. */
  private total = 0;
  /** Cycles the window lasts; 0 while no window is open. */
  private span = 0;
  /** The guest cycle the window is accounted up to. */
  private last = 0;
  /** Edges accounted since the last poll. */
  private edges = 0;
  /** The clock's reading at the last poll; NaN when no poll has read it since the window opened. */
  private polledAt = NaN;
  /** The reading a clock stood still at under moving pins; NaN while it keeps time. */
  private stalledAt = NaN;

  constructor(digits: number, clock: PersistenceClock) {
    this.digits = digits;
    this.clock = clock;
    this.lit = new Float64Array(digits * SEGMENTS);
  }

  /** Cycles per second, or 0 when the clock has none to give. */
  private rate(): number {
    try {
      const hz = this.clock.clockHz();
      return Number.isFinite(hz) && hz > 0 ? hz : 0;
    } catch {
      return 0;
    }
  }

  /** Guest cycles now, or NaN when the clock cannot say. */
  private cycles(): number {
    try {
      const now = this.clock.now();
      return Number.isFinite(now) ? now : NaN;
    } catch {
      return NaN;
    }
  }

  /** Whether a window is open: what the display shows is decided per window. */
  timing(): boolean {
    return this.span > 0;
  }

  /** Drop the window: the next advance() opens a fresh one where it finds the clock. */
  stop(): void {
    this.span = 0;
  }

  /** Open a fresh window at the clock's present cycle; false when the clock gives no time now. */
  restart(): boolean {
    const hz = this.rate();
    const now = this.cycles();
    this.stalledAt = NaN;
    if (hz === 0 || Number.isNaN(now)) {
      this.span = 0;
      return false;
    }
    this.start(hz, now);
    return true;
  }

  /**
   * Account the light from the cycle the window was last brought to up to the
   * clock's present one, `segments` (1 = lit) and `selected` being the levels
   * that held all along. Call it BEFORE an edge changes them. When this closes
   * a window, `shown` ([digit][segment], 1 = lit) holds what the display
   * showed over the last window that closed.
   */
  advance(segments: ArrayLike<number>, selected: ArrayLike<boolean>, shown: number[][]): PersistenceStep {
    const step = this.account(segments, selected, shown);
    if (step !== 'untimed') this.edges++;
    return step;
  }

  /**
   * The wall-clock poll: advance() with no edge, so a window closes when no
   * edge comes. It also checks the clock keeps time: pins that moved since
   * the last poll while the clock read the same at both polls mean edges the
   * clock does not count, and the display goes untimed until it moves again.
   */
  poll(segments: ArrayLike<number>, selected: ArrayLike<boolean>, shown: number[][]): PersistenceStep {
    const step = this.account(segments, selected, shown);
    if (step === 'untimed') return step;
    const edges = this.edges;
    this.edges = 0;
    if (edges > 0 && this.last === this.polledAt) {
      this.stalledAt = this.last;
      this.span = 0;
      this.polledAt = NaN;
      return 'untimed';
    }
    this.polledAt = this.last;
    return step;
  }

  private account(segments: ArrayLike<number>, selected: ArrayLike<boolean>, shown: number[][]): PersistenceStep {
    const hz = this.rate();
    const now = this.cycles();
    if (hz === 0 || Number.isNaN(now)) {
      this.span = 0;
      return 'untimed';
    }
    if (!Number.isNaN(this.stalledAt)) {
      // Untimed until the reading moves, either way: past where it stood, or
      // back, a reboot it did see.
      if (now === this.stalledAt) return 'untimed';
      this.stalledAt = NaN;
      this.span = 0;
    }
    // No window yet, or a counter that went back: the board rebooted and
    // counts from zero again. Nothing before this cycle belongs to the next.
    if (this.span === 0 || now < this.last) {
      this.start(hz, now);
      return 'open';
    }
    // Edges at one cycle: the state between them lasted no time, and adds none.
    let dt = now - this.last;
    this.last = now;
    const room = this.span - this.total;
    if (dt < room) {
      this.accrue(dt, segments, selected);
      return 'open';
    }
    // The window fills inside this interval: it closes there, with the levels
    // that held up to there, and the rest of the interval is the next one's.
    this.accrue(room, segments, selected);
    this.close(shown);
    dt -= room;
    this.open(hz);
    if (dt >= this.span) {
      // Whole windows these same levels filled all look alike: the last of
      // them is what the display shows now.
      this.accrue(this.span, segments, selected);
      this.close(shown);
      dt %= this.span;
      this.open(hz);
    }
    this.accrue(dt, segments, selected);
    return 'closed';
  }

  /** A fresh window at the clock's present rate: nothing accounted yet. */
  private open(hz: number): void {
    this.span = hz * WINDOW_S;
    this.total = 0;
    this.lit.fill(0);
  }

  /** Windows from `now` on, with nothing before it: no light, no edge, no poll. */
  private start(hz: number, now: number): void {
    this.open(hz);
    this.last = now;
    this.edges = 0;
    this.polledAt = NaN;
  }

  /** `dt` cycles of the levels given: every segment lit on a selected digit gets them. */
  private accrue(dt: number, segments: ArrayLike<number>, selected: ArrayLike<boolean>): void {
    if (!(dt > 0)) return;
    this.total += dt;
    for (let d = 0; d < this.digits; d++) {
      if (!selected[d]) continue;
      const base = d * SEGMENTS;
      for (let i = 0; i < SEGMENTS; i++) {
        if (segments[i]) this.lit[base + i] += dt;
      }
    }
  }

  /** Write what the window showed: a segment is lit when it clears both thresholds. */
  private close(shown: number[][]): void {
    let brightest = 0;
    for (let k = 0; k < this.lit.length; k++) {
      if (this.lit[k] > brightest) brightest = this.lit[k];
    }
    // share >= LIT_FLOOR and share >= LIT_RELATIVE * brightest share, in cycles.
    const least = Math.max(LIT_FLOOR * this.total, LIT_RELATIVE * brightest);
    for (let d = 0; d < this.digits; d++) {
      const row = shown[d] ?? (shown[d] = new Array<number>(SEGMENTS).fill(0));
      const base = d * SEGMENTS;
      for (let i = 0; i < SEGMENTS; i++) {
        row[i] = this.lit[base + i] >= least ? 1 : 0;
      }
    }
  }
}
