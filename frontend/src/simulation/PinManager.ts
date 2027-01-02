/**
 * PinManager - Manages Arduino pin states and notifies listeners
 *
 * Maps AVR PORT registers to Arduino pin numbers.
 *
 * Arduino Uno / Nano (ATmega328P):
 * - PORTB (0x25) → Digital pins 8-13
 * - PORTC (0x28) → Analog pins A0-A5 (14-19)
 * - PORTD (0x2B) → Digital pins 0-7
 *
 * Arduino Mega 2560 (ATmega2560): uses explicit per-bit pin maps
 * for non-linear port ↔ Arduino-pin relationships.
 *
 * Also supports:
 * - Analog voltage injection (for potentiometers, sensors)
 * - PWM duty cycle tracking (for servos, RGB LEDs, buzzers)
 */

import { requestElectricalResolve } from './spice/electricalResolveHook';
import type { PadDrive, PadEvent, PadPull, PadState } from './line/padEvent';
import { PadBus } from './line/padBus';

export type PinState = boolean;
/** See PinManager.claimLevel. */
/**
 * The door a proposed level came through: 'mcu' is a level the engine reports
 * on a pad it drives, 'external' is another part's injection (a button, a
 * line model, a bus target, the SPICE connector), and 'pull' is the latch of a
 * pad the guest configured as an input, which on the AVR is its pull-up and
 * not a drive of anything.
 */
export type LevelSource = 'mcu' | 'external' | 'pull';
export type LevelResolver = (proposed: boolean, source: LevelSource) => boolean | undefined;
/** `source`: the board's own program moved the pin, or something outside it did. */
export type PinChangeCallback = (pin: number, state: PinState, source?: 'mcu' | 'external') => void;
export type AnalogCallback = (pin: number, voltage: number) => void;
// timeMs (optional) is the precise simulated time of the duty-cycle change
// (cpu.cycles / 16000). Parts that schedule audio/output use it for
// sample-accurate timing instead of the per-frame delivery instant.
export type PwmCallback = (pin: number, dutyCycle: number, timeMs?: number) => void;

/** What an analog output of the chip (a channel of its DAC) puts on its pin. */
export interface PinVolts {
  /** The voltage the pin is at with nothing on it, V. */
  volts: number;
  /**
   * The chip's output buffer is between the converter and the pin. An STM32's
   * program can turn it off; a chip that has no such switch says true. The
   * circuit takes what the output can carry from it (PinDrive.dac).
   */
  buffered: boolean;
}
export type PinVoltsCallback = (pin: number, output: PinVolts | null) => void;

/**
 * The slowest wave, Hz, that an engine which also plays a timer's edges tells
 * as a duty. The circuit takes a duty as its average voltage, which is what
 * the eye sees of an LED down to about here; under it the LED blinks.
 */
export const SLOWEST_PWM_HZ = 25;

/**
 * The pins of an ATmega328P's ports (Uno, Nano), bit by bit; -1 where the
 * board has none. PB6 and PB7 are the crystal's and PC6 is the reset: a write
 * to a whole port reaches their bits too, and moves no pin.
 */
export const ATMEGA328P_PORT_PINS: Readonly<Record<'PORTB' | 'PORTC' | 'PORTD', number[]>> = {
  PORTB: [8, 9, 10, 11, 12, 13, -1, -1],
  PORTC: [14, 15, 16, 17, 18, 19, -1, -1],
  PORTD: [0, 1, 2, 3, 4, 5, 6, 7],
};

