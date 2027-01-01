/**
 * The pads of the parts that no bus carries.
 *
 * A bus of the registry hands whole bytes to the devices on it, and moves no
 * pin for them. So a part with a pin on one of its lines that is no device of
 * that bus (a buffer, a level shifter, a logic gate, a chip that only watches
 * the line) sees no signal there, and whatever is wired behind it is not on
 * the bus at all. The circuit looks right and nothing arrives.
 *
 * The registry keeps those pads here, so that a board can say it in its
 * console, by part and pin, the first time one of its controllers uses the
 * line (BoardBusFabric.lookAgain). It is the record a bus needs to play its
 * frames on such a pad as edges, too.
 *
 * Nothing is walked until somebody asks, and a circuit with no such part
 * answers at once.
 */
import type { NetResolver } from './types';

/** A part, and the pads of it that may be on a line of a bus without being on the bus. */
export interface PlainPart {
  readonly componentId: string;
  /** What a note calls it; its id on the canvas when it has no name. */
  readonly label?: string;
  readonly pads: readonly string[];
  /**
   * Whether the part drives a pad now; undefined for a pad it cannot say it
   * of. A note that blames what a part puts on a line is said of a pad that
   * drives only, and one that a part only listens on of a pad that does not.
   */
  readonly drives?: (pad: string) => boolean | undefined;
  /**
   * The board whose pins it hears and drives, for a part that is told which (a
   * chip). One that is not is on the board its signal pins reach.
   */
  readonly home?: string;
}

/** One such pad, as it is named to the board whose line it is on. */
export interface PlainPad {
  readonly componentId: string;
  readonly label: string;
  readonly pad: string;
  /** The board the part keeps its pins on, when it was told which (PlainPart.home). */
  readonly home?: string;
  /** Whether the part drives it now; undefined for a part that cannot say. */
  drives(): boolean | undefined;
}

/** A pad of a part and a pin of a board on its net. */
export interface PlainReach {
  readonly pad: string;
  readonly boardId: string;
  readonly pin: number;
}

export interface PlainPartHandle {
  /** A bus of the registry carries these pads now, or has given them back. */
  withhold(pads: readonly string[], onBus: boolean): void;
  /** The part has started (see `note`). */
  started(): void;
  dispose(): void;
}

interface Entry {
  readonly label: string;
  readonly pads: readonly string[];
  readonly withheld: Set<string>;
  readonly drives: ((pad: string) => boolean | undefined) | undefined;
  readonly home: string | undefined;
  started: boolean;
}

interface Walked {
  /** By `board:pin`. */
  readonly byPin: Map<string, PlainPad[]>;
  /** By part. */
  readonly byPart: Map<string, PlainReach[]>;
}

const NO_PADS: readonly PlainPad[] = [];
const NO_REACH: readonly PlainReach[] = [];

export class PlainPads {
  private readonly parts = new Map<string, Entry>();
  /** For the circuit as it stands. Null until somebody asks after a change. */
  private walked: Walked | null = null;
  private readonly resolver: () => NetResolver;
  private readonly changed: () => void;

  /** `changed`: what was answered before may not hold any more. */
  constructor(resolver: () => NetResolver, changed: () => void) {
    this.resolver = resolver;
    this.changed = changed;
  }

  /**
   * A part that is there again replaces what was kept of it. `started` false:
   * the part does not know yet which of its pads a bus will take (a chip that
   * is still being built), and nothing is said of it until its handle is told.
   */
  note(part: PlainPart, started = true): PlainPartHandle {
    const entry: Entry = {
      label: part.label ?? part.componentId,
      pads: [...part.pads],
      withheld: new Set(),
      drives: part.drives,
      home: part.home,
      started,
    };
    const kept = (): boolean => this.parts.get(part.componentId) === entry;
    this.parts.set(part.componentId, entry);
    this.stale();
    return {
      withhold: (pads, onBus) => {
        let moved = false;
        for (const pad of pads) {
          if (entry.withheld.has(pad) === onBus) continue;
          if (onBus) entry.withheld.add(pad);
          else entry.withheld.delete(pad);
          moved = true;
        }
        if (moved && entry.started && kept()) this.stale();
      },
      started: () => {
        if (entry.started) return;
        entry.started = true;
        if (kept()) this.stale();
      },
      dispose: () => {
        if (!kept()) return;
        this.parts.delete(part.componentId);
        // With a part less there is nothing new to say: nobody is told to look again.
        this.walked = null;
      },
    };
  }

  /** The circuit changed: the pads are looked for again when somebody asks. */
  forget(): void {
    this.walked = null;
  }

  /** No part is kept any more. */
  clear(): void {
    this.parts.clear();
    this.walked = null;
  }

  private stale(): void {
    this.walked = null;
    this.changed();
  }

  /** The plain pads on the net of a board's pin. */
  on(boardId: string, pin: number): readonly PlainPad[] {
    if (this.parts.size === 0) return NO_PADS;
    this.walked ??= this.walk();
    return this.walked.byPin.get(`${boardId}:${pin}`) ?? NO_PADS;
  }

  /** The pins of boards that the plain pads of a part are wired to. */
  reach(componentId: string): readonly PlainReach[] {
    if (!this.parts.has(componentId)) return NO_REACH;
    this.walked ??= this.walk();
    return this.walked.byPart.get(componentId) ?? NO_REACH;
  }

  private walk(): Walked {
    const byPin = new Map<string, PlainPad[]>();
    const byPart = new Map<string, PlainReach[]>();
    const resolver = this.resolver();
    for (const [componentId, entry] of this.parts) {
      if (!entry.started) continue;
      const { label, pads, withheld, home } = entry;
      const reach: PlainReach[] = [];
      for (const pad of pads) {
        if (withheld.has(pad)) continue;
        const ref = { kind: 'component', componentId, pinName: pad } as const;
        const reached = resolver.resolveAll
          ? resolver.resolveAll(ref, true)
          : [resolver.resolve(ref)];
        const plain: PlainPad = {
          componentId,
          label,
          pad,
          ...(home !== undefined && { home }),
          drives: () => entry.drives?.(pad),
        };
        for (const r of reached) {
          if (r.kind !== 'board') continue;
          reach.push({ pad, boardId: r.boardId, pin: r.pin });
          const key = `${r.boardId}:${r.pin}`;
          const there = byPin.get(key);
          if (there) there.push(plain);
          else byPin.set(key, [plain]);
        }
      }
      if (reach.length > 0) byPart.set(componentId, reach);
    }
    return { byPin, byPart };
  }
}
