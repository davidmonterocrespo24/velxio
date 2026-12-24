/**
 * What a board's program reads right after it moved one of its own pins.
 *
 * Some pins of a board feel each other through the parts between them: the
 * rows and the columns of a button matrix, the address lines and the common
 * of a multiplexer. On the bench a pin that the program drives moves the
 * others within nanoseconds, so its next instruction reads the new level. The
 * circuit's solver is a thread away, and its picture of the circuit is some
 * milliseconds old.
 *
 * This is the board's side of the answer. It lives where the board's engine
 * runs and knows, for each group of such pins, the level and the volts of
 * every pin in each state the program has put the group in. A state is what
 * each pin does (PadUse) and what the chips on the group's nets put out. One
 * that comes back is answered at once. A new one is asked for, and the guest
 * waits for the answer where it is, with its clock standing still.
 *
 * No store, no solver and no DOM in here: the same class runs in the tab and
 * in a board's worker.
 */

/** What the chip does with a pad: drives it low or high, or lets it go, with no pull, a pull-up or a pull-down. */
export type PadUse = 'l' | 'h' | 'z' | 'u' | 'd';

/** The same by the GPIOPinState of the Arm engines, in rp2040js's order. Its last one is a pad held by its bus keeper. */
export const USE_OF_STATE: readonly PadUse[] = ['l', 'h', 'z', 'u', 'd', 'z'];

/** What the circuit makes of the pads of a group in one state, in the group's order. */
export interface PadLevels {
  /** null: between the two thresholds of an input, which keeps the level it had. */
  levels: ReadonlyArray<boolean | null>;
  volts: readonly number[];
}

export interface PadGroup {
  id: string;
  /** GPIO numbers. */
  pins: readonly number[];
  /** What chips of the canvas put out on its nets is a part of its state (PadHost.chips). */
  chips: boolean;
  /** Which circuit lies between the pins: a number for each, the old one when a circuit comes back. */
  circuit: number;
  /** The answers at hand for that circuit, by state; null for a state in which it has none. */
  known: ReadonlyArray<readonly [state: string, answer: PadLevels | null]>;
}

export interface PadHost {
  /** Asked of the chip's registers. null: a peripheral, a part or a bus has the pad. */
  use(pin: number): PadUse | null;
  /** What the chips on the nets of a group put out, as a part of its state; '' when none drives. */
  chips?(group: string): string;
  /** The circuit's level and volts for a pad, driven or not. null: as it was. */
  put(pin: number, level: boolean | null, volts: number | null, use: PadUse): void;
  /** Stop the guest after the instruction under way. null: not now, another board waits for this one. */
  hold(): (() => void) | null;
  /**
   * Every question about the circuit a group has now gets its answer
   * (answered), in any order. `held`: the guest waits for it.
   */
  ask(group: string, circuit: number, state: string, held: boolean): void;
  /** From now on the levels of these pads come from here, or no longer do. */
  served(pins: readonly number[], on: boolean): void;
  now(): number;
}

/** The longest that the guest waits at one place, in ms of wall time, and at the first, for which the solver may have to start. */
const HOLD_MAX_MS = 2000;
const FIRST_HOLD_MAX_MS = 10_000;
/** The waits that are not counted, so that a slow machine reads its first scan right too. */
const FREE_WAITS = 64;
/** What it may wait beyond those in all: this much at once, and this share of the time that goes by. */
const PURSE_MS = 1500;
const REFILL = 0.03;
/** A program that makes up states without end does not fill the memory. */
const MAX_STATES = 512;
/** The states of a scan, which are asked for together when the circuit changes: this many of those among the last moves. */
const SCAN_STATES = 16;
const SCAN_MOVES = 200;

interface Group {
  readonly id: string;
  readonly pins: readonly number[];
  circuit: number;
  /** What was answered for each state, for which circuit, and the last of the moves that led to it. */
  readonly answers: Map<string, { circuit: number; answer: PadLevels | null; move: number }>;
  readonly asked: Map<string, { circuit: number; held: boolean }>;
  /** The level each pad had last, its own or the circuit's. */
  readonly levels: Array<boolean | null>;
  /** null while one of the pads has another use. */
  state: string | null;
  moved: boolean;
  moves: number;
  /** The program has driven one of the pads beside one that it does not drive. */
  armed: boolean;
  served: boolean;
}