export class PinManager {
  private listeners: Map<number, Set<PinChangeCallback>> = new Map();
  private pwmListeners: Map<number, Set<PwmCallback>> = new Map();
  private analogListeners: Map<number, Set<AnalogCallback>> = new Map();
  private pinStates: Map<number, boolean> = new Map();
  // See peekOutsideLevel.
  private outsideLevels: Map<number, boolean> = new Map();
  private pwmValues: Map<number, number> = new Map();
  private pinVolts: Map<number, PinVolts> = new Map();
  private pinVoltsListeners: Map<number, Set<PinVoltsCallback>> = new Map();
  // Pins the MCU drives now (digitalWrite / PWM / port-listener fire), until it
  // lets go of them (letsGo, setPinDirection).
  // Consumed by collectPinStates.ts to emit a SPICE V-source only for
  // real outputs — leaving INPUT pins floating so external sensors
  // (NTC + divider on A0, photoresistor, etc.) don't get clamped to
  // the MCU's idle V-source.
  private outputPins: Set<number> = new Set();
  // Internal pull config the MCU programmed per pin: 0=none, 1=up, 2=down.
  // Used by the SPICE collector to add a weak pull resistor so INPUT_PULLUP
  // inputs read the right idle level (the ESP32's internal pulls live inside
  // QEMU and are otherwise invisible to the netlist).
  private pinPulls: Map<number, 0 | 1 | 2> = new Map();
  // The direction the guest programmed per pad (1 output, 0 input), for the
  // boards that report it. See setPinDirection.
  private pinDirections: Map<number, 0 | 1> = new Map();
  // The level the engine last reported of each pad itself (source 'mcu'), which
  // pinStates need not hold: a chip or another board may have the wire.
  private reportedLevels: Map<number, boolean> = new Map();
  // Per-pin listeners on the direction and pull channels (see onPinConfigChange).
  private configListeners: Map<number, Set<() => void>> = new Map();

  // ── Pad drive state (the line contract, simulation/line) ─────────────────
  //
  // What the MCU is DOING to each pad — driving low, driving high, or
  // released — as opposed to `pinStates`, which is the level the wire holds
  // and which the host also writes. A line-owning sensor waits for the guest
  // to RELEASE its wire, a direction change that moves no level, and only
  // this channel carries it. Fed by the simulators through `reportPad`;
  // consumed through `onPadChange`. Never fired by host-side writes.
  private readonly pads = new PadBus();

  /** Subscribe to guest drive-state changes on one pad. */
  onPadChange(pin: number, callback: (e: PadEvent) => void): () => void {
    return this.pads.onPad(pin, callback);
  }

  // ── Claimed levels (a net resolving a pin's wire) ───────────────────────
  //
  // A board pin a chip holds is a net with several drivers (busNets), and the
  // wire's level is that net's resolution, not the last thing anyone wrote.
  // While a net claims a pin, every level that reaches the channel is a
  // PROPOSAL the resolver answers, and the answer is what the channel
  // carries: a level the engine reports on a pad it drives is the wire's, a
  // part's injection or the latch of a pad the guest configured as an input
  // is not. It used to be that the write landed first and the net re-asserted
  // its level afterwards, so a second chip watching the pin saw a true/false
  // glitch for every INPUT_PULLUP the sketch enabled on a pin a chip held low.
  private readonly levelResolvers = new Map<number, LevelResolver>();

  /**
   * Let `resolve` answer every level proposed for `pin`, with the door it
   * came through: the level the wire holds with that proposal on it, or
   * undefined to leave the channel as it is (an injection on a pad the guest
   * drives moves nothing). Returns the release.
   */
  claimLevel(pin: number, resolve: LevelResolver): () => void {
    this.levelResolvers.set(pin, resolve);
    return () => {
      if (this.levelResolvers.get(pin) === resolve) this.levelResolvers.delete(pin);
    };
  }

  /** The pad's current drive state (released with no pull until reported). */
  getPad(pin: number): Readonly<PadState> {
    return this.pads.get(pin);
  }

  /** The pad's drive state, or undefined when the guest never reported one. */
  peekPad(pin: number): Readonly<PadState> | undefined {
    return this.pads.peek(pin);
  }

  /**
   * SIMULATOR -> listeners. Report what the guest did to a pad. Fires only on
   * a real change of drive or pull. Does NOT touch `pinStates` or fire
   * `onPinChange` — the level channel keeps its own semantics, and the two
   * must not double fire for a plain digitalWrite.
   *
   * A pad that the guest drove and lets go of is none of its outputs from
   * here on (letsGo). It is one again by the door that made it one: the edge,
   * the port write or the direction of its next drive.
   */
  reportPad(pin: number, drive: PadDrive, pull: PadPull, cycle: number): void {
    const letGo = this.letsGo(pin, drive);
    this.pads.report(pin, drive, pull, cycle);
    if (letGo) this.toldLetGo(pin);
  }

