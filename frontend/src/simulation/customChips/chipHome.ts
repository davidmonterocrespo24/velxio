/**
 * The board a chip lives on, when its pins are on several.
 *
 * A chip has one clock and one PinManager to keep its pins on, and those are a
 * board's. Which board is an inner matter: the pins it has on the others are
 * on lines the bus registry carries (buses/boardLines), and the circuit
 * works the same whichever it is. It used to be the first board a wire was
 * drawn to, and a pin wired to another board moved the pin of that number on
 * this one.
 *
 * What a line brings takes time that a pin of the home does not, so the home
 * is the board the chip answers the soonest: the one whose SPI or I2C bus it is
 * on, which hands it whole bytes at once and its latch or its D/C with them;
 * then the one that both moves an input of the chip and reads an output; then
 * the one with most of its pins.
 *
 * Everything that asks gets the same answer, from the circuit and the chip: not
 * from the order of the wires, the board on screen or the one started first.
 */
import { boardPadsOnNode, traceBoardGpio, traceDetailed, type TraceState } from '../PinTrace';
import { pinLine, walkedCircuit, type Circuit, type Walked } from '../pinLines';
import { chipNeighbours } from './chipNets';
import { SYNTHETIC_CHIP_PIN_BASE, syntheticChipPin } from './syntheticPins';

/**
 * What a board is to a chip that would live there. A chip keeps the time of its
 * home: 'clock', the board's clock is in this tab, or 'worker', the chip runs
 * beside the guest in a backend worker. 'none' is a home without a time of its
 * own (a Linux board), for a chip that reaches no other.
 */
export type HomeKind = 'clock' | 'worker' | 'none';
type Rank = (boardId: string, metadataId: string) => HomeKind;
let kindOf: Rank = () => 'clock';

/** The page says what its boards are. */
export function rankChipHomes(rank: Rank): void {
  kindOf = rank;
}

/** What chip_setup does with the chip's pads, by their names on the canvas. */
export interface ChipPads {
  /** Those it puts on an SPI or an I2C bus. */
  readonly bus: ReadonlySet<string>;
  /** The others, by what they are once it is over. */
  readonly inputs: ReadonlySet<string>;
  readonly outputs: ReadonlySet<string>;
}

const padsOf = new Map<string, ChipPads>();
const padsListeners = new Set<() => void>();

/** The host of a chip knows its pads as soon as it has the chip's code. */
export function noteChipPads(chipId: string, pads: ChipPads): void {
  const known = wordOf(padsOf.get(chipId)) === wordOf(pads);
  padsOf.set(chipId, pads);
  if (!known) for (const cb of [...padsListeners]) cb();
}

/** The code of a chip was read, and it may live on another board than before. */
export function onChipPadsNoted(listener: () => void): () => void {
  padsListeners.add(listener);
  return () => void padsListeners.delete(listener);
}

const hostOf = new Map<string, string>();

/** The host of a chip on a canvas with several boards says which one it took, and null when it lets go. */
export function noteChipHost(chipId: string, boardId: string | null): void {
  if (boardId === null) hostOf.delete(chipId);
  else hostOf.set(chipId, boardId);
}

/**
 * The board a chip runs on at this moment. It stays there until it is attached
 * again, so this need not be the board chipHome names today. Null while no
 * host has it on a board of a canvas with several.
 */
export function chipHostBoard(chipId: string): string | null {
  return hostOf.get(chipId) ?? null;
}

const homes = new WeakMap<Walked, Map<string, string | null>>();
const said = new WeakMap<ChipPads, string>();

function wordOf(pads: ChipPads | undefined): string {
  if (!pads) return '';
  let word = said.get(pads);
  if (word === undefined) {
    word = [pads.bus, pads.inputs, pads.outputs].map((set) => [...set].join()).join('/');
    said.set(pads, word);
  }
  return word;
}

/**
 * The board of chip `chipId`: by its own pins, then by the chips it is wired
 * to, the one that feeds it if those are at odds, then by its supply alone,
 * then any. Of two alike the first on the canvas. Null with no board there.
 */
export function chipHome(state: Circuit, chipId: string): string | null {
  const { boards } = state;
  if (boards.length < 2) return boards[0]?.id ?? null;
  const walked = walkedCircuit(state);
  let known = homes.get(walked);
  if (!known) homes.set(walked, (known = new Map()));
  const metadataId = state.components.find((c) => c.id === chipId)?.metadataId ?? '';
  const kinds = boards.map((b) => kindOf(b.id, metadataId));
  const key = [chipId, kinds.join(), wordOf(padsOf.get(chipId))].join('\u0000');
  let home = known.get(key);
  if (home === undefined) known.set(key, (home = findHome(state, chipId, kinds)));
  return home;
}

