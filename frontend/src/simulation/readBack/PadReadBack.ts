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
  /** settle() has become due: an engine that runs many instructions at a time ends the run after this one. */
  due?(): void;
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
/**
 * No scan puts its pins in this many states that nobody has seen before: such
 * a group makes them up. When it has emptied the purse it is left alone until
 * this much is in it again, 5 s of its share.
 */
const MANY_STATES = 64;
const REST_MS = 150;
/** A program that makes up states without end does not fill the memory, nor the solver's list. */
export const MAX_STATES = 512;
const MAX_ASKED = 64;
/** The states of a scan, which are asked for together when the circuit changes: this many of those among the last moves. */
const SCAN_STATES = 16;
const SCAN_MOVES = 200;

/** What was answered for a state. */
interface Answer {
  circuit: number;
  answer: PadLevels | null;
  /** The last of the moves that led to it. */
  move: number;
  /** The circuit of before gave other levels. */
  news: boolean;
}

interface Group {
  readonly id: string;
  readonly pins: readonly number[];
  circuit: number;
  readonly answers: Map<string, Answer>;
  readonly asked: Map<string, { circuit: number; held: boolean }>;
  /** The level each pad had last, its own or the circuit's. */
  readonly levels: Array<boolean | null>;
  /** null while one of the pads has another use, or all of them drive. */
  state: string | null;
  moved: boolean;
  /** All its pads drive, and nobody reads. */
  driving: boolean;
  moves: number;
  /** The program has driven one of the pads beside one that it does not drive. */
  armed: boolean;
  /** It has read something that the circuit of before did not give. */
  noticed: boolean;
  served: boolean;
  /** The states it has come with in this run that nothing was known of. */
  fresh: number;
  /** It makes up states without end (MANY_STATES), and is left alone. */
  resting: boolean;
}

export class PadReadBack {
  /** A pad of a group has moved: settle() is due before the next instruction. */
  get due(): boolean {
    return this.isDue;
  }
  private isDue = false;