  /**
   * The guest lets go of a pad that it drove (pinMode(INPUT) on an output):
   * the pad leaves the outputs, and answers whether it was one. Its pull and
   * the circuit decide it from here on, not a source at the level its latch
   * holds: a line pulled low and let go of stayed at 0 V for everybody else
   * on it (velxio/velxio-prod#818).
   *
   * Asked before the pad channel hears of `drive`, which is how it knows that
   * the pad was driven. A pad that is among the outputs by another door, and
   * that the guest never drove, is left there: the duty of a chip on it.
   */
  private letsGo(pin: number, drive: PadDrive): boolean {
    if (drive !== 'z') return false;
    const before = this.pads.peek(pin)?.drive;
    if (before === undefined || before === 'z') return false;
    // The direction said of it is of before: the next one is news (setPinDirection).
    if (this.pinDirections.get(pin) === 1) this.pinDirections.delete(pin);
    return this.outputPins.delete(pin);
  }

  /** After letsGo and the pad channel: the circuit, and who paints from the pad. */
  private toldLetGo(pin: number): void {
    // The netlist has a source of this pad, and the input connector leaves it alone.
    requestElectricalResolve('pads');
    this.fireConfig(pin);
  }

  // ── Digital pin API ──────────────────────────────────────────────────────

  /**
   * Register callback for digital pin state changes.
   * Returns unsubscribe function.
   */
  onPinChange(arduinoPin: number, callback: PinChangeCallback): () => void {
    if (!this.listeners.has(arduinoPin)) {
      this.listeners.set(arduinoPin, new Set());
    }
    this.listeners.get(arduinoPin)!.add(callback);
    return () => {
      this.listeners.get(arduinoPin)?.delete(callback);
    };
  }

