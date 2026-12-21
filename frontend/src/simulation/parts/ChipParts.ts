/**
 * ChipParts.ts — Simulation logic for complex IC chips
 *
 * Implements:
 *  - 74HC595 8-bit Serial-to-Parallel Shift Register (a chip-backed part)
 *  - wokwi-7segment display (direct drive, or any chip output on its pins),
 *    common cathode (segment lit on HIGH, digit selected on LOW) or common
 *    anode (segment lit on LOW, digit selected on HIGH)
 */

import { PartSimulationRegistry } from './PartSimulationRegistry';
import { registerChipBackedPart } from './CustomChipPart';
import { CHIP_MODEL_WASM_B64 } from './chipModels/chipModelBytes.generated';
import { useElectricalStore } from '../../store/useElectricalStore';
import { useSimulatorStore } from '../../store/useSimulatorStore';
import { LED_RATED_MAX_A, reportLedBurnout, solvedLedBranch } from './ledBranch';
import { branchKey } from '../spice/branchKey';
import { HC_BUS_OUTPUT } from '../spice/outputStage';
import {
  SEGMENT_LIT_A,
  sevenSegmentColonSource,
  sevenSegmentSenseKey,
  sevenSegmentWiredDigits,
} from '../benchParts';
import { digitalEnginePaints } from '../digital/enginePaints';
import { isBusCapable } from '../buses/types';
import type { PinResolver, PinState } from '../PinResolver';
import { isSyntheticChipPin } from '../customChips/syntheticPins';
import { SevenSegPersistence, type PersistenceClock } from './sevenSegPersistence';
import {
  crossesActiveDevice,
  displayPinSwitch,
  levelFeed,
  padFeed,
  resolverFeed,
  switchFeed,
  type DisplayPinChannels,
  type PinFeed,
} from './sevenSegPins';

/**
 * Per-element multiplexing state for 7-segment displays.
 *
 * wokwi-7segment exposes either COM.1/COM.2 (for digits=1: the same common,
 * two pin positions) or DIG1..DIGn (for digits=2/3/4). Code that lights more
 * than one digit multiplexes: it selects one digit at a time through its
 * common while the segment pins carry that digit's pattern.
 *
 *  - segments[] holds the live segment levels (A-G+DP): 1 where the level on
 *    the pin lights the segment (segmentLit).
 *  - digitEnabled[d] holds whether the d-th digit is selected (digitSelected).
 *  - digitValues[d][seg] is what the display shows of that digit.
 *
 * The wokwi-7segment element renders `values` as a flat array of length
 * `digits*8` (indices d*8..d*8+7 are digit d's A..DP), rebuilt from
 * digitValues on every write.
 *
 * Polarity: each segment is an LED from the anode side to the cathode side,
 * lit while current flows from a segment pin to its digit's common. A common
 * cathode's digit is selected while its common pin is LOW (the pin sinks the
 * segments' current) and its segments light on HIGH; a common anode's digit
 * is selected while its common pin is HIGH and its segments light on LOW. A
 * pin nothing drives passes no current: it selects nothing and lights
 * nothing, and that includes a board pad the guest released or never
 * configured. A transistor between the board and a pin (an NPN pulling a
 * cathode's common to ground, a PNP lifting an anode's to the supply) drives
 * it while it conducts and leaves it open while it is off (sevenSegPins).
 *
 * What shows: on a board with a guest clock, each segment's share of the light
 * over a window of guest time, as the eye integrates a multiplexed display
 * (sevenSegPersistence). When that board stops, the windows end and the
 * display shows what its pins hold from then on: Stop's reset leaves every pin
 * undriven, and the display dark. Without a clock (or with one that stands
 * still while the pins move) every edge applies at once: a selected digit
 * takes the live segment levels and keeps the last ones it had when it is
 * deselected, after a Stop too.
 *
 * Fallback: if NO digit-select pin is wired at all (every common left open),
 * every digit is selected, so segment writes show at once. Otherwise a digit
 * whose common is tied to a supply rail is always selected, and one whose
 * common is not wired is dark.
 */
const SEGMENT_INDEX: Record<string, number> = {
  A: 0, B: 1, C: 2, D: 3, E: 4, F: 5, G: 6, DP: 7,
};
const SEGMENT_NAMES = ['A', 'B', 'C', 'D', 'E', 'F', 'G', 'DP'] as const;

