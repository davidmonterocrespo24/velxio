/**
 * Digital lines over several boards: a chip with pins on two of them.
 *
 * The registry puts a chip on the SPI, I2C and UART of any board by its wires,
 * whichever board the chip itself lives on. This is the same for a pin that is
 * on none of those. A chip keeps its pins on one board's PinManager (its home,
 * customChips/chipHome), and a pin wired to another board has a key of its own
 * there, that no wire of that board's reaches. A LINE is the pads the wire
 * joins, on every board, and those keys: each is an END, and what one end does
 * to the line the others get as one more driver of their pin (customChips/
 * busNets), at the same strength. So a line over three boards resolves as one
 * on a single board does: any end that pulls it low has it low, a pull holds it
 * while nobody drives, and an end that lets go is off it.
 *
 * WHAT AN END SAYS (own) is only what its own board does to the pin: its pad,
 * its chips, its modules' resistors, and the level a part put on it. Never what
 * came over the line, or it would come back.
 *
 * WHEN IT LANDS. Each board has its own clock, and they run in turn. Boards that
 * a bus holds in step (BusRegistry.aheadOf) hear each other at the moment; any
 * others by the spacing of the edges, one pace for each pair (PairPace), and
 * the edges wait at the board they go to until its clock is there (LineInbox).
 * An engine that runs ahead of this tab, in a worker, is handed the level with
 * its cycle, and the tab's own net has it when the tab gets there.
 *
 * A wire between two boards with no chip on it is the Interconnect's.
 */
import { HIGHZ_DRIVE, Strength, resolveNet, type Drive } from '../customChips/busLogic';
import {
  FAR_DRIVER,
  isNetLevel,
  levelWithFar,
  localDrives,
  onLocalDrives,
  setBoardPinDrive,
  setOutsideLevel,
  type BoardPinHost,
} from '../customChips/busNets';
import { settleTogether } from '../customChips/busKernel';
import { chipBusEnabled } from '../customChips/chipNets';
import { isSyntheticChipPin } from '../customChips/syntheticPins';
import { isPullSeed } from '../pullSeeds';
import { isFromSolve } from '../solvedLevels';
import type { BoardBusFabric } from './fabric';
import { FrameLead } from './frameLead';
import { LineInbox } from './lineInbox';
import { PairPace } from './pairPace';
import type { GuestClock, NetResolver } from './types';

/** A part whose pins may be on several boards. */
export interface DigitalPartDescriptor {
  readonly componentId: string;
  /** The board whose PinManager it keeps its pins on. */
  readonly boardId: string;
  /** Its pads, and the key each has there: the board's own pin, or one of its own. */
  readonly pins: ReadonlyArray<{ readonly pad: string; readonly key: number }>;
}

export interface DigitalPartHandle {
  /**
   * The part put these pads on a bus of the registry, which carries what goes
   * over them, or took them back from it.
   */
  withhold(pads: readonly string[], onBus: boolean): void;
  /**
   * What `begin` does to any line is how things stand, and no edge that takes
   * its time: a part that starts was on its pins before, as far as the programs
   * of the boards can tell.
   */
  settle(begin: () => void): void;
  dispose(): void;
}

/** What the lines need of the registry. */
export interface LineBoards {
  resolver(): NetResolver;
  /** The fabric of a board that has one. */
  fabric(boardId: string): BoardBusFabric | undefined;
  aheadOf(from: string, to: string): number | null;
  padDriver(boardId: string, pin: number): string | null;
}

/** An end of a line as the circuit has it. */
interface Place {
  readonly boardId: string;
  readonly pin: number;
  /** The key of a chip's pin, not a pad of the board. */
  readonly chip: boolean;
  /** A resistor stands between the pad and the line. */
  behind: boolean;
}

interface End extends Place {
  readonly key: string;
  host: BoardPinHost | null;
  /** What this board does to the pin, as the other ends were last told. */
  sent: Drive;
  /** The level a part, or a unit of the board, holds the pad at. */
  put: boolean | undefined;
  /** The ends that hear this one, and those it hears, by key. */
  readonly out: Map<string, Hop>;
  readonly in: Map<string, Hop>;
  /** Edges on their way here, and how many have come so far. */
  due: number;
  landed: number;
  /** The level its engine was handed ahead of the one that lands now. */
  told: boolean | undefined;
  off: () => void;
}

