/**
 * One UART net = one board pin and the wire on it (DESIGN sections 3.3 and
 * 6.2). A UART line has no bus arbitration: it has DRIVERS (whoever
 * transmits onto the wire) and LISTENERS (whoever receives from it), and a
 * byte any driver puts on the wire reaches every listener. On a board pin
 * the possible drivers are a controller whose TX is routed there and the
 * endpoints whose TX leg lands there; the listeners are a controller whose
 * RX is routed there and the endpoints whose RX leg lands there. One TX to
 * several RX is legal and works; two TX on one wire is the contention silicon
 * suffers, and is reported. A break, a line held low for longer than a frame,
 * goes the way of a byte.
 *
 * Rates: an endpoint declares the baud it talks at, a controller reports the
 * one the guest configured. When they disagree beyond what a receiver
 * tolerates, the listener gets what silicon would read at its own rate from
 * the sender's frame (see hearUartFrame), and the mismatch is reported once. A
 * controller gets a damaged frame with its errors; a part, as a driver has it
 * (driverOf). A listener that declares no rate takes bytes as they are.
 *
 * Between boards: a wire from one board's pin to another's is one net on the
 * bench and one UartNet per board here, and the registry links those nets as
 * PEERS (a clique: every net of the wire names every other). A byte a driver
 * puts on any of them reaches the listeners and the controller RX of all of
 * them, and the wiring checks count every board's drivers, so a Pico's UART1
 * TX wired to an Uno's RX0 is a controller on each end of one wire, and a TX
 * wired to a TX between boards is the same contention it is on one board. Two
 * pins of one board on a wire are peers in the same way.
 *
 * A pin a program moves itself, bit by bit (SoftwareSerial), is a driver too:
 * the fabric decodes it for each controller on the wire at the rate that has
 * been set there (receivers).
 */

import type { DiagnosticSink } from './spiBus';
import type { UartConfig, UartEndpoint, UartEndpointDescriptor } from './types';
import {
  baudsMatch,
  DEFAULT_UART_FRAME,
  driverOf,
  frameName,
  hearUartBreak,
  hearUartFrame,
  parseUartFrame,
  sameFrame,
  validBaud,
  type UartFrameErrors,
  type UartFrameSpec,
  type UartLine,
} from './uartFrame';

/** Net-side view of one leg of a registered endpoint. */
export interface UartMember {
  readonly owner: string;
  readonly desc: UartEndpointDescriptor;
  readonly endpoint: UartEndpoint;
  /** Which leg of the endpoint this is: its RX listens here, its TX drives here. */
  readonly role: 'rx' | 'tx';
  /** The endpoint's frame, parsed once. */
  readonly spec: UartFrameSpec;
  /** The endpoint's rate, when it declares a usable one. */
  readonly baud: number | undefined;
}

/** What the net needs of a controller routed to its pin. */
export interface UartControllerRef {
  readonly unit: number;
  readonly name: string;
  readonly remote: boolean;
  /** UartControllerPort.echoesOwnTx. */
  readonly echoesOwnTx: boolean;
  /** UartControllerPort.hasOwnWires. */
  readonly hasOwnWires: boolean;
  config(): UartConfig;
  /**
   * A byte into the controller's RX (only used through `controllerRx`), and what
   * was wrong with its frame: UartControllerPort.receiveDamaged, or what a port
   * without one is given.
   */
  receive(byte: number, errors?: UartFrameErrors): void;
  /** UartControllerPort.breakEnded. */
  breakEnded(seconds: number): void;
}

/** A listener's rate and frame, the key its software decoder is shared under. */
export function listenerKey(m: UartMember): string {
  return `${m.baud}|${frameName(m.spec)}`;
}

/** How a controller has been set up to listen, or null while it has no rate. */
export function uartLine({ baud, frame }: UartConfig): UartLine | null {
  return validBaud(baud) ? { baud, spec: parseUartFrame(frame) } : null;
}

export function uartMember(
  desc: UartEndpointDescriptor,
  endpoint: UartEndpoint,
  role: 'rx' | 'tx',
): UartMember {
  return {
    owner: desc.owner,
    desc,
    endpoint,
    role,
    spec: parseUartFrame(desc.frame),
    baud: validBaud(desc.baud) ? desc.baud : undefined,
  };
}