  /**
   * Update port register and notify digital pin listeners.
   *
   * @param portName  Human-readable port name for log output (e.g. 'PORTB').
   * @param newValue  New 8-bit port value.
   * @param oldValue  Previous 8-bit port value (default 0).
   * @param pinMap    Optional per-bit Arduino pin numbers (length 8).
   *                  Use -1 for bits that are not exposed as Arduino pins.
   *                  When omitted, those of an Uno (ATMEGA328P_PORT_PINS).
   * @param ddrMask   Optional DDR register value (8 bits). When provided,
   *                  a pin is added to `outputPins` only if its DDR bit is
   *                  1 (the AVR is actively driving it as OUTPUT). Without
   *                  this guard, the PORTx write that activates INPUT_PULLUP
   *                  (DDR=0, PORT=1) falsely marks the pin as MCU output
   *                  and emits an ideal V-source on the SPICE side, fighting
   *                  the real external circuit (button, sensor, pull-down).
   */
  updatePort(
    portName: string,
    newValue: number,
    oldValue: number = 0,
    pinMap: number[] = ATMEGA328P_PORT_PINS[portName as 'PORTB' | 'PORTC' | 'PORTD'],
    ddrMask?: number,
    cycle: number = -1,
  ) {
    // AVR internal pull-up: a pin configured as INPUT (DDR bit 0) with its PORT
    // bit set enables the ~35k internal pull-up. Surface it as a pin pull so the
    // SPICE netlist stamps the pull resistor and an INPUT_PULLUP input reads the
    // correct idle level (HIGH) under spice-driven inputs — without this, the
    // canonical button-to-GND would float LOW. AVR has no internal pull-down.
    // Runs over all 8 bits (not just changed ones) so DDR/PORT edits both apply.
    //
    // The same pass reports each pad's DRIVE state: DDR set means the MCU is
    // driving the PORT bit's level, DDR clear means the pad is released and the
    // PORT bit is its pull-up. `reportPad` fires only on a real change, so the
    // release of a line (DDR 1 -> 0, PORT unchanged) reaches the line contract
    // even though no level moved — the event a value-only listener never saw.
    // DDR set is the MCU driving the pad, at whatever level PORT holds: a
    // pinMode(OUTPUT) with the pin still LOW is a 0 V source on the wire,
    // not a floating pad. Classify it as an output here, not on its first
    // HIGH: a sketch that configures sixteen pins in setup() then gets one
    // deck with sixteen pads instead of a rebuild per pin as the scan
    // reaches it (the Mega 16-LED bar spent its first seconds rebuilding).
    let newlyDriven = false;
    // The pads that were driven and are let go of by this write (letsGo).
    let letGo = 0;
    // The pads whose level the simulator has just seen to (onPullChange).
    let placed = 0;
    // The pads that moved with no PORT bit written: held at the other level
    // from outside until now, that the guest starts to drive them.
    let taken = 0;
    if (ddrMask !== undefined) {
      for (let bit = 0; bit < 8; bit++) {
        const mask = 1 << bit;
        const arduinoPin = pinMap[bit];
        if (arduinoPin < 0) continue;
        const isInput = (ddrMask & mask) === 0;
        const portBit = (newValue & mask) !== 0;
        if (!isInput && !this.outputPins.has(arduinoPin)) {
          this.outputPins.add(arduinoPin);
          // An INPUT that was declared before is news the next time.
          this.pinDirections.delete(arduinoPin);
          newlyDriven = true;
        }
        // Before its pull: the simulator gives the level of a pull to a pad
        // that is no output (onPullChange), and pinMode(INPUT_PULLUP) on an
        // output read LOW for good.
        if (isInput && this.letsGo(arduinoPin, 'z')) letGo |= mask;
        if (!isInput && this.pads.peek(arduinoPin)?.drive !== (portBit ? 'high' : 'low')) {
          if (this.pinStates.get(arduinoPin) === !portBit) taken |= mask;
        }
        if (this.setPinPull(arduinoPin, isInput && portBit ? 1 : 0)) placed |= mask;
        this.pads.report(
          arduinoPin,
          isInput ? 'z' : portBit ? 'high' : 'low',
          isInput && portBit ? 1 : 0,
          cycle,
        );
        if (letGo & mask) this.fireConfig(arduinoPin);
      }
    }

    for (let bit = 0; bit < 8; bit++) {
      const mask = 1 << bit;
      const oldState = (oldValue & mask) !== 0;
      const newState = (newValue & mask) !== 0;

      if (oldState !== newState || taken & mask) {
        const arduinoPin = pinMap[bit];
        if (arduinoPin < 0) continue; // unmapped bit

        // The latch of a pad the guest configured as an input is its pull,
        // not a level on the wire: on a pin a net claims, the net says what
        // the wire holds with that pull on it (see claimLevel).
        const isInput = ddrMask !== undefined && (ddrMask & mask) === 0;
        const resolver = isInput ? this.levelResolvers.get(arduinoPin) : undefined;
        if (resolver) {
          const resolved = resolver(newState, 'pull');
          if (resolved === undefined || this.pinStates.get(arduinoPin) === resolved) continue;
          this.pinStates.set(arduinoPin, resolved);
          const callbacks = this.listeners.get(arduinoPin);
          if (callbacks) callbacks.forEach((cb) => cb(arduinoPin, resolved));
          continue;
        }
        // On any other pin the simulator has said it: the pull's level, or the
        // circuit's where the circuit holds the pad and the pull moves nothing.
        if (placed & mask) continue;

        this.pinStates.set(arduinoPin, newState);
        // Only mark as MCU-output if DDR bit is set (or DDR unknown → legacy).
        if (ddrMask === undefined || (ddrMask & mask) !== 0) {
          this.outputPins.add(arduinoPin);
        }

        const callbacks = this.listeners.get(arduinoPin);
        if (callbacks) {
          callbacks.forEach((cb) => cb(arduinoPin, newState));
        }
      }
    }
    // The deck must grow a V-source for a pad that just became driven, and
    // lose the one of a pad that is let go of; the resolve hook is throttled,
    // so sixteen DDR bits in one setup() cost one rebuild, and a pad that is
    // taken and let go of before the tick costs none ('pads'). Same door
    // triggerPinChange uses for the other engines.
    if (newlyDriven || letGo) requestElectricalResolve('pads');
  }

  getPinState(arduinoPin: number): boolean {
    return this.pinStates.get(arduinoPin) || false;
  }

  /**
   * The level last put on the pin, or undefined when nothing has set it since
   * the board started (or since resetPinStates). getPinState folds "never
   * driven" into LOW, which is the wrong answer for a chip select: an active-low
   * CS nobody has configured yet is floating, not asserted.
   */
  peekPinState(arduinoPin: number): boolean | undefined {
    return this.pinStates.get(arduinoPin);
  }

  /**
   * The level that something outside the board put on the pin last, whatever
   * the program has driven there since. peekPinState still has the program's
   * own level when it lets go of the pin, until somebody puts another there.
   */
  peekOutsideLevel(arduinoPin: number): boolean | undefined {
    return this.outsideLevels.get(arduinoPin);
  }

