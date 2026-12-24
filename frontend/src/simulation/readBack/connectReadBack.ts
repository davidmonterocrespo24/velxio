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
 * click may be over by then. So what the canvas is after a change is told once
 * the program has had the time to see what it was before.
 */
import { onChipDrive } from '../customChips/chipDriveWatch';
import { hasBoardNet } from '../customChips/busNets';
import { busRegistry } from '../buses/registry';
import { isPartOwnedPin } from '../partPinOwnership';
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
import { setPadsServed } from './servedPads';
import { StateSolver, type ReadableCircuit } from './stateSolver';

/** A knob that turns changes the circuit with every step of the mouse. */
const PLAN_EVERY_MS = 33;
/** What a click lasts: a program sees each circuit for this long, or for as long as the canvas was like that. */
const CLICK_MS = 100;
/** The longest that a change of the canvas waits for that, and how often it looks. */
const WAIT_MS = 500;
const LOOK_EVERY_MS = 8;

type Canvas = ReturnType<typeof useSimulatorStore.getState>;

const NONE: GroupPlan = { groups: [], onRails: [] };

/** Are the same parts on the canvas, whatever they are set to? */
const sameParts = (a: Canvas['components'], b: Canvas['components']): boolean =>
  a === b ||
  (a.length === b.length &&
    a.every((c, i) => c.id === b[i]!.id && c.metadataId === b[i]!.metadataId));

const sameSettings = (a: Canvas['components'], b: Canvas['components']): boolean =>
  a === b || a.every((c, i) => c.properties === b[i]!.properties);

const sameBoards = (a: Canvas['boards'], b: Canvas['boards']): boolean =>
  a === b ||
  (a.length === b.length &&
    a.every((c, i) => c.id === b[i]!.id && c.boardKind === b[i]!.boardKind));

export function connectReadBack(): () => void {
  let plan = NONE;
  /** The circuit of each group, by board and by the group's id. */
  let circuits = new Map<string, Map<string, ReadableCircuit>>();
  const seats = new Map<string, { board: ReadBackBoard; seat: ReadBackSeat }>();
  /** False once the solver could not be had: the boards read as they did without one. */
  let solving = true;
  let planned: 'yes' | 'due' | 'no' = 'no';
  let plannedAt = -Infinity;
  let dueSince = 0;
  /** The plan that is due is for other parts or wires, not for a key or a knob. */
  let edited = false;
  /** When the canvas changed last, and when it did to what a program was told last. */
  let changedAt = 0;
  let newSince = 0;
  /** What was new to a program then, and since when it is told: the time, and that on the program's clock. */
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
    if (news.get(circuit) === null) news.set(circuit, toldNow(circuit));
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
          isPartOwnedPin(boardId, pin) ||
          (!!pads && hasBoardNet(pads, pin)) ||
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

  function makePlan(): void {
    clearTimeout(timer);
    planned = 'yes';
    edited = false;
    plannedAt = performance.now();
    const canvas = useSimulatorStore.getState();
    try {
      plan = planGroups({
        components: liveParts(canvas),
        wires: canvas.wires,
        boards: canvas.boards,
      });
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
    if (changed.length > 0) {
      newSince = changedAt;
      news = new Map(changed.map((c) => [c, c.answers.size > 0 ? toldNow(c) : null] as const));
    }
    solver.only(new Set([...circuits.values()].flatMap((own) => [...own.values()])));
    handOut();
    if (!solving || seats.size === 0) return;
    void solver.boot().then((booted) => {
      if (booted || gone) return;
      solving = false;
      handOut();
    });
  }

  /** Is there a program that has yet to see the circuit as it was until the change that is due? */
  function unseen(): boolean {
    if (!solving) return false;
    const lasted = Math.min(dueSince - newSince, CLICK_MS);
    const running = new Set(
      useSimulatorStore
        .getState()
        .boards.flatMap((b) => (b.running && seats.has(b.id) ? b.id : [])),
    );
    return [...news].some(([circuit, since]) => {
      if (!running.has(circuit.group.boardId)) return false;
      if (since === null) return true;
      const { at, clock } = toldNow(circuit);
      return at - since.at < lasted || (clock !== null && clock === since.clock);
    });
  }

  function planSoon(edit: boolean): void {
    changedAt = performance.now();
    edited ||= edit;
    if (planned === 'due') return;
    planned = 'due';
    dueSince = changedAt;
    planNext();
  }

  function planNext(): void {
    const now = performance.now();
    const wait = Math.max(
      plannedAt + PLAN_EVERY_MS - now,
      !edited && now - dueSince < WAIT_MS && unseen() ? LOOK_EVERY_MS : 0,
    );
    if (wait > 0) timer = setTimeout(planNext, wait);
    else queueMicrotask(() => planned === 'due' && !gone && makePlan());
  }

  const unsubCanvas = useSimulatorStore.subscribe((now, before) => {
    const edit =
      now.wires !== before.wires ||
      now.burntComponents !== before.burntComponents ||
      !sameBoards(now.boards, before.boards) ||
      !sameParts(now.components, before.components);
    // A part's settings do not change which pins it joins, only what they read.
    if (edit || (plan.groups.length > 0 && !sameSettings(now.components, before.components)))
      planSoon(edit);
    if (now.boards === before.boards) return;
    // A board that starts has its plan before its first instruction.
    const ran = new Set(before.boards.filter((b) => b.running).map((b) => b.id));
    if (!now.boards.some((b) => b.running && !ran.has(b.id))) return;
    if (planned === 'due') makePlan();
    else handOut();
  });

  const unsubChips = onChipDrive((chipId, pin) => {
    if (plan.onRails.some((out) => out.chipId === chipId && out.pin === pin)) planSoon(true);
    for (const [boardId, { seat }] of seats) {
      for (const { group } of circuits.get(boardId)?.values() ?? []) {
        if (group.chips.some((out) => out.chipId === chipId && out.pin === pin))
          seat.chipsMoved(group.id);
      }
    }
  });

  planSoon(true);

  return () => {
    gone = true;
    unsubCanvas();
    unsubChips();
    clearTimeout(timer);
    for (const { seat } of seats.values()) seat.dispose();
    seats.clear();
    solver.dispose();
  };
}