export class PadReadBack {
  /** A pad of a group has moved: settle() is due before the next instruction. */
  due = false;

  private readonly groups = new Map<string, Group>();
  private readonly byPin = new Map<number, Group>();
  /** The groups the guest waits for, and what lets it go on. */
  private readonly waiting = new Set<Group>();
  private release: (() => void) | null = null;
  private limit: ReturnType<typeof setTimeout> | undefined;
  /** There has been an answer. */
  private solverRuns = false;
  private freeWaits = FREE_WAITS;
  private purse = PURSE_MS;
  private purseAt: number;
  private readonly host: PadHost;

  constructor(host: PadHost) {
    this.host = host;
    this.purseAt = host.now();
  }

  /**
   * The groups of the circuit as it is now. A group with the same pins keeps
   * its old answers: they stand until the new ones are there, so a knob that
   * turns does not stop the guest at every step.
   */
  plan(groups: readonly PadGroup[]): void {
    const planned = new Set(groups.map((g) => g.id));
    const changed: Group[] = [];
    for (const [id, group] of this.groups) {
      if (planned.has(id)) continue;
      this.letGo(group);
      this.groups.delete(id);
      for (const pin of group.pins) this.byPin.delete(pin);
    }
    for (const { id, pins, circuit, known } of groups) {
      let group = this.groups.get(id);
      if (!group) {
        group = {
          id,
          pins,
          circuit,
          answers: new Map(),
          asked: new Map(),
          levels: pins.map(() => null),
          state: null,
          moved: false,
          moves: 0,
          armed: false,
          served: false,
        };
        this.groups.set(id, group);
        for (const pin of pins) this.byPin.set(pin, group);
      }
      if (group.circuit !== circuit) {
        group.asked.clear();
        changed.push(group);
      }
      group.circuit = circuit;
      for (const [state, answer] of known) this.keep(group, state, circuit, answer);
    }
    for (const group of this.groups.values()) this.look(group, this.waiting.has(group));
    for (const group of changed) this.renew(group);
  }

  /** The program has moved a pad: drives it, lets it go, or turned its pull or its PWM on or off. */
  moved(pin: number): void {
    const group = this.byPin.get(pin);
    if (group) this.due = group.moved = true;
  }

  /** Any of the pads may have moved, or have another use now, and no word of it came. */
  allMoved(): void {
    for (const group of this.groups.values()) this.due = group.moved = true;
  }

  /** A chip on the nets of a group puts out something else. */
  chipsMoved(id: string): void {
    const group = this.groups.get(id);
    if (group) this.due = group.moved = true;
  }

  /** Between two instructions: give the pads of the groups that have moved their levels. */
  settle(): void {
    this.due = false;
    for (const group of this.groups.values()) if (group.moved) this.look(group, true);
  }

  answered(id: string, circuit: number, state: string, answer: PadLevels | null): void {
    this.solverRuns = true;
    const group = this.groups.get(id);
    if (!group) return;
    if (group.asked.get(state)?.circuit === circuit) group.asked.delete(state);
    this.keep(group, state, circuit, answer);
    if (state === group.state) this.look(group, this.waiting.has(group));
  }

  /** Some of the pads feel each other: what they read is due between two instructions. */
  get watching(): boolean {
    return this.groups.size > 0;
  }

  /** The guest stands still until an answer is there. */
  get holding(): boolean {
    return this.release !== null;
  }

  /** Whether the level of a pad comes from here, and nobody else is to set it. */
  serves(pin: number): boolean {
    const group = this.byPin.get(pin);
    if (!group?.served) return false;
    if (this.host.use(pin) !== null) return true;
    // Whoever sets it now has taken it since.
    this.look(group, false);
    return false;
  }

  /** Let the guest go on without the answers it waits for. */
  leave(): void {
    for (const group of [...this.waiting]) this.letGo(group);
  }

  /** The chip starts over: its pads are released, and what the circuit does to them is known already. */
  restart(): void {
    for (const group of this.groups.values()) {
      group.state = null;
      group.moved = group.armed = false;
      group.levels.fill(null);
      this.letGo(group);
    }
    this.due = false;
    this.freeWaits = FREE_WAITS;
    this.purse = PURSE_MS;
  }

  dispose(): void {
    this.plan([]);
  }