export class UartNet {
  /** Endpoints whose RX leg is on this pin, by owner. */
  readonly listeners = new Map<string, UartMember>();
  /** Endpoints whose TX leg is on this pin, by owner. */
  readonly drivers = new Map<string, UartMember>();
  /** The controller whose TX is routed to this pin, if any (set by the fabric). */
  controllerTx: UartControllerRef | null = null;
  /** The controller whose RX is routed to this pin, if any (set by the fabric). */
  controllerRx: UartControllerRef | null = null;
  /**
   * Installed by the fabric when the pin is a plain GPIO the MCU reads: puts
   * a byte an endpoint transmits on the wire as timed edges, so a
   * SoftwareSerial RX sees it. Null when a controller's RX takes the byte
   * directly, or when the board cannot time edges.
   */
  emit: ((byte: number, baud: number, spec: UartFrameSpec) => void) | null = null;
  /** The same of a break: the pin is low for `seconds`. */
  emitBreak: ((seconds: number) => void) | null = null;
  /**
   * The nets of the wire's other pins (see the header). Maintained by the
   * registry, which relinks every wire between pins whenever the circuit,
   * a controller's routing or a board's engine changes; a net with peers and
   * no member of its own is kept alive by them.
   */
  readonly peers = new Set<UartNet>();

  readonly boardId: string;
  readonly pin: number;
  private readonly report: DiagnosticSink;

  constructor(boardId: string, pin: number, report: DiagnosticSink) {
    this.boardId = boardId;
    this.pin = pin;
    this.report = report;
  }

  get size(): number {
    return this.listeners.size + this.drivers.size;
  }

  /** Nothing on this pin, nor on another of its wire: the net can go. */
  get idle(): boolean {
    return this.size === 0 && this.peers.size === 0;
  }

  add(m: UartMember): void {
    (m.role === 'rx' ? this.listeners : this.drivers).set(m.owner, m);
  }

  remove(owner: string, role: 'rx' | 'tx'): void {
    (role === 'rx' ? this.listeners : this.drivers).delete(owner);
  }

  /** Listeners in owner order, so nothing depends on attach order. */
  private sortedListeners(): UartMember[] {
    return Array.from(this.listeners.values()).sort((a, b) => (a.owner < b.owner ? -1 : a.owner > b.owner ? 1 : 0));
  }

  // ── Bytes ────────────────────────────────────────────────────────────────

  /** A byte the controller routed to this pin transmits. */
  fromController(ctl: UartControllerRef, byte: number): void {
    const cfg = ctl.config();
    const baud = validBaud(cfg.baud) ? cfg.baud : undefined;
    const spec = cfg.frame ? parseUartFrame(cfg.frame) : undefined;
    for (const m of this.sortedListeners()) this.deliver(m, byte, baud, spec, ctl.name);
    // TX and RX on one pin: a loopback, as on the bench.
    const rx = ctl.hasOwnWires ? null : this.controllerRx;
    if (rx && !(rx === ctl && ctl.echoesOwnTx)) this.toController(rx, byte, baud, spec, ctl.name);
    for (const p of this.peers) p.fromPeer(byte, baud, spec, ctl.name, this.engineWires(ctl, p));
  }

  /** What `ctl`, a controller of this board, sends is on that pin already: its engine has the wire there. */
  private engineWires(ctl: UartControllerRef, to: UartNet): boolean {
    return ctl.hasOwnWires && to.boardId === this.boardId;
  }

  /** The controller routed to this pin held its line low for `seconds` and let it go: a break. */
  breakFromController(ctl: UartControllerRef, seconds: number): void {
    this.lineWasLow(seconds, ctl, ctl.hasOwnWires);
    for (const p of this.peers) p.lineWasLow(seconds, null, this.engineWires(ctl, p));
  }

  /**
   * What is on this pin makes of a break `own`, the controller here, sent (null: one on a peer), each at its own
   * rate. `inEngine`: the board's receivers have heard it.
   */
  private lineWasLow(seconds: number, own: UartControllerRef | null, inEngine: boolean): void {
    for (const { baud, spec, endpoint } of this.sortedListeners()) {
      if (baud !== undefined) hearUartBreak(seconds, { baud, spec }, driverOf((b) => endpoint.receive(b)));
    }
    if (inEngine) return;
    const rx = this.controllerRx;
    const line = rx && uartLine(rx.config());
    if (line && !(rx === own && rx.echoesOwnTx)) hearUartBreak(seconds, line, rx);
    if (!rx && own === null) this.emitBreak?.(seconds);
  }