interface SevenSegState {
  digits: number;
  segments: number[];          // length 8
  digitValues: number[][];     // [digit][seg]; flattened into element.values
  digitEnabled: boolean[];     // length = digits
  lastFlushMs: number;         // wall-clock of the last element.values write
  flushTimer: ReturnType<typeof setTimeout> | null; // trailing write when throttled
  /**
   * The light integrated over the current window of the board's guest clock,
   * while the display is attached to a board that has one: what it shows is
   * then decided per window, not per edge. Null with no clock; made for the
   * digit count on first use, so a state rebuilt for a new count starts over.
   */
  persistence: SevenSegPersistence | null;
  /**
   * Who decides what the display shows. 'pins': the levels of its pins, the
   * handlers below (a board's pins, a chip's outputs). With no board on the
   * canvas it can be the circuit's solve, which holds the display as LED
   * dies ('circuit'), or the digital gate engine, which paints the element
   * itself ('engine'); the pin handlers then keep their record of the levels
   * and write nothing, so the element has one writer at a time.
   */
  owner: 'pins' | 'circuit' | 'engine';
  /** What the CLN pin says of the colon; null while no pin has said. */
  colon: boolean | null;
}

const sevenSegState = new WeakMap<HTMLElement, SevenSegState>();

function getDigitsCount(element: HTMLElement): number {
  const raw = (element as unknown as { digits?: unknown }).digits;
  const n = typeof raw === 'number' ? raw : parseInt(String(raw ?? 1), 10);
  if (!Number.isFinite(n) || n < 1) return 1;
  return Math.min(8, Math.floor(n));
}

function get7SegState(element: HTMLElement): SevenSegState {
  let s = sevenSegState.get(element);
  const digits = getDigitsCount(element);
  // Rebuild when the digit count CHANGED since the state was created. The
  // agent adds the display with the default digits=1 and only then sets
  // digits=4 — the stale 1-digit state made every later attachEvents
  // subscribe COM.1/COM.2 (which don't exist on a 4-digit part) instead of
  // DIG1..DIG4, and since those resolvers "attached", the all-digits-on
  // fallback never kicked in either: the display stayed permanently blank
  // in-session and only a page reload (fresh element, digits already 4)
  // fixed it.
  if (s && s.digits !== digits) {
    if (s.flushTimer !== null) clearTimeout(s.flushTimer);
    s = undefined;
  }
  if (!s) {
    s = {
      digits,
      segments: [0, 0, 0, 0, 0, 0, 0, 0],
      digitValues: Array.from({ length: digits }, () => [0, 0, 0, 0, 0, 0, 0, 0]),
      digitEnabled: Array(digits).fill(false),
      lastFlushMs: 0,
      flushTimer: null,
      // The window's sums are per digit: the board's clock stays bound to the
      // element (sevenSegClocks), and a fresh window starts with this state.
      persistence: null,
      owner: 'pins',
      colon: null,
    };
    sevenSegState.set(element, s);
  }
  return s;
}

/** Minimum gap between element.values writes.  Each write re-renders the
 *  wokwi SVG (lit template with up to 32 segment shapes); a multiplexed
 *  clock over QEMU produces 1500-3000 segment edges per second, and writing
 *  per edge saturated the main thread for minutes after Run.  8 ms (~125 Hz)
 *  is far above both the display refresh a human can perceive and the 60 Hz
 *  the canvas paints at; the trailing timer guarantees the final state is
 *  never dropped. */
const SEVEN_SEG_FLUSH_GAP_MS = 8;

function write7SegValues(element: HTMLElement, s: SevenSegState) {
  const flat: number[] = [];
  for (let d = 0; d < s.digits; d++) flat.push(...s.digitValues[d]);
  (element as unknown as { values: number[] }).values = flat;
}

function flush7SegValues(element: HTMLElement) {
  const s = get7SegState(element);
  const now = Date.now();
  if (now - s.lastFlushMs >= SEVEN_SEG_FLUSH_GAP_MS) {
    s.lastFlushMs = now;
    write7SegValues(element, s);
    return;
  }
  if (s.flushTimer !== null) return; // trailing write already scheduled
  s.flushTimer = setTimeout(() => {
    s.flushTimer = null;
    s.lastFlushMs = Date.now();
    write7SegValues(element, s);
  }, SEVEN_SEG_FLUSH_GAP_MS - (now - s.lastFlushMs));
}

