/**
 * The read-back of one board, between the tab that knows the circuit
 * (connectReadBack) and the board's engine that asks about it.
 */
import type { PinManager } from '../PinManager';
import { fromSolve } from '../solvedLevels';
import { PadReadBack, type PadGroup, type PadHost, type PadLevels } from './PadReadBack';

/** What the tab hands a board's engine. An answer never comes inside `ask`. */
export interface ReadBackDesk extends Pick<PadHost, 'ask' | 'served'> {
  /** The board's groups as they are now, for an engine that starts over. */
  groups(): readonly PadGroup[];
  chips(group: string): string;
  /** A part, a chip that is right on the pad or an analog output of the board has it: it is not the circuit's. */
  taken(pin: number): boolean;
}

/** What the tab tells a board's engine. */
export interface ReadBackSeat {
  plan(groups: readonly PadGroup[]): void;
  answered(group: string, circuit: number, state: string, answer: PadLevels | null): void;
  chipsMoved(group: string): void;
  dispose(): void;
}

/** A board whose engine can ask what its pins read. */
export interface ReadBackBoard {
  /** null: the engine that runs it cannot. It is asked again with the next plan. */
  seatReadBack(desk: ReadBackDesk): ReadBackSeat | null;
}

/** The same for a board whose engine is behind a bridge, which does not tell the wire what it hears. */
export interface BridgeDesk extends ReadBackDesk {
  /** The circuit gives a pad that the chip reads this level. */
  level(pin: number, level: boolean): void;
}

/** What an engine that runs on the page does for its read-back. */
export interface PageEngine extends Pick<PadHost, 'use' | 'put' | 'hold' | 'due'> {
  /** The guest may go on with the frame that a hold cut short. */
  resume(): void;
}

/** Where an engine on the page tells what it does to its pads. */
type Pads = Pick<PinManager, 'onPadChange' | 'onPwmChange' | 'onPinVoltsChange' | 'getPinVolts'>;

/** The read-back of an engine on the page, which tells its pads on the board's PinManager. */
export class PageReadBack extends PadReadBack implements ReadBackSeat {
  private readonly pads: Pads;
  private readonly heard = new Map<number, () => void>();

  constructor(pads: Pads, desk: ReadBackDesk, engine: PageEngine) {
    super({
      use: (pin) => (desk.taken(pin) ? null : engine.use(pin)),
      put: (...what) => fromSolve(() => engine.put(...what)),
      hold: () => {
        const release = engine.hold();
        // Not at once: the pads of the other groups come first.
        return release && (() => (release(), queueMicrotask(() => engine.resume())));
      },
      chips: (group) => desk.chips(group),
      ask: (...question) => desk.ask(...question),
      served: (pins, on) => desk.served(pins, on),
      due: engine.due,
      now: () => performance.now(),
    });
    this.pads = pads;
  }

  override plan(groups: readonly PadGroup[]): void {
    const pins = new Set(groups.flatMap((g) => g.pins));
    for (const [pin, stop] of this.heard) {
      if (pins.has(pin)) continue;
      stop();
      this.heard.delete(pin);
    }
    for (const pin of pins) {
      if (this.heard.has(pin)) continue;
      const moved = () => this.moved(pin);
      const stops = [
        this.pads.onPadChange(pin, moved),
        this.pads.onPwmChange(pin, moved),
        this.onAnalogOutput(pin, moved),
      ];
      this.heard.set(pin, () => stops.forEach((stop) => stop()));
    }
    super.plan(groups);
  }

  /** An analog output that comes on or goes off takes the pad or gives it back. A new voltage of it does neither. */
  private onAnalogOutput(pin: number, moved: () => void): () => void {
    const isOn = () => this.pads.getPinVolts(pin) !== null;
    let was = isOn();
    return this.pads.onPinVoltsChange(pin, () => {
      if (isOn() === was) return;
      was = !was;
      moved();
    });
  }
}