  /**
   * Set a single pin state and notify listeners.
   * Alias for triggerPinChange — used by ESP32-C3, RISC-V, and RP2040 simulators.
   *
   * `source` distinguishes MCU GPIO writes (mark pin as output for SPICE)
   * from external actors like buttons or sensor parts (don't mark).
   */
  setPinState(pin: number, state: boolean, source: 'mcu' | 'external' = 'external'): void {
    this.triggerPinChange(pin, state, source);
  }

  /**
   * Directly fire pin change callbacks for a specific pin.
   * Used by RP2040Simulator which has individual GPIO listeners instead of PORT registers.
   */
  triggerPinChange(pin: number, state: boolean, source: 'mcu' | 'external' = 'external'): void {
    if (source === 'mcu') this.reportedLevels.set(pin, state);
    // A full-netlist re-solve is only needed when this edge RE-CLASSIFIES the
    // pin (first MCU write → the netlist must grow a V-source for it). Once
    // the pin is a known output, per-edge voltage updates flow through
    // connectMcuEdgesToService (per-pin coalesced alterSource — no rebuild).
    // Requesting a full tick on EVERY edge froze the browser on multiplexed
    // circuits: a 7-segment clock over QEMU emits thousands of GPIO edges per
    // second, and back-to-back rebuild+solve+publish cycles starved the main
    // thread until the sim WebSocket timed out.
    const newlyClassified = source === 'mcu' && !this.outputPins.has(pin);
    const resolver = this.levelResolvers.get(pin);
    const resolved = typeof resolver === 'function' ? resolver(state, source) : state;
    if (source === 'external') this.outsideLevels.set(pin, resolved ?? state);
    if (resolved === undefined) return;
    state = resolved;
    const current = this.pinStates.get(pin);
    if (current === state) {
      if (source === 'mcu') this.outputPins.add(pin);
      if (newlyClassified) requestElectricalResolve('pads');
      return;
    }
    this.pinStates.set(pin, state);
    if (source === 'mcu') this.outputPins.add(pin);
    const callbacks = this.listeners.get(pin);
    if (callbacks) {
      callbacks.forEach((cb) => cb(pin, state, source));
    }
    // WS-backed boards (ESP32 / STM32 / Raspberry Pi) reach the electrical sim
    // ONLY through here; the first write per pin triggers the rebuild that
    // emits its V-source, after which connectMcuEdgesToService owns updates.
    // Gated to 'mcu' so the solver's own input feedback (source 'external')
    // can't create a solve loop.
    if (newlyClassified) requestElectricalResolve('pads');
  }

  /** Pins the MCU is driving: every pad it has written or declared an OUTPUT,
   *  and not let go of since (setPinDirection, letsGo). */
  getOutputPins(): ReadonlySet<number> {
    return this.outputPins;
  }

  /**
   * Record the direction the guest programmed for a pad: 1 = output (the pad
   * follows the MCU's latch), 0 = input (it follows whatever the circuit puts
   * on it).
   *
   * Every ESP32-family bridge already reports this — the engines publish
   * `onPinDir` and the QEMU worker sends `gpio_dir` — and until now the app
   * dropped it, so a pad only counted as an output once the firmware TOGGLED
   * it. Between `pinMode(pin, OUTPUT)` and the first edge, the pad was
   * therefore treated as an input: the netlist gave it no V-source and
   * connectDigitalInputsToMcu pushed the solved level INTO the guest. On an
   * engine that models a host-held pad faithfully that is fatal — the host
   * keeps the pad and the guest's writes never reach it again (the ESP32-P4's
   * blink, where the LED stayed dark while the sketch printed LED ON).
   *
   * A board that never reports direction is unaffected: its pads are still
   * classified by the edges they emit.
   */
  setPinDirection(pin: number, direction: 0 | 1): void {
    const previous = this.pinDirections.get(pin);
    if (previous === direction) return;
    this.pinDirections.set(pin, direction);
    if (direction === 1) {
      this.outputPins.add(pin);
      // The netlist has to grow a V-source for a pad that is now driven, and
      // the input connector has to stop driving it. Both read the set above,
      // and both only look again when a solve is asked for.
      requestElectricalResolve('pads');
    } else if (this.outputPins.delete(pin)) {
      // Released: the pad is an input again — its pull and the circuit decide
      // it, not a V-source at whatever level the latch happened to hold. This
      // is the one-wire shape (a DHT22's DATA line) as much as a sketch
      // calling pinMode(INPUT) in the middle of a run.
      requestElectricalResolve('pads');
    }
    this.fireConfig(pin);
  }

