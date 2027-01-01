/**
 * Cross-board interconnect router.
 *
 * Reactive subsystem that watches the wires, the parts and the boards of
 * `useSimulatorStore` and propagates digital pin transitions between the pads
 * of boards that are one line on the bench: a wire between them, a breadboard
 * both are plugged into, a socket (PinTrace.joinedBoardPads). SoftwareSerial, a
 * handshake line or a pulse one board times and another makes work on top of
 * it, because each board's program or peripherals decode the transitions.
 *
 * UART between boards is the bus fabric's (project board-buses-2026-09,
 * F6): a wire from one board's UART pin to another's is one net with a
 * controller on each end (simulation/buses/registry.ts, relinkUart), and the
 * byte a controller transmits reaches the other board's controller there.
 * The byte-level fan-out below is kept for the boards the fabric cannot
 * serve, an engine that publishes no UART controller port (every engine of
 * the product does; the mocked engines of the multi-board suites do not):
 * per byte, `busRegistry.servesUartWire` says whether the fabric carried the
 * wire, and only then does this stay out of it, so a byte never arrives
 * twice.
 *
 * Design:
 *   - Singleton `interconnect`. The store calls `bindBoard` /
 *     `unbindBoard` from `addBoard` / `removeBoard`, and `updateWires` on
 *     every change of the circuit. Two pads of a line are a route, whatever
 *     joins them, and a route lives as long as the line does: what a link
 *     keeps of the edges in flight outlasts the changes around it.
 *   - For browser-side simulators (AVR, RP2040, Esp32C3, RiscV) we
 *     subscribe to each board's `PinManager.onPinChange` and forward
 *     to the other endpoint's `setPinState`.
 *   - For ESP32 / Pi3B bridges, we install fan-out callbacks on
 *     `bridge.onPinChange` and `bridge.onSerialData` (overwriting
 *     the bridge's single-callback slot — the store's serial-monitor
 *     plumbing is preserved by chaining the previous callback).
 *   - Re-entrancy guard: a `Set` of `${boardId}:${pin}` keys flagged
 *     during synchronous propagation prevents the reverse hop from
 *     firing a feedback echo.
 *   - The circuit's solve gives the pads of a line their levels too, a frame
 *     or more late. An edge is the link's business and what holds a line at
 *     rest the solve's: the levels a solve writes are passed on by no link
 *     (fromSolve), and the connector that writes them asks what the links
 *     have in hand (joinedPads, edgesDue, levelsHanded).
 */

import { isPiBoardKind, isStm32BoardKind, type BoardKind } from '../types/board';
import type { Wire } from '../types/wire';
import { getProBoard } from '../lib/proBoardRegistry';
import { isUartWire } from '../utils/boardProtocols';
import { busRegistry } from './buses/registry';
import { railOf } from './buses/railOf';
import { joinedBoardPads, type BoardPad, type TraceState } from './PinTrace';
import { onChipPadsNoted } from './customChips/chipHome';
import { isPullSeed } from './pullSeeds';
import { boardInputSwitch } from './LogicFamilies';
import { isFromSolve } from './solvedLevels';
import {
  resolveCrossBoardChipNets,
  type ChipNetState,
  type CrossBoardChipNet,
} from './customChips/chipNets';

// ── Bridge / sim runtime references ──────────────────────────────────────────
//
// Provided by the store via setRuntimeAccessors() to avoid a circular
// import. The store exports `getBoardSimulator`, `getBoardPinManager`,
// `getBoardBridge`, `getEsp32Bridge` — we need them at runtime.

interface RuntimeAccessors {
  getBoardSimulator: (id: string) => any | undefined;
  getBoardPinManager: (id: string) => any | undefined;
  getBoardBridge: (id: string) => any | undefined; // Pi3B
  getEsp32Bridge: (id: string) => any | undefined;
  getStm32Bridge: (id: string) => any | undefined;
  /** The diagram as chipNets.ts reads it (wires, components, boards), for
   *  the cross-board chip-net links and the parts that join two boards' pads
   *  (a breadboard, a socket). Optional: a runtime without it has no such
   *  links, and the wires that run from board to board only. */
  getChipNetState?: () => ChipNetState | null;
}

let runtime: RuntimeAccessors | null = null;

export function setInterconnectRuntime(r: RuntimeAccessors): void {
  runtime = r;
}

// ── Internal types ───────────────────────────────────────────────────────────

type BoardKindOrId = string;

interface BoardEntry {
  id: string;
  kind: BoardKind;
  /** Original onSerialData (so we don't clobber the store's serial-monitor) */
  origSerialCallback?: ((ch: string, uart?: number, source?: string) => void) | null;
  /** Original bridge.onPinChange (so we don't clobber whatever the store wired) */
  origPinChangeCallback?: ((pin: number, state: boolean) => void) | null;
  /** Per-pin fan-out map (used for bridges where only one onPinChange slot exists) */
  pinChangeFanout: Map<number, Set<(state: boolean) => void>>;
  /** Per-uart fan-out for serial output bytes from this board */
  serialFanout: Map<number, Set<(ch: string) => void>>;
  /** Pin propagation listeners we installed on PinManager — call to unsubscribe */
  pinUnsubs: Array<() => void>;
}

/** Two pads that are one line: what either board does to it reaches the other. */
interface Route {
  readonly ends: readonly [BoardPad, BoardPad];
  /** Of a wire from a board to itself: the bridge that the board had, which was asked to take it. */
  readonly bridge?: unknown;
  readonly teardown: () => void;
}

const boards = new Map<string, BoardEntry>();
const routes = new Map<string, Route>();
const propagatingPins = new Set<string>(); // re-entrancy guard

// ── Cross-board chip nets ────────────────────────────────────────────────────
//
// A chip-to-chip net with chips on two boards (see resolveCrossBoardChipNets).
// Browser-hosted endpoints live on their board's PinManager under one shared
// synthetic key; a worker-hosted board (ESP32 QEMU, STM32) keeps the net on
// its own bus and publishes `chip_net`. This mirrors a level change from any
// of them to all the others: PinManager.setPinState on the browser boards,
// sendChipNet on the worker bridges. Last writer wins, like the worker bus.
const chipNetLinks = new Map<string, CrossBoardChipNet>();
let chipNetUnsubs: Array<() => void> = [];
const propagatingChipNets = new Set<string>();

function propagateChipNet(net: string, fromBoardId: string, level: boolean, ts: number): void {
  if (!runtime) return;
  const link = chipNetLinks.get(net);
  if (!link) return;
  if (propagatingChipNets.has(net)) return;
  propagatingChipNets.add(net);
  try {
    for (const boardId of link.boards) {
      if (boardId === fromBoardId) continue;
      const entry = boards.get(boardId);
      // The browser side: every endpoint on this board reads the shared key.
      const pm = runtime.getBoardPinManager(boardId);
      if (pm?.setPinState && pm.getPinState?.(link.pin) !== level) pm.setPinState(link.pin, level);
      // The worker side, when this board has one. A bridge without
      // sendChipNet (an in-browser engine) hosts its chips in the browser
      // and was served by the PinManager write above.
      if (entry && isEsp32Bridge(entry.kind)) {
        runtime.getEsp32Bridge(boardId)?.sendChipNet?.(net, level ? 1 : 0, ts);
      } else if (entry && isStm32Bridge(entry.kind)) {
        runtime.getStm32Bridge(boardId)?.sendChipNet?.(net, level ? 1 : 0, ts);
      }
    }
  } finally {
    propagatingChipNets.delete(net);
  }
}