/** From one end to another. */
interface Hop {
  readonly from: End;
  readonly to: End;
  /** What `from` does to the pin of `to` now, and what it will do once the last edge is there. */
  drive: Drive;
  next: Drive;
  nextAt: number;
  due: number;
  gone: boolean;
}

const endKey = (boardId: string, pin: number): string => `${boardId}:${pin}`;
const sameDrive = (a: Drive, b: Drive): boolean =>
  a.strength === b.strength && (a.strength === Strength.HIGHZ || a.value === b.value);
const levelDrive = (level: boolean): Drive =>
  level ? { value: 1, strength: Strength.SOFT } : { value: 0, strength: Strength.STRONG };

export class DigitalLines {
  private readonly boards: LineBoards;
  private readonly parts = new Map<string, { desc: DigitalPartDescriptor; withheld: Set<string> }>();
  private readonly ends = new Map<string, End>();
  private readonly inboxes = new Map<string, LineInbox>();
  private readonly paces = new Map<string, PairPace>();
  private readonly lead = new FrameLead(() => {
    for (const inbox of this.inboxes.values()) inbox.check();
  });
  /** A part is starting (DigitalPartHandle.settle). */
  private settling = false;

  constructor(boards: LineBoards) {
    this.boards = boards;
  }

  // ── Who is on what ────────────────────────────────────────────────────────

  /** The pins of a part, on whatever lines they are. A part already there is replaced. */
  attach(desc: DigitalPartDescriptor): DigitalPartHandle {
    const part = { desc, withheld: new Set<string>() };
    this.parts.set(desc.componentId, part);
    this.relink();
    const live = () => this.parts.get(desc.componentId) === part;
    return {
      withhold: (pads, onBus) => {
        if (!live() || pads.every((p) => part.withheld.has(p) === onBus)) return;
        for (const p of pads) {
          if (onBus) part.withheld.add(p);
          else part.withheld.delete(p);
        }
        this.relink();
      },
      settle: (begin) => {
        const outer = this.settling;
        this.settling = true;
        try {
          begin();
        } finally {
          this.settling = outer;
        }
      },
      dispose: () => {
        if (!live()) return;
        this.parts.delete(desc.componentId);
        this.relink();
      },
    };
  }

  /** The circuit, the parts or the buses changed: the ends that hear each other are worked out again. */
  relink(): void {
    if (this.parts.size === 0 && this.ends.size === 0) return;
    const wanted = this.wanted();
    settleTogether(() => {
      for (const end of this.ends.values()) {
        const line = wanted.get(end.key);
        for (const hop of [...end.out.values()]) {
          if (!line?.has(hop.to.key) || this.busHasIt(end, hop.to)) this.cut(hop);
        }
      }
      for (const end of [...this.ends.values()]) if (!wanted.has(end.key)) this.drop(end);
      for (const line of new Set(wanted.values())) for (const place of line.values()) this.keep(place);
      for (const [key, line] of wanted) {
        const from = this.ends.get(key)!;
        for (const to of line.keys()) if (to !== key) this.link(from, this.ends.get(to)!);
      }
    });
    this.lead.watch(this.ends.size > 0);
  }

  /** The lines of the circuit, by the key of each end on them. */
  private wanted(): Map<string, Map<string, Place>> {
    const lines = new Map<string, Map<string, Place>>();
    const { boards } = this;
    const resolver = boards.resolver();
    if (!resolver.line || resolver.boards().length < 2 || !chipBusEnabled()) return lines;
    for (const { desc, withheld } of this.parts.values()) {
      for (const { pad, key } of desc.pins) {
        if (withheld.has(pad)) continue;
        const { pads } = resolver.line({ kind: 'component', componentId: desc.componentId, pinName: pad });
        const places: Place[] = pads.map((p) => ({ ...p, chip: false }));
        if (isSyntheticChipPin(key)) places.push({ boardId: desc.boardId, pin: key, chip: true, behind: false });
        else if (pads.every((p) => p.boardId === desc.boardId)) continue; // a chip on one board, on its pads
        if (pads.length === 0) continue;
        let line = new Map<string, Place>();
        for (const place of places) {
          const k = endKey(place.boardId, place.pin);
          const had = lines.get(k);
          if (had && had !== line) {
            // Two pins of chips on one line, seen from each.
            for (const [other, p] of line) had.set(other, p);
            line = had;
          }
          const known = line.get(k);
          if (known) known.behind &&= place.behind;
          else line.set(k, place);
        }
        for (const k of line.keys()) lines.set(k, line);
      }
    }
    return lines;
  }

