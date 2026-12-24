/**
 * connectReadBack - what a program reads just after it moved a pin.
 *
 * It follows the canvas. The parts, the wires and the boards say which pins of
 * a board feel each other through the circuit (planGroups), and each board
 * whose engine can ask what they read (seat.ts) is told its own. The answers
 * come from a solver kept for these questions (StateSolver), which boots with
 * the first circuit that has any. A board that starts sooner waits for it at
 * its first question.
 *
 * A circuit that is new to a program takes some frames to be solved, and a
 * click may be over by then. So what a hand does to the canvas is told step by
 * step: each once the program has had the time to see the one before it.
 */
import { onChipDrive } from '../customChips/chipDriveWatch';
import { hasBoardNet } from '../customChips/busNets';
import { busRegistry } from '../buses/registry';
import { isPadTaken } from '../partPinOwnership';
import { onPartCircuitChange } from '../spice/electricalResolveHook';
import { guestMsOf } from '../spice/guestClock';
import { liveParts } from '../spice/storeAdapter';
import {
  getBoardPinManager,
  getBoardSimulator,
  useSimulatorStore,
} from '../../store/useSimulatorStore';
import type { PadGroup } from './PadReadBack';
import { chipsState, planGroups, type GroupPlan } from './planGroups';
import type { ReadBackBoard, ReadBackSeat } from './seat';
import { isServedPad, setPadsServed } from './servedPads';
import { StateSolver, type ReadableCircuit } from './stateSolver';

/** A knob that turns changes the circuit with every step of the mouse. */
const PLAN_EVERY_MS = 33;
/** What a click lasts: a program sees each circuit for this long, or for as long as the canvas was like that. */
const CLICK_MS = 100;
/** The longest that a change of the canvas waits for that once the one before it is told, and how often it looks. */
const WAIT_MS = 500;
const LOOK_EVERY_MS = 8;
/** The furthest that the canvas is ahead of what is told of it: hands that go on faster lose clicks. */
const LATE_MS = 1000;

type Canvas = ReturnType<typeof useSimulatorStore.getState>;
/** A board that runs the sensors of one line on its own clock (simulation/line) says which pads they have. */
type LineHost = { ownsPin?(pin: number): boolean };

const NONE: GroupPlan = { groups: [], onRails: [], parts: new Set() };

type End = Canvas['wires'][number]['start'];
const sameEnd = (a: End, b: End): boolean =>
  a.componentId === b.componentId && a.pinName === b.pinName;

/** Do the wires join the same pins? A part that is dragged takes its wires along. */
const sameWires = (a: Canvas['wires'], b: Canvas['wires']): boolean =>
  a === b ||
  (a.length === b.length &&
    a.every((w, i) => {
      const other = b[i]!;
      return w === other || (sameEnd(w.start, other.start) && sameEnd(w.end, other.end));
    }));

/** Are the same parts on the canvas, whatever they are set to? */
const sameParts = (a: Canvas['components'], b: Canvas['components']): boolean =>
  a === b ||
  (a.length === b.length &&
    a.every((c, i) => c.id === b[i]!.id && c.metadataId === b[i]!.metadataId));

/** A number that is not the 0 or the 1 of a contact. */
const isPosition = (value: unknown): boolean =>
  ['number', 'string'].includes(typeof value) &&
  Number.isFinite(Number(value)) &&
  ![0, 1].includes(Number(value));

/** Were only knobs turned, and no contact worked? */
const onlyTurned = (a: Canvas['components'], b: Canvas['components']): boolean =>
  a.every((c, i) => {
    const [was, is] = [c.properties ?? {}, b[i]?.properties ?? {}];
    return (
      was === is ||
      Object.keys({ ...was, ...is }).every(
        (key) => was[key] === is[key] || (isPosition(was[key]) && isPosition(is[key])),
      )
    );
  });

const sameBoards = (a: Canvas['boards'], b: Canvas['boards']): boolean =>
  a === b ||
  (a.length === b.length &&
    a.every((c, i) => c.id === b[i]!.id && c.boardKind === b[i]!.boardKind));

/** Something that a hand did to the canvas. */
interface Change {
  /** The canvas since then. */
  canvas: Canvas;
  at: number;
  /** Until when it was as it had been before: sooner than `at` for a knob, which is told where it stopped. */
  until: number;
  /** Other parts, wires or boards: that is told at once. */
  edit: boolean;
  /** Knobs and nothing else: where one was on the way is nothing to miss. */
  turned: boolean;
}

