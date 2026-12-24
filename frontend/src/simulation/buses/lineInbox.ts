/**
 * What is on its way to one board over the lines it shares with others, in the
 * order it lands. Only the head is a timer on the guest's clock: a stream
 * between two boards has thousands of edges ahead, and an engine keeps its
 * timers in a list it walks.
 */
import { settleTogether } from '../customChips/busKernel';
import type { GuestClock } from './types';

export interface Arrival {
  /** The board's cycle it lands on. */
  readonly at: number;
  /** The wire it comes by: the newest of each is what is left when the board cannot keep up. */
  readonly wire: unknown;
  /** The board it comes from. */
  readonly from: string;
  land(): void;
}

/** As many edges as wait for one board. A second of a line at 115200 baud is about 50 000. */
export const INBOX_MAX = 65_536;

export class LineInbox {
  /** Read from `head`: shift() on a long array moves the whole of it each time. */
  private queue: Arrival[] = [];
  private head = 0;
  private cancel: (() => void) | null = null;
  private seen = -Infinity;
  private readonly clock: () => GuestClock | null;

  constructor(clock: () => GuestClock | null) {
    this.clock = clock;
  }

  get size(): number {
    return this.queue.length - this.head;
  }

  get full(): boolean {
    return this.size >= INBOX_MAX;
  }

  put(arrival: Arrival): void {
    this.check();
    let i = this.queue.length;
    while (i > this.head && this.queue[i - 1].at > arrival.at) i--;
    if (i === this.queue.length) this.queue.push(arrival);
    else this.queue.splice(i, 0, arrival);
    if (i === this.head) this.arm();
  }

  /**
   * The clock may have gone back without a word (another run of the engine), or
   * past the head (a timer set on a CPU that was rebuilt): both land what they
   * left waiting, the first all of it.
   */
  check(): void {
    const now = this.clock()?.now();
    if (now === undefined) return;
    const back = now < this.seen;
    this.seen = now;
    if (this.size === 0) return;
    if (back) this.flush();
    else if (this.queue[this.head].at < now) this.landDue(now);
  }

  /** The board has no use for the moments of what waits: all of it lands now, in its order. */
  flush(): void {
    this.landDue(Infinity);
  }

  /** The board cannot keep up with `from`: of what waits from there, the newest of each wire lands now. */
  giveUp(from: string): void {
    const newest = new Map<unknown, Arrival>();
    const rest: Arrival[] = [];
    for (let i = this.head; i < this.queue.length; i++) {
      const a = this.queue[i];
      if (a.from !== from) rest.push(a);
      else {
        newest.delete(a.wire);
        newest.set(a.wire, a);
      }
    }
    this.queue = rest;
    this.head = 0;
    settleTogether(() => {
      for (const a of newest.values()) a.land();
    });
    this.arm();
  }

  /** Forget everything: the lines are gone. */
  clear(): void {
    this.queue = [];
    this.head = 0;
    this.arm();
  }

  private take(): Arrival {
    const a = this.queue[this.head];
    this.queue[this.head++] = undefined as never;
    if (this.head > 4096 && this.head * 2 > this.queue.length) {
      this.queue = this.queue.slice(this.head);
      this.head = 0;
    }
    return a;
  }

  private landDue(now: number): void {
    // Those of one moment change together, as the pins of one port do: a gate
    // on two of them sees no glitch between. A wire that moves twice in it is
    // a pulse of no length, and an input still latches it: that is two times.
    while (this.size > 0 && this.queue[this.head].at <= now) {
      const { at } = this.queue[this.head];
      const together = new Map<unknown, Arrival>();
      while (this.size > 0) {
        const next = this.queue[this.head];
        if (next.at !== at || together.has(next.wire)) break;
        together.set(next.wire, this.take());
      }
      settleTogether(() => {
        for (const a of together.values()) a.land();
      });
    }
    this.arm();
  }

  private arm(): void {
    this.cancel?.();
    this.cancel = null;
    const clock = this.clock();
    if (this.size === 0 || !clock) return;
    this.cancel = clock.at(this.queue[this.head].at, () => {
      this.cancel = null;
      const now = clock.now();
      this.seen = now;
      // An engine runs its timers between two instructions, and may call one a
      // hair before its cycle.
      this.landDue(Math.max(now, this.queue[this.head]?.at ?? now));
    });
  }
}