  /** The select of a board that is the SPI slave of another: the bus itself has every edge of it. */
  private busHasIt(from: Place, to: Place): boolean {
    const { boards } = this;
    return boards.padDriver(to.boardId, to.pin) !== null || boards.padDriver(from.boardId, from.pin) === to.boardId;
  }

  private keep(place: Place): void {
    const key = endKey(place.boardId, place.pin);
    let end = this.ends.get(key);
    if (!end) {
      end = {
        ...place,
        key,
        host: null,
        sent: HIGHZ_DRIVE,
        put: undefined,
        out: new Map(),
        in: new Map(),
        due: 0,
        landed: 0,
        told: undefined,
        off: () => {},
      };
      this.ends.set(key, end);
      this.seat(end);
      end.sent = this.own(end);
      return;
    }
    this.seat(end);
    end.behind = place.behind;
    this.send(end);
  }

  private link(from: End, to: End): void {
    if (from.out.has(to.key) || this.busHasIt(from, to)) return;
    const hop: Hop = { from, to, drive: HIGHZ_DRIVE, next: HIGHZ_DRIVE, nextAt: 0, due: 0, gone: false };
    from.out.set(to.key, hop);
    to.in.set(from.key, hop);
    this.land(hop, from.sent);
  }

  private cut(hop: Hop): void {
    hop.gone = true;
    hop.from.out.delete(hop.to.key);
    hop.to.in.delete(hop.from.key);
    this.land(hop, HIGHZ_DRIVE);
  }

  private drop(end: End): void {
    for (const hop of [...end.out.values(), ...end.in.values()]) this.cut(hop);
    end.off();
    if (end.host) setOutsideLevel(end.host, end.pin, undefined);
    this.ends.delete(end.key);
  }

  /** The PinManager of an end's board, and an ear on what moves the pin there. */
  private seat(end: End): void {
    const { pins } = this.boards.fabric(end.boardId) ?? {};
    const host = pins?.pinHost ?? this.boards.resolver().seat?.(end.boardId)?.pins ?? null;
    if (host === end.host) return;
    end.off();
    if (end.host) {
      for (const hop of end.in.values()) setBoardPinDrive(end.host, end.pin, driverOf(hop), HIGHZ_DRIVE, noSink);
      setOutsideLevel(end.host, end.pin, undefined);
    }
    end.host = host;
    end.put = undefined;
    if (!host) {
      end.off = () => {};
      return;
    }
    const { pin } = end;
    const offs = [onLocalDrives(host, pin, () => this.send(end))];
    if (!end.chip) {
      const padMoved = () => {
        if ((host.peekPad?.(pin)?.drive ?? 'z') !== 'z') this.setPut(end, undefined);
        this.send(end);
      };
      offs.push(
        host.onPadChange?.(pin, padMoved) ?? noSink,
        host.onPinConfigChange?.(pin, padMoved) ?? noSink,
        host.onPinChange?.(pin, (_p, level, source) => this.heard(end, level, source)) ?? noSink,
      );
    }
    end.off = () => {
      for (const off of offs) off();
    };
  }

  // ── What an end says ──────────────────────────────────────────────────────

  /** The level of the pad changed: by its program, by the line, by the solve or by something on the board. */
  private heard(end: End, level: boolean, source: 'mcu' | 'external' | undefined): void {
    const host = end.host!;
    const { pin } = end;
    if (end.told !== level) end.told = undefined;
    let put: boolean | undefined;
    if (source === 'external') {
      const { sim } = this.boards.resolver().seat?.(end.boardId) ?? {};
      if (isNetLevel(host, pin)) put = end.put === level ? level : undefined;
      // What a pull makes of the line depends on what else holds it, and it is
      // said as a pull; what the solve makes of it, every pad of it is told.
      else if (!isFromSolve() && padPull(host, pin) !== level && !(sim && isPullSeed(sim, pin, level))) put = level;
    }
    this.setPut(end, put);
    this.send(end);
  }

  private setPut(end: End, put: boolean | undefined): void {
    if (put === end.put) return;
    end.put = put;
    setOutsideLevel(end.host!, end.pin, put);
  }