  /** The direction the guest declared for a pad, or undefined when this board
   *  never reports one. */
  getPinDirection(pin: number): 0 | 1 | undefined {
    return this.pinDirections.get(pin);
  }

  /**
   * The level the guest drives an output at, for an engine that reports levels
   * and no pads (peekPad answers undefined): the last one it reported, and LOW
   * for a pad it only declared an output, whose latch has not moved. Undefined
   * for an input, and for a pad the engine has said nothing of.
   */
  getReportedLevel(pin: number): boolean | undefined {
    if (this.pinDirections.get(pin) === 0 || !this.outputPins.has(pin)) return undefined;
    return this.reportedLevels.get(pin) ?? false;
  }

  /**
   * Record the internal pull the MCU programmed for a pin (from the guest's
   * IO_MUX / pad config): 0 = none, 1 = pull-up, 2 = pull-down. The SPICE
   * collector reads this back via `getPinPull` to stamp a weak resistor.
   */
  /** Fired on pull-state TRANSITIONS (not repeats). Simulators use it to
   * seed the pin input to the pull's resting level the moment the firmware
   * enables it — closing the boot window where INPUT_PULLUP read LOW until
   * the first SPICE solve (~400 ms): 8/8 setup() reads plus the first two
   * loop() passes returned 0 in the deterministic repro, which is exactly
   * the phantom emergency-stop latch of the 2026-07 audit. Answers whether it
   * has put the pad at the level it has with that pull. */
  onPullChange: ((pin: number, pull: 0 | 1 | 2) => boolean) | null = null;

  /** The answer of onPullChange, and false for a pull that was on already. */
  setPinPull(pin: number, pull: 0 | 1 | 2): boolean {
    const prev = this.pinPulls.get(pin) ?? 0;
    if (pull === 0) this.pinPulls.delete(pin);
    else this.pinPulls.set(pin, pull);
    if (prev === pull) return false;
    const placed = this.onPullChange?.(pin, pull) ?? false;
    // The netlist has a resistor for the pull of an input. One that goes off
    // moves no level, so nothing else told the circuit: a pin let go of with
    // its latch HIGH and then pinMode(INPUT) kept 45k to the supply on its line.
    requestElectricalResolve('pads');
    this.fireConfig(pin);
    return placed;
  }

  /**
   * Subscribe to changes of one pin's direction or internal pull, the two
   * channels an engine without the pad channel (the ESP32 bridges) reports a
   * release on. pinMode(pin, INPUT) moves no level there, so a board-pin net
   * that holds the pin (a module's pull-up, busNets) hears the release here
   * or not at all. Returns the unsubscribe.
   */
  onPinConfigChange(pin: number, cb: () => void): () => void {
    let set = this.configListeners.get(pin);
    if (!set) {
      set = new Set();
      this.configListeners.set(pin, set);
    }
    set.add(cb);
    return () => {
      this.configListeners.get(pin)?.delete(cb);
    };
  }

  private fireConfig(pin: number): void {
    const set = this.configListeners.get(pin);
    if (set) for (const cb of [...set]) cb();
  }

  /** Internal pull config for a pin: 0 = none, 1 = pull-up, 2 = pull-down. */
  getPinPull(pin: number): 0 | 1 | 2 {
    return this.pinPulls.get(pin) ?? 0;
  }

  /**
   * Drop only the MCU-output classification (SPICE side). Used by
   * paths that need to forget which pins were driven this session
   * without disturbing the cached pin states or notifying listeners.
   * For the user-facing Stop / Reset / firmware-reload flows use
   * `hardResetPinStates` — those are cold boots and the next Run
   * must start from setup() with every visual cleared.
   */
  resetPinStates(): void {
    this.outputPins.clear();
    this.pinDirections.clear();
    this.pinVolts.clear();
  }

