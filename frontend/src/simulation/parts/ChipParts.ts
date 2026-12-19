/**
 * ChipParts.ts — Simulation logic for complex IC chips
 *
 * Implements:
 *  - 74HC595 8-bit Serial-to-Parallel Shift Register (a chip-backed part)
 *  - wokwi-7segment display (direct drive, or any chip output on its pins),
 *    common cathode (lit on HIGH) or common anode (lit on LOW)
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

/**
 * Per-element multiplexing state for 7-segment displays.
 *
 * wokwi-7segment exposes either COM.1/COM.2 (for digits=1 — same physical
 * cathode, two pin positions) or DIG1..DIGn (for digits=2/3/4). Code that
 * lights more than one digit via multiplexing rapidly toggles the digit-
 * select pin while writing different segment patterns. We capture this:
 *
 *  - segments[] holds the live Arduino-driven segment pin states (A-G+DP).
 *  - digitEnabled[d] tracks whether the d-th digit-select pin is HIGH.
 *  - digitValues[d][seg] is the LATCHED state of that digit's segments —
 *    updated continuously while digitEnabled[d] is true, frozen otherwise.
 *
 * The wokwi-7segment element renders `values` as a flat array of length
 * `digits*8` (indices d*8..d*8+7 are digit d's A..DP). We rebuild that
 * flat array from digitValues on every update.
 *
 * Polarity convention: digit pin HIGH = digit enabled. Matches the
 * transistor-driver pattern most multiplex code uses (Arduino HIGH →
 * transistor on → COM line pulled low → common-cathode digit lit). For
 * direct common-cathode without a transistor (active-low COM), users
 * should add a transistor — that's the wiring this simulator models.
 *
 * Fallback: if NO digit-select pin is wired to an Arduino pin (pure
 * direct-drive single display, common cathode tied to GND), we default
 * all digits to enabled so segment writes propagate immediately. That
 * preserves the pre-multiplex-aware behaviour for the simplest case.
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

/**
 * Whether the display is common anode (its `common` property): the common
 * pins go to the supply and a segment lights while its pin is LOW, which is
 * what an active-low driver puts out (a 74LS47, a GPIO sinking the segment).
 * Anything else is common cathode, the default and every project saved before
 * the property: a segment lights while its pin is HIGH.
 *
 * The digit-select pins keep their rule in both modes (HIGH = enabled): a
 * common anode's digit is lit while its common pin is at the supply.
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

function handle7SegSegment(element: HTMLElement, segIdx: number, state: boolean) {
  const s = get7SegState(element);
  s.segments[segIdx] = state ? 1 : 0;
  if (s.owner !== 'pins') return;
  // Mirror into every currently-enabled digit's latched slot, so multiplex
  // sequences that change segments WHILE a digit is enabled keep working.
  let any = false;
  for (let d = 0; d < s.digits; d++) {
    if (s.digitEnabled[d]) {
      s.digitValues[d][segIdx] = s.segments[segIdx];
      any = true;
    }
  }
  if (any) flush7SegValues(element);
}

function handle7SegDigit(element: HTMLElement, digitIdx: number, state: boolean) {
  const s = get7SegState(element);
  if (digitIdx < 0 || digitIdx >= s.digits) return;
  const wasEnabled = s.digitEnabled[digitIdx];
  s.digitEnabled[digitIdx] = state;
  if (s.owner !== 'pins') return;
  // On LOW->HIGH transition, latch the live segments into this digit's slot
  // so the very first frame this digit is enabled reflects the current
  // Arduino-driven pattern. Without this, multiplex code that sets segments
  // BEFORE toggling the digit pin would miss the first refresh and render
  // a stale value for one cycle.
  if (!wasEnabled && state) {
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
    for (let d = 0; d < s.digits; d++) {
      s.digitValues[d] = s.digitEnabled[d] ? [...s.segments] : [0, 0, 0, 0, 0, 0, 0, 0];
    }
    flush7SegValues(element);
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
    const pinManager = (simulator as any).pinManager;
    if (!pinManager) return attachSevenSegmentToCircuit(element, componentId);

    const unsubscribers: (() => void)[] = [];
    const s = get7SegState(element);
    // First, so that who owns the display is known before the pins are
    // seeded below: where the solve or the engine shows it, their levels are
    // recorded and not written.
    unsubscribers.push(attachSevenSegmentToCircuit(element, componentId));

    // Phase 5 migration of the mixed-mode simulator project: prefer the
    // PinResolver path so digit-select pins driven through a BJT (the
    // classic multiplexed 7-segment topology) get SPICE-aware HIGH/LOW
    // detection instead of relying on the `[C, B]` PASSIVE_PIN_PAIRS
    // shortcut.  Falls back to direct pinManager + getArduinoPinHelper
    // for harnesses or builds without Phase 0.
    const useResolver = typeof getPinResolver === 'function';

    // Figure out which digit-select pins this display exposes and subscribe
    // to whichever ones something DRIVES. Polarity: HIGH = digit enabled.
    //
    // A select pin the trace answers with no driver for is skipped before a
    // resolver is built for it: null (nothing wired) or a negative number (a
    // supply rail, GND or VCC alike). DynamicComponent hands a resolver for
    // every pin, wired or not, and that resolver reads such a pin FLOATING or
    // LOW, which disabled the digit: a single display driven by a 74HC595
    // (or any part other than a board) stayed dark with its COM on GND or
    // left open, and so did a common anode with its COM on the 5 V rail. A
    // pin tied to a rail keeps its digit lit (the common is connected); a
    // display with no driven select pin at all lights every digit (below).
    const digitPinNames: string[] = s.digits === 1
      ? ['COM.1', 'COM.2']                                       // 1-digit: both COM pins map to digit 0
      : Array.from({ length: s.digits }, (_, i) => `DIG${i + 1}`); // 2/3/4-digit: DIG1..DIGn
    let digitPinsWired = 0;
    const driven = new Set<number>();
    const railTied = new Set<number>();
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
      if (useResolver) {
        const resolver = getPinResolver!(pinName);
        if (!resolver) continue;
        digitPinsWired++;
        driven.add(digitIdx);
        // Seed initial state — important when the wire is already
        // settled at sim start (e.g. examples that hard-wire a COM to GND).
        handle7SegDigit(element, digitIdx, resolver.getCurrentState() === 'HIGH');
        unsubscribers.push(
          resolver.onChange((state) => {
            handle7SegDigit(element, digitIdx, state === 'HIGH');
          }),
        );
      } else {
        digitPinsWired++;
        driven.add(digitIdx);
        unsubscribers.push(
          pinManager.onPinChange(traced, (_: number, state: boolean) => {
            handle7SegDigit(element, digitIdx, state);
          }),
        );
      }
    }
    // A digit whose common is on a rail and that nothing else selects is lit
    // for good. One a driven pin also selects follows that pin.
    for (const d of railTied) {
      if (!driven.has(d)) s.digitEnabled[d] = true;
    }
    // No digit-select pin driven or tied → direct drive (a common left open,
    // or a single display being lit unconditionally). Enable every digit so
    // segment writes propagate immediately.
    if (digitPinsWired === 0) {
      for (let d = 0; d < s.digits; d++) s.digitEnabled[d] = true;
    }

    // Subscribe to A-G + DP segment pins. Lit on HIGH, or on LOW for a
    // common anode (segmentLit), read at every edge so a change of the
    // property takes effect at the next one.
    for (let i = 0; i < SEGMENT_NAMES.length; i++) {
      const seg = SEGMENT_NAMES[i];
      if (useResolver) {
        const resolver = getPinResolver!(seg);
        if (!resolver) continue;
        handle7SegSegment(element, i, segmentLit(element, resolver.getCurrentState()));
        unsubscribers.push(
          resolver.onChange((state) => {
            handle7SegSegment(element, i, segmentLit(element, state));
          }),
        );
      } else {
        const arduinoPin = getArduinoPinHelper(seg);
        if (arduinoPin === null) continue;
        unsubscribers.push(
          pinManager.onPinChange(arduinoPin, (_: number, state: boolean) => {
            handle7SegSegment(element, i, segmentLit(element, state));
          }),
        );
      }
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
      if (useResolver) {
        const resolver = getPinResolver!('CLN');
        if (resolver) {
          setColon(segmentLit(element, resolver.getCurrentState()));
          unsubscribers.push(resolver.onChange((state) => setColon(segmentLit(element, state))));
        }
      } else {
        const arduinoPin = getArduinoPinHelper('CLN');
        if (arduinoPin !== null) {
          unsubscribers.push(
            pinManager.onPinChange(arduinoPin, (_: number, state: boolean) =>
              setColon(segmentLit(element, state)),
            ),
          );
        }
      }
    }

    return () => unsubscribers.forEach((u) => u());
  },
  // Called by SimulatorCanvas for boards without a local simulator (e.g.
  // ESP32 via QEMU backend). Dispatch by pin name.
  onPinStateChange: (pinName: string, state: boolean, element: HTMLElement) => {
    const upper = pinName.toUpperCase();
    const segIdx = SEGMENT_INDEX[upper];
    if (segIdx !== undefined) {
      // For the QEMU path we don't see the digit-select pins, so fall back
      // to legacy direct-drive: ensure digit 0 is enabled.
      const s = get7SegState(element);
      if (!s.digitEnabled.some(Boolean)) s.digitEnabled[0] = true;
      handle7SegSegment(element, segIdx, segmentLit(element, state));
      return;
    }
    if (upper === 'COM.1' || upper === 'COM.2') {
      handle7SegDigit(element, 0, state);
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
      handle7SegDigit(element, parseInt(dm[1], 10) - 1, state);
    }
  },
});