/** Rebuild the cross-board chip-net links from the diagram. Called with every
 *  wire update, and when the code of a chip says it lives on another board;
 *  idempotent. */
function updateChipNetLinks(): void {
  for (const u of chipNetUnsubs) u();
  chipNetUnsubs = [];
  chipNetLinks.clear();
  const state = runtime?.getChipNetState?.();
  // A canvas still loading lists no parts: there are no chips to link.
  if (!runtime || !state?.components) return;
  for (const link of resolveCrossBoardChipNets(state)) {
    chipNetLinks.set(link.net, link);
    for (const boardId of link.boards) {
      const pm = runtime.getBoardPinManager(boardId);
      if (!pm?.onPinChange) continue;
      const unsub = pm.onPinChange(link.pin, (_p: number, state: boolean) => {
        propagateChipNet(link.net, boardId, state, nowNs());
      });
      if (typeof unsub === 'function') chipNetUnsubs.push(unsub);
    }
  }
}

onChipPadsNoted(updateChipNetLinks);

function nowNs(): number {
  return Math.round((typeof performance !== 'undefined' ? performance.now() : Date.now()) * 1e6);
}

/** Diagnostic: the cross-board chip-net links in force (for tests). */
export function getChipNetLinks(): CrossBoardChipNet[] {
  return [...chipNetLinks.values()];
}

// ── Helpers ──────────────────────────────────────────────────────────────────

/**
 * The engine a board runs on decides how its pins and bytes are reached: a
 * simulator in the tab (`setPinState`, `PinManager.onPinChange`) or a bridge
 * to a worker (`sendPinEvent`, `bridge.onPinChange`). The store picks the
 * engine the same way (createSimulator / startBoard): a QEMU-Linux board, an
 * ESP32 and an STM32 get a bridge; everything else runs in the tab, the
 * overlay boards that bring their own engine included
 * (ProBoardDef.createSimulator: the DFRobot AVR boards, the RP2350 class).
 *
 * This was a closed list of OSS kinds, so an overlay AVR board matched no
 * family and got no route at all: SoftwareSerial between two DFRduino Unos
 * received nothing while the same sketches on two Arduino Unos worked
 * (#397, second round).
 */
function isBrowserSim(boardKind: string): boolean {
  return !isEsp32Bridge(boardKind) && !isStm32Bridge(boardKind) && !isPi3Bridge(boardKind);
}

function isEsp32Bridge(boardKind: string): boolean {
  return (
    boardKind === 'esp32' ||
    boardKind === 'esp32-s3' ||
    boardKind === 'esp32-devkit-c-v4' ||
    boardKind === 'esp32-cam' ||
    boardKind === 'wemos-lolin32-lite' ||
    boardKind === 'xiao-esp32-s3' ||
    boardKind === 'arduino-nano-esp32' ||
    // RISC-V ESP32-C3 family — same Esp32Bridge plumbing, just a
    // different QEMU binary on the backend (libqemu-riscv32).
    boardKind === 'esp32-c3' ||
    boardKind === 'xiao-esp32-c3' ||
    boardKind === 'aitewinrobot-esp32c3-supermini' ||
    boardKind === 'xiao-c3' ||
    boardKind === 'c3-supermini' ||
    // An overlay ESP32 board (esp32Family) runs through the same bridge,
    // whichever engine stands behind it.
    getProBoard(boardKind)?.esp32Family !== undefined
  );
}

function isPi3Bridge(boardKind: string): boolean {
  // Pi Zero / 1 / 2 / 3 / 4 / 5 and the overlay's QEMU-Linux boards
  // (piFamily) all use the same backend bridge (QEMU virt + virtio-serial).
  // Excludes raspberry-pi-pico (RP2040, in the tab).
  return isPiBoardKind(boardKind);
}

function isStm32Bridge(boardKind: string): boolean {
  // STM32 family via libqemu-arm (Stm32Bridge). Same single-slot
  // onPinChange/onSerialData + sendPinEvent/sendSerialBytes shape as Esp32Bridge.
  return isStm32BoardKind(boardKind);
}

// ── Pin propagation primitives ───────────────────────────────────────────────

/** Drive a pin state on the receiving board (one-way). */
function pushPinState(boardId: string, pin: number, state: boolean): void {
  if (!runtime) return;
  const entry = boards.get(boardId);
  if (!entry) return;

  // Re-entrancy guard
  const key = `${boardId}:${pin}`;
  if (propagatingPins.has(key)) return;
  propagatingPins.add(key);
  try {
    if (isBrowserSim(entry.kind)) {
      const sim = runtime.getBoardSimulator(boardId);
      if (sim?.setPinState) sim.setPinState(pin, state);
    } else if (isEsp32Bridge(entry.kind)) {
      const bridge = runtime.getEsp32Bridge(boardId);
      bridge?.sendPinEvent?.(pin, state);
    } else if (isStm32Bridge(entry.kind)) {
      const bridge = runtime.getStm32Bridge(boardId);
      bridge?.sendPinEvent?.(pin, state);
    } else if (isPi3Bridge(entry.kind)) {
      const bridge = runtime.getBoardBridge(boardId);
      bridge?.sendPinEvent?.(pin, state);
    }
  } finally {
    propagatingPins.delete(key);
  }
}

// ── Serial seam for boards driven from outside the sim/bridge pair ───────
//
// A QEMU-Linux board can also run its Python in the tab (no WebSocket, no
// bridge object). Such a board still has UART wires on the canvas, so it
// needs both directions of the routing: a sink to receive bytes, and a way
// to announce the ones it sends. Both are plain callbacks — nothing here
// knows what is on the other end.
const serialSinks = new Map<string, (ch: string, uart: number) => void>();

/** Receive UART bytes addressed to this board. Returns an unregister fn. */
export function registerSerialSink(
  boardId: string,
  sink: (ch: string, uart: number) => void,
): () => void {
  serialSinks.set(boardId, sink);
  return () => {
    if (serialSinks.get(boardId) === sink) serialSinks.delete(boardId);
  };
}

/** Announce a UART byte this board just transmitted, so the wires route it. */
export function feedBoardSerialOut(boardId: string, ch: string, uart = 0): void {
  const subs = boards.get(boardId)?.serialFanout.get(uart);
  if (subs) for (const cb of subs) cb(ch);
  // Only other BOARDS are served here. The parts on this board's own canvas
  // hear it through the board's UART controller port on the bus fabric
  // (project board-buses-2026-09, F6): an in-browser engine hands its bytes
  // to the board simulator itself (PiBridgeShim.headerUartTx).
}