  /** See what state a group is in and give its pads the levels of it. */
  private look(group: Group, mayWait: boolean): void {
    group.moved = false;
    let pads = '';
    for (const pin of group.pins) {
      const use = this.host.use(pin);
      if (use === null) {
        group.state = null;
        this.letGo(group);
        return;
      }
      pads += use;
    }
    const chips = this.host.chips?.(group.id) ?? '';
    const state = pads + chips;
    group.state = state;
    const read = /[zud]/.test(pads);
    if (!group.armed && !(read && (chips !== '' || /[lh]/.test(pads)))) return;
    group.armed = true;
    if (!read) {
      // Nobody reads. What each pad drives is where it starts when let go of.
      group.pins.forEach((_, i) => this.put(group, i, pads[i] as PadUse, pads[i] === 'h', null));
      this.endWait(group);
      return;
    }

    group.moves++;
    const known = group.answers.get(state);
    if (!known) {
      const held = mayWait && this.wait(group);
      this.ask(group, state, held);
      if (!held) this.letGo(group);
      return;
    }
    known.move = group.moves;
    if (known.circuit !== group.circuit) this.ask(group, state, false);
    const { answer } = known;
    if (!answer) {
      this.letGo(group);
      return;
    }
    if (!group.served) {
      group.served = true;
      this.host.served(group.pins, true);
    }
    group.pins.forEach((_, i) =>
      this.put(group, i, pads[i] as PadUse, answer.levels[i] ?? group.levels[i]!, answer.volts[i]!),
    );
    this.endWait(group);
  }

  private put(
    group: Group,
    i: number,
    use: PadUse,
    level: boolean | null,
    volts: number | null,
  ): void {
    group.levels[i] = level;
    this.host.put(group.pins[i]!, level, volts, use);
  }

  /** The pads of a group are back with whoever feeds an input from the circuit as a whole. */
  private letGo(group: Group): void {
    if (group.served) {
      group.served = false;
      this.host.served(group.pins, false);
    }
    this.endWait(group);
  }

  private ask(group: Group, state: string, held: boolean): void {
    const { circuit } = group;
    const before = group.asked.get(state);
    if (before?.circuit === circuit && (before.held || !held)) return;
    group.asked.set(state, { circuit, held });
    this.host.ask(group.id, circuit, state, held);
  }

  /** Ask about the circuit as it is now for every state that a program that scans is about to come back to. */
  private renew(group: Group): void {
    const lately = [...group.answers].filter(
      ([, a]) => a.circuit !== group.circuit && a.move > group.moves - SCAN_MOVES && a.move > 0,
    );
    lately.sort(([, a], [, b]) => b.move - a.move);
    for (const [state] of lately.slice(0, SCAN_STATES)) this.ask(group, state, false);
  }

  /** An answer for the circuit as it is stays when a late one for another comes in. */
  private keep(group: Group, state: string, circuit: number, answer: PadLevels | null): void {
    const before = group.answers.get(state);
    if (circuit !== group.circuit && before?.circuit === group.circuit) return;
    group.answers.delete(state);
    group.answers.set(state, { circuit, answer, move: before?.move ?? 0 });
    if (group.answers.size > MAX_STATES) group.answers.delete(group.answers.keys().next().value!);
  }

  /** Stop the guest until a group has its answer. False: it cannot stop now, or has waited too much. */
  private wait(group: Group): boolean {
    if (!this.release) {
      const now = this.host.now();
      this.purse = Math.min(PURSE_MS, this.purse + (now - this.purseAt) * REFILL);
      this.purseAt = now;
      this.release = this.freeWaits > 0 || this.purse > 0 ? this.host.hold() : null;
      if (!this.release) return false;
      this.limit = setTimeout(
        () => {
          this.freeWaits = 0;
          this.leave();
        },
        this.solverRuns ? HOLD_MAX_MS : FIRST_HOLD_MAX_MS,
      );
    }
    this.waiting.add(group);
    return true;
  }

  private endWait(group: Group): void {
    if (!this.waiting.delete(group) || this.waiting.size > 0) return;
    const release = this.release!;
    this.release = null;
    clearTimeout(this.limit);
    const now = this.host.now();
    if (this.freeWaits > 0) this.freeWaits--;
    else this.purse -= now - this.purseAt;
    this.purseAt = now;
    release();
  }
}