  /**
   * Hard reset for resetBoard / firmware reload: wipe every cached
   * state AND notify listeners that previously-HIGH pins are now LOW,
   * so stateful displays redraw cleanly to all-off. Reset implies the
   * MCU is restarting from 0 — there's no "resume" race to worry
   * about; the firmware will re-drive every pin from setup() once it
   * boots.
   *
   * `held` is for a chip that starts over while the board stays on: the level
   * that something outside it gives each pin. A pin that is at that level
   * already keeps it, and the caller puts the others at it: nobody hears an
   * edge that is not on the wire, nor one twice.
   */
  hardResetPinStates(held?: ReadonlyMap<number, boolean>): void {
    const wereHigh: number[] = [];
    for (const [pin, state] of this.pinStates) {
      const level = held?.get(pin);
      if (level === state) continue;
      this.pinStates.delete(pin);
      if (state && level === undefined) wereHigh.push(pin);
    }
    this.outsideLevels = new Map(held);
    // Cutting power also stops the PWM peripherals. Their duty is a
    // SEPARATE channel from pinStates and used to survive the reset: on a
    // board whose PWM lives in hardware (ESP32 LEDC reports `ledc_duty`
    // and never toggles the pad at bit rate) nothing here was ever HIGH,
    // so the notify below reached no one and an RGB LED left the run
    // still glowing at its last colour. Notify duty 0 for every pin that
    // was driving, which is what the parts read as "off" — the servo
    // ignores out-of-range duties and holds its angle, as a real one does
    // when the supply drops.
    const wereDriven: number[] = [];
    for (const [pin, duty] of this.pwmValues) {
      if (duty > 0) wereDriven.push(pin);
    }
    const wereAnalog = [...this.pinVolts.keys()];
    // What the deck has of this board's pads: a source for each one that it
    // drove, a resistor for each pull.
    const hadPads = this.outputPins.size > 0 || this.pinPulls.size > 0;
    this.outputPins.clear();
    this.pinDirections.clear();
    this.reportedLevels.clear();
    this.pinPulls.clear();
    this.pwmValues.clear();
    this.pwmFreqs.clear();
    this.pinVolts.clear();
    // A cold boot releases every pad; the firmware re-configures each one from
    // setup(), and the next `reportPad` must see that as a change.
    this.pads.clear();
    for (const pin of wereHigh) {
      const callbacks = this.listeners.get(pin);
      if (callbacks) {
        callbacks.forEach((cb) => cb(pin, false));
      }
    }
    for (const pin of wereDriven) {
      const callbacks = this.pwmListeners.get(pin);
      if (callbacks) {
        callbacks.forEach((cb) => (cb.length >= 3 ? cb(pin, 0, undefined) : cb(pin, 0)));
      }
    }
    for (const pin of wereAnalog) this.tellVolts(pin, null);
    // The deck still has those outputs at the voltage they had (setPinVolts).
    if (wereAnalog.length > 0) requestElectricalResolve();
    // And every pad that was driven, where the board left it: the levels told
    // above are of pads that are nobody's by now, and move no source. A reset
    // that nothing else made a rebuild of left a pad that was HIGH at its volts.
    if (hadPads) requestElectricalResolve('pads');
    // Every pad is released with no pull now, and a net holding a pin (a
    // module's pull-up, busNets) puts its level back on the wire: a reset
    // button does not cut the module's supply, so its pulled lines stay HIGH.
    for (const pin of [...this.configListeners.keys()]) this.fireConfig(pin);
  }

  // ── PWM duty cycle API ───────────────────────────────────────────────────

  /**
   * Register callback for PWM duty cycle changes on a pin.
   * dutyCycle is 0.0–1.0.
   */
  onPwmChange(pin: number, callback: PwmCallback): () => void {
    if (!this.pwmListeners.has(pin)) {
      this.pwmListeners.set(pin, new Set());
    }
    this.pwmListeners.get(pin)!.add(callback);
    return () => {
      this.pwmListeners.get(pin)?.delete(callback);
    };
  }

  /**
   * Called by AVRSimulator when an OCR register changes (polled sub-frame).
   * timeMs is the precise simulated time of the change for accurate audio.
   */
  updatePwm(pin: number, dutyCycle: number, timeMs?: number): void {
    this.pwmValues.set(pin, dutyCycle);
    if (dutyCycle > 0) this.outputPins.add(pin);
    const callbacks = this.pwmListeners.get(pin);
    if (callbacks) {
      // Backward-compatible dispatch: the original PwmCallback contract is
      // (pin, dutyCycle). Only listeners that actually declare a 3rd parameter
      // (the buzzer, which needs the precise onset time for sample-accurate
      // audio) receive timeMs. Plain 2-arg listeners — and the existing tests
      // that assert toHaveBeenCalledWith(pin, dutyCycle) — see an unchanged
      // 2-arg call instead of a spurious trailing arg.
      callbacks.forEach((cb) => (cb.length >= 3 ? cb(pin, dutyCycle, timeMs) : cb(pin, dutyCycle)));
    }
  }