/** Push a UART byte into the receiving board's UART RX. */
function pushSerialByte(boardId: string, ch: string, uart: number): void {
  if (!runtime) return;
  const entry = boards.get(boardId);
  if (!entry) return;

  const sink = serialSinks.get(boardId);
  if (sink) {
    sink(ch, uart);
    return;
  }

  if (isBrowserSim(entry.kind)) {
    const sim = runtime.getBoardSimulator(boardId);
    // RP2040Simulator doesn't yet expose feedUart per-UART — fall back
    // to serialWrite (which feeds UART0) for uart === 0.
    if (sim?.feedUart) {
      sim.feedUart(uart, ch);
    } else if (uart === 0 && sim?.serialWrite) {
      sim.serialWrite(ch);
    }
  } else if (isEsp32Bridge(entry.kind)) {
    const bridge = runtime.getEsp32Bridge(boardId);
    bridge?.sendSerialBytes?.([ch.charCodeAt(0)], uart);
  } else if (isStm32Bridge(entry.kind)) {
    const bridge = runtime.getStm32Bridge(boardId);
    bridge?.sendSerialBytes?.([ch.charCodeAt(0)], uart);
  } else if (isPi3Bridge(entry.kind)) {
    const bridge = runtime.getBoardBridge(boardId) as
      | { sendUartBytes?: (b: number[]) => void; sendSerialBytes?: (b: number[]) => void }
      | undefined;
    // The header UART is a different pipe from the console: typing a
    // peer's bytes into the shell used to be the only option, and it
    // meant the guest's own boot chatter went out on the wire while the
    // data a script wrote never did.
    if (bridge?.sendUartBytes) bridge.sendUartBytes([ch.charCodeAt(0)]);
    else bridge?.sendSerialBytes?.([ch.charCodeAt(0)]);
  }
}

// ── Pin-change fan-in (browser sims) ─────────────────────────────────────────
//
// For browser sims we subscribe to PinManager.onPinChange directly per
// pin; PinManager handles fan-out internally so we don't need our own
// fanout map for these.

/** A board's simulator, or the clock it offers apart, that can place a level change at a future cycle. */
export interface TimedSim {
  getCurrentCycles(): number;
  getClockHz(): number;
  /** Place a level on a pad at a cycle; false when the pad takes none (its guest drives it, or a line model owns it). */
  schedulePinChange(pin: number, state: boolean, atCycle: number): void | boolean;
  /**
   * The board's guest time in nanoseconds, where it keeps one finer than the
   * cycle count it reports (a board whose getCurrentCycles() moves once a
   * frame): when a level the interconnect handed the board lands is told on
   * it (edgeOf). Negative while the board has no clock.
   */
  getCurrentNanos?(): number;
  /**
   * The board's clock in this tab runs behind its guest's (a guest in a
   * worker, whose events this tab replays): an edge written there "now"
   * would land wherever the guest has got to. Nothing more is needed of the
   * interconnect for it: every edge goes through schedulePinChange, a burst
   * anchored LINK_ANCHOR_AHEAD_S into the receiver's future, which keeps
   * the edges of one task together.
   */
  readonly deferred?: boolean;
}

function asTimedSim(sim: unknown): TimedSim | null {
  // A board whose engine is behind a bridge (the ESP32 shim) offers its clock
  // apart, and only when the engine has one: its getCurrentCycles() stays -1
  // for the parts that tell an AVR from an ESP32 by it.
  const link = (sim as { linkClock?: () => TimedSim | null } | undefined)?.linkClock;
  if (typeof link === 'function') return link.call(sim) ?? null;
  const s = sim as Partial<TimedSim> | undefined;
  return s &&
    typeof s.getCurrentCycles === 'function' &&
    typeof s.getClockHz === 'function' &&
    typeof s.schedulePinChange === 'function'
    ? (s as TimedSim)
    : null;
}

/** A link idle this long (in seconds of the sender's time) starts a new
 *  burst: its next edge is anchored afresh instead of spaced from the last. */
const LINK_REANCHOR_S = 0.05;

/**
 * Where a burst's first edge lands: this far into the receiver's future, in
 * seconds of the receiver's clock (a frame at 60 Hz, and a little more). The
 * boards run in turn, a frame of guest time each, so the receiver runs a whole
 * frame before the sender's next burst. Anchored at the receiver's present,
 * the edges after the end of the sender's burst fell where the receiver had
 * already run, and a line that crossed it broke there (velxio/velxio-prod#74).
 */
export const LINK_ANCHOR_AHEAD_S = 0.02;

/**
 * The furthest an edge lands ahead of the receiver's clock, in seconds of it:
 * the anchor and the longest burst a board runs in one frame (50 ms: the frame
 * loops cap a frame there, MAX_DELTA_MS, and at 20 fps every frame is that
 * long), and a margin. A sender that makes more guest time than the receiver
 * runs (a receiver below real time, on a link never quiet for LINK_REANCHOR_S)
 * pushed every edge further out, without bound (#74). Past it the edges keep
 * their order on the receiver, not their spacing: one placed nearer would land
 * before edges it still holds and leave it at the wrong level. Below the
 * anchor and a 50 ms burst it squeezed the end of a long line sent in one
 * frame at 20 fps: 40 bytes at 9600 baud arrived whole a third as often as
 * with #397's anchor alone.
 */
export const LINK_MAX_AHEAD_S = 0.075;

/**
 * The quiet a new burst keeps after the last one when the receiver has not
 * run through that one yet (a receiver slower than the sender, or not
 * running). The sender kept LINK_REANCHOR_S at least; this much of it keeps a
 * line's last stop bit (it lasts until the next start bit: 3.3 ms at 300
 * baud) without pushing every burst further out.
 */
const LINK_MIN_QUIET_S = 0.005;

/**
 * On a link with no clock (one of the two boards runs on the server) a level
 * arrives, and the time between two edges does not: the tab runs a frame of
 * its board in a burst, and what that board did over those milliseconds goes
 * out at once. Edges closer than a frame are therefore a signal that is lost.
 */
const UNTIMED_TOO_CLOSE_S = 0.02;

/**
 * So many of them one after another are a signal. Fewer are what a board does
 * to a pin as it starts, or a line that was moved twice.
 */
const UNTIMED_SIGNAL_EDGES = 3;

/**
 * Tells when the edges that a board sends over a link with no clock have become
 * a signal (UNTIMED_SIGNAL_EDGES gaps in a row shorter than
 * UNTIMED_TOO_CLOSE_S): once a run, which `run` numbers. What comes back takes
 * the time of each edge in the sender's own seconds.
 *
 * Only a sender that has a clock is asked. The edges of a board on the server
 * come at the host's time, a second's worth at once after any pause of the page
 * (a tab in the background), and how close they arrive says nothing of how they
 * were sent.
 */
export function closeEdges(run: () => number): (at: number) => boolean {
  let last = NaN;
  let counted = -1;
  let close = 0;
  return (at) => {
    // A clock that went back (a reset) gives no gap.
    const gap = at - last;
    last = at;
    if (counted !== run()) {
      counted = run();
      close = 0;
    }
    // An edge that comes later than that arrives as it was sent, and the count starts again.
    if (!(gap >= 0 && gap < UNTIMED_TOO_CLOSE_S)) {
      close = 0;
      return false;
    }
    return ++close === UNTIMED_SIGNAL_EDGES;
  };
}

