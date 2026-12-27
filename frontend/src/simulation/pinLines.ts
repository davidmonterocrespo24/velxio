/**
 * The line a part's pin is on: every pad of every board a digital level on it
 * reaches. The wire walk answers one pad per question, which is all a part on
 * one board needs; a chip wired to two boards is on the pads of both.
 *
 * A line is the pads on the pin's own node and what the wires between boards
 * join to them (joinedBoardPads, the lines the Interconnect links). A board
 * that has no pad there and has one past a resistor (a series resistor, the
 * tap of a level shifting divider) is on the line too, `behind` it: the pad
 * hears whoever drives the line, and gives way to it.
 */
import {
  boardPadsOnNode,
  joinedBoardPads,
  traceBoardPad,
  type TraceState,
} from './PinTrace';
import { railOf } from './buses/railOf';

export interface LinePad {
  readonly boardId: string;
  readonly pin: number;
  /** A resistor stands between the pad and the line, which other pads are on without one. */
  readonly behind: boolean;
}

export interface PinLine {
  readonly pads: readonly LinePad[];
  /** Ground or a supply is on the line: nothing on it moves it. */
  readonly held: boolean;
}

/** What a walk reads of the store. */
export interface Circuit {
  readonly wires: ReadonlyArray<{
    start: { componentId: string; pinName: string };
    end: { componentId: string; pinName: string };
  }>;
  readonly components: ReadonlyArray<{ id: string; metadataId: string }>;
  readonly boards: ReadonlyArray<{ id: string; boardKind: string; x?: number; y?: number; running?: boolean }>;
}

/** What was walked of one circuit. A new one is another object, for a caller that keeps more by it. */
export interface Walked {
  readonly wires: unknown;
  readonly components: unknown;
  readonly boards: string;
  /** The array `boards` was read from last. */
  drawn: unknown;
  readonly lines: Map<string, PinLine>;
  joined: Map<string, ReturnType<typeof joinedBoardPads>[number]> | null;
}

// A store makes a new `boards` with every line a sketch prints, and the
// circuit is the same one: the walks are kept for as long as it is. `running`
// counts because a socket is known by its element, which the page may not have
// had yet when the project was opened, and has by the time it runs.
let last: Walked | null = null;

export function walkedCircuit(state: Circuit): Walked {
  const { wires, components, boards: drawn } = state;
  const same = last !== null && last.wires === wires && last.components === components;
  if (same && last!.drawn === drawn) return last!;
  const boards = drawn.map((b) => [b.id, b.boardKind, b.x, b.y, b.running].join('|')).join();
  if (same && last!.boards === boards) last!.drawn = drawn;
  else last = { wires, components, boards, drawn, lines: new Map(), joined: null };
  return last!;
}

const padKey = (boardId: string, pin: number): string => `${boardId}:${pin}`;

/** The pads and the rail of the line pin `pinName` of part `componentId` is on. */
export function pinLine(state: Circuit, componentId: string, pinName: string): PinLine {
  const walked = walkedCircuit(state);
  const key = `${componentId}\u0000${pinName}`;
  let line = walked.lines.get(key);
  if (!line) walked.lines.set(key, (line = walkLine(state as unknown as TraceState, walked, componentId, pinName)));
  return line;
}

function walkLine(state: TraceState, walked: Walked, componentId: string, pinName: string): PinLine {
  walked.joined ??= new Map(
    joinedBoardPads(state).flatMap((line) => line.pads.map((p) => [padKey(p.boardId, p.pin), line] as const)),
  );
  const pads = new Map<string, LinePad>();
  const node = boardPadsOnNode(state, componentId, pinName);
  let held = node.rails.some((r) => railOf(r.railName) !== null);
  /** A pad, and the ones the wires between boards join to it. */
  const add = (boardId: string, pin: number, behind: boolean): void => {
    const joined = walked.joined!.get(padKey(boardId, pin));
    if (joined?.rails.some((name) => railOf(name) !== null)) {
      held ||= !behind;
      return;
    }
    for (const p of joined?.pads ?? [{ boardId, pin }]) {
      const k = padKey(p.boardId, p.pin);
      if (!pads.has(k)) pads.set(k, { boardId: p.boardId, pin: p.pin, behind });
    }
  };
  for (const hit of node.gpio) if (hit.boardId) add(hit.boardId, hit.arduinoPin!, false);
  const direct = pads.size > 0;
  for (const { id } of held ? [] : state.boards) {
    if ([...pads.values()].some((p) => p.boardId === id)) continue;
    const hit = traceBoardPad(state, componentId, pinName, id);
    // Past a transistor or a capacitor it is not this level: the solve has it.
    if (hit && !hit.crossedActiveDevice && !hit.crossedReactive) add(id, hit.arduinoPin!, direct);
  }
  return { pads: held ? [] : [...pads.values()], held };
}