/** Whether the element already shows digitValues (the canvas can put a saved `values` back on it). */
function shows7SegValues(element: HTMLElement, s: SevenSegState): boolean {
  const shown = (element as unknown as { values?: unknown }).values;
  if (!Array.isArray(shown) || shown.length !== s.digits * SEGMENT_NAMES.length) return false;
  for (let d = 0; d < s.digits; d++) {
    for (let i = 0; i < SEGMENT_NAMES.length; i++) {
      if ((shown[d * SEGMENT_NAMES.length + i] ? 1 : 0) !== s.digitValues[d][i]) return false;
    }
  }
  return true;
}

/** Show what the pins hold now: a selected digit lights its live segments, the others nothing. */
function show7SegLive(element: HTMLElement, s: SevenSegState): void {
  for (let d = 0; d < s.digits; d++) {
    s.digitValues[d] = s.digitEnabled[d] ? [...s.segments] : [0, 0, 0, 0, 0, 0, 0, 0];
  }
  if (!shows7SegValues(element, s)) flush7SegValues(element);
}

/**
 * Whether the display is common anode (its `common` property): the common
 * pins go to the supply and a segment lights while its pin is LOW, which is
 * what an active-low driver puts out (a 74LS47, a GPIO sinking the segment).
 * Anything else is common cathode, the default and every project saved before
 * the property: a segment lights while its pin is HIGH.
 */
function isCommonAnode(element: HTMLElement): boolean {
  const common = String((element as unknown as { common?: unknown }).common ?? 'cathode');
  return common.trim().toLowerCase() === 'anode';
}

/**
 * Whether a segment pin at `level` lights its segment on this display. A
 * level the resolver cannot call (FLOATING, CONFLICT) lights nothing in
 * either mode, so a segment left unwired on a common anode stays dark.
 */
export function segmentLit(element: HTMLElement, level: boolean | string): boolean {
  const high = level === true || level === 'HIGH';
  const low = level === false || level === 'LOW';
  return isCommonAnode(element) ? low : high;
}

/**
 * Whether a digit-select pin (COM, DIGn) at `level` selects its digit: the
 * level at the far end of the segments' LEDs from the one that lights a
 * segment. A common cathode is selected while its pin is LOW (it sinks the
 * current), a common anode while its pin is HIGH (it sources it). A level the
 * resolver cannot call (FLOATING, CONFLICT) selects nothing: no current flows
 * through a common nothing drives.
 */
export function digitSelected(element: HTMLElement, level: boolean | string): boolean {
  const high = level === true || level === 'HIGH';
  const low = level === false || level === 'LOW';
  return isCommonAnode(element) ? high : low;
}

// ─── Persistence of vision on the board's guest clock ────────────────────────

/** The guest clock of the board a display is attached to. */
interface SevenSegBoardClock {
  clock: PersistenceClock;
  /**
   * Whether the board runs. A stopped board's clock stands still, and what
   * moves the display's pins then (a chip clocked by a button, on a canvas
   * whose only simulator is a board nobody runs) moves on the wall clock:
   * its edges apply at once, as with no clock.
   */
  running: () => boolean;
}

/**
 * The board's clock, for a display attached to a board that has one, and the
 * wall-clock poll that closes its windows when no edge comes (a static display
 * has none). Per element rather than in the state: a state rebuilt for a new
 * digit count is still on the same board.
 */
interface SevenSegClockBinding extends SevenSegBoardClock {
  poll: ReturnType<typeof setInterval>;
}
const sevenSegClocks = new WeakMap<HTMLElement, SevenSegClockBinding>();

/** Wall-clock period of that poll: well inside a window at real-time speed. */
const SEVEN_SEG_POLL_MS = 20;

/**
 * Displays attached to a board's pins (attachEvents with a pin manager), and
 * how many times. The canvas also echoes each board pin wired straight to the
 * display by name (onPinStateChange); an attached display follows those same
 * pins itself, on the board's clock, so the echo is not applied twice.
 */
const sevenSegPinAttaches = new WeakMap<HTMLElement, number>();

/**
 * The guest clock of the board a part's simulator stands for, or null: a
 * simulator with no bus binding (the board-less stub, a test double) or a
 * binding with no clock (a QEMU board, a Linux guest).
 */
function readSevenSegClock(simulator: unknown): SevenSegBoardClock | null {
  try {
    if (!isBusCapable(simulator)) return null;
    const clock = simulator.getBusBinding()?.clock;
    if (!clock) return null;
    const sim = simulator as { isRunning?: () => boolean };
    const isRunning = typeof sim.isRunning === 'function' ? sim.isRunning : null;
    const running = () => {
      if (!isRunning) return true;
      try {
        return !!isRunning.call(simulator);
      } catch {
        return false;
      }
    };
    return { clock, running };
  } catch {
    return null; // a bridge that cannot bind yet: no clock
  }
}