// ── The edges on the wires, by the pad they started on (#74) ────────────────
//
// A receiver reports a level the interconnect handed one of its pads as a
// change of that pad, as it reports its guest's own (an AVR or an RP2040 input
// takes it through its PinManager), and the wire's other direction heard it as
// the receiver's and sent it back. Written at once, as #397 wrote the first
// edge of a burst, the level travelled under `propagatingPins` and went no
// further; scheduled (a burst lands LINK_ANCHOR_AHEAD_S ahead), it lands while
// the receiver runs, where no guard can be. On a line both boards only listen
// to (open-drain, pulled up at both ends) one pulse then went back and forth
// for ever, an anchor and a frame each way.
//
// So an edge is known by the pad it started on. A pad's report is the edge a
// wire handed it when it is that level landing, or a new edge the pad made
// (its guest's write, a button); and no wire hands a pad an edge the pad has:
// the one it made, or one a wire brought it. That stops the echo, a ring of
// boards (three wired each to each) hands every pad an edge once, and a board
// between two others still passes one on (a chain).
//
// Every step of it is a few operations, however many edges are in flight and
// however long a receiver takes to run them: an edge carries the pads that
// have it, and a pad's levels are a queue read from an index. #74's review
// measured the first version, which kept each pad's edges in a Map for a
// second of its board's clock, walked from the oldest on every edge, and took
// levels off the queue with shift(): those two took 46 % of the CPU of a fast
// signal between two Unos (120 k edges a second took more than twice the time
// they took before the bookkeeping), and a sender forgot its edges before a
// receiver stopped for two seconds, or running at a sixtieth of real time, had
// them land, so they came back to it as pulses it never made.

/**
 * An edge on the wires: made once, on the pad it started on, and the pads that
 * have it (that one, and each a wire handed it to since). It lives while a
 * level that carries it waits on a pad, or a pad's last report was it: as long
 * as it can come back to a pad, however slowly the receiver runs, and no
 * longer. No pad forgets an edge by its clock.
 */
interface LinkEdge {
  readonly pads: PadEdges[];
}

/** A level a wire scheduled on a pad, and the edge it carries. */
interface HandedLevel {
  readonly level: boolean;
  readonly edge: LinkEdge;
  /** Where it lands: the board's nanoseconds when it keeps them (`ns`), its cycles otherwise. */
  readonly at: number;
  readonly ns: boolean;
}

interface PadEdges {
  /** The board's cycles when the pad last heard of the wires: lower now, the board started over. */
  clock: number;
  /** The levels the wires handed the pad, in the order they land: it has not reported the ones from `head` on. */
  handed: HandedLevel[];
  head: number;
  /** How many the wires have handed it in all (levelsHanded). */
  count: number;
  /** The pad's last report and the edge it was: a report reaches each wire on the pad in turn. */
  last: { cycles: number; nanos: number; level: boolean; edge: LinkEdge } | null;
}

/** By pad (`board:pin`). */
const padEdges = new Map<string, PadEdges>();

/** A level that lands is reported within this, in seconds of its board (an engine applies it between two instructions). */
const LINK_TAKEN_WITHIN_S = 0.00002;

/**
 * The most levels a pad holds that it has not reported (a board that does not
 * run lands none). Past it the oldest is dropped: it still lands, as an edge
 * of the pad's own, and goes back up the wire it came down.
 */
const LINK_PAD_MAX = 1 << 14;

/** A pad's queue lets go of the levels read off its head once they are this many, and half of it or more. */
const LINK_QUEUE_COMPACT = 1 << 10;

/**
 * The steps the bookkeeping has taken since the interconnect was reset: a
 * level queued, read, or moved along its queue, and a pad looked for on an
 * edge. The specs hold it to a few an edge with thousands in flight.
 */
let linkSteps = 0;

const nanosOf = (sim: TimedSim): number =>
  typeof sim.getCurrentNanos === 'function' ? sim.getCurrentNanos() : -1;

/**
 * A pad's edges. When its board's clock has gone back (a reset), the levels
 * the pad was waiting for went with its old run; the edges it made or reported
 * stay its own (one still on the wires is not new to it).
 */
function padOf(key: string, cycles: number): PadEdges {
  let p = padEdges.get(key);
  if (!p) {
    p = { clock: cycles, handed: [], head: 0, count: 0, last: null };
    padEdges.set(key, p);
  } else if (cycles < p.clock) {
    dropHanded(p);
    p.last = null;
  }
  p.clock = cycles;
  return p;
}

/** The pad has `edge`: it made it, was handed it, or reported it. */
function hasEdge(p: PadEdges, edge: LinkEdge): boolean {
  linkSteps += edge.pads.length;
  return edge.pads.includes(p);
}

/** The pad has `edge` from now on. */
function keepEdge(p: PadEdges, edge: LinkEdge): void {
  if (!hasEdge(p, edge)) edge.pads.push(p);
}

/** The level at the head of the pad's queue is read (see LINK_QUEUE_COMPACT for when the read ones go). */
function readHanded(p: PadEdges): void {
  linkSteps++;
  if (++p.head === p.handed.length) {
    p.handed.length = 0;
    p.head = 0;
  } else if (p.head >= LINK_QUEUE_COMPACT && p.head * 2 >= p.handed.length) {
    linkSteps += p.handed.length - p.head;
    p.handed = p.handed.slice(p.head);
    p.head = 0;
  }
}

/** The levels the pad has not reported are dropped, and it no longer has their edges. */
function dropHanded(p: PadEdges): void {
  for (let i = p.head; i < p.handed.length; i++) {
    const pads = p.handed[i].edge.pads;
    linkSteps += pads.length;
    const k = pads.indexOf(p);
    if (k >= 0) pads.splice(k, 1);
  }
  p.handed = [];
  p.head = 0;
}

/**
 * The edge a pad's report is: the one a wire handed it when the report is that
 * level landing (the first level the pad was handed, in the order they land,
 * that has landed and is the level reported: the ones before it found the pad
 * at their level already and made no report), or a new edge the pad made.
 */
function edgeOf(pad: string, cycles: number, nanos: number, hz: number, level: boolean): LinkEdge {
  const p = padOf(pad, cycles);
  const last = p.last;
  if (last && last.cycles === cycles && last.nanos === nanos && last.level === level) return last.edge;
  let edge: LinkEdge | undefined;
  while (p.head < p.handed.length) {
    const e = p.handed[p.head];
    const now = e.ns ? nanos : cycles;
    if (e.at > now + (e.ns ? 1 : 0)) break; // not landed yet
    readHanded(p);
    // Landed long before this report: the pad had that level, or its guest drives it.
    if (e.at < now - LINK_TAKEN_WITHIN_S * (e.ns ? 1e9 : hz)) continue;
    if (e.level === level) {
      edge = e.edge;
      break;
    }
  }
  if (edge) keepEdge(p, edge);
  else edge = { pads: [p] };
  p.last = { cycles, nanos, level, edge };
  return edge;
}

/** A wire scheduled `level` on the pad at `atCycle`, with its board at `cycles`: where it lands, and the edge it carries. */
function handEdge(pad: string, dst: TimedSim, hz: number, cycles: number, atCycle: number, level: boolean, edge: LinkEdge): void {
  const p = padOf(pad, cycles);
  const nanos = nanosOf(dst);
  const ns = nanos >= 0;
  const now = ns ? nanos : cycles;
  const at = ns ? nanos + ((atCycle - cycles) / hz) * 1e9 : atCycle;
  // What landed before now was reported (and read) or never will be; a pad
  // that holds LINK_PAD_MAX drops its oldest.
  const stale = now - LINK_TAKEN_WITHIN_S * (ns ? 1e9 : hz);
  while (p.head < p.handed.length && (p.handed[p.head].at < stale || p.handed.length - p.head >= LINK_PAD_MAX)) {
    readHanded(p);
  }
  // In the order they land: last, unless a level of another wire lands later.
  const h = p.handed;
  let i = h.length;
  while (i > p.head && h[i - 1].at > at) i--;
  linkSteps += h.length - i + 1;
  if (i === h.length) h.push({ level, edge, at, ns });
  else h.splice(i, 0, { level, edge, at, ns });
  p.count++;
  keepEdge(p, edge);
}

