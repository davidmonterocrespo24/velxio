/**
 * connectAnalogInputsToMcu — bridge SPICE node voltages to MCU ADCs.
 *
 * Subscribes to the electrical store and injects voltages into the
 * running MCU sims (AVR / RP2040 / ESP32 / STM32) so that `analogRead`
 * in user sketches returns physically-correct values.
 *
 * Solver-agnostic by design: this module knows ONLY the electrical
 * store shape (`nodeVoltages`, `pinNetMap`, `timeWaveforms`) — it
 * doesn't care which solver produced them.  Replacing
 * CircuitScheduler with the CircuitSimulationService doesn't touch
 * this file.
 *
 * Four paths:
 *   • DC (.op): scalar `setAdcVoltage(sim, gpioPin, v)` per channel.
 *   • AC (.tran), AVR/RP2040: patch `onADCRead` so every analogRead
 *     samples the per-net waveform at the *exact wall-clock time*
 *     of the read.  Eliminates aliasing.
 *   • AC (.tran), ESP32 and STM32: push what repeats of the waveform,
 *     at even steps, to the engine via `setAdcWaveform`, which
 *     interpolates on its own clock.
 *   • A step, ESP32 and STM32: a scalar that follows the curve until it
 *     ends (the one-shot feed). AVR/RP2040 read a step through their hooks.
 *
 * A step (`stepWaveforms`, a one-shot capture: what the circuit does once
 * from a pad edge on, from the state it was in then) is read at the time
 * since the edge, on the board's own clock when the edge was that board's:
 * by the AVR/RP2040 hooks at each conversion, and on the boards whose ADC
 * voltages the bridge sets (the ESP32 family and the STM32 boards) as a scalar that follows the
 * curve, every ONE_SHOT_FEED_MS, until it ends. Replayed modulo its length it
 * was a sawtooth, and pushed to the ESP32 engines it would loop. Past its end
 * the circuit is at the operating point the scalar fields hold, which is what
 * every ADC reads from then on; held at the last sample, a step that ended
 * before the circuit settled stayed there for good (velxio/velxio-prod#153).
 *
 * Some pads are a part's to set and not the circuit's, and all four paths
 * leave those to the part:
 *   • an owned pad (`partPinOwnership`): the part models its OWN output and
 *     drives the pin too, exactly as on the digital side (a pulse sensor's
 *     PPG waveform);
 *   • a pad on a net nothing drives (`sourcedNets`): a part with no SPICE
 *     model that only writes the channel (a joystick's axis, the AOUT of a
 *     gas sensor) does not claim the pad and puts no element on its net,
 *     which solves at the 0 V of its pull-down;
 *   • a pad a chip of this tab holds at a voltage (`chipPadVolts`): the
 *     netlist has no card for it there either, whatever else is on the net.
 * The three paths that push a voltage skip such a pad: the scalar injection,
 * the waveform push and the one-shot feed. Only the scalar one puts a chip's
 * own voltage back, which a chip writes once. The AVR/RP2040 hooks do not sample
 * the circuit for it: a conversion reads the channel as it stands, which is
 * what the part wrote if it writes one, on either input of a differential
 * pair. While they did sample it, a sketch read the part until the store held
 * a capture and the solved volts of the part's net from then on: after a pad
 * edge (a step), and with any deck solved as a transient, whose window
 * repeats (a source that moves by itself, a canvas that stores energy once a
 * pin drives it, a net the scope watches).
 * `sourcedNets` cannot stand in for ownership: the moment the user draws the
 * wires the part needs, the net is component-backed and solves at whatever
 * the passives say, which for an unmodelled sensor output is a phantom 0 V
 * that stomps the part on every solve.
 *
 * The volts of a pad that the program reads just after it moved another pin
 * of its board come from the read-back while it has them (readBack/): all four
 * paths leave it alone, and a conversion of it waits for no solve.
 *
 * A pad that was fed, here or by such a part, and nothing drives any more (its
 * wire was deleted, or moved to another pad) loses its voltage once, after a
 * solve that no longer has it (`clearAdcVoltage`; see releasedPads.ts).
 *
 * A pad on one wire with an analog output of its own board (a DAC that a
 * sketch reads back, or the output's own pad) is not fed at all while nothing
 * loads that output: a voltage from here is the one it had some solves ago,
 * and the engine has the one it has at the conversion (`followAnalogOutput`).
 *
 * Extracted from the legacy `subscribeToStore.ts::wireElectricalSolver`
 * during Phase 1c step C of the mixed-mode migration.
 */
import {
  useSimulatorStore,
  getBoardSimulator,
} from '../../store/useSimulatorStore';
import { useElectricalStore } from '../../store/useElectricalStore';
import { analogRailVolts, setAdcVoltage } from '../parts/partUtils';
import type { PinManager } from '../PinManager';
import { isPartOwnedPin } from '../partPinOwnership';
import { isServedPad, onPadsGivenBack } from '../readBack/servedPads';
import { heldPadVolts } from '../customChips/chipPadVolts';
import { FedPads, hasVoltages, undrivenPads } from './releasedPads';
import { forgetSolveFedPads, recordSolveFedPads } from './solveFedAdcPads';
import { EDGE_SOLVE_HOLD_MAX_MS, edgeSolvePending, whenEdgeSolvesSettle } from './edgeSolveHold';
import { isStm32BoardKind, type BoardKind } from '../../types/board';
import { pinNameToArduinoPin } from './collectPinStates';
import { interpolateAt, readSpan, sampleEvenly } from './waveformStats';
import { boardPinToNumber } from '../../utils/boardPinMapping';
import { getProBoard } from '../../lib/proBoardRegistry';
import { guestMsOf } from './guestClock';
import { sanitizeSpiceId } from './NetlistBuilder';
import { boardPinGroupFor } from './boardPinGroups';
import { dacUnloaded } from './dacOutput';
import type { TimeWaveforms } from './types';

