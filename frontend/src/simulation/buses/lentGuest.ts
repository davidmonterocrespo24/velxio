/**
 * The program of a board that a master on another board runs as well as its own
 * frames do: the slave of slaveLink.ts, for an engine on the page. What either
 * has run, the other has less to do.
 */
import type { PeripheralGuest } from './types';

export class LentGuest implements PeripheralGuest {
  private readonly clock: () => number;
  private readonly go: (seconds: number, asked: boolean) => void;
  private under = false;
  /** Runs of it, one inside another by way of a board that it leads. */
  private depth = 0;
  /** Run for a master since the last frame, in seconds. */
  private lent = 0;
  private left: (() => number | null) | null = null;
  private slaves: (() => void) | null = null;

  /**
   * `clock`: the guest's own time, in seconds. `go` runs it for so long, inside
   * `during`. `asked`: the master waits for the program, so one that stands
   * still for an answer of the page has to do without it.
   */
  constructor(clock: () => number, go: (seconds: number, asked: boolean) => void) {
    this.clock = clock;
    this.go = go;
  }

  seconds(): number {
    return this.clock();
  }

  /** In the middle of an instruction, further up the call: it waits for the one that asks, and cannot be run from here. */
  executing(): boolean {
    return this.under;
  }

  run(seconds: number, asked = false): void {
    if (this.under) return;
    const { lent } = this;
    const from = this.clock();
    this.go(seconds, asked);
    this.lent = lent + Math.max(0, this.clock() - from);
  }

  keepTo(left: (() => number | null) | null): void {
    this.left = left;
  }

  /** GuestClock.onSlice: who goes on with this board as it runs. */
  onSlice(slaves: (() => void) | null): void {
    this.slaves = slaves;
  }

  /** Boards that are its slaves go on with it. */
  get leads(): boolean {
    return this.slaves !== null;
  }

  /** Instructions of the guest. */
  during<T>(run: () => T): T {
    this.depth++;
    this.under = true;
    try {
      return run();
    } finally {
      this.depth--;
      this.under = false;
    }
  }

  /** In one of those runs, maybe between two instructions: its chip cannot be replaced from here. */
  get inside(): boolean {
    return this.depth > 0;
  }

  /** Between two of them: its slaves come to where it is. Returns the page's time that took, in ms. */
  takeSlaves(): number {
    if (!this.slaves) return 0;
    const from = performance.now();
    this.under = false; // a board run from there may have this one answer
    this.slaves();
    this.under = true;
    return performance.now() - from;
  }

  /** A frame of its own is over: what a master ran in the middle of it was part of it. */
  framed(): void {
    this.lent = 0;
  }

  /** How long the next frame of its own is: to where its master is, or null when it goes by the clock on the wall. */
  toMaster(): number | null {
    const left = this.left?.() ?? null;
    if (left !== null) this.lent = 0;
    return left;
  }

  /** What is left to do of a frame of so many seconds. */
  less(seconds: number, most: number): number {
    const rest = seconds - this.lent;
    this.lent = Math.min(most, Math.max(0, -rest));
    return Math.max(0, rest);
  }
}

/** The core a held program stands still on. */
export interface HeldCore {
  /** Where it is: its program counter and its stack pointer. */
  at(): string;
  /** Take an interrupt, if one is due. */
  interrupt(): void;
}

/**
 * What a program stands still for: an answer of the page, as to what the
 * circuit does to a pad it reads (holdGuest). Its own frames wait for that. A
 * master on another board does not: the program takes its interrupts for it, as
 * on the chip while it converts, and when that is not enough it does without
 * the answer.
 */
export class GuestHolds {
  private readonly core: () => HeldCore;
  private readonly all: Array<{ now?: () => void; at?: string }> = [];

  constructor(core: () => HeldCore) {
    this.core = core;
  }

  get on(): boolean {
    return this.all.length > 0;
  }

  /** `now` does what the hold is for with the circuit as it is, and releases it. Returns the release. */
  add(now?: () => void): () => void {
    const hold = { now };
    this.all.push(hold);
    return () => {
      const i = this.all.indexOf(hold);
      if (i >= 0) this.all.splice(i, 1);
    };
  }

  /** Whether the next instruction may be run for a master, which waits for the program if it `asked`. */
  passes(asked: boolean): boolean {
    const hold = this.all[this.all.length - 1];
    if (!hold) return true;
    const core = this.core();
    hold.at ??= core.at();
    if (core.at() === hold.at) core.interrupt();
    if (core.at() !== hold.at) return true;
    if (asked) for (const { now } of [...this.all]) now?.();
    return !this.on;
  }
}