/**
 * Deliver a sender's edges to the receiver at the SPACING they had.
 *
 * Every browser board runs its own animation-frame loop and executes about
 * 16 ms of cycles per frame in one go. A sketch bit-banging a line (a
 * SoftwareSerial TX: 104 us bits at 9600 baud) produces a whole byte inside
 * its burst while the receiving board is not executing at all, so a plain
 * setPinState handed the receiver every edge at once and it only ever saw
 * the last level: SoftwareSerial between two Unos received nothing (#397).
 *
 * Instead each edge is scheduled on the receiver's own cycle clock, the
 * sender's interval since the previous edge on this link converted between
 * the two clocks, so bit periods arrive intact a frame later. A burst starts
 * LINK_ANCHOR_AHEAD_S into the receiver's future, so the sender's next burst,
 * which the receiver has run a frame closer to, still lands ahead of it and
 * a line across the two arrives whole (#74). A new burst starts when the link
 * was quiet for LINK_REANCHOR_S, when either clock has gone back (a reset; the
 * receiver's queue went with its old run), and when the receiver has already
 * run past where the spacing puts an edge (a sender slower than it). No edge
 * lands more than LINK_MAX_AHEAD_S ahead of the receiver, nor on or before the
 * edge before it on the same run.
 *
 * An edge goes nowhere it has been (see LinkEdge): the level the receiver's
 * pad was handed down this wire does not come back up it, nor round a ring.
 *
 * A bus between the two boards holds their clocks together, and says where an
 * edge between those lands (BusRegistry.aheadOf). One of the master's lands at
 * its moment: a slave that is run on in the middle of its master's burst sees
 * the lines next to the bus move as they do on the bench. One of the slave's
 * lands a little after it, and every one as late, when the master takes the
 * slave along as it runs; to any other master they go by the spacing. The
 * select line of a slave the bus drives itself.
 *
 * Two pads of one board are on one clock: an edge from one to the other lands
 * at the next instruction, as over a jumper, unless this tab only replays the
 * guest (TimedSim.deferred).
 *
 * An engine that can have two of its pads on one line has such a wire itself
 * (buildRoute), and no edge of it comes by here.
 *
 * Boards without a cycle clock get the immediate write they always had (the
 * QEMU bridges). A sender behind a bridge (an ESP32 whose engine runs in the
 * tab or in a worker) times its edges the same way, from the clock its shim
 * offers (linkClock), and so does such a receiver.
 *
 * A wire with the pin of a chip on it is a line of the bus fabric
 * (buses/boardLines): the chip drives and releases it, and a level alone does
 * not say which. The fabric carries what each pad of it does to the others, and
 * this link stays out.
 */
function makeTimedPush(fromBoardId: string, fromPin: number, toBoardId: string, toPin: number) {
  const fromPad = `${fromBoardId}:${fromPin}`;
  const toPad = `${toBoardId}:${toPin}`;
  /** The previous edge was timed: the cycles below are its. */
  let timed = false;
  /** The sender's cycle at the previous edge, and the receiver's present then. */
  let lastFrom = 0;
  let lastNow = 0;
  /** Where the previous edge landed on the receiver: exactly, and the cycle it was given. */
  let lastTo = 0;
  let lastAt = 0;
  /** The last level this link gave the receiver. */
  let sent: boolean | undefined;
  /** Whether what goes the untimed way has become a signal (closeEdges). */
  const untimedSignal = closeEdges(() => busRegistry.run);
  return (state: boolean, pulled = false) => {
    if (busRegistry.padDriver(toBoardId, toPin) !== null) return;
    if (busRegistry.padDriver(fromBoardId, fromPin) === toBoardId) return;
    // The two are on a line of the bus fabric, with what drives it and how hard.
    if (busRegistry.sharesLine(fromBoardId, fromPin, toBoardId, toPin)) return;
    const receiver = runtime?.getBoardSimulator(toBoardId);
    if (receiver?.spiceDrivenInputs) {
      // It has the level of a solve from there, as every pad of the line does.
      if (isFromSolve()) return;
      // So it has what a pull makes of the line, which depends on what else
      // holds it. The link takes back only the level it gave.
      if (pulled && sent !== !state) return;
    }
    const src = asTimedSim(runtime?.getBoardSimulator(fromBoardId));
    const dst = asTimedSim(receiver);
    const srcHz = src?.getClockHz() ?? 0;
    const hz = dst?.getClockHz() ?? 0;
    if (!src || !dst || !(srcHz > 0) || !(hz > 0)) {
      timed = false;
      const pad = padOf(toPad, dst?.getCurrentCycles() ?? 0);
      if (src && srcHz > 0) {
        // Not twice, straight from the pad that made it and by another on the way.
        const edge = edgeOf(fromPad, src.getCurrentCycles(), nanosOf(src), srcHz, state);
        if (hasEdge(pad, edge)) return;
        keepEdge(pad, edge);
        // The level arrives. What is read by its timing does not, and that is said of a
        // signal this board sends: its edges have their time, which the other end loses.
        if (untimedSignal(src.getCurrentCycles() / srcHz)) {
          busRegistry.lineWithoutClock(fromBoardId, toBoardId, UNTIMED_TOO_CLOSE_S);
        }
      }
      pad.count++;
      sent = state;
      pushPinState(toBoardId, toPin, state);
      return;
    }
    // Between two boards the bus that holds their clocks together, if one does,
    // may run the receiver on.
    const ahead =
      fromBoardId !== toBoardId
        ? busRegistry.aheadOf(fromBoardId, toBoardId)
        : dst.deferred
          ? null
          : 1 / hz;
    const fromNow = src.getCurrentCycles();
    const toNow = dst.getCurrentCycles();
    // The edge this report is; the receiver's pad has it already when it is
    // the level a wire handed the sender from there, or one come round a ring.
    const edge = edgeOf(fromPad, fromNow, nanosOf(src), srcHz, state);
    if (hasEdge(padOf(toPad, toNow), edge)) return;
    // The receiver still holds what this link gave it: its clock has not gone
    // back (a reset starts it over, and its queue with it).
    const held = timed && toNow >= lastNow;
    // The sender's time since the previous edge, in the receiver's cycles;
    // none when its clock went back.
    const gap = timed && fromNow >= lastFrom ? ((fromNow - lastFrom) / srcHz) * hz : Infinity;
    let at = held && gap < LINK_REANCHOR_S * hz ? lastTo + gap : -Infinity;
    if (ahead !== null) {
      at = toNow + ahead * hz;
    } else if (at < toNow) {
      // A new burst: a frame into the receiver's future, and a quiet after
      // the edges it still holds.
      at = toNow + LINK_ANCHOR_AHEAD_S * hz;
      if (held) at = Math.max(at, lastAt + LINK_MIN_QUIET_S * hz);
    }
    at = Math.min(at, toNow + LINK_MAX_AHEAD_S * hz);
    // Each edge after the one before it: two on one cycle may not keep their
    // order in an engine's queue (the in-browser ESP32 engines keep a heap).
    let cycle = Math.round(at);
    if (held && cycle <= lastAt) {
      cycle = lastAt + 1;
      at = cycle;
    }
    timed = true;
    lastFrom = fromNow;
    lastNow = toNow;
    lastTo = at;
    lastAt = cycle;
    if (dst.schedulePinChange(toPin, state, cycle) === false) return;
    sent = state;
    handEdge(toPad, dst, hz, toNow, cycle, state, edge);
  };
}