/** How often a one-shot capture is fed to an ADC this module does not hook. */
const ONE_SHOT_FEED_MS = 10;

/** The steps a waveform is pushed in, at least. An edge of a square wave takes one: 10 us at 50 Hz, as a conversion does. */
const WAVEFORM_STEPS = 4096;

/** The codes of a net's samples, kept with them: the boards change with every line that a program prints, and every change pushes the waveforms again. */
const waveformCodes = new WeakMap<readonly number[], Uint16Array>();

/**
 * Seconds since a one-shot capture began, for `boardId`: on the board's own
 * clock when the capture began at an edge of that board and the engine keeps
 * a clock, on the wall clock otherwise. Never negative (a board reset puts
 * its clock behind the edge; the capture's first sample is then the answer).
 */
export function oneShotElapsedS(
  oneShot: NonNullable<TimeWaveforms['oneShot']>,
  boardId: string,
  sim: unknown,
): number {
  const began = oneShot.guestMs?.[boardId];
  const guest = began !== undefined ? guestMsOf(sim) : null;
  const ms = guest !== null && began !== undefined ? guest - began : performance.now() - oneShot.wallMs;
  return Math.max(0, ms / 1000);
}

// Which Arduino-style pin name maps to which ADC channel, per board.
function adcRange(
  prefix: string,
  start: number,
  count: number,
  firstChannel = 0,
): Array<{ pinName: string; channel: number }> {
  return Array.from({ length: count }, (_, i) => ({
    pinName: `${prefix}${start + i}`,
    channel: firstChannel + i,
  }));
}

/** An explicit GPIO list in channel order, like the classic ESP32's ADC2. */
function adcList(
  prefix: string,
  gpios: readonly number[],
  firstChannel: number,
): Array<{ pinName: string; channel: number }> {
  return gpios.map((gpio, i) => ({ pinName: `${prefix}${gpio}`, channel: firstChannel + i }));
}

/** Classic ESP32 ADC1 channel -> GPIO (soc/esp32/include/soc/adc_channel.h). */
const ESP32_ADC1_GPIOS = [36, 37, 38, 39, 32, 33, 34, 35] as const;
/** Classic ESP32 ADC2 channel -> GPIO (soc/esp32/include/soc/adc_channel.h). */
const ESP32_ADC2_GPIOS = [4, 0, 2, 15, 13, 12, 14, 27, 25, 26] as const;
/**
 * Two ADC1 pads the devkits silk by their function, not their GPIO:
 * SENSOR_VP is GPIO36 (ADC1 channel 0, the core's A0) and SENSOR_VN is
 * GPIO39 (ADC1 channel 3) — ESP32 datasheet, ESP32-DevKitC header J2.
 */
const ESP32_ADC1_SILK = [
  { pinName: 'VP', channel: 0 },
  { pinName: 'VN', channel: 3 },
] as const;

/**
 * A classic ESP32 board's ADC pads: both units by GPIO number (with the
 * board's GPIO prefix) in the chip's channel order, and the VP / VN silk
 * names on a board that breaks those pads out under them. The feed looks a
 * pad up by the exact name its wire carries, so a board whose pads are
 * called 'VP'/'VN' needs those names here: listed as '36'/'39' only, a
 * divider on VP never reached analogRead (velxio/velxio-prod#171).
 */
function classicEsp32Adc(prefix: string, silk: boolean): Array<{ pinName: string; channel: number }> {
  return [
    ...adcList(prefix, ESP32_ADC1_GPIOS, 0),
    ...(silk ? ESP32_ADC1_SILK.map((e) => ({ ...e })) : []),
    ...adcList(prefix, ESP32_ADC2_GPIOS, 10),
  ];
}

const ADC_6CH = adcRange('A', 0, 6);
const ADC_8CH = adcRange('A', 0, 8);
const ADC_16CH = adcRange('A', 0, 16);

/**
 * Which pin names on each board are ADC inputs.
 *
 * Exported because the scope's probe resolver needs the same answer: an
 * analogRead pin carries a VOLTAGE, so a wire landing on it must be plotted as
 * an analog trace, not as the logic level its Arduino pin number would suggest
 * (A0 is pin 14 on an Uno, and a square wave of a divider tap is nonsense).
 * One table, so the two cannot drift.
 */