  private readonly groups = new Map<string, Group>();
  private readonly byPin = new Map<number, Group>();
  /** The groups the guest waits for, and what lets it go on. */
  private readonly waiting = new Set<Group>();
  private release: (() => void) | null = null;
  private heldAt = 0;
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
      this.endDrive(group);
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
          driving: false,
          moves: 0,
          armed: false,
          noticed: false,
          served: false,
          fresh: 0,
          resting: false,
        };
        this.groups.set(id, group);
        for (const pin of pins) this.byPin.set(pin, group);
      }
      if (group.circuit !== circuit) {
        group.noticed = false;
        group.asked.clear();
        changed.push(group);
      }
      group.circuit = circuit;
      for (const [state, answer] of known) this.keep(group, state, circuit, answer);
    }
    for (const group of this.groups.values()) this.look(group, this.waiting.has(group));
    for (const group of changed) {
      this.renew(group);
      if (!group.armed) this.forget(group);
    }
  }

  /** The program has moved a pad: drives it, lets it go, or turned its pull or its PWM on or off. */
  moved(pin: number): void {
    const group = this.byPin.get(pin);
    if (group && !(group.driving && this.stillDrives(group, pin))) this.touch(group);
  }

  /** Any of the pads may have moved, or have another use now, and no word of it came. */
  allMoved(): void {
    for (const group of this.groups.values()) this.touch(group);
  }

  /** A chip on the nets of a group puts out something else. */
  chipsMoved(id: string): void {
    const group = this.groups.get(id);
    if (group && !group.driving) this.touch(group);
  }

  /**
   * A pad of a group in which all of them drove: a display that is refreshed
   * and never read. While the pad goes on driving its level is only noted, and
   * the board does not stop.
   */
  private stillDrives(group: Group, pin: number): boolean {
    const use = this.host.use(pin);
    if (use !== 'l' && use !== 'h') return false;
    group.levels[group.pins.indexOf(pin)] = use === 'h';
    return true;
  }

  /** They no longer all drive. What was noted goes on the pads: one that is let go of starts at the level it drove. */
  private endDrive(group: Group): void {
    if (!group.driving) return;
    group.driving = false;
    if (group.served)
      group.levels.forEach((level, i) => this.put(group, i, level ? 'h' : 'l', level, null));
  }

  private touch(group: Group): void {
    if (this.rests(group)) return;
    group.moved = true;
    if (this.isDue) return;
    this.isDue = true;
    this.host.due?.();
  }

  /** Between two instructions: give the pads of the groups that have moved their levels. */
  settle(): void {
    this.isDue = false;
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
      this.endDrive(group);
      group.state = null;
      group.moved = group.armed = group.resting = false;
      group.fresh = 0;
      group.levels.fill(null);
      this.letGo(group);
      this.forget(group);
    }
    this.isDue = false;
    this.freeWaits = FREE_WAITS;
    this.purse = PURSE_MS;
  }

  dispose(): void {
    this.plan([]);
  }

  /** See what state a group is in and give its pads the levels of it. */
  private look(group: Group, mayWait: boolean): void {
    if (this.rests(group)) return;
    this.endDrive(group);
    group.moved = false;
    group.state = null;
    let pads = '';
    for (const pin of group.pins) {
      const use = this.host.use(pin);
      if (use === null) {
        this.letGo(group);
        return;
      }
      pads += use;
    }
    if (!/[zud]/.test(pads)) {
      // Nobody reads.
      group.driving = true;
      [...pads].forEach((use, i) => {
        group.levels[i] = use === 'h';
        if (group.served) this.put(group, i, use as PadUse, use === 'h', null);
      });
      this.endWait(group);
      return;
    }
    const chips = this.host.chips?.(group.id) ?? '';
    const state = pads + chips;
    group.state = state;
    group.armed ||= chips !== '' || /[lh]/.test(pads);
    if (!group.armed) return;

    group.moves++;
    const known = group.answers.get(state);
    if (known?.circuit !== group.circuit) {
      // An old answer keeps a program going until it notices that something is
      // new. One that was woken by a key does not find the key that was before.
      const held = (!known || group.noticed) && mayWait && this.wait(group);
      group.resting = !known && mayWait && group.fresh > MANY_STATES && this.spent;
      if (!group.resting) this.ask(group, state, held);
      if (held) return;
    } else group.noticed ||= known.news;
    if (known) known.move = group.moves;
    const answer = known?.answer;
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
    if (!held && group.asked.size >= MAX_ASKED) return;
    if (!before && !group.answers.has(state)) group.fresh++;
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

  /** What was read of a circuit that is no more keeps a program going, and is nothing for one that begins. */
  private forget(group: Group): void {
    for (const [state, { circuit }] of group.answers)
      if (circuit !== group.circuit) group.answers.delete(state);
  }

  /** An answer for the circuit as it is stays when a late one for another comes in. */
  private keep(group: Group, state: string, circuit: number, answer: PadLevels | null): void {
    const before = group.answers.get(state);
    if (circuit !== group.circuit && before?.circuit === group.circuit) return;
    const news = answer?.levels.some((level, i) => level !== before?.answer?.levels[i]);
    group.answers.delete(state);
    group.answers.set(state, {
      circuit,
      answer,
      move: before?.move ?? 0,
      news: before !== undefined && before.circuit !== circuit && news === true,
    });
    if (group.answers.size > MAX_STATES) group.answers.delete(group.answers.keys().next().value!);
  }

  /** What is in the purse now. */
  private saved(): number {
    const now = this.host.now();
    this.purse = Math.min(PURSE_MS, this.purse + (now - this.purseAt) * REFILL);
    this.purseAt = now;
    return this.purse;
  }

  /** The guest has waited for as long as it may. */
  private get spent(): boolean {
    return !this.release && this.freeWaits === 0 && this.saved() <= 0;
  }

  private rests(group: Group): boolean {
    group.resting &&= this.saved() < REST_MS;
    return group.resting;
  }

  /** Stop the guest until a group has its answer. False: it cannot stop now, or has waited too much. */
  private wait(group: Group): boolean {
    if (!this.release) {
      this.release = this.spent ? null : this.host.hold();
      if (!this.release) return false;
      this.heldAt = this.host.now();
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
    if (this.freeWaits > 0) this.freeWaits--;
    else this.purse -= this.host.now() - this.heldAt;
    release();
  }
}