/**
 * An analog output of the sender (a DAC) moves its pad to any voltage, and the
 * input stage of the receiver makes a level of it. The edges of that level are
 * the link's business, as those of a digital output are; what the line is at
 * under a load, or once the output lets go of it, is the solve's.
 */
function hearAnalogOutput(
  fromBoardId: string,
  fromPin: number,
  toBoardId: string,
  push: (state: boolean) => void,
): () => void {
  const pm = runtime?.getBoardPinManager(fromBoardId);
  if (!pm?.onPinVoltsChange) return () => {};
  const { rise, fall } = boardInputSwitch(boards.get(toBoardId)?.kind ?? '');
  let level = false;
  /** The level the receiver has from here, as long as the output is on. */
  let told: boolean | undefined;
  return pm.onPinVoltsChange(fromPin, () => {
    const output = pm.getPinVolts(fromPin);
    if (!output) {
      told = undefined;
      return;
    }
    level = output.volts >= rise || (level && output.volts > fall);
    if (level === told) return;
    told = level;
    push(level);
  });
}

function installBrowserPinSubscription(
  fromBoardId: string,
  fromPin: number,
  toBoardId: string,
  toPin: number,
): () => void {
  if (!runtime) return () => {};
  const pm = runtime.getBoardPinManager(fromBoardId);
  if (!pm?.onPinChange) return () => {};
  const push = makeTimedPush(fromBoardId, fromPin, toBoardId, toPin);
  const heard = (_p: number, state: boolean, source?: 'mcu' | 'external') => {
    // The reverse hop of a synchronous delivery (see pushPinState's guard).
    if (propagatingPins.has(`${fromBoardId}:${fromPin}`)) return;
    // An analog output: that is how this board would read it (hearAnalogOutput).
    if (source === 'external' && pm.getPinVolts?.(fromPin)) return;
    const sim = runtime?.getBoardSimulator(fromBoardId);
    push(state, source === 'external' && !!sim && isPullSeed(sim, fromPin, state));
  };
  const unsub = pm.onPinChange(fromPin, heard);
  const deaf = hearAnalogOutput(fromBoardId, fromPin, toBoardId, push);
  return () => {
    if (typeof unsub === 'function') unsub();
    deaf();
  };
}

// ── Pin-change fan-in (bridges) ──────────────────────────────────────────────
//
// Bridges expose a single `onPinChange` slot. We take ownership of it
// once per board and fan out through `pinChangeFanout`.

function ensureBridgePinHook(entry: BoardEntry): void {
  if (!runtime) return;
  const bridge = isEsp32Bridge(entry.kind)
    ? runtime.getEsp32Bridge(entry.id)
    : isStm32Bridge(entry.kind)
      ? runtime.getStm32Bridge(entry.id)
      : runtime.getBoardBridge(entry.id);
  if (!bridge) return;

  // Already installed?
  if ((bridge as any).__icPinHookInstalled) return;
  (bridge as any).__icPinHookInstalled = true;

  // Save whatever was there before so we can chain it.
  entry.origPinChangeCallback = bridge.onPinChange ?? null;

  // Capture a stable "get current entry" closure — survives Interconnect
  // resets (where the entry object is replaced) by re-resolving via the
  // boards Map at call time.
  const boardId = entry.id;
  bridge.onPinChange = (pin: number, state: boolean) => {
    const liveEntry = boards.get(boardId);
    // First, let the existing callback (e.g. PinManager.triggerPinChange
    // installed by the store for sensor wiring) run.
    liveEntry?.origPinChangeCallback?.(pin, state);
    // Then fan out to all wired endpoints.
    const subs = liveEntry?.pinChangeFanout.get(pin);
    if (subs) for (const cb of subs) cb(state);
  };
}

function installBridgePinFanout(
  fromBoardId: string,
  fromPin: number,
  toBoardId: string,
  toPin: number,
): () => void {
  const entry = boards.get(fromBoardId);
  if (!entry) return () => {};
  ensureBridgePinHook(entry);
  let set = entry.pinChangeFanout.get(fromPin);
  if (!set) {
    set = new Set();
    entry.pinChangeFanout.set(fromPin, set);
  }
  // At the sender's spacing when both ends keep a cycle clock (the bridge's
  // shim offers its own), at once otherwise, as before.
  const push = makeTimedPush(fromBoardId, fromPin, toBoardId, toPin);
  const cb = (state: boolean) => push(state);
  set.add(cb);
  const deaf = hearAnalogOutput(fromBoardId, fromPin, toBoardId, push);
  return () => {
    entry.pinChangeFanout.get(fromPin)?.delete(cb);
    deaf();
  };
}

// ── Serial fan-in (browser sims and bridges) ─────────────────────────────────

function ensureSerialHook(entry: BoardEntry): void {
  if (!runtime) return;

  const boardId = entry.id;

  // Browser sims: wrap sim.onSerialData
  if (isBrowserSim(entry.kind)) {
    const sim = runtime.getBoardSimulator(entry.id);
    if (!sim) return;
    if ((sim as any).__icSerialHookInstalled) return;
    (sim as any).__icSerialHookInstalled = true;
    entry.origSerialCallback = sim.onSerialData ?? null;
    sim.onSerialData = (ch: string, uart?: number, source?: string) => {
      const liveEntry = boards.get(boardId);
      liveEntry?.origSerialCallback?.(ch, uart, source);
      // A byte of the board's USB port (the RP2040's USB CDC console on a
      // compiled firmware) is console output that never was on a UART's
      // wire: the monitor hears it, a peer wired to GP0 does not.
      if (source === 'usb') return;
      // Browser sims (e.g. RP2040) currently lump UART0 + UART1 into the
      // same callback. Default to UART0 for routing.
      const u = uart ?? 0;
      const subs = liveEntry?.serialFanout.get(u);
      if (subs) for (const cb of subs) cb(ch);
    };
    return;
  }

  // Bridges: same pattern on bridge.onSerialData
  const bridge = isEsp32Bridge(entry.kind)
    ? runtime.getEsp32Bridge(entry.id)
    : isStm32Bridge(entry.kind)
      ? runtime.getStm32Bridge(entry.id)
      : runtime.getBoardBridge(entry.id);
  if (!bridge) return;

  // A QEMU-Linux board has TWO serial streams: the console (the shell)
  // and the header UART. Only the second one is on the wire — hooking the
  // console here would send the guest's boot chatter and shell prompt to
  // the peer board, which is what used to happen for lack of anything
  // better.
  const piBridge = bridge as unknown as { onUartTx?: ((t: string) => void) | null };
  if (isPi3Bridge(entry.kind) && 'onUartTx' in piBridge) {
    if ((bridge as unknown as { __icUartHook?: boolean }).__icUartHook) return;
    (bridge as unknown as { __icUartHook?: boolean }).__icUartHook = true;
    const prevUart = piBridge.onUartTx ?? null;
    piBridge.onUartTx = (text: string) => {
      prevUart?.(text);
      const subs = boards.get(boardId)?.serialFanout.get(0);
      if (subs) for (const ch of text) for (const cb of subs) cb(ch);
    };
    return;
  }
  if ((bridge as any).__icSerialHookInstalled) return;
  (bridge as any).__icSerialHookInstalled = true;
  entry.origSerialCallback = bridge.onSerialData ?? null;
  bridge.onSerialData = (ch: string, uart?: number, source?: string) => {
    const liveEntry = boards.get(boardId);
    liveEntry?.origSerialCallback?.(ch, uart, source);
    if (source === 'usb') return; // as above: on no wire
    const u = uart ?? 0;
    const subs = liveEntry?.serialFanout.get(u);
    if (subs) for (const cb of subs) cb(ch);
  };
}

