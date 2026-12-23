/**
 * connectReadBack - what a program reads just after it moved a pin.
 *
 * It follows the canvas. The parts, the wires and the boards say which pins of
 * a board feel each other through the circuit (planGroups), and each board
 * whose engine can ask what they read (seat.ts) is told its own. The answers
 * come from a solver kept for these questions (StateSolver), which boots with
 * the first circuit that has any. A board that starts sooner waits for it at
 * its first question.
 */
import { onChipDrive } from '../customChips/chipDriveWatch';
import { hasBoardNet } from '../customChips/busNets';
import { busRegistry } from '../buses/registry';
import { isPartOwnedPin } from '../partPinOwnership';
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
  let timer: ReturnType<typeof setTimeout> | undefined;
  let gone = false;

  const solver = new StateSolver(({ group, number }, state, answer) => {
    seats.get(group.boardId)?.seat.answered(group.id, number, state, answer);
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
    circuits = new Map();
    for (const group of plan.groups) {
      const own = circuits.get(group.boardId) ?? new Map<string, ReadableCircuit>();
      circuits.set(group.boardId, own.set(group.id, solver.circuitOf(group)));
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

  function planSoon(): void {
    if (planned === 'due') return;
    planned = 'due';
    const wait = plannedAt + PLAN_EVERY_MS - performance.now();
    if (wait > 0) timer = setTimeout(makePlan, wait);
    else queueMicrotask(() => planned === 'due' && !gone && makePlan());
  }

  const unsubCanvas = useSimulatorStore.subscribe((now, before) => {
    if (
      now.wires !== before.wires ||
      now.burntComponents !== before.burntComponents ||
      !sameBoards(now.boards, before.boards) ||
      !sameParts(now.components, before.components) ||
      // A part's settings do not change which pins it joins, only what they read.
      (plan.groups.length > 0 && !sameSettings(now.components, before.components))
    ) {
      planSoon();
    }
    if (now.boards === before.boards) return;
    // A board that starts has its plan before its first instruction.
    const ran = new Set(before.boards.filter((b) => b.running).map((b) => b.id));
    if (!now.boards.some((b) => b.running && !ran.has(b.id))) return;
    if (planned === 'due') makePlan();
    else handOut();
  });

  const unsubChips = onChipDrive((chipId, pin) => {
    if (plan.onRails.some((out) => out.chipId === chipId && out.pin === pin)) planSoon();
    for (const [boardId, { seat }] of seats) {
      for (const { group } of circuits.get(boardId)?.values() ?? []) {
        if (group.chips.some((out) => out.chipId === chipId && out.pin === pin))
          seat.chipsMoved(group.id);
      }
    }
  });

  planSoon();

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