  /** What this board does to the pin of `end`. */
  private own(end: End): Drive {
    const { host, pin } = end;
    if (!host) return HIGHZ_DRIVE;
    const drives = localDrives(host, pin);
    if (!end.chip) {
      const pad = host.peekPad?.(pin);
      if (pad) {
        if (pad.drive !== 'z') drives.push({ value: pad.drive === 'high' ? 1 : 0, strength: Strength.STRONG });
      } else if (end.put === undefined || host.getPinDirection?.(pin) !== undefined) {
        // An engine that says levels alone says HIGH of an output that is open
        // drain and let go, too: a HIGH of its gives way to any LOW. One that
        // does not say when it lets go is at what came last.
        const level = host.getReportedLevel?.(pin);
        if (level !== undefined) drives.push(levelDrive(level));
      }
      if (end.put !== undefined) drives.push(levelDrive(end.put));
    }
    let { v, strength } = resolveNet(drives);
    if (v === 'X') return end.sent; // it fights itself, and says so (busNets)
    if (v === 'Z' && !end.chip) {
      const pull = padPull(host, pin);
      if (pull === undefined) return HIGHZ_DRIVE;
      v = pull ? '1' : '0';
      strength = Strength.PULL;
    }
    if (v === 'Z') return HIGHZ_DRIVE;
    return { value: v === '1' ? 1 : 0, strength: end.behind ? Strength.PULL : strength };
  }

  private send(end: End): void {
    const drive = this.own(end);
    if (sameDrive(drive, end.sent)) return;
    end.sent = drive;
    for (const hop of [...end.out.values()]) {
      // A board that was run on meanwhile may have moved it again, and all have that.
      if (end.sent !== drive) return;
      if (!hop.gone) this.deliver(hop, drive);
    }
  }

  // ── When it lands ─────────────────────────────────────────────────────────

  private deliver(hop: Hop, drive: Drive): void {
    const { from, to } = hop;
    const same = from.boardId === to.boardId;
    // A chip and a pad of one board, as on that board alone; or how things stand.
    if ((same && (from.chip || to.chip)) || (this.settling && hop.due === 0)) {
      this.land(hop, drive);
      return;
    }
    // The clock here is behind the engine's: it is to be told ahead.
    const behindIt = this.boards.resolver().seat?.(to.boardId)?.sim?.linkClock?.()?.deferred === true;
    // A bus that holds the two in step may run the receiver on: asked before its clock is read.
    const ahead = same ? (behindIt ? null : 0) : this.boards.aheadOf(from.boardId, to.boardId);
    if (hop.gone) return;
    const inbox = this.inboxOf(to.boardId);
    const clock = this.running(to.boardId) ? this.clockOf(to.boardId) : null;
    if (!clock) {
      inbox.flush();
      this.land(hop, drive);
      return;
    }
    const sender = this.clockOf(from.boardId);
    if (!sender && hop.due === 0) {
      this.land(hop, drive); // it has no moments to keep, and nothing before this one
      return;
    }
    const hz = clock.clockHz();
    const now = clock.now();
    const seconds = sender ? sender.now() / sender.clockHz() : 0;
    const pace = this.paceOf(from.boardId, to.boardId);
    let at: number;
    if (ahead !== null || !sender || !this.running(from.boardId)) {
      // From one pad to another of a board, the next cycle, as over a jumper.
      at = pace.follow(seconds, Math.round(now + (ahead ?? 0) * hz) + (same ? 1 : 0), now, hz);
    } else {
      const placed = pace.place(seconds, now, hz, this.lead.seconds(), inbox.full);
      if (placed.givesUp) inbox.giveUp(from.boardId);
      at = placed.cycle;
    }
    hop.next = drive;
    hop.nextAt = at;
    hop.due++;
    to.due++;
    let told: boolean | undefined;
    if (behindIt && !to.chip) {
      told = this.levelAt(to, at);
      if (told !== undefined) clock.scheduleEdge(to.pin, told, at);
    }
    inbox.put({
      at,
      wire: hop,
      from: from.boardId,
      land: () => {
        hop.due--;
        to.due--;
        if (!hop.gone) this.land(hop, drive, told);
      },
    });
  }

  /** The level a pad has at `cycle`, with the edges that are there by then. */
  private levelAt(to: End, cycle: number): boolean | undefined {
    if (!to.host) return undefined;
    const far = new Map<string, Drive>();
    for (const hop of to.in.values()) {
      far.set(driverOf(hop), hop.due > 0 && hop.nextAt <= cycle ? hop.next : hop.drive);
    }
    return levelWithFar(to.host, to.pin, far);
  }