export function connectReadBack(): () => void {
  let plan = NONE;
  /** The circuit of each group, by board and by the group's id. */
  let circuits = new Map<string, Map<string, ReadableCircuit>>();
  const seats = new Map<string, { board: ReadBackBoard; seat: ReadBackSeat }>();
  /** False once the solver could not be had: the boards read as they did without one. */
  let solving = true;
  /** What was done to the canvas and is still to be told, in order. */
  let due: Change[] = [];
  /** A part of the canvas that was told has changed by itself. */
  let again = false;
  /** One of the two is on its way. */
  let scheduled = false;
  /** The canvas that was told last. */
  let told = useSimulatorStore.getState();
  let toldAt = 0;
  let plannedAt = -Infinity;
  /** Since when the canvas had the circuits that were told last. */
  let newSince = 0;
  /** Those of them that were new to a program, and since when it knows them: the time, and that on its own clock. */
  let news = new Map<ReadableCircuit, { at: number; clock: number | null } | null>();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let gone = false;

  const toldNow = ({ group }: ReadableCircuit) => ({
    at: performance.now(),
    clock: guestMsOf(getBoardSimulator(group.boardId)),
  });

  const solver = new StateSolver((circuit, state, answer) => {
    const { boardId, id } = circuit.group;
    seats.get(boardId)?.seat.answered(id, circuit.number, state, answer);
    if (news.get(circuit) === null && !solver.asking(circuit)) news.set(circuit, toldNow(circuit));
  });

  /** What a board is told of its groups, with the answers at hand. */
  function groupsOf(boardId: string): PadGroup[] {
    const own = solving ? [...(circuits.get(boardId)?.values() ?? [])] : [];
    return own.map(({ group, number, answers }) => ({
      id: group.id,
      pins: group.pins,
      chips: group.chips.length > 0,
      circuit: number,
      known: [...answers],
    }));
  }

  function takeSeat(boardId: string, board: ReadBackBoard): ReadBackSeat | null {
    const circuitOf = (group: string) => circuits.get(boardId)?.get(group);
    return board.seatReadBack({
      groups: () => groupsOf(boardId),
      ask: (group, number, state, held) => {
        const circuit = circuitOf(group);
        // One about a circuit that is no more was asked before the board had the new plan.
        if (circuit?.number === number) solver.ask(circuit, state, held);
      },
      served: (pins, on) => setPadsServed(boardId, pins, on),
      chips: (group) => {
        const circuit = circuitOf(group);
        return circuit ? chipsState(circuit.group) : '';
      },
      taken: (pin) => {
        const pads = getBoardPinManager(boardId);
        return (
          isPadTaken(boardId, getBoardSimulator(boardId) as LineHost | undefined, pin) ||
          (!!pads && (hasBoardNet(pads, pin) || pads.getPinVolts(pin) !== null)) ||
          busRegistry.drivesPad(boardId, pin)
        );
      },
    });
  }

  /** Tell every board its groups; one whose engine is another than before has nothing of the old one. */
  function handOut(): void {
    const boards = new Map(
      useSimulatorStore.getState().boards.map((b) => [b.id, getBoardSimulator(b.id)]),
    );
    for (const [id, { board, seat }] of seats) {
      if (boards.get(id) === (board as unknown)) continue;
      seats.delete(id);
      seat.dispose();
    }
    for (const [id, sim] of boards) {
      const board = sim as unknown as Partial<ReadBackBoard> | null;
      const groups = groupsOf(id);
      if (!board?.seatReadBack || (groups.length === 0 && !seats.has(id))) continue;
      const seat = seats.get(id)?.seat ?? takeSeat(id, board as ReadBackBoard);
      if (!seat) continue;
      seats.set(id, { board: board as ReadBackBoard, seat });
      seat.plan(groups);
    }
  }

  /** Tell the boards what is due next. */
  function tell(): void {
    clearTimeout(timer);
    scheduled = false;
    // What a part has done by itself is in every plan, and does not wait for the hands.
    const next = again && !due[0]?.edit ? undefined : due.shift();
    if (gone || !(next || again)) return;
    again = false;
    plannedAt = performance.now();
    if (next) {
      told = next.canvas;
      toldAt = plannedAt;
    }
    try {
      plan = solving
        ? planGroups({ components: liveParts(told), wires: told.wires, boards: told.boards })
        : NONE;
    } catch (err) {
      console.warn('[readBack] no plan of the pins that feel each other:', err);
      plan = NONE;
    }
    const before = circuits;
    const changed: ReadableCircuit[] = [];
    circuits = new Map();
    for (const group of plan.groups) {
      const own = circuits.get(group.boardId) ?? new Map<string, ReadableCircuit>();
      const circuit = solver.circuitOf(group);
      circuits.set(group.boardId, own.set(group.id, circuit));
      if (before.get(group.boardId)?.get(group.id) !== circuit) changed.push(circuit);
    }
    if (next && changed.length > 0) {
      newSince = next.at;
      news = new Map(changed.map((c) => [c, c.answers.size > 0 ? toldNow(c) : null] as const));
    }
    solver.only(new Set([...circuits.values()].flatMap((own) => [...own.values()])));
    handOut();
    if (due.length > 0) soon();
    if (!solving || seats.size === 0) return;
    void solver.boot().then((booted) => {
      if (booted || gone) return;
      solving = false;
      handOut();
    });
  }

  /** How long it still takes until a program has seen the circuit as it was before the next change. */
  function unseen({ until, edit, turned }: Change): number {
    if (!solving || edit || performance.now() - toldAt > WAIT_MS) return 0;
    const lasted = turned ? 0 : Math.min(until - newSince, CLICK_MS);
    const running = new Set(
      useSimulatorStore
        .getState()
        .boards.flatMap((b) => (b.running && seats.has(b.id) ? b.id : [])),
    );
    const waits = [...news].map(([circuit, since]) => {
      const { boardId, pins } = circuit.group;
      if (!running.has(boardId)) return 0;
      // A group that no program reads never has an answer, and the others do not wait for it.
      if (since === null)
        return solver.asking(circuit) || pins.some((pin) => isServedPad(boardId, pin))
          ? LOOK_EVERY_MS
          : 0;
      const { at, clock } = toldNow(circuit);
      if (clock !== null && clock === since.clock) return LOOK_EVERY_MS;
      return Math.min(LOOK_EVERY_MS, since.at + lasted - at);
    });
    return Math.max(0, ...waits);
  }

  function byHand(edit: boolean): void {
    const canvas = useSimulatorStore.getState();
    const at = performance.now();
    const last = due.at(-1);
    const turned = !edit && onlyTurned((last?.canvas ?? told).components, canvas.components);
    if (edit) due = [{ canvas, at, until: at, edit, turned }];
    // Several things done at once are one change.
    else if (last && (last.edit || (last.turned && turned) || at - last.at < 1))
      Object.assign(last, { canvas, at, turned: last.turned && turned });
    else due.push({ canvas, at, until: at, edit, turned });
    soon();
  }

  function byItself(): void {
    again = true;
    soon();
  }

  function soon(): void {
    if (scheduled) return;
    scheduled = true;
    whenSeen();
  }

  function whenSeen(): void {
    const now = performance.now();
    while (due.length > 1 && now - due[0]!.until > LATE_MS) due.shift();
    const wait = Math.max(plannedAt + PLAN_EVERY_MS - now, again ? 0 : unseen(due[0]!));
    if (wait > 0) timer = setTimeout(whenSeen, wait);
    else queueMicrotask(tell);
  }

  /** Has one of the parts between the pins been set to something else? */
  const isSet = (now: Canvas['components'], before: Canvas['components']): boolean =>
    now !== before &&
    now.some((c, i) => c.properties !== before[i]?.properties && plan.parts.has(c.id));

  const unsubCanvas = useSimulatorStore.subscribe((now, before) => {
    const edit =
      !sameWires(now.wires, before.wires) ||
      now.burntComponents !== before.burntComponents ||
      !sameBoards(now.boards, before.boards) ||
      !sameParts(now.components, before.components);
    // Which parts are between the pins is not known of an edit that is still to be told.
    if (edit || due[0]?.edit || isSet(now.components, before.components)) byHand(edit);
    if (now.boards === before.boards) return;
    // A board that starts has its plan before its first instruction.
    const ran = new Set(before.boards.filter((b) => b.running).map((b) => b.id));
    if (!now.boards.some((b) => b.running && !ran.has(b.id))) return;
    due = due.slice(-1);
    if (due.length > 0) again = false;
    if (due.length > 0 || again) tell();
    else handOut();
  });

  const unsubChips = onChipDrive((chipId, pin) => {
    if (plan.onRails.some((out) => out.chipId === chipId && out.pin === pin)) byItself();
    for (const [boardId, { seat }] of seats) {
      for (const { group } of circuits.get(boardId)?.values() ?? []) {
        if (group.chips.some((out) => out.chipId === chipId && out.pin === pin))
          seat.chipsMoved(group.id);
      }
    }
  });

  const unsubParts = onPartCircuitChange((componentId) => {
    if (plan.parts.has(componentId)) byItself();
  });

  byHand(true);

  return () => {
    gone = true;
    unsubCanvas();
    unsubChips();
    unsubParts();
    clearTimeout(timer);
    for (const { seat } of seats.values()) seat.dispose();
    seats.clear();
    solver.dispose();
  };
}