// ── Chip-to-chip net bridge (cross-worker) ───────────────────────────────────
//
// A custom chip on an ESP32 board runs inside that board's QEMU worker. Two
// chips wired to each other across two boards are therefore two processes, and
// the worker's ChipNetBus fans a level out only to the chips it hosts. The
// worker publishes those nets as `chip_net` events; this relays each one to
// every other bound ESP32 board, which applies it to its own bus.
//
// Cost: one WebSocket hop out and one back per edge, through the browser. That
// is milliseconds, not microseconds, so a chip protocol carried this way needs
// a bit period well above the round trip. Measured numbers and the bit period
// they imply are in docs/wiki/custom-chips-chip-nets.md.
//
// No wire lookup is involved: the net id already names the net, both workers
// were handed the same id by chipNets.ts, and a board with no member for that
// id ignores the message.

function ensureChipNetHook(entry: BoardEntry): void {
  if (!runtime) return;
  if (!isEsp32Bridge(entry.kind)) return;
  const bridge = runtime.getEsp32Bridge(entry.id);
  if (!bridge) return;
  if ((bridge as any).__icChipNetHookInstalled) return;
  (bridge as any).__icChipNetHookInstalled = true;

  const prev = bridge.onChipNet ?? null;
  const boardId = entry.id;
  bridge.onChipNet = (net: string, level: 0 | 1, ts: number) => {
    prev?.(net, level, ts);
    if (!runtime) return;
    for (const other of boards.values()) {
      if (other.id === boardId) continue;
      if (!isEsp32Bridge(other.kind)) continue;
      runtime.getEsp32Bridge(other.id)?.sendChipNet?.(net, level, ts);
    }
    // A browser-hosted chip on another board sits on the same net under its
    // PinManager key; the worker bridges above were already served, so the
    // link propagation only has the PinManagers left to write.
    const link = chipNetLinks.get(net);
    if (!link) return;
    for (const other of link.boards) {
      if (other === boardId) continue;
      const entry = boards.get(other);
      if (entry && isEsp32Bridge(entry.kind)) continue;
      const pm = runtime.getBoardPinManager(other);
      const lv = !!level;
      if (pm?.setPinState && pm.getPinState?.(link.pin) !== lv) {
        propagatingChipNets.add(net);
        try {
          pm.setPinState(link.pin, lv);
        } finally {
          propagatingChipNets.delete(net);
        }
      }
    }
  };
}

/**
 * Install (or reinstall) the chip-net relay on every bound ESP32 board. The
 * bridge object is created at Run, after the routes are built, so the store
 * calls this again from `reensureSerialHooks`; the flag on the instance keeps
 * it idempotent.
 */
export function ensureChipNetHooks(): void {
  for (const entry of boards.values()) ensureChipNetHook(entry);
}

function installSerialFanout(
  fromBoardId: string,
  fromUart: number,
  fromPin: number,
  toBoardId: string,
  toUart: number,
  toPin: number,
): () => void {
  const entry = boards.get(fromBoardId);
  if (!entry) return () => {};
  ensureSerialHook(entry);
  let set = entry.serialFanout.get(fromUart);
  if (!set) {
    set = new Set();
    entry.serialFanout.set(fromUart, set);
  }
  const cb = (ch: string) => {
    // The fabric carried this byte from the transmitting controller to the
    // receiving one (both ends are ports on it, linked by this wire): a
    // second delivery here would be the byte twice. Asked per byte, because
    // a port's routing follows the sketch (Serial1.begin) and an engine is
    // bound at Run, both after this route was built.
    if (busRegistry.servesUartWire(fromBoardId, fromPin, toBoardId, toPin)) return;
    // The wire was picked from the static tables, which count a pad that CAN
    // carry the line: when an end's engine has the controller on another pad,
    // the chip carries nothing over this wire (velxio/velxio-prod#300).
    if (busRegistry.uartWireOffRoute(fromBoardId, fromUart, fromPin, toBoardId, toUart, toPin)) return;
    pushSerialByte(toBoardId, ch, toUart);
  };
  set.add(cb);
  return () => {
    entry.serialFanout.get(fromUart)?.delete(cb);
  };
}

// ── Route building ───────────────────────────────────────────────────────────

/** What board `from` does to its pad goes to pad `to`. */
function linkPads(from: BoardEntry, { pin }: BoardPad, to: BoardPad): () => void {
  const install = isBrowserSim(from.kind) ? installBrowserPinSubscription : installBridgePinFanout;
  return install(from.id, pin, to.boardId, to.pin);
}

function buildRoute(a: BoardPad, b: BoardPad): Route | null {
  const aEntry = boards.get(a.boardId);
  const bEntry = boards.get(b.boardId);
  if (!aEntry || !bEntry) return null;

  // A wire from a board to itself may be its engine's: what the chip puts on one
  // pad is on the other at its time then, a PWM too, of which no edge comes by
  // here. The bridge returns what takes the wire off again.
  const bridge = a.boardId === b.boardId ? runtime?.getEsp32Bridge(a.boardId) : undefined;
  const undo: unknown = bridge?.joinPads?.(a.pin, b.pin);
  if (typeof undo === 'function') return { ends: [a, b], bridge, teardown: () => undo() };

  // ─ Digital pin propagation, both ways ────────────────────────────────────
  const teardowns = [linkPads(aEntry, a, b), linkPads(bEntry, b, a)];

  // ─ UART byte-level fan-out, for the boards the fabric does not serve ────
  // A hardware-UART pin pair by the boards' static tables, which know a pad by
  // its name. When the fabric links the two boards' nets and has a controller
  // port on each end, the byte goes that way and the callback installed here
  // stays out (see the header); otherwise this is the path, as it was for
  // every board before the fabric.
  const uartInfo =
    a.pinName !== undefined && b.pinName !== undefined
      ? isUartWire(aEntry.kind, a.pinName, bEntry.kind, b.pinName)
      : null;
  if (uartInfo) {
    const { uartA, uartB } = uartInfo;
    teardowns.push(
      uartInfo.txSide === 'a'
        ? installSerialFanout(a.boardId, uartA, a.pin, b.boardId, uartB, b.pin)
        : installSerialFanout(b.boardId, uartB, b.pin, a.boardId, uartA, a.pin),
    );
  }

  return {
    ends: [a, b],
    bridge,
    teardown: () => {
      for (const t of teardowns) t();
    },
  };
}

// ── Public API used by the store ─────────────────────────────────────────────

export function bindBoard(boardId: string, kind: BoardKind | string): void {
  const bound = boards.get(boardId);
  if (bound?.kind === kind) return;
  // Another board has taken its place (a project imported over it): its pads
  // are other pads, and its edges come another way.
  if (bound) unbindBoard(boardId);
  boards.set(boardId, {
    id: boardId,
    kind: kind as BoardKind,
    pinChangeFanout: new Map(),
    serialFanout: new Map(),
    pinUnsubs: [],
  });
  // Its lines are found at the next updateWires(), which the store calls.
  drawn = null;
}

