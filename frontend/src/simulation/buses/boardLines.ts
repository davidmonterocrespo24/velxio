/**
 * The seam for what goes between boards over the plain pins of a chip.
 *
 * The registry puts a chip on the SPI, I2C and UART of any board by its wires,
 * whichever board the chip itself lives on. A pin that is on none of those is
 * different: the chip keeps it on the PinManager of its home (customChips/
 * chipHome), and one that is wired to another board has a key of the chip's own
 * there, which is no pin of the home. What takes the level of such a wire from
 * one board to another is installed here (BusRegistry.setBoardLines). With
 * nothing installed the pin is open: the chip reads no level on it, and what it
 * drives there stays with it.
 *
 * What is installed hears and drives a pin through customChips/busNets: what
 * each board's own chips and modules do to it (localDrives) goes to the others
 * as one more driver of theirs (FAR_DRIVER).
 */
import type { BoardBusFabric } from './fabric';
import type { NetResolver } from './types';

/** A part whose pins may be on several boards. */
export interface DigitalPartDescriptor {
  readonly componentId: string;
  /** What a note calls the part; its id when it has no name. */
  readonly label?: string;
  /** Whether it drives a pad now; undefined for a pad it cannot say it of (PlainPart.drives). */
  readonly drives?: (pad: string) => boolean | undefined;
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
  /** How far ahead the receiver is of the sender, in seconds, for two that a bus holds in step. Null for any others. */
  aheadOf(from: string, to: string): number | null;
  padDriver(boardId: string, pin: number): string | null;
}

/** The lines that go over two boards or more, for the parts attached to them. */
export interface BoardLines {
  attach(desc: DigitalPartDescriptor): DigitalPartHandle;
  /** The circuit, the parts or the buses changed. */
  relink(): void;
  /**
   * The engine of a board was bound, or its program starts over. `runsOn`: the
   * program did it, and the clock goes on with what is on its way.
   */
  restarted(boardId: string, runsOn?: boolean): void;
  /** The board is gone from the page. */
  forget(boardId: string): void;
  /** Whether what the first pad does goes to the second from here. */
  joins(fromBoard: string, fromPin: number, toBoard: string, toPin: number): boolean;
  /** Whether the pin is on one of these lines. */
  has(boardId: string, pin: number): boolean;
  /** Whether an edge is on its way to the pin. */
  due(boardId: string, pin: number): boolean;
  /** How many have landed on it so far. */
  landings(boardId: string, pin: number): number;
  /** The pads of boards that the pin shares its line with. */
  padsWith(boardId: string, pin: number): Array<{ boardId: string; pin: number }>;
  clear(): void;
}

export type MakeBoardLines = (boards: LineBoards) => BoardLines;

const OPEN: DigitalPartHandle = { withhold() {}, settle: (begin) => begin(), dispose() {} };

/** Nothing goes from one board to another. */
export const NO_BOARD_LINES: BoardLines = {
  attach: () => OPEN,
  relink() {},
  restarted() {},
  forget() {},
  joins: () => false,
  has: () => false,
  due: () => false,
  landings: () => 0,
  padsWith: () => [],
  clear() {},
};