/** The display's integrator, made on first use for its digit count; null with no clock bound. */
function persistenceOf(element: HTMLElement, s: SevenSegState): SevenSegPersistence | null {
  const binding = sevenSegClocks.get(element);
  if (!binding) return null;
  if (!s.persistence) s.persistence = new SevenSegPersistence(s.digits, binding.clock);
  return s.persistence;
}

/**
 * Before an edge changes the levels (`poll` false), and at every poll: account
 * the light the levels gave since the last time, and show the window that
 * closes. Returns true when the display is timed (the edge then only changes
 * the levels; the windows decide what shows), false when the edge applies at
 * once (no clock, a clock with no rate or that stands still, or a board that
 * is not running).
 */
function account7Seg(element: HTMLElement, s: SevenSegState, poll = false): boolean {
  const p = persistenceOf(element, s);
  if (!p) return false;
  if (s.owner !== 'pins') {
    // The circuit or the engine shows the display: nothing to integrate, and
    // a fresh window when the pins have it back.
    p.stop();
    return true;
  }
  const running = sevenSegClocks.get(element)!.running();
  if (!running) {
    // The board stopped: the windows end, and from this instant the display
    // shows what its pins hold. Stop's reset leaves them undriven: dark.
    if (p.timing()) {
      p.stop();
      show7SegLive(element, s);
    }
    return false;
  }
  const step = poll
    ? p.poll(s.segments, s.digitEnabled, s.digitValues)
    : p.advance(s.segments, s.digitEnabled, s.digitValues);
  if (step === 'closed' && !shows7SegValues(element, s)) flush7SegValues(element);
  // Untimed (no rate, or a clock that stands still under moving pins): the
  // last window stays shown, and each edge applies at once from here.
  return step !== 'untimed';
}

/** The poll: the light up to the clock's present cycle, with no edge. */
function poll7Seg(element: HTMLElement): void {
  account7Seg(element, get7SegState(element), true);
}

/** Stop the poll of whatever clock the element is bound to, and unbind it. */
function unbindSevenSegClock(element: HTMLElement): void {
  const binding = sevenSegClocks.get(element);
  if (!binding) return;
  clearInterval(binding.poll);
  sevenSegClocks.delete(element);
  const s = sevenSegState.get(element);
  if (s) s.persistence = null;
}

/**
 * Put the display on the board's clock: windows from now on, the first one
 * opening at the clock's present cycle. Returns the undo, which leaves alone a
 * binding a later attach made.
 */
function bindSevenSegClock(element: HTMLElement, board: SevenSegBoardClock): () => void {
  unbindSevenSegClock(element);
  const binding: SevenSegClockBinding = {
    ...board,
    poll: setInterval(() => poll7Seg(element), SEVEN_SEG_POLL_MS),
  };
  sevenSegClocks.set(element, binding);
  const s = get7SegState(element);
  if (s.owner === 'pins') persistenceOf(element, s)?.restart();
  return () => {
    clearInterval(binding.poll);
    if (sevenSegClocks.get(element) === binding) unbindSevenSegClock(element);
  };
}

function handle7SegSegment(element: HTMLElement, segIdx: number, state: boolean) {
  const s = get7SegState(element);
  const timed = account7Seg(element, s);
  s.segments[segIdx] = state ? 1 : 0;
  if (s.owner !== 'pins' || timed) return;
  // Mirror into every currently-enabled digit's latched slot, so multiplex
  // sequences that change segments WHILE a digit is enabled keep working.
  let any = false;
  for (let d = 0; d < s.digits; d++) {
    if (s.digitEnabled[d]) {
      s.digitValues[d][segIdx] = s.segments[segIdx];
      any = true;
    }
  }
  // Written only when the element shows something else: a seed that changes
  // nothing must not spend the throttle's turn the next edge needs.
  if (any && !shows7SegValues(element, s)) flush7SegValues(element);
}