export const ADC_PIN_MAP: Partial<Record<BoardKind, Array<{ pinName: string; channel: number }>>> = {
  // AVR
  'arduino-uno': ADC_6CH,
  'arduino-nano': ADC_8CH,
  'arduino-mega': ADC_16CH,
  // ATtiny85: ADC channels live on PORTB pins, not on A0..An.
  // Wires reference the chip's own pin names (PB5/PB2/PB4/PB3).
  //   PB5 -> ADC0  PB2 -> ADC1  PB4 -> ADC2  PB3 -> ADC3
  attiny85: [
    { pinName: 'PB5', channel: 0 },
    { pinName: 'PB2', channel: 1 },
    { pinName: 'PB4', channel: 2 },
    { pinName: 'PB3', channel: 3 },
  ],

  // RP2040
  'raspberry-pi-pico': [
    { pinName: 'GP26', channel: 0 },
    { pinName: 'GP27', channel: 1 },
    { pinName: 'GP28', channel: 2 },
    { pinName: 'GP29', channel: 3 },
  ],
  'pi-pico-w': [
    { pinName: 'GP26', channel: 0 },
    { pinName: 'GP27', channel: 1 },
    { pinName: 'GP28', channel: 2 },
    { pinName: 'GP29', channel: 3 },
  ],

  // ESP32 — pinNames here are lookup keys into pinNetMap, so they MUST be
  // the boards' REAL silkscreen names. The old 'GPIO32'-style keys never
  // matched the bare-number pin names actual wires carry ('34', '4', 'A0'),
  // so the SPICE->ADC path silently skipped every esp32-family pin
  // (2026-07 emulation-gaps audit; divider circuits read 0 forever).
  // Both ADC units. ADC2 (GPIO4/0/2/15/13/12/14/27/25/26 = ch0-9) is listed
  // at channel 10 + ch, the second-unit convention the S3 entry below already
  // used; the bridges turn it into their engine's own addressing. Until
  // 2026-10-29 only ADC1 was here, so a solve never reached an ADC2 pin: a pH
  // probe on GPIO27 and an NTC on GPIO26 read 0.0 and -90 C in a user project.
  // The DevKit V1, the DevKitC V4 and the LOLIN32 Lite break GPIO36/39 out
  // as VP/VN; the ESP32-CAM does not break them out at all.
  esp32: classicEsp32Adc('', true),
  'esp32-devkit-c-v4': classicEsp32Adc('', true),
  'esp32-cam': classicEsp32Adc('', false),
  'wemos-lolin32-lite': classicEsp32Adc('GPIO', true),
  // S3: ADC1 GPIO1-10 (ch0-9) and ADC2 GPIO11-20 (10 + ch0-9).
  'esp32-s3': [...adcRange('', 1, 10), ...adcRange('', 11, 10, 10)],
  'xiao-esp32-s3': adcRange('D', 0, 9),
  'arduino-nano-esp32': adcRange('A', 0, 8),
  'esp32-c3': adcRange('', 0, 6),
  'xiao-esp32-c3': adcRange('D', 0, 4),
  'aitewinrobot-esp32c3-supermini': adcRange('', 0, 6),
};

function avrPinFromName(_name: string, channel: number): number {
  return 14 + channel;
}
/** The Mega's A0-A15 are pins 54-69: 14 + channel stopped at A7 (pin 21). */
function megaPinFromName(_name: string, channel: number): number {
  return 54 + channel;
}

/**
 * The pad an AVR board's ADC takes its external reference from: with
 * analogReference(EXTERNAL) (REFS = 00) a conversion is VIN * 1024 / V(AREF)
 * (ATmega328P datasheet, sections 24.5.2 and 24.7). avr8js reads it from its
 * `aref` field, which nothing set, so every EXTERNAL conversion divided by
 * 5 V (velxio/velxio-prod#154). A board absent here keeps the 5 V default.
 */
const ADC_REFERENCE_PAD: Partial<Record<BoardKind, string>> = {
  'arduino-uno': 'AREF',
  'arduino-nano': 'AREF',
  'arduino-mega': 'AREF',
};

/** The ADC reference never reads below this (the datasheet's VREF floor is 1.0 V): no division by zero. */
const MIN_AREF_V = 1e-3;
function gpioPinFromName(name: string, _channel: number): number {
  const m = name.match(/(\d+)$/);
  return m ? parseInt(m[1], 10) : -1;
}

const ADC_PIN_TO_GPIO: Partial<Record<BoardKind, (pinName: string, channel: number) => number>> = {
  'arduino-uno': avrPinFromName,
  'arduino-nano': avrPinFromName,
  'arduino-mega': megaPinFromName,
  attiny85: avrPinFromName,

  'raspberry-pi-pico': gpioPinFromName,
  'pi-pico-w': gpioPinFromName,

  esp32: gpioPinFromName,
  'esp32-devkit-c-v4': gpioPinFromName,
  'esp32-cam': gpioPinFromName,
  'wemos-lolin32-lite': gpioPinFromName,
  'esp32-s3': gpioPinFromName,
  'xiao-esp32-s3': gpioPinFromName,
  'arduino-nano-esp32': avrPinFromName,
  'esp32-c3': gpioPinFromName,
  'xiao-esp32-c3': gpioPinFromName,
  'aitewinrobot-esp32c3-supermini': gpioPinFromName,
};

/**
 * The pads an STM32 board's ADC samples, by the names its wires carry: PA0 to
 * PA7, PB0, PB1 and PC0 to PC5 are channels 0 to 15 of ADC1 on every part these
 * boards have (the datasheets' pin tables; a board without one of the pads
 * never wires it). Apart from ADC_PIN_MAP, which is also what the scope takes
 * for a voltage: these are the pads of SPI1, USART2 and half the timers too
 * (see stm32ReadsVoltage in probeResolve.ts).
 */
const STM32_ADC_PADS = [...adcRange('PA', 0, 8), ...adcRange('PB', 0, 2, 8), ...adcRange('PC', 0, 6, 10)];

/**
 * Which pads on this board reach the ADC.
 *
 * ADC_PIN_MAP is keyed by the BoardKind union, so an overlay board — whose kind
 * is a runtime string, not a member of that union — could never appear in it
 * and was skipped outright. A board registered through proBoardRegistry
 * declares its own list instead (ProBoardDef.adcPins). Its list comes before
 * the STM32 one, so an overlay STM32 board can name the pads it repeats on a
 * second header ('PA0.1'), which the STM32 list does not.
 */