  private land(hop: Hop, drive: Drive, told?: boolean): void {
    const { to } = hop;
    hop.drive = drive;
    if (!hop.gone) to.landed++;
    if (!to.host) return;
    to.told = told;
    setBoardPinDrive(to.host, to.pin, driverOf(hop), drive, to.chip ? noSink : (level) => this.drivePad(to, level));
  }

  /** Into the guest's input register, unless its engine was handed the level at its moment. */
  private drivePad(end: End, level: boolean): void {
    if (end.told === level) return;
    end.told = undefined;
    const { pins } = this.boards.fabric(end.boardId) ?? {};
    if (pins?.driveInput) pins.driveInput(end.pin, level);
    else this.boards.resolver().seat?.(end.boardId)?.sim?.setPinState?.(end.pin, level);
  }

  /**
   * The engine of a board was bound, or its program starts over: what was on
   * its way there has no moment any more, unless the program did it and the
   * clock runs on; and its new inputs are told what the other ends do to them.
   */
  restarted(boardId: string, runsOn = false): void {
    if (!runsOn) this.inboxes.get(boardId)?.flush();
    settleTogether(() => {
      for (const end of this.ends.values()) {
        if (end.boardId !== boardId) continue;
        this.seat(end);
        for (const hop of end.in.values()) this.land(hop, hop.drive);
        this.send(end);
      }
    });
  }

  /** The board is gone from the page. */
  forget(boardId: string): void {
    this.inboxes.get(boardId)?.clear();
    this.inboxes.delete(boardId);
    for (const pair of [...this.paces.keys()]) if (pair.split('>').includes(boardId)) this.paces.delete(pair);
  }

  private running(boardId: string): boolean {
    return this.boards.resolver().running?.(boardId) ?? true;
  }

  /** The clock of a board that has one now. */
  private clockOf(boardId: string): GuestClock | null {
    const clock = this.boards.fabric(boardId)?.clock ?? null;
    return clock && clock.clockHz() > 0 ? clock : null;
  }

  private inboxOf(boardId: string): LineInbox {
    let inbox = this.inboxes.get(boardId);
    if (!inbox) this.inboxes.set(boardId, (inbox = new LineInbox(() => this.clockOf(boardId))));
    return inbox;
  }

  private paceOf(from: string, to: string): PairPace {
    const pair = `${from}>${to}`;
    let pace = this.paces.get(pair);
    if (!pace) this.paces.set(pair, (pace = new PairPace()));
    return pace;
  }

  // ── What others ask ───────────────────────────────────────────────────────

  /** Whether what the first pad does goes to the second from here. */
  joins(fromBoard: string, fromPin: number, toBoard: string, toPin: number): boolean {
    return this.ends.get(endKey(fromBoard, fromPin))?.out.has(endKey(toBoard, toPin)) ?? false;
  }

  /** Whether the pin is on one of these lines. */
  has(boardId: string, pin: number): boolean {
    return this.ends.has(endKey(boardId, pin));
  }

  /** Whether an edge is on its way to the pin. */
  due(boardId: string, pin: number): boolean {
    return (this.ends.get(endKey(boardId, pin))?.due ?? 0) > 0;
  }

  /** How many have landed on it so far. */
  landings(boardId: string, pin: number): number {
    return this.ends.get(endKey(boardId, pin))?.landed ?? 0;
  }

  /** The pads of boards that the pin shares its line with. */
  padsWith(boardId: string, pin: number): Array<{ boardId: string; pin: number }> {
    const end = this.ends.get(endKey(boardId, pin));
    if (!end) return [];
    return [...end.in.values()].filter((hop) => !hop.from.chip).map(({ from }) => ({ boardId: from.boardId, pin: from.pin }));
  }

  clear(): void {
    this.parts.clear();
    this.relink();
    for (const inbox of this.inboxes.values()) inbox.clear();
    this.inboxes.clear();
    this.paces.clear();
  }
}

const noSink = (): void => {};
const driverOf = (hop: Hop): string => `${FAR_DRIVER}${hop.from.key}`;

/** The level a pad's own pull gives it, for a pad its program does not drive. */
function padPull(host: BoardPinHost, pin: number): boolean | undefined {
  const pad = host.peekPad?.(pin);
  const pull = pad ? pad.pull : host.getPinDirection?.(pin) === 1 ? 0 : (host.getPinPull?.(pin) ?? 0);
  return pull === 0 ? undefined : pull === 1;
}
