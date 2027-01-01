/**
 * The NetResolver the app uses: the circuit as the store holds it, walked with
 * the same trace every part already uses (PinTrace), so the fabric and the
 * parts can never disagree about where a wire goes.
 */

import { boardPadsAcrossResistors, traceBoardGpio, traceDetailed, type TraceState } from '../PinTrace';
import { SYNTHETIC_CHIP_PIN_BASE } from '../customChips/syntheticPins';
import { boardDisplayName } from '../../types/board';
import { boardPinToNumber } from '../../utils/boardPinMapping';
import { pinLine } from '../pinLines';
import { padsJoined } from './padsJoined';
import { railOf } from './railOf';
import type { BoardSeat, NetResolver, PinRef, ResolvedPin } from './types';

/** The far endpoint of every wire that lands on board pad `pin` of `boardId`. */
function padEndpoints(
  state: TraceState,
  boardId: string,
  pin: number,
): Array<{ componentId: string; pinName: string }> {
  const kind = state.boards.find((b) => b.id === boardId)?.boardKind;
  if (!kind) return [];
  const out: Array<{ componentId: string; pinName: string }> = [];
  for (const w of state.wires) {
    for (const [self, other] of [
      [w.start, w.end],
      [w.end, w.start],
    ] as const) {
      if (self.componentId !== boardId || boardPinToNumber(kind, self.pinName) !== pin) continue;
      out.push({ componentId: other.componentId, pinName: other.pinName });
    }
  }
  return out;
}