export function adcPinsFor(kind: BoardKind): Array<{ pinName: string; channel: number }> | undefined {
  return (
    ADC_PIN_MAP[kind] ??
    getProBoard(kind)?.adcPins ??
    (isStm32BoardKind(kind) ? STM32_ADC_PADS : undefined)
  );
}

/** Silkscreen name -> GPIO for the ADC injection. ESP32-family boards and the
 * STM32 ones go through the canonical boardPinToNumber table (nano-esp32 'A0'
 * -> GPIO1, xiao 'D1' -> GPIO2, bare '34' -> 34, ...); AVR/ATtiny/Pico keep their
 * legacy per-kind converters (their sims expect Arduino pin numbers, not
 * GPIOs — e.g. uno 'A0' -> 14). */
function gpioForBoardPin(kind: BoardKind, pinName: string, channel: number): number {
  if (kind === 'esp32' || kind.startsWith('esp32') || kind.startsWith('xiao-esp32')
      || kind === 'arduino-nano-esp32' || kind === 'wemos-lolin32-lite'
      || kind === 'aitewinrobot-esp32c3-supermini' || isStm32BoardKind(kind)) {
    const n = boardPinToNumber(kind, pinName);
    if (n != null && n >= 0) return n;
  }
  // An overlay board owns its pad->GPIO mapping (ProBoardDef.pinToNumber);
  // ADC_PIN_TO_GPIO cannot hold it for the same union reason as above.
  const proDef = getProBoard(kind);
  if (proDef?.pinToNumber) {
    const n = proDef.pinToNumber(pinName);
    if (n != null && n >= 0) return n;
  }
  const legacy = ADC_PIN_TO_GPIO[kind];
  return legacy ? legacy(pinName, channel) : -1;
}

/** Do the volts of a pad come from the read-back? It knows it by its pin, the ATtiny85's too. */
function isReadBack(board: { id: string; boardKind: BoardKind }, pinName: string): boolean {
  return isServedPad(board.id, pinNameToArduinoPin(pinName, board.boardKind));
}

/** The voltage a chip of this tab holds on the pad (chipPadVolts). */
function chipVolts(sim: object, pin: number): number | undefined {
  const { pinManager } = sim as { pinManager?: object };
  return pinManager ? heldPadVolts(pinManager, pin) : undefined;
}

/**
 * The nets that an analog output of the board holds with nothing on them that
 * loads it, with the output's pin.
 */
function freeOutputNets(board: { id: string; boardKind: BoardKind }, sim: object): Map<string, number> {
  const nets = new Map<string, number>();
  const { pinManager } = sim as { pinManager?: PinManager };
  const outputs = pinManager?.analogOutputPins?.() ?? [];
  if (outputs.length === 0) return nets;
  const { pinNetMap, branchCurrents } = useElectricalStore.getState();
  const { pinDrive } = boardPinGroupFor(board.boardKind);
  const prefix = `${board.id}:`;
  for (const [pad, net] of pinNetMap) {
    if (!pad.startsWith(prefix)) continue;
    const pinName = pad.slice(prefix.length);
    const gpio = boardPinToNumber(board.boardKind, pinName);
    if (gpio === null || !outputs.includes(gpio)) continue;
    // No current of its source yet: the deck of the solve was built before the output came on.
    const amps = branchCurrents[`v_${sanitizeSpiceId(board.id)}_${sanitizeSpiceId(pinName)}`.toLowerCase()];
    const { buffered } = pinManager!.getPinVolts(gpio)!;
    if (amps !== undefined && dacUnloaded(amps, pinDrive?.dac, buffered)) nets.set(net, gpio);
  }
  return nets;
}

/** Is the pad's voltage a part's to set, and not the circuit's? */
function isPartsPad(boardId: string, sim: object, pin: number): boolean {
  return isPartOwnedPin(boardId, pin) || chipVolts(sim, pin) !== undefined;
}

/**
 * Run a conversion now, or, while the solve answering an edge of `boardId`
 * is under way, hold the guest at it and run it once that solve is
 * published: the guest's clock has not moved, so it reads the step the edge
 * started at the time the conversion began, not the circuit as it was
 * before the edge (edgeSolveHold.ts, velxio/velxio-prod#299). An engine
 * that cannot be held converts at once, as before, and so does one that a
 * master on another board waits for.
 */
function convertWhenSolved(boardId: string, sim: unknown, convert: () => void): void {
  const holder = sim as { holdGuest?: (now: () => void) => () => void };
  if (!edgeSolvePending(boardId) || typeof holder.holdGuest !== 'function') {
    convert();
    return;
  }
  let done = false;
  const settle = () => {
    if (done) return;
    done = true;
    try {
      convert();
    } finally {
      release();
    }
  };
  const release = holder.holdGuest(settle);
  whenEdgeSolvesSettle(boardId, EDGE_SOLVE_HOLD_MAX_MS, settle);
}