/** Whether a signal pin of the chip is on two boards or more, or two of them are on different ones. */
export function chipOnSeveralBoards(state: Circuit, chipId: string): boolean {
  if (state.boards.length < 2) return false;
  const on = new Set<string>();
  for (const pad of wiredPads(state, chipId)) for (const p of pinLine(state, chipId, pad).pads) on.add(p.boardId);
  return on.size > 1;
}

/** A board's claims on a chip, the first that differ decide. One without a time comes after any other. */
type Claims = readonly number[];

function elect(
  state: Circuit,
  claims: ReadonlyMap<string, Claims>,
  kinds: readonly HomeKind[],
): string | null {
  let best: { id: string; score: Claims } | null = null;
  for (const [i, { id }] of state.boards.entries()) {
    const own = claims.get(id);
    if (!own) continue;
    const score = [kinds[i] === 'none' ? 0 : 1, ...own, kinds[i] === 'clock' ? 1 : 0];
    if (!best || (score.map((s, j) => s - best!.score[j]).find((d) => d !== 0) ?? 0) > 0) best = { id, score };
  }
  return best?.id ?? null;
}

function wiredPads(state: Circuit, chipId: string): Set<string> {
  const pads = new Set<string>();
  for (const w of state.wires) {
    for (const end of [w.start, w.end]) if (end.componentId === chipId) pads.add(end.pinName);
  }
  return pads;
}

function findHome(state: Circuit, chipId: string, kinds: readonly HomeKind[]): string {
  /** By its signal pins: each has its say for every board it reaches. */
  const bySignal = (id: string): string | null => {
    const roles = padsOf.get(id);
    const tally = new Map<string, { bus: number; inputs: number; outputs: number; pins: number }>();
    for (const pad of wiredPads(state, id)) {
      const line = pinLine(state, id, pad).pads;
      for (const board of new Set(line.filter((p) => !p.behind).map((p) => p.boardId))) {
        let t = tally.get(board);
        if (!t) tally.set(board, (t = { bus: 0, inputs: 0, outputs: 0, pins: 0 }));
        t.pins++;
        if (roles?.bus.has(pad)) t.bus++;
        if (roles?.inputs.has(pad)) t.inputs++;
        if (roles?.outputs.has(pad)) t.outputs++;
      }
    }
    const claims = new Map([...tally].map(([b, t]) => [b, [t.bus, Math.min(t.inputs, t.outputs), t.pins]] as const));
    return elect(state, claims, kinds);
  };
  const own = bySignal(chipId);
  if (own !== null) return own;
  /** How many of its pads each board feeds. */
  const fed = new Map<string, number>();
  for (const pad of wiredPads(state, chipId)) {
    for (const { boardId } of boardPadsOnNode(state as unknown as TraceState, chipId, pad).rails) {
      if (boardId) fed.set(boardId, (fed.get(boardId) ?? 0) + 1);
    }
  }
  // By the chips it is wired to, the nearest that have one: they share a clock.
  const seen = new Set([chipId]);
  for (let ring = [chipId]; ring.length > 0; ) {
    const votes = new Map<string, Claims>();
    const next: string[] = [];
    for (const id of ring) {
      for (const [other, lines] of chipNeighbours(state, id)) {
        if (seen.has(other)) continue;
        seen.add(other);
        next.push(other);
        const board = bySignal(other);
        if (board !== null) votes.set(board, [(votes.get(board)?.[0] ?? 0) + lines, fed.get(board) ?? 0]);
      }
    }
    const theirs = elect(state, votes, kinds);
    if (theirs !== null) return theirs;
    ring = next;
  }
  return elect(state, new Map(state.boards.map((b) => [b.id, [fed.get(b.id) ?? 0]])), kinds)!;
}

/**
 * The PinManager key of a pad of a chip on its home: the home's own pin when
 * the pad reaches one, and otherwise what the wire walk says of it, save that a
 * pin of ANOTHER board has no number here: the chip's own key stands for it.
 */
export function chipPinKey(state: Circuit, chipId: string, pad: string, home: string | null): number | null {
  const canvas = state as unknown as TraceState;
  const hit = traceDetailed(canvas, chipId, pad, 0);
  const pin = hit.arduinoPin;
  if (pin === null || pin < 0 || pin >= SYNTHETIC_CHIP_PIN_BASE) return pin;
  if (home === null || hit.boardId === undefined || hit.boardId === home) return pin;
  return traceBoardGpio(canvas, chipId, pad, home) ?? syntheticChipPin(chipId, pad);
}
