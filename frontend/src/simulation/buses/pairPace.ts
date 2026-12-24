/**
 * Where an instant of one board falls on another's clock.
 *
 * Two boards that no bus holds together run in turn, a frame of their own time
 * each, and nothing says which moment of one is which of the other. What can
 * be kept is the SPACING: the edges of a line come as far apart as they were
 * made, a frame or so later. One pace for each ordered pair of boards, and not
 * one for each line: a clock and its data, or a latch and the byte before it,
 * are on several lines and mean nothing out of step.
 *
 * All of it is in seconds of a guest's time, never of the host's.
 */

/** A pair still for this long starts afresh, unless it is still in step. */
const REANCHOR_S = 0.05;
/** The quiet left between the edges in flight and those of a new pace. */
const QUIET_S = 0.005;
/** What a pair in step may be ahead by, over its lead: a frame and some. */
const STEP_S = 0.02;
/** The longest a frame loop runs a board for in one go (MAX_DELTA_MS), and some. */
const BURST_S = 0.055;
/** Ahead by more than this, the receiver cannot keep up with the sender. */
const LOST_S = 0.25;

export interface Placed {
  /** The receiver's cycle the edge falls on. */
  readonly cycle: number;
  /** The receiver is further behind than it can make good: what waits for it is to give way to the newest. */
  readonly givesUp: boolean;
}

export class PairPace {
  private from = -Infinity;
  private now = -Infinity;
  /** Where the last edge fell, in seconds and in the receiver's cycles. */
  private to = -Infinity;
  private at = -Infinity;

  /**
   * The cycle for an edge the sender makes at `from` seconds of its clock, with
   * the receiver at `nowCycle`. `lead` is how far in the receiver's future a
   * new pace starts, and `full` says it has all the edges waiting it can hold.
   */
  place(from: number, nowCycle: number, hz: number, lead: number, full = false): Placed {
    const now = nowCycle / hz;
    this.hear(now);
    const held = this.at > -Infinity;
    // The sender's time since its last edge: none that means anything when it started over.
    const gap = from >= this.from ? from - this.from : Infinity;
    if (gap === 0 && held) return { cycle: this.take(from, Math.max(this.at, Math.ceil(nowCycle)), hz), givesUp: false };
    const foretold = this.to + gap;
    // Still for long, but where it would fall is where a pair in step has it: the pace goes on.
    const inStep = foretold >= now && foretold <= now + lead + STEP_S;
    let at = held && (gap < REANCHOR_S || inStep) ? foretold : -Infinity;
    let givesUp = false;
    if (at < now) at = held ? Math.max(now + lead, this.to + QUIET_S) : now + lead;
    if (full) givesUp = true;
    else if (at > now + lead + BURST_S) {
      if (gap >= QUIET_S) at = Math.max(now + lead, this.to + QUIET_S);
      givesUp = at > now + LOST_S;
    }
    if (givesUp) {
      at = now + lead;
      this.at = -Infinity;
    }
    let cycle = Math.max(Math.round(at * hz), Math.ceil(nowCycle));
    if (cycle <= this.at) cycle = this.at + 1; // one after the other, as they were made
    return { cycle: this.take(from, cycle, hz), givesUp };
  }

  /** The same for a pair a bus holds in step, whose edge falls on `cycle`: not before the ones already on their way. */
  follow(from: number, cycle: number, nowCycle: number, hz: number): number {
    this.hear(nowCycle / hz);
    return this.take(from, Math.max(cycle, Math.ceil(nowCycle), from === this.from ? this.at : this.at + 1), hz);
  }

  /** The receiver's clock went back: it started over, and nothing it had been handed is on its way any more. */
  private hear(now: number): void {
    if (now < this.now - 1e-9) this.to = this.at = -Infinity;
    this.now = now;
  }

  private take(from: number, cycle: number, hz: number): number {
    this.from = from;
    this.to = cycle / hz;
    this.at = cycle;
    return cycle;
  }
}