/** `selected`: what the select pin's level means for this display (digitSelected). */
function handle7SegDigit(element: HTMLElement, digitIdx: number, selected: boolean) {
  const s = get7SegState(element);
  if (digitIdx < 0 || digitIdx >= s.digits) return;
  const timed = account7Seg(element, s);
  const wasEnabled = s.digitEnabled[digitIdx];
  s.digitEnabled[digitIdx] = selected;
  if (s.owner !== 'pins' || timed) return;
  // When the digit becomes selected, latch the live segments into its slot
  // so the very first frame it is selected reflects the current pattern.
  // Without this, multiplex code that sets segments BEFORE selecting the
  // digit would miss the first refresh and render a stale value for a cycle.
  if (!wasEnabled && selected) {
    s.digitValues[digitIdx] = [...s.segments];
    flush7SegValues(element);
  }
}

// ─── 74HC595 simulation ───────────────────────────────────────────────────────
//
// The 74HC595 runs the gallery's sn74hc595 chip model (MIT, exact to the
// datasheet: SRCLK edges and hardware-SPI bytes, the cascade output QH' moved
// on the falling edge, OE high releasing Q0-Q7, SRCLR clearing the shift
// register) on the custom chip host, so its outputs move nets like any chip
// output: an LED behind a resistor, a 7-segment segment and the next chip's
// DS all follow them. The element keeps its own pin names (DS, SHCP, STCP,
// MR, Q7S), which saved projects use; the chip calls them SER, SRCLK, RCLK,
// SRCLR and QH. What stood here poked the DOM of a wokwi-led or
// wokwi-7segment wired straight to a Q pin and moved no net: no LED behind a
// resistor, no cascade, and OE high left the outputs as they were.

const SN74HC595_OUTPUTS = ['Q0', 'Q1', 'Q2', 'Q3', 'Q4', 'Q5', 'Q6', 'Q7'];

registerChipBackedPart('74hc595', {
  wasmBase64: CHIP_MODEL_WASM_B64.sn74hc595,
  // sn74hc595.chip.json
  pins: ['SER', 'SRCLK', 'RCLK', 'SRCLR', 'OE', 'QH', ...SN74HC595_OUTPUTS, 'GND', 'VCC'],
  pinRename: { SER: 'DS', SRCLK: 'SHCP', RCLK: 'STCP', SRCLR: 'MR', QH: 'Q7S' },
  outputs: [...SN74HC595_OUTPUTS, 'Q7S'],
  // QA-QH are bus drivers (TI SN74HC595: VOH 4.3 V at -6 mA from 4.5 V,
  // 35 mA continuous); QH' is a standard output, the default.
  outputDrive: (pad) => (SN74HC595_OUTPUTS.includes(pad) ? HC_BUS_OUTPUT : undefined),
  // The element's state dots (IC74HC595.ts `values`, Q0..Q7).
  onOutput: (element, pad, high) => {
    const i = SN74HC595_OUTPUTS.indexOf(pad);
    if (i < 0) return;
    const el = element as unknown as { values?: unknown };
    const values = Array.isArray(el.values) && el.values.length === 8 ? [...el.values] : [0, 0, 0, 0, 0, 0, 0, 0];
    values[i] = high ? 1 : 0;
    el.values = values;
  },
});

// ─── 7-segment display on a canvas with no board: lit by the circuit ────────

/**
 * With no board on the canvas the display is LED dies in the netlist, one per
 * segment of each digit (simulation/benchParts, and BENCH_MAPPERS in
 * componentToSpice), and a segment is lit while the solve puts a visible
 * current through its die: behind a row of switches, a gate or a counter,
 * whichever way its common is turned. With a board the solve has no such
 * branches and this writes nothing.
 *
 * Nor does it write for a display the netlist leaves out: one with no common
 * wired, and one with a chip's output on a pin (a decoder, a shift register),
 * which follows its pins through the handlers below, as with a board. Two
 * writers on one element would take turns: the pins light it at every edge
 * of the chip and this darkens it at every solve.
 */