  /** A byte an endpoint whose TX leg is here transmits. */
  fromEndpoint(m: UartMember, byte: number): void {
    for (const l of this.sortedListeners()) this.deliver(l, byte, m.baud, m.spec, m.owner);
    for (const p of this.peers) p.fromPeer(byte, m.baud, m.spec, m.owner);
    if (this.controllerRx) {
      this.toController(this.controllerRx, byte, m.baud, m.spec, m.owner);
      return;
    }
    if (!this.emit) return;
    // The wire is a GPIO the guest samples itself: the byte goes out as edges.
    if (m.baud === undefined) return; // reported at placement (uart-no-baud)
    this.emit(byte & 0xff, m.baud, m.spec);
  }

  /**
   * A byte a driver on a PEER net put on the wire: this pin's end of it. Its
   * listeners, its controller's RX, or (a plain GPIO the guest samples) its
   * emitter, at the sender's rate. Never forwarded further: the peers are a
   * clique, so the sender's net already reached every pin. `inEngine`: the board
   * itself has heard it, and only the parts on this pin have not.
   */
  private fromPeer(
    byte: number,
    baud: number | undefined,
    spec: UartFrameSpec | undefined,
    srcName: string,
    inEngine = false,
  ): void {
    for (const l of this.sortedListeners()) this.deliver(l, byte, baud, spec, srcName);
    if (inEngine) return;
    if (this.controllerRx) {
      this.toController(this.controllerRx, byte, baud, spec, srcName);
      return;
    }
    // A sender with no known rate cannot be clocked onto a GPIO (a remote
    // port that does not report its termios): the byte stays on the sender's
    // board, as it does for an endpoint with no rate (uart-no-baud).
    if (!this.emit || baud === undefined) return;
    this.emit(byte & 0xff, baud, spec ?? DEFAULT_UART_FRAME);
  }

  /**
   * A byte the software decoder read off the wire (the MCU bit-banged it) for
   * `to`: a controller at another of its pins, or the listeners on any of them
   * that decode at that key. The decoder ran at their own rate, so a wrong
   * rate has already produced its garbage.
   */
  fromWire(to: string | UartControllerRef, byte: number, errors: UartFrameErrors): void {
    if (typeof to !== 'string') return to.receive(byte & 0xff, errors);
    if (errors.parity) return; // dropped by its driver (driverOf)
    for (const m of [this, ...this.peers].flatMap((n) => n.sortedListeners())) {
      if (listenerKey(m) === to) m.endpoint.receive(byte & 0xff);
    }
  }

  private deliver(
    m: UartMember,
    byte: number,
    srcBaud: number | undefined,
    srcSpec: UartFrameSpec | undefined,
    srcName: string,
  ): void {
    const b = byte & 0xff;
    if (srcBaud === undefined || m.baud === undefined) {
      m.endpoint.receive(b);
      return;
    }
    const spec = srcSpec ?? m.spec;
    if (baudsMatch(srcBaud, m.baud) && sameFrame(spec, m.spec)) {
      m.endpoint.receive(b);
      return;
    }
    this.mismatch([m.owner], m.owner, m.baud, m.spec, srcName, srcBaud, spec);
    hearUartFrame(
      b,
      { baud: srcBaud, spec },
      { baud: m.baud, spec: m.spec },
      driverOf((out) => m.endpoint.receive(out)),
    );
  }

  private toController(
    ctl: UartControllerRef,
    byte: number,
    srcBaud: number | undefined,
    srcSpec: UartFrameSpec | undefined,
    srcName: string,
  ): void {
    const b = byte & 0xff;
    const cfg = ctl.config();
    const baud = validBaud(cfg.baud) ? cfg.baud : undefined;
    if (srcBaud === undefined || baud === undefined) {
      ctl.receive(b);
      return;
    }
    // A side that does not say its frame is taken to use the other side's.
    const spec = cfg.frame ? parseUartFrame(cfg.frame) : (srcSpec ?? DEFAULT_UART_FRAME);
    const from = srcSpec ?? spec;
    if (baudsMatch(srcBaud, baud) && sameFrame(spec, from)) {
      ctl.receive(b);
      return;
    }
    this.mismatch([srcName], ctl.name, baud, spec, srcName, srcBaud, from);
    hearUartFrame(b, { baud: srcBaud, spec: from }, { baud, spec }, ctl);
  }

  // ── Diagnostics ──────────────────────────────────────────────────────────