export function connectAnalogInputsToMcu(): () => void {
  const patchedAdcs = new WeakSet<object>();
  const qemuWaveformChannels = new Set<string>();
  // Phase 1d #10 — warn-once set so ADC-clip messages don't spam the
  // console.  Key is `${boardId}:${pinName}`.
  const clipWarned = new Set<string>();
  let replayStartMs = 0;
  let replayEpochLatched = false;
  /** The pads whose ADC holds a voltage from here, or a part's. */
  const holding = new FedPads();
  /** The pads that read an analog output of their own board (followAnalogOutput). */
  const following = new WeakMap<object, ReadonlySet<number>>();

  /**
   * Does a real SPICE element drive `net`? A part with no SPICE model
   * (analog-joystick, sensor modules that inject directly) leaves its net an
   * auto pull-down, which solves to 0 V. The scalar injection used to stomp
   * the part's own setAdcVoltage() with that phantom 0 on every solve, and
   * the hooks and the waveform push during a capture: the part read dead no
   * matter what it wrote. A net that only an internal pull holds is not in
   * the set either (NetlistBuilder, step 5). An empty set (a store written
   * by hand) says nothing about its nets.
   */
  function isSourced(net: string): boolean {
    const { sourcedNets } = useElectricalStore.getState();
    return sourcedNets.size === 0 || sourcedNets.has(net);
  }

  function injectVoltagesIntoADC() {
    const { nodeVoltages, pinNetMap } = useElectricalStore.getState();
    const canvas = useSimulatorStore.getState();
    const solved = hasVoltages(nodeVoltages);
    for (const board of canvas.boards) {
      const adcPins = adcPinsFor(board.boardKind);
      if (!adcPins) continue;
      const sim = getBoardSimulator(board.id);
      if (!sim) continue;
      const vMax = board.boardKind.startsWith('esp32') ? 3.3 : 5.0;
      // The pads this pass writes: a part that writes the same pad steps back
      // while the solve feeds it (solveFedAdcPads.ts).
      const fed = new Set<number>();
      // The pads with a source on them, whatever its voltage came out as.
      const live = new Set<number>();
      // The others that are on a net, where a part may be writing them.
      const wired = new Set<number>();
      const outputs = freeOutputNets(board, sim);
      const follows = new Set<number>();
      following.set(sim, follows);
      for (const { pinName, channel } of adcPins) {
        const netName = pinNetMap.get(`${board.id}:${pinName}`);
        if (!netName) continue;
        const gpioPin = gpioForBoardPin(board.boardKind, pinName, channel);
        if (gpioPin < 0) continue;
        if (isReadBack(board, pinName)) {
          live.add(gpioPin);
          fed.add(gpioPin);
          continue;
        }
        // A chip holds the pad: its voltage, over a solve from before it did.
        const chip = chipVolts(sim, gpioPin);
        if (chip !== undefined) {
          if (setAdcVoltage(sim, gpioPin, Math.max(0, Math.min(chip, analogRailVolts(sim))))) fed.add(gpioPin);
          continue;
        }
        if (!isSourced(netName)) {
          wired.add(gpioPin);
          continue;
        }
        live.add(gpioPin);
        const output = isPartOwnedPin(board.id, gpioPin) ? undefined : outputs.get(netName);
        const follower = sim as { followAnalogOutput?: (pin: number, output: number) => boolean };
        if (output !== undefined && follower.followAnalogOutput?.(gpioPin, output)) {
          follows.add(gpioPin);
          fed.add(gpioPin);
          continue;
        }
        // Ground is the deck's reference: a solve has no voltage for it.
        const v = netName === '0' ? 0 : nodeVoltages[netName];
        if (v == null) continue;
        // A number the solver could not produce is not a voltage. ngspice
        // answers a transient step it cannot take with NaN for every node at
        // once, and NaN survives Math.max/Math.min unchanged — so the ADC
        // would read it as a conversion. Hold the last real one instead.
        // Same guard as the digital path (issue #333).
        if (!Number.isFinite(v)) continue;
        const clamped = Math.max(0, Math.min(vMax, v));
        // A part drives this channel itself — leave it alone (see above).
        if (isPartOwnedPin(board.id, gpioPin)) holding.add(sim, gpioPin);
        else if (setAdcVoltage(sim, gpioPin, clamped)) fed.add(gpioPin);
      }
      recordSolveFedPads(sim, fed);
      for (const gpio of fed) holding.add(sim, gpio);
      if (solved) {
        const gpioOf = (name: string): number => {
          const pad = adcPins.find(({ pinName }) => pinName === name);
          return pad ? gpioForBoardPin(board.boardKind, name, pad.channel) : -1;
        };
        const shim = sim as {
          hostsPart?: (componentId: string) => boolean;
          clearAdcVoltage?: (pin: number) => void;
        };
        const { nothingDrives, partWrites } = undrivenPads(
          board.id,
          gpioOf,
          pinNetMap,
          canvas,
          (id) => shim.hostsPart?.(id) ?? false,
        );
        for (const gpio of new Set([...holding.of(sim), ...wired])) {
          if (live.has(gpio)) continue;
          if (isPartsPad(board.id, sim, gpio) || partWrites(gpio)) holding.add(sim, gpio);
          else if (nothingDrives(gpio) && holding.delete(sim, gpio)) shim.clearAdcVoltage?.(gpio);
        }
      }
      // The external reference: the solved voltage on AREF, when it is wired.
      const refPad = ADC_REFERENCE_PAD[board.boardKind];
      const refNet = refPad ? pinNetMap.get(`${board.id}:${refPad}`) : undefined;
      const refV = refNet !== undefined ? (refNet === '0' ? 0 : nodeVoltages[refNet]) : undefined;
      if (refV !== undefined && Number.isFinite(refV)) {
        const adc = (sim as unknown as { getADC?: () => { aref: number } | null }).getADC?.();
        if (adc) adc.aref = Math.max(MIN_AREF_V, Math.min(vMax, refV));
      }
    }
  }

  /** The step the store holds, if any (see the header). */
  function stepCapture(): TimeWaveforms | undefined {
    const { stepWaveforms } = useElectricalStore.getState();
    return stepWaveforms?.oneShot ? stepWaveforms : undefined;
  }

  /** The operating point's volts on `net`, the circuit past a step's end;
   *  undefined where the scalar injection leaves the pad alone. */
  function settledVolts(net: string): number | undefined {
    if (!isSourced(net)) return undefined;
    const v = useElectricalStore.getState().nodeVoltages[net];
    return v !== undefined && Number.isFinite(v) ? v : undefined;
  }

  /** The circuit's volts on `net` now, as `boardId` reads them: on a step at
   *  the time since it began and at its operating point past its end, or
   *  replayed modulo a repeating capture. */
  function sampleWaveformAtNow(net: string, boardId: string, sim: unknown): number | undefined {
    const step = stepCapture();
    const stepSamples = step?.nodes.get(net);
    if (step?.oneShot && stepSamples) {
      const t = oneShotElapsedS(step.oneShot, boardId, sim);
      const endS = step.time[step.time.length - 1] ?? 0;
      return t < endS ? interpolateAt(step.time, stepSamples, t) : settledVolts(net);
    }
    const { timeWaveforms } = useElectricalStore.getState();
    if (!timeWaveforms || timeWaveforms.oneShot) return undefined;
    const samples = timeWaveforms.nodes.get(net);
    if (!samples) return undefined;
    const times = timeWaveforms.time;
    const periodS = times[times.length - 1];
    if (!(periodS > 0)) return undefined;
    const t = ((performance.now() - replayStartMs) / 1000) % periodS;
    return interpolateAt(times, samples, t);
  }

  /**
   * Feed a step to every ADC this module does not hook (an engine whose ADC
   * voltages the bridge sets: the ESP32 family's), as a scalar that follows
   * the curve, until every board is past its end, and then the operating
   * point. The hooked AVR/RP2040 ADCs sample it at each conversion instead.
   */
  let oneShotTimer: ReturnType<typeof setInterval> | null = null;
  /** The volts each pad was last fed, so a settled tail sends nothing (a
   *  bridge engine may sit behind a WebSocket). Keyed `${boardId}:${gpio}`. */
  const oneShotFed = new Map<string, number>();
  function feedOneShot(): void {
    const { pinNetMap } = useElectricalStore.getState();
    const step = stepCapture();
    const shot = step?.oneShot;
    let pending = false;
    if (step && shot) {
      const times = step.time;
      const endS = times[times.length - 1] ?? 0;
      for (const board of useSimulatorStore.getState().boards) {
        const adcPins = adcPinsFor(board.boardKind);
        if (!adcPins) continue;
        const sim = getBoardSimulator(board.id);
        if (!sim) continue;
        // Only an engine the bridge sets ADC voltages on (setAdcVoltage: the
        // ESP32 family's bridges and the STM32 engine's). The AVR and RP2040 ADCs sample the
        // capture at each conversion (installAdcReadHooks).
        if (typeof (sim as unknown as { setAdcVoltage?: unknown }).setAdcVoltage !== 'function') continue;
        const t = oneShotElapsedS(shot, board.id, sim);
        const ended = !(t < endS);
        if (!ended) pending = true;
        const vMax = board.boardKind.startsWith('esp32') ? 3.3 : 5.0;
        for (const { pinName, channel } of adcPins) {
          const net = pinNetMap.get(`${board.id}:${pinName}`);
          if (!net || !isSourced(net)) continue;
          const samples = step.nodes.get(net);
          if (!samples || samples.length === 0) continue;
          // Past its end the circuit is at the operating point.
          const v = ended ? settledVolts(net) : interpolateAt(times, samples, t);
          if (v === undefined || !Number.isFinite(v)) continue;
          const gpioPin = gpioForBoardPin(board.boardKind, pinName, channel);
          if (gpioPin < 0 || isPartsPad(board.id, sim, gpioPin) || isReadBack(board, pinName))
            continue;
          if (following.get(sim)?.has(gpioPin)) continue;
          const volts = Math.max(0, Math.min(vMax, v));
          const key = `${board.id}:${gpioPin}`;
          const last = oneShotFed.get(key);
          // Half an LSB of a 12-bit ADC on 3.3 V.
          if (last !== undefined && Math.abs(last - volts) < 4e-4) continue;
          oneShotFed.set(key, volts);
          setAdcVoltage(sim, gpioPin, volts);
        }
      }
    }
    if (!pending && oneShotTimer !== null) {
      clearInterval(oneShotTimer);
      oneShotTimer = null;
    } else if (pending && oneShotTimer === null) {
      oneShotTimer = setInterval(feedOneShot, ONE_SHOT_FEED_MS);
    }
  }

  function pushEsp32Waveforms() {
    const { boards } = useSimulatorStore.getState();
    const { pinNetMap, timeWaveforms } = useElectricalStore.getState();
    const stepNets = stepCapture()?.nodes;
    for (const board of boards) {
      const adcPins = adcPinsFor(board.boardKind);
      if (!adcPins) continue;
      const sim = getBoardSimulator(board.id);
      if (!sim) continue;
      const shim = sim as unknown as {
        setAdcWaveform?: (pin: number, samples: Uint16Array, periodNs: number) => boolean;
      };
      if (typeof shim.setAdcWaveform !== 'function') continue;
      const gpioFn = (pn: string, ch: number) => gpioForBoardPin(board.boardKind, pn, ch);
      const boardId = board.id;
      const seen = new Set<number>();

      // A one-shot capture is fed as a scalar (feedOneShot): pushed, the
      // engine would loop it. What repeats of the other is the stretch that
      // the meters read, past the circuit's start-up and whole periods long.
      const span =
        timeWaveforms && !timeWaveforms.oneShot
          ? readSpan(timeWaveforms.time, timeWaveforms.period)
          : null;
      if (timeWaveforms && span) {
        const { time, nodes } = timeWaveforms;
        const periodNs = Math.round((span.to - span.from) * 1e9);
        if (periodNs > 0) {
          for (const { pinName, channel } of adcPins) {
            const net = pinNetMap.get(`${boardId}:${pinName}`);
            // The engine samples a waveform over the scalar of its pad, so a
            // net on a step gets none.
            const solved =
              net && isSourced(net) && !stepNets?.has(net) ? nodes.get(net) : undefined;
            if (!solved || solved.length === 0) continue;
            let u12 = waveformCodes.get(solved);
            if (!u12) {
              const steps = Math.max(WAVEFORM_STEPS, time.length);
              const samples = sampleEvenly(time, solved, span, steps);
              u12 = new Uint16Array(samples.length);
              // Phase 1d #10: count clip events to surface ESP32 ADC
              // range violations once per pin.  If more than 10% of
              // samples land outside [0, 3.3] V, warn the user; a
              // rectifier without a clamp is the canonical case.
              let clipped = 0;
              let observedMin = Infinity;
              let observedMax = -Infinity;
              for (let i = 0; i < samples.length; i++) {
                const s = samples[i];
                if (s < observedMin) observedMin = s;
                if (s > observedMax) observedMax = s;
                if (s < 0 || s > 3.3) clipped++;
                const v = Math.max(0, Math.min(3.3, s));
                u12[i] = Math.round((v / 3.3) * 4095);
              }
              const clipKey = `${boardId}:${pinName}`;
              if (clipped > samples.length / 10 && !clipWarned.has(clipKey)) {
                clipWarned.add(clipKey);
                // eslint-disable-next-line no-console
                console.warn(
                  `[adc-clip] ${clipKey}: ${clipped}/${samples.length} samples outside [0, 3.3] V (range ${observedMin.toFixed(2)}…${observedMax.toFixed(2)} V). The board's ADC reads will saturate at the rails. Add a divider or clamp if you need the full swing.`,
                );
              }
              waveformCodes.set(solved, u12);
            }
            const gpioPin = gpioFn(pinName, channel);
            if (gpioPin < 0) continue;
            if (isPartsPad(boardId, sim, gpioPin) || isReadBack(board, pinName)) continue;
            if (following.get(sim)?.has(gpioPin)) continue;
            shim.setAdcWaveform(gpioPin, u12, periodNs);
            qemuWaveformChannels.add(`${boardId}:${channel}`);
            seen.add(channel);
          }
        }
      }

      // Clear channels that previously had a waveform but don't now.
      for (const { pinName, channel } of adcPins) {
        const key = `${boardId}:${channel}`;
        if (qemuWaveformChannels.has(key) && !seen.has(channel)) {
          const gpioPin = gpioFn(pinName, channel);
          if (gpioPin < 0) continue;
          shim.setAdcWaveform(gpioPin, new Uint16Array(0), 0);
          qemuWaveformChannels.delete(key);
        }
      }
    }
  }

  function installAdcReadHooks() {
    pushEsp32Waveforms();
    const { boards } = useSimulatorStore.getState();
    for (const board of boards) {
      const adcPins = adcPinsFor(board.boardKind);
      if (!adcPins) continue;
      const sim = getBoardSimulator(board.id);
      if (!sim) continue;
      const adc = (sim as unknown as { getADC?: () => object | null }).getADC?.();
      if (!adc || patchedAdcs.has(adc)) continue;
      const boardId = board.id;

      const channelToNet = new Map<number, string>();
      /**
       * The pin a part knows each of those pads by: the number it claims the
       * pad with. Not on the ATtiny85, whose table says 14-17 where a part
       * claims PB5 as pin 5: none of its pads is found owned. No part sets
       * one either, since setAdcVoltage refuses those pins.
       */
      const channelToPin = new Map<number, number>();
      /** The pin each of them is for the program, on the ATtiny85 too. */
      const channelToPad = new Map<number, number>();
      let mapped: Map<string, string> | null = null;
      /** The nets of the solve the store holds: a wire may have moved since the last conversion. */
      const refreshChannelMap = () => {
        const { pinNetMap } = useElectricalStore.getState();
        if (pinNetMap === mapped) return;
        mapped = pinNetMap;
        channelToNet.clear();
        channelToPin.clear();
        channelToPad.clear();
        for (const { pinName, channel } of adcPins) {
          const net = pinNetMap.get(`${boardId}:${pinName}`);
          if (!net) continue;
          channelToNet.set(channel, net);
          channelToPin.set(channel, gpioForBoardPin(board.boardKind, pinName, channel));
          channelToPad.set(channel, pinNameToArduinoPin(pinName, board.boardKind));
        }
      };
      /**
       * Does `channel` hold the volts of this very moment, from the read-back?
       * Those of a pad that the program drives are the circuit's to give.
       */
      const isCurrent = (channel: number): boolean => {
        const pad = channelToPad.get(channel);
        if (pad === undefined || !isServedPad(boardId, pad)) return false;
        const { pinManager } = sim as unknown as { pinManager: PinManager };
        return pinManager.getPad(pad).drive === 'z';
      };
      /**
       * The circuit's volts on `channel` at this conversion, or undefined
       * where the conversion reads the channel as it stands: a store with no
       * capture, a pad with no net, and a pad that is a part's to set (see
       * the header), on a net nothing drives, owned by the part or held by a
       * chip, or the read-back's.
       */
      const circuitVolts = (channel: number): number | undefined => {
        const net = channelToNet.get(channel);
        if (!net || !isSourced(net) || isCurrent(channel)) return undefined;
        if (isPartsPad(boardId, sim, channelToPin.get(channel) ?? -1)) return undefined;
        return sampleWaveformAtNow(net, boardId, sim);
      };

      const isRp2040 = 'resolution' in (adc as object);

      if (isRp2040) {
        const self = adc as unknown as {
          channelValues: number[];
          onADCRead: (channel: number) => void;
        };
        const originalOnADCRead = self.onADCRead.bind(self);
        self.onADCRead = function (channel: number) {
          refreshChannelMap();
          if (isCurrent(channel)) {
            originalOnADCRead(channel);
            return;
          }
          convertWhenSolved(boardId, sim, () => {
            refreshChannelMap();
            const v = circuitVolts(channel);
            if (v != null) {
              const clamped = Math.max(0, Math.min(3.3, v));
              self.channelValues[channel] = Math.round((clamped / 3.3) * 4095);
            }
            originalOnADCRead(channel);
          });
        };
        patchedAdcs.add(adc);
        continue;
      }

      // AREF's net, for a reference that moves with the circuit (AC path).
      const refPad = ADC_REFERENCE_PAD[board.boardKind];
      const self = adc as unknown as {
        aref: number;
        channelValues: Array<number | undefined>;
        referenceVoltage: number;
        sampleCycles: number;
        cpu: { addClockEvent: (fn: () => void, cycles: number) => void };
        completeADCRead: (value: number) => void;
        onADCRead: (input: {
          type: number;
          channel?: number;
          voltage?: number;
          positiveChannel?: number;
          negativeChannel?: number;
          gain?: number;
        }) => void;
      };
      self.onADCRead = function (input) {
        refreshChannelMap();
        const channels = [input.channel, input.positiveChannel, input.negativeChannel].filter(
          (channel) => channel !== undefined,
        );
        if (channels.length > 0 && channels.every(isCurrent)) convertAvr(input);
        else convertWhenSolved(boardId, sim, () => convertAvr(input));
      };
      const convertAvr = (input: Parameters<typeof self.onADCRead>[0]): void => {
        refreshChannelMap();
        let voltage = 0;
        switch (input.type) {
          case 2: // Constant
            voltage = input.voltage ?? 0;
            break;
          case 0: {
            // SingleEnded
            const ch = input.channel ?? 0;
            voltage = circuitVolts(ch) ?? self.channelValues[ch] ?? 0;
            break;
          }
          case 1: {
            // Differential
            const pos = input.positiveChannel ?? 0;
            const neg = input.negativeChannel ?? 0;
            const gain = input.gain ?? 1;
            // Each input by itself: one may be a part's while the other is the circuit's.
            const vPos = circuitVolts(pos) ?? self.channelValues[pos] ?? 0;
            const vNeg = circuitVolts(neg) ?? self.channelValues[neg] ?? 0;
            voltage = gain * (vPos - vNeg);
            break;
          }
          case 3: // Temperature
            voltage = 0.378125;
            break;
        }
        if (refPad) {
          const refNet = useElectricalStore.getState().pinNetMap.get(`${boardId}:${refPad}`);
          const refV = refNet ? sampleWaveformAtNow(refNet, boardId, sim) : undefined;
          if (refV !== undefined && Number.isFinite(refV)) self.aref = Math.max(MIN_AREF_V, refV);
        }
        const rawValue = (voltage / self.referenceVoltage) * 1024;
        const result = Math.min(Math.max(Math.floor(rawValue), 0), 1023);
        self.cpu.addClockEvent(() => self.completeADCRead(result), self.sampleCycles);
      };
      patchedAdcs.add(adc);
    }
  }

  // Re-inject + re-hook on every solve result.
  const unsubResult = useElectricalStore.subscribe((state, prev) => {
    if (
      state.nodeVoltages !== prev.nodeVoltages ||
      state.timeWaveforms !== prev.timeWaveforms ||
      state.stepWaveforms !== prev.stepWaveforms
    ) {
      // The scalar injection below sets every pad again.
      oneShotFed.clear();
      injectVoltagesIntoADC();
      if (state.timeWaveforms && !state.timeWaveforms.oneShot && !replayEpochLatched) {
        replayStartMs = performance.now();
        replayEpochLatched = true;
      }
      installAdcReadHooks();
      // After the hooks: a board they now cover samples the capture itself.
      feedOneShot();
    }
  });

  // Re-hook when boards change (loadHex creates fresh ADC instances).
  const unsubBoards = useSimulatorStore.subscribe((state, prev) => {
    if (state.boards !== prev.boards) {
      const { nodeVoltages } = useElectricalStore.getState();
      if (Object.keys(nodeVoltages).length > 0) injectVoltagesIntoADC();
      installAdcReadHooks();
    }
  });

  // A pad the read-back had gets its volts from the last solve again.
  const unsubGivenBack = onPadsGivenBack(() => {
    oneShotFed.clear();
    injectVoltagesIntoADC();
    pushEsp32Waveforms();
    feedOneShot();
  });

  // Initial pass — examples that pre-populate the store before mount.
  injectVoltagesIntoADC();
  installAdcReadHooks();

  return () => {
    unsubResult();
    unsubBoards();
    unsubGivenBack();
    forgetSolveFedPads();
    if (oneShotTimer !== null) clearInterval(oneShotTimer);
    oneShotTimer = null;
  };
}