function attachSevenSegmentToCircuit(element: HTMLElement, componentId: string): () => void {
  const colonKey = branchKey(sevenSegmentColonSource(componentId));
  // A die is an LED: one with nothing limiting its current (a segment wired
  // straight across the supply) burns, and takes the display with it, as a
  // single LED does. Said once; the canvas then shows the part burnt and the
  // solver opens it until the next Run.
  let burnt = false;
  /** Take the display from the pins, or give it back: what they say now. */
  const own = (s: SevenSegState, owner: SevenSegState['owner']) => {
    if (s.owner === owner) return;
    const was = s.owner;
    s.owner = owner;
    // On a board's clock: no light is integrated while another owner shows
    // the display, and the pins start a fresh window when they get it back.
    if (owner === 'pins') s.persistence?.restart();
    else s.persistence?.stop();
    if (owner !== 'pins') {
      // A write the pins left waiting must not land over the new owner's.
      if (s.flushTimer !== null) clearTimeout(s.flushTimer);
      s.flushTimer = null;
      return;
    }
    // Back to the pins from the circuit: every enabled digit shows the
    // segment levels they hold, the others nothing. From the engine the
    // element is left as it painted it, until a pin moves.
    if (was !== 'circuit') return;
    show7SegLive(element, s);
    if (s.colon !== null) (element as unknown as { colonValue: boolean }).colonValue = s.colon;
  };
  const update = () => {
    const sim = useSimulatorStore.getState();
    const s = get7SegState(element);
    if (sim.boards.length > 0) return own(s, 'pins');
    // A canvas the digital engine evaluates (a counter of flip-flops and its
    // display) has no solve to read: the engine paints the display itself,
    // by the rule its LEDs follow (enginePaints).
    if (digitalEnginePaints()) return own(s, 'engine');
    // A display drawn with more digits than it has commons (five to eight)
    // shows on every digit what its one set of dies does.
    const wired = sevenSegmentWiredDigits(s.digits);
    const readings = Array.from({ length: wired }, (_, d) =>
      SEGMENT_NAMES.map((name) => solvedLedBranch(sevenSegmentSenseKey(componentId, d, name))),
    );
    const colon = solvedLedBranch(colonKey);
    // The netlist leaves the display out where its common is open and where
    // a chip's output is on one of its pins: there its pins decide.
    if (colon.kind === 'none' && readings.every((digit) => digit.every((r) => r.kind === 'none'))) {
      return own(s, 'pins');
    }
    own(s, 'circuit');
    // Compared with what the element shows, not only with what was written
    // last: the canvas re-applies the saved `values` (all dark) to the
    // element whenever one of the display's properties is edited.
    const shown = (element as unknown as { values?: unknown }).values;
    let changed = !Array.isArray(shown) || shown.length !== s.digits * SEGMENT_NAMES.length;
    for (let d = 0; d < s.digits; d++) {
      for (let i = 0; i < SEGMENT_NAMES.length; i++) {
        const r = readings[wired === 1 ? 0 : d]![i]!;
        // No stable current, or a destructive one: nothing limits it.
        if ((r.kind === 'unstable' || r.kind === 'over') && !burnt) {
          burnt = true;
          reportLedBurnout(
            componentId,
            r.kind === 'over' ? r.current : Infinity,
            `7-segment display's segment ${SEGMENT_NAMES[i]}`,
          );
        }
        const now = r.kind === 'lit' && r.brightness * LED_RATED_MAX_A >= SEGMENT_LIT_A ? 1 : 0;
        if (s.digitValues[d][i] !== now) {
          s.digitValues[d][i] = now;
          changed = true;
        } else if (!changed && ((shown as unknown[])[d * SEGMENT_NAMES.length + i] ? 1 : 0) !== now) {
          changed = true;
        }
      }
    }
    if (changed) flush7SegValues(element);
    if (colon.kind !== 'none') {
      const el = element as unknown as { colon: boolean; colonValue: boolean };
      el.colon = true;
      el.colonValue = colon.kind === 'lit' && colon.brightness * LED_RATED_MAX_A >= SEGMENT_LIT_A;
    }
  };
  const unsubscribe = useElectricalStore.subscribe((state, prev) => {
    if (
      state.branchCurrents !== prev.branchCurrents ||
      state.timeWaveforms !== prev.timeWaveforms ||
      state.window !== prev.window
    ) {
      update();
    }
  });
  // The canvas changes hands with no solve published: a flip-flop put on it
  // gives it to the engine, a board takes it from both.
  const unsubscribeCanvas = useSimulatorStore.subscribe((state, prev) => {
    if (state.components !== prev.components || state.boards !== prev.boards) update();
  });
  update();
  return () => {
    unsubscribe();
    unsubscribeCanvas();
  };
}

// ─── 7-segment display (direct-drive, when connected directly to Arduino) ────