  getPwmValue(pin: number): number {
    return this.pwmValues.get(pin) ?? 0;
  }

  /** Last known PWM carrier frequency per pin, in Hz. Written by the LEDC
   *  duty handler when the engine reports it; 0 = never reported. Kept as a
   *  side table rather than a new callback parameter so the many existing
   *  two- and three-arg PWM listeners stay untouched. */
  private pwmFreqs: Map<number, number> = new Map();

  setPwmFreq(pin: number, freqHz: number): void {
    this.pwmFreqs.set(pin, freqHz);
  }

  getPwmFreq(pin: number): number {
    return this.pwmFreqs.get(pin) ?? 0;
  }

  // ── Analog outputs ───────────────────────────────────────────────────────

  /** Register callback for what an analog output of the chip puts on a pin; null as it lets go of it. */
  onPinVoltsChange(pin: number, callback: PinVoltsCallback): () => void {
    let set = this.pinVoltsListeners.get(pin);
    if (!set) this.pinVoltsListeners.set(pin, (set = new Set()));
    set.add(callback);
    return () => {
      this.pinVoltsListeners.get(pin)?.delete(callback);
    };
  }

  /**
   * An analog output of the chip (a channel of its DAC) drives a pin at a
   * voltage, or lets go of it (null). It is neither a level nor a duty, and
   * the pin is no digital output meanwhile. Not setAnalogVoltage, which goes
   * the other way: what the circuit puts on an ADC's input.
   *
   * The netlist has the pin's source behind what the output can carry, so an
   * output that comes on, goes off or loses its buffer asks for a new one; a
   * new voltage does not (connectMcuEdgesToService).
   */
  setPinVolts(pin: number, output: PinVolts | null): void {
    const before = this.pinVolts.get(pin);
    if (before?.volts === output?.volts && before?.buffered === output?.buffered) return;
    if (output) this.pinVolts.set(pin, output);
    else this.pinVolts.delete(pin);
    if (before?.buffered !== output?.buffered) requestElectricalResolve();
    this.tellVolts(pin, output);
  }

  /**
   * What an analog output of the chip puts on the pin, or null: none is on it,
   * or the program has made the pin a digital output too, whose transistors
   * are far the stronger.
   */
  getPinVolts(pin: number): PinVolts | null {
    if (this.pinDirections.get(pin) === 1) return null;
    return this.pinVolts.get(pin) ?? null;
  }

  /** The pins that are at the volts of an analog output (getPinVolts). */
  analogOutputPins(): number[] {
    return [...this.pinVolts.keys()].filter((pin) => this.getPinVolts(pin) !== null);
  }

  private tellVolts(pin: number, output: PinVolts | null): void {
    for (const cb of this.pinVoltsListeners.get(pin) ?? []) cb(pin, output);
  }

  // ── Analog voltage API ───────────────────────────────────────────────────

  /**
   * Register callback when external code sets an analog voltage on a pin.
   */
  onAnalogChange(pin: number, callback: AnalogCallback): () => void {
    if (!this.analogListeners.has(pin)) {
      this.analogListeners.set(pin, new Set());
    }
    this.analogListeners.get(pin)!.add(callback);
    return () => {
      this.analogListeners.get(pin)?.delete(callback);
    };
  }

  /**
   * Inject a simulated analog voltage (0–5V) on an Arduino pin.
   * Notifies any registered analog listeners.
   */
  setAnalogVoltage(arduinoPin: number, voltage: number): void {
    const callbacks = this.analogListeners.get(arduinoPin);
    if (callbacks) {
      callbacks.forEach((cb) => cb(arduinoPin, voltage));
    }
  }

  // ── Utility ──────────────────────────────────────────────────────────────

  getListenersCount(): number {
    let count = 0;
    this.listeners.forEach((set) => (count += set.size));
    return count;
  }

  clearAllListeners() {
    this.listeners.clear();
    this.pwmListeners.clear();
    this.analogListeners.clear();
    this.pinVoltsListeners.clear();
    this.outputPins.clear();
    this.pinDirections.clear();
  }
}