  private mismatch(
    owners: string[],
    receiver: string,
    rxBaud: number,
    rxSpec: UartFrameSpec,
    sender: string,
    txBaud: number,
    txSpec: UartFrameSpec,
  ): void {
    const rate = (baud: number, spec: UartFrameSpec) => `${Math.round(baud)} baud ${frameName(spec)}`;
    this.report({
      code: 'uart-baud-mismatch',
      bus: 'uart',
      boardId: this.boardId,
      owners: owners.slice().sort(),
      message:
        `${receiver} listens at ${rate(rxBaud, rxSpec)} on pin ${this.pin}, but ${sender} sends at ` +
        `${rate(txBaud, txSpec)}: what it receives is garbage, as on hardware. Use the same rate ` +
        `and frame on both sides.`,
    });
  }

  /**
   * Whether this net is the one that speaks for the whole wire. A wire
   * between boards is checked from every one of its nets; only the first by
   * board id (then pin) reports, so a wiring mistake is said once, not once
   * per board.
   */
  private speaksForWire(): boolean {
    for (const p of this.peers) {
      if (p.boardId < this.boardId || (p.boardId === this.boardId && p.pin < this.pin)) return false;
    }
    return true;
  }

  /** `<controller> of <board> (pin n)`, for a wire that spans boards. */
  private endName(net: UartNet, name: string): string {
    return this.peers.size ? `${name} of ${net.boardId} (pin ${net.pin})` : name;
  }

  /** Something on the wire transmits: a driver or a controller's TX, here or on a peer. */
  private wireHasDriver(): boolean {
    return [this, ...this.peers].some((n) => n.controllerTx || n.drivers.size > 0);
  }

  /** A pin of the wire is a plain GPIO, which its program may move bit by bit. */
  private wireHasPlainPin(): boolean {
    return [this, ...this.peers].some((n) => !n.controllerTx && !n.controllerRx);
  }

  /**
   * Two drivers on one wire. Checked when membership or routing changes,
   * never per byte: the wiring is wrong before anything is sent. A wire
   * between boards counts every board's drivers: a TX wired to a TX is the
   * classic mistake of the two-board bench.
   */
  checkDrivers(): void {
    if (!this.speaksForWire()) return;
    const owners = Array.from(this.drivers.keys());
    const controllers: string[] = [];
    if (this.controllerTx) controllers.push(this.endName(this, this.controllerTx.name));
    for (const p of this.peers) {
      owners.push(...p.drivers.keys());
      if (p.controllerTx) controllers.push(this.endName(p, p.controllerTx.name));
    }
    owners.sort();
    const names = [...owners, ...controllers];
    if (names.length < 2) return;
    const where = this.peers.size ? 'one wire' : `pin ${this.pin}`;
    let advice: string;
    if (controllers.length >= 2) {
      advice = `and neither is heard. Wire each TX to the RX pin of the other.`;
    } else if (controllers.length === 1) {
      advice = `and the board cannot hear the module. Wire the module's TX to the board's RX pin.`;
    } else {
      advice = `and the board reads a mix of both. Give each module its own RX pin.`;
    }
    this.report({
      code: 'uart-tx-contention',
      bus: 'uart',
      boardId: this.boardId,
      owners,
      message: `${names.join(' and ')} all transmit on ${where}: two TX on one wire fight each other ${advice}`,
    });
  }

  /**
   * A listener on a wire nothing drives: an endpoint whose RX is on the pin
   * the controller listens on, or two controllers' RX on one wire. Nobody
   * transmits, so nobody hears anything. RX to RX is the crossed half of the
   * classic UART wiring mistake (TX to TX is the contention). With a plain
   * GPIO on the wire as well, its program may be the one that sends.
   */
  checkListeners(): void {
    const ctl = this.controllerRx;
    if (!ctl || this.wireHasDriver() || this.wireHasPlainPin()) return;
    for (const m of this.sortedListeners()) {
      this.report({
        code: 'uart-wiring',
        bus: 'uart',
        boardId: this.boardId,
        owners: [m.owner],
        message:
          `${m.owner}: its RX is on pin ${this.pin}, which ${ctl.name} uses as its own RX, so nothing ` +
          `on that wire ever transmits and the module hears nothing. Wire the module's RX to the ` +
          `board's TX pin.`,
      });
    }
    if (!this.speaksForWire()) return;
    for (const p of this.peers) {
      if (!p.controllerRx) continue;
      this.report({
        code: 'uart-wiring',
        bus: 'uart',
        boardId: this.boardId,
        owners: [],
        message:
          `${this.endName(this, ctl.name)} and ${this.endName(p, p.controllerRx.name)} are both RX ends ` +
          `of one wire: nothing on it transmits, so neither hears anything. Wire each RX to the TX pin ` +
          `of the other.`,
      });
    }
  }
}