PartSimulationRegistry.register('7segment', {
  attachEvents: (element, simulator, getArduinoPinHelper, componentId, getPinResolver) => {
    const pinManager = (simulator as { pinManager?: DisplayPinChannels } | null)?.pinManager;
    if (!pinManager) return attachSevenSegmentToCircuit(element, componentId);

    const unsubscribers: (() => void)[] = [];
    // Whatever clock an earlier attach left goes first: the pins are seeded
    // below at once, so the display shows their levels before a window closes.
    unbindSevenSegClock(element);
    sevenSegPinAttaches.set(element, (sevenSegPinAttaches.get(element) ?? 0) + 1);
    unsubscribers.push(() => {
      const n = (sevenSegPinAttaches.get(element) ?? 1) - 1;
      if (n > 0) sevenSegPinAttaches.set(element, n);
      else sevenSegPinAttaches.delete(element);
    });
    const s = get7SegState(element);
    // First, so that who owns the display is known before the pins are
    // seeded below: where the solve or the engine shows it, their levels are
    // recorded and not written.
    unsubscribers.push(attachSevenSegmentToCircuit(element, componentId));

    // DynamicComponent hands a resolver for every pin; harnesses without one
    // go to the board's pin manager directly.
    const useResolver = typeof getPinResolver === 'function';
    const canvas = useSimulatorStore.getState();

    /**
     * What a display pin carries, `traced` being the pin the wire walk finds
     * driving it (a board pad, a chip's output, or null for none); null when
     * nothing can be followed. A pin behind a transistor switch follows the
     * base's drive through the switch, a pin on a board pad (on its node, or
     * across resistors) the pad's drive, open while the guest does not drive
     * it, and any other its resolver.
     */
    const feedOf = (pinName: string, traced: number | null): PinFeed | null => {
      const onPin = traced !== null && traced >= 0;
      const onBoard = onPin && !isSyntheticChipPin(traced!);
      if (onPin) {
        // The trace reaches a switch's base through the transistor's C-B shortcut.
        const sw = displayPinSwitch(canvas, componentId, pinName);
        if (sw) {
          const base = levelFeed(pinManager, traced!);
          return switchFeed(sw, onBoard ? padFeed(pinManager, traced!, base) : base);
        }
      }
      let level: PinFeed | null = null;
      if (useResolver) {
        const resolver: PinResolver | null = getPinResolver!(pinName);
        if (resolver) level = resolverFeed(resolver);
      } else if (onPin) {
        level = levelFeed(pinManager, traced!);
      }
      if (!level) return null;
      // Beyond a transistor the pad drives the base, not this pin.
      return onBoard && !crossesActiveDevice(canvas, componentId, pinName) ? padFeed(pinManager, traced!, level) : level;
    };
    /**
     * Apply what a feed says now, and at every notice of a change. One edge
     * can come on two channels (a pad's drive and its level): applying the
     * same level twice changes nothing.
     */
    const follow = (feed: PinFeed, apply: (state: PinState) => void) => {
      apply(feed.read());
      unsubscribers.push(feed.watch(() => apply(feed.read())));
    };

    // Which digit-select pins this display exposes, and what each is wired
    // to. A digit is selected on LOW for a common cathode and on HIGH for a
    // common anode (digitSelected), read at every edge like the segments'
    // rule.
    //
    // A select pin the trace answers with no driver for is not followed: null
    // (nothing wired) or a negative number (a supply rail, GND or VCC alike:
    // the trace cannot tell them apart). DynamicComponent hands a resolver for
    // every pin, wired or not, and that resolver reads such a pin FLOATING or
    // LOW whatever rail it is on, which would deselect a display whose common
    // is on a rail (one a 74HC595 drives, say). A pin tied to a rail keeps its
    // digit selected (the common is connected); a display with no driven
    // select pin at all selects every digit (below).
    const digitPinNames: string[] = s.digits === 1
      ? ['COM.1', 'COM.2']                                       // 1-digit: both COM pins map to digit 0
      : Array.from({ length: s.digits }, (_, i) => `DIG${i + 1}`); // 2/3/4-digit: DIG1..DIGn
    let digitPinsWired = 0;
    const railTied = new Set<number>();
    const selects: Array<{ digitIdx: number; feed: PinFeed }> = [];
    for (let d = 0; d < digitPinNames.length; d++) {
      const pinName = digitPinNames[d];
      const digitIdx = s.digits === 1 ? 0 : d;
      const traced = getArduinoPinHelper(pinName);
      if (traced === null) continue; // open: no driver
      if (traced < 0) {
        // On a supply rail: always enabled, nothing to follow.
        digitPinsWired++;
        railTied.add(digitIdx);
        continue;
      }
      const feed = feedOf(pinName, traced);
      if (!feed) continue;
      digitPinsWired++;
      selects.push({ digitIdx, feed });
    }
    // Each digit as its wiring says now (the state outlives every attach): no
    // select pin driven or tied means direct drive, every digit selected so
    // segment writes show at once; otherwise a digit whose common is on a rail
    // and that nothing else selects is lit for good, one a driven pin selects
    // follows that pin (seeded below), and one whose common is not wired at
    // all carries no current and is dark.
    const followed = new Set(selects.map((sel) => sel.digitIdx));
    let blanked = false;
    for (let d = 0; d < s.digits; d++) {
      if (followed.has(d) && digitPinsWired > 0) continue;
      const on = digitPinsWired === 0 || railTied.has(d);
      s.digitEnabled[d] = on;
      if (!on && s.digitValues[d].some(Boolean)) {
        s.digitValues[d] = [0, 0, 0, 0, 0, 0, 0, 0];
        blanked = true;
      }
    }
    if (blanked && s.owner === 'pins') flush7SegValues(element);
    for (const { digitIdx, feed } of selects) {
      follow(feed, (state) => handle7SegDigit(element, digitIdx, digitSelected(element, state)));
    }

    // Subscribe to A-G + DP segment pins. Lit on HIGH, or on LOW for a
    // common anode (segmentLit), read at every edge so a change of the
    // property takes effect at the next one.
    for (let i = 0; i < SEGMENT_NAMES.length; i++) {
      const feed = feedOf(SEGMENT_NAMES[i], getArduinoPinHelper(SEGMENT_NAMES[i]));
      if (feed) follow(feed, (state) => handle7SegSegment(element, i, segmentLit(element, state)));
    }

    // CLN (colon, clock-style displays): drives the element's colonValue.
    // Also flip `colon` on so the two dots render at all — wokwi-7segment
    // hides them unless clock mode is enabled, and a wired CLN pin is the
    // clearest signal the user wants a clock face. The colon dots share the
    // display's common, so they light on the same level as a segment.
    {
      const setColon = (state: boolean) => {
        s.colon = state;
        // The circuit and the engine light the colon themselves.
        if (s.owner !== 'pins') return;
        const el = element as unknown as { colon: boolean; colonValue: boolean };
        el.colon = true;
        el.colonValue = state;
      };
      const feed = feedOf('CLN', getArduinoPinHelper('CLN'));
      if (feed) follow(feed, (state) => setColon(segmentLit(element, state)));
    }

    // On a board with a guest clock the segments show what the eye sees of
    // them over a window of that clock (persistence of vision), so a state
    // that lasts no time, or microseconds, never shows. Bound after the seed:
    // the display shows the levels it was attached with until a window closes.
    const board = readSevenSegClock(simulator);
    if (board) unsubscribers.push(bindSevenSegClock(element, board));

    let detached = false;
    return () => {
      if (detached) return;
      detached = true;
      unsubscribers.forEach((u) => u());
    };
  },
  // The canvas echoes every board pin wired straight to the display by name.
  // A display attached to the board's pins (above) follows those pins itself,
  // so the echo only matters where attachEvents found no pin manager.
  onPinStateChange: (pinName: string, state: boolean, element: HTMLElement) => {
    // Applied twice, the echo's fallback below would select digit 0 whenever
    // a segment moved with no digit selected (the blanking between digits of
    // a multiplexed display), and digit 0 would show every other digit.
    if (sevenSegPinAttaches.has(element)) return;
    const upper = pinName.toUpperCase();
    const segIdx = SEGMENT_INDEX[upper];
    if (segIdx !== undefined) {
      // A select pin the echo does not report (a common on a rail or left
      // open) never selects a digit here: fall back to direct drive and
      // make sure digit 0 is selected.
      const s = get7SegState(element);
      if (!s.digitEnabled.some(Boolean)) s.digitEnabled[0] = true;
      handle7SegSegment(element, segIdx, segmentLit(element, state));
      return;
    }
    if (upper === 'COM.1' || upper === 'COM.2') {
      handle7SegDigit(element, 0, digitSelected(element, state));
      return;
    }
    if (upper === 'CLN') {
      const el = element as unknown as { colon: boolean; colonValue: boolean };
      el.colon = true;
      el.colonValue = segmentLit(element, state);
      return;
    }
    const dm = upper.match(/^DIG(\d+)$/);
    if (dm) {
      handle7SegDigit(element, parseInt(dm[1], 10) - 1, digitSelected(element, state));
    }
  },
});