export function unbindBoard(boardId: string): void {
  for (const [key, route] of routes) {
    if (route.ends.some((pad) => pad.boardId === boardId)) dropRoute(key, route);
  }
  boards.delete(boardId);
  drawn = null;
  for (const [pad, p] of padEdges) {
    if (!pad.startsWith(`${boardId}:`)) continue;
    // Its edges can outlive it on other pads: they hold nothing of its queue.
    p.handed = [];
    p.head = 0;
    p.last = null;
    padEdges.delete(pad);
  }
}

/** The circuit the routes in force were built from, as far as they depend on it. */
let drawn: { wires: unknown; components: unknown; boards: string } | null = null;

/** The other pads of each pad's line, by `board:pin`. */
let joined = new Map<string, BoardPad[]>();

function dropRoute(key: string, route: Route): void {
  route.teardown();
  routes.delete(key);
}

/**
 * Idempotent: the routes follow the circuit as it is drawn. Called by the
 * store on every change of the wires, the parts and the boards, and a board
 * changes with each line it prints: a route whose line is still there is left
 * alone, since the spacing of the edges in flight is in its keeping (built
 * anew at each line printed, one SoftwareSerial line in ten was lost).
 */
export function updateWires(wires: readonly Wire[]): void {
  // A board that has no bridge until it runs, or gets another one, is hooked again.
  for (const entry of boards.values()) {
    if (entry.pinChangeFanout.size > 0) ensureBridgePinHook(entry);
    if (entry.serialFanout.size > 0) ensureSerialHook(entry);
  }
  for (const [key, { ends, bridge }] of routes) {
    const [a, b] = ends;
    if (a.boardId !== b.boardId || runtime?.getEsp32Bridge(a.boardId) === bridge) continue;
    dropRoute(key, routes.get(key)!);
    drawn = null;
  }
  ensureChipNetHooks();

  const canvas = runtime?.getChipNetState?.();
  const circuit = {
    wires,
    components: canvas?.components ?? [],
    boards: canvas?.boards ?? Array.from(boards.values(), (b) => ({ id: b.id, boardKind: b.kind })),
  } as unknown as {
    boards: Array<TraceState['boards'][number] & { running?: boolean }>;
  } & TraceState;
  // With `running`: a socket is known by its element, which the page may not
  // have had yet when the project was opened, and has by the time it runs.
  const placed = circuit.boards
    .map((b) => [b.id, b.boardKind, b.x, b.y, b.running].join('|'))
    .join();
  if (
    drawn !== null &&
    drawn.wires === wires &&
    drawn.components === canvas?.components &&
    drawn.boards === placed
  ) {
    return;
  }
  drawn = { wires, components: canvas?.components, boards: placed };

  joined = new Map();
  const wanted = new Map<string, [BoardPad, BoardPad]>();
  for (const { pads, rails } of joinedBoardPads(circuit)) {
    // A supply or ground holds the line, and no pad on it moves it.
    if (rails.some((name) => railOf(name) !== null)) continue;
    for (const [i, a] of pads.entries()) {
      const others = pads.filter((b) => b !== a);
      joined.set(`${a.boardId}:${a.pin}`, others);
      for (const b of pads.slice(i + 1)) {
        const ends = [a, b].map((p) => `${p.boardId}:${p.pin}:${p.pinName}`).sort();
        wanted.set(ends.join('|'), [a, b]);
      }
    }
  }
  for (const [key, route] of routes) if (!wanted.has(key)) dropRoute(key, route);
  for (const [key, [a, b]] of wanted) {
    const route = routes.has(key) ? null : buildRoute(a, b);
    if (route) routes.set(key, route);
  }

  // I2C between boards needs no route here: a chip is on a controller's bus
  // because its SDA and SCL are on that controller's nets, and a net wired
  // from one board's I2C pins to another's reaches both masters, so the bus
  // fabric places the chip on both (simulation/buses/registry.ts).

  // Chip-to-chip nets are not routed per line (the worker keys them by net id),
  // so the relay is installed per board (ensureChipNetHooks, above).
  updateChipNetLinks();
}

// ── Links and the circuit's solve ────────────────────────────────────────────
//
// A solve gives every pad of a line its level, a frame or more after the
// circuit was read. An edge a link carries lands at its moment, so on a line
// that moves the solve is behind: written over a frame of SoftwareSerial, an
// old level is one more start bit (one line in thirty was lost to it).

/** The pads of boards on one line with this one. */
export function joinedPads(boardId: string, pin: number): readonly BoardPad[] {
  return joined.get(`${boardId}:${pin}`) ?? [];
}

/** The links have handed the pad edges that have not landed yet. */
export function edgesDue(boardId: string, pin: number): boolean {
  const pad = `${boardId}:${pin}`;
  const sim = padEdges.has(pad) ? asTimedSim(runtime?.getBoardSimulator(boardId)) : null;
  if (!sim) return false;
  const cycles = sim.getCurrentCycles();
  const { handed } = padOf(pad, cycles);
  const last = handed[handed.length - 1];
  return last !== undefined && last.at > (last.ns ? nanosOf(sim) : cycles);
}

/** How many levels the links have handed the pad so far. */
export function levelsHanded(boardId: string, pin: number): number {
  return padEdges.get(`${boardId}:${pin}`)?.count ?? 0;
}

/**
 * Re-attempt the serial hook for a board whose sim/bridge did not exist
 * when the routes were built. Routes are installed at page load; a Pi's
 * bridge is created at Run — so the TX hook silently no-opped and the
 * guest's UART bytes never reached the wire. The store calls this when
 * the bridge connects; ensureSerialHook is idempotent via its flag.
 */
export function reensureSerialHooks(boardId: string): void {
  const entry = boards.get(boardId);
  if (!entry) return;
  // The chip-net relay lives on the same fresh bridge instance and, unlike the
  // serial hook, is needed even when this board has no UART wire at all.
  ensureChipNetHook(entry);
  if (entry.serialFanout.size === 0) return;
  // The hook lives on the sim/bridge INSTANCE and marks it with a flag.
  // A fresh instance carries no flag, so ensureSerialHook installs on it;
  // this call is what makes that happen after a compile or a reconnect.
  ensureSerialHook(entry);
}

/** For tests: reset all internal state. */
export function resetInterconnect(): void {
  for (const r of routes.values()) r.teardown();
  routes.clear();
  for (const e of boards.values()) {
    e.pinChangeFanout.clear();
    e.serialFanout.clear();
    for (const u of e.pinUnsubs) u();
    e.pinUnsubs = [];
  }
  boards.clear();
  propagatingPins.clear();
  padEdges.clear();
  linkSteps = 0;
  for (const u of chipNetUnsubs) u();
  chipNetUnsubs = [];
  chipNetLinks.clear();
  propagatingChipNets.clear();
  joined.clear();
  drawn = null;
}

/** Diagnostic: the pairs of pads that are linked now (for tests). */
export function getRouteCount(): number {
  return routes.size;
}

/** Diagnostic: the steps the edge bookkeeping has taken since the last reset (for tests). */
export function getLinkEdgeSteps(): number {
  return linkSteps;
}

export function getBoundBoardIds(): string[] {
  return Array.from(boards.keys());
}