/** `seat` finds a board's PinManager and simulator, which the store keeps beside its state. */
export function createStoreNetResolver(
  readState: () => TraceState,
  seat?: (boardId: string) => BoardSeat | null,
): NetResolver {
  // A store that does not list its parts or wires yet (a canvas still
  // loading) is an empty circuit, not a crash: since boards can link SPI and
  // I2C to each other, every netlist change walks the circuit, and the walk
  // iterated `components` before anything had set it.
  const getState = (): TraceState => {
    const s = readState();
    if (Array.isArray(s.components) && Array.isArray(s.wires)) return s;
    return {
      ...s,
      components: Array.isArray(s.components) ? s.components : [],
      wires: Array.isArray(s.wires) ? s.wires : [],
    };
  };
  /** The lists of the store that `parts` and `placed` were made of (drawn). */
  let listed: unknown = null;
  let parts = '';
  let boarded: unknown = null;
  let placed = '';
  return {
    resolve(ref: PinRef): ResolvedPin {
      if (ref.kind === 'board') return { kind: 'board', boardId: ref.boardId, pin: ref.pin };
      const state = getState();
      const hit = traceDetailed(state, ref.componentId, ref.pinName, 0);
      const pin = hit.arduinoPin;
      if (pin === null) return { kind: 'floating' };
      if (pin < 0) {
        const rail = railOf(hit.railName);
        return rail ? { kind: 'rail', rail } : { kind: 'floating' };
      }
      if (pin >= SYNTHETIC_CHIP_PIN_BASE) return { kind: 'chip', boardId: hit.boardId ?? null, pin };
      if (!hit.boardId) return { kind: 'floating' };
      return { kind: 'board', boardId: hit.boardId, pin };
    },
    resolveAll(ref: PinRef, everyPad = false): ResolvedPin[] {
      const state = getState();
      const found = new Map<string, { boardId: string; pin: number }>();
      const reached = new Set<string>();
      let rail: 'gnd' | 'vcc' | null = null;
      const queue: Array<{ boardId: string; pin: number }> = [];
      const add = (boardId: string, pin: number, onNode = false): void => {
        const key = `${boardId}:${pin}`;
        if (found.has(key) || (reached.has(boardId) && !(everyPad && onNode))) return;
        reached.add(boardId);
        found.set(key, { boardId, pin });
        queue.push({ boardId, pin });
      };
      const across = (componentId: string, pinName: string): void => {
        const pads = boardPadsAcrossResistors(state, componentId, pinName);
        for (const hit of pads.gpio) add(hit.boardId, hit.pin, hit.onNode);
        for (const pad of pads.rails) rail ??= railOf(pad);
      };
      if (ref.kind === 'board') {
        // A board pin is on its own net by definition; the walk below finds
        // the other boards' pads on the wires that leave it (a UART wired
        // from one board to another, F6).
        add(ref.boardId, ref.pin);
      } else {
        // The trace answers for ONE board per walk and prefers the one it is
        // asked about, so a net that reaches two boards' pads is asked once
        // per board. A net that reaches none of them is floating, a rail or
        // a chip net: `resolve` says which, and there is nothing to place on.
        for (const b of state.boards) {
          const pin = traceBoardGpio(state, ref.componentId, ref.pinName, b.id);
          if (pin !== null) add(b.id, pin);
        }
        across(ref.componentId, ref.pinName);
      }
      // A board pad ends a trace (the pad is what drives the node), so a wire
      // from that pad to ANOTHER board's pad, directly or through a breadboard
      // or a passive, is walked from here: that wire is the same net on the
      // bench, and it is how two boards share an I2C bus. The trace answers
      // the pad nearest to the endpoint, which on a resistor next to this
      // pad is this pad again, so the net is also walked across the parts a
      // logic level passes at DC: a level-shifting divider or a series
      // resistor between two boards' UART pins joins them on the bench
      // (velxio/velxio-prod#189).
      while (queue.length) {
        const from = queue.shift()!;
        for (const ep of padEndpoints(state, from.boardId, from.pin)) {
          const board = state.boards.find((b) => b.id === ep.componentId);
          if (board) {
            const pin = boardPinToNumber(board.boardKind, ep.pinName);
            if (pin !== null && pin >= 0 && pin < SYNTHETIC_CHIP_PIN_BASE) add(board.id, pin, true);
            else rail = railOf(ep.pinName) ?? rail; // a wire, before a resistor to another
            continue;
          }
          for (const b of state.boards) {
            if (reached.has(b.id)) continue;
            const pin = traceBoardGpio(state, ep.componentId, ep.pinName, b.id);
            if (pin !== null) add(b.id, pin);
          }
          across(ep.componentId, ep.pinName);
        }
      }
      const pins = Array.from(found.values(), (pad): ResolvedPin => ({ kind: 'board', ...pad }));
      return rail ? [...pins, { kind: 'rail', rail }] : pins;
    },
    boardKind(boardId: string): string | undefined {
      return getState().boards.find((b) => b.id === boardId)?.boardKind;
    },
    boardName(boardId: string): string | undefined {
      const board = getState().boards.find((b) => b.id === boardId);
      return board && boardDisplayName(board);
    },
    boards(): string[] {
      return getState().boards.map((b) => b.id);
    },
    running(boardId: string): boolean {
      return getState().boards.find((b) => b.id === boardId)?.running === true;
    },
    joined: (boardId, a, b) => padsJoined(getState(), boardId, a, b),
    drawn: () => {
      const { wires, components, boards } = readState();
      // The nets are made of the wires, and of which parts and boards there are and where: a
      // board is on a socket by where the two are. PinTrace reads nothing else of them, and
      // the store has a new list at every property that moves and at every line printed.
      if (components !== listed) {
        listed = components;
        parts = Array.isArray(components)
          ? components
              .map((c) => `${c.id}:${c.metadataId}:${c.x}:${c.y}:${c.properties?.rotation ?? 0}`)
              .join('|')
          : '';
      }
      if (boards !== boarded) {
        boarded = boards;
        placed = Array.isArray(boards)
          ? boards
              .map((b) => `${b.id}:${b.boardKind}:${b.x}:${b.y}:${b.rotation ?? 0}:${b.scale ?? 1}`)
              .join('|')
          : '';
      }
      return { wires, parts, boards: placed };
    },
    wired: ({ componentId, pinName }) =>
      getState().wires.some((w) =>
        [w.start, w.end].some((end) => end.componentId === componentId && end.pinName === pinName),
      ),
    line: (ref) => pinLine(getState(), ref.componentId, ref.pinName),
    ...(seat && { seat }),
  };
}
