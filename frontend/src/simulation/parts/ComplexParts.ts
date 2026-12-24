import { useSimulatorStore } from '../../store/useSimulatorStore';
import { useElectricalStore } from '../../store/useElectricalStore';
import {
  ldrModuleAoVolts,
  ldrModuleDoHigh,
  ldrModuleDoThreshold,
  ldrModuleFixedOhms,
  ldrParams,
  ldrResistance,
} from '../spice/ldrModel';
import { PartSimulationRegistry } from './PartSimulationRegistry';
import { attachSpiDevice } from '../buses';
import type { AnySimulator, PartSimulationLogic } from './PartSimulationRegistry';
import { RP2040Simulator } from '../RP2040Simulator';
import { getADC, setAdcVoltage, emitPropertyChange, elementNumber, analogRailVolts, guestMillis } from './partUtils';
import { traceDetailed } from '../PinTrace';
import { solveFeedsAdcPad } from '../spice/solveFedAdcPads';
import { registerSensorUpdate, unregisterSensorUpdate } from '../SensorUpdateRegistry';
import { LOG_SLIDER_STEPS, logSliderToValue } from '../sensorControlConfig';
import { fontWithCgram } from './lcdCgram';
import { RGB_LED_CHANNELS, rgbLedCommon, rgbLedSenseKey } from '../rgbLed';
import { reportLedBurnout, reportLedFault, solvedBranchAmps, solvedLedBranch } from './ledBranch';
import { BUZZER_SOUND_A, BUZZER_TONE_HZ, buzzerSenseSource } from '../benchParts';
import { branchKey } from '../spice/branchKey';
import { isAuxRailNet } from '../spice/boardPinGroups';

// ─── Helpers ────────────────────────────────────────────────────────────────

// ─── RGB LED ─────────────────────────────────────────────────────────────────

/**
 * RGB LED: three LED dies joined at COM (velxio/velxio-prod#174). Each colour
 * glows from the current the circuit gives its die, read from the die's own
 * 0 V sense source (the 'rgb-led' card in componentToSpice) exactly as a
 * single LED reads its own (ledBranch.ts): a PWM pin shows as its duty, a
 * colour with no series resistor burns out, and the resistors and the COM
 * wiring decide what lights. wokwi-rgb-led's ledRed / ledGreen / ledBlue are
 * 0-1 brightnesses (it draws rgb(ledRed * 255, ...)); this part used to write
 * 0-255 into them, so any duty above zero drew full brightness.
 *
 * Before the first solve lands, a colour follows its pin's level (its duty for
 * a PWM pin) while COM is wired: lit on HIGH, or on LOW for `common: 'anode'`
 * (a pin trace reads a ground and a supply pin alike, so only the solve tells
 * an 'auto' COM on a supply apart).
 */
const RGB_HOLD_MS = 500;

PartSimulationRegistry.register('rgb-led', {
  attachEvents: (element, simulator, getArduinoPinHelper, componentId, getPinResolver) => {
    const pinManager = (simulator as any).pinManager;
    if (!pinManager) return () => {};

    const el = element as any;
    const unsubscribers: (() => void)[] = [];
    const useResolver = typeof getPinResolver === 'function';
    const properties = () =>
      useSimulatorStore.getState().components.find((c) => c.id === componentId)?.properties;

    // The pin side, for the moments before a solve: each colour's level
    // (null while its pin is not wired) and what COM sits on.
    const level: Array<number | null> = RGB_LED_CHANNELS.map(() => null);
    let comState: 'LOW' | 'HIGH' | null = null;
    // The last solved brightness of each colour, held through the gaps
    // between solves as a single LED holds its own.
    const lastSolved = RGB_LED_CHANNELS.map(() => 0);
    const lastSolvedTs = RGB_LED_CHANNELS.map(() => 0);
    // Latches once a colour is destroyed by overcurrent; a fresh Run re-arms it.
    let burnt = false;

    const write = (values: number[]) => {
      RGB_LED_CHANNELS.forEach((ch, i) => {
        el[ch.prop] = values[i] ?? 0;
      });
    };

    const fallback = (i: number): number => {
      const v = level[i];
      if (v === null || v === undefined || comState === null) return 0;
      const common = rgbLedCommon(properties());
      const anode = common === 'anode' || (common === 'auto' && comState === 'HIGH');
      if (anode) return comState === 'HIGH' ? 1 - v : 0;
      return comState === 'LOW' ? v : 0;
    };

    const update = () => {
      if (burnt) {
        write([0, 0, 0]);
        return;
      }
      const out = RGB_LED_CHANNELS.map(() => 0);
      const now = Date.now();
      for (let i = 0; i < RGB_LED_CHANNELS.length; i++) {
        const ch = RGB_LED_CHANNELS[i]!;
        const reading = solvedLedBranch(rgbLedSenseKey(componentId, ch.pin));
        if (reading.kind === 'unstable') {
          burnt = true;
          write([0, 0, 0]);
          reportLedFault(
            componentId,
            'led-burnout',
            `RGB LED's ${ch.colour} channel destroyed — the circuit has no stable solution ` +
              `(the solver returned an undefined current). This almost always means that ` +
              `colour has no series resistor. Add a resistor in series with its pin.`,
          );
          return;
        }
        if (reading.kind === 'over') {
          burnt = true;
          write([0, 0, 0]);
          reportLedBurnout(componentId, reading.current, `RGB LED's ${ch.colour} channel`);
          return;
        }
        if (reading.kind === 'lit') {
          out[i] = reading.brightness;
          lastSolved[i] = reading.brightness;
          lastSolvedTs[i] = now;
          continue;
        }
        if (lastSolvedTs[i]! > 0 && now - lastSolvedTs[i]! < RGB_HOLD_MS) {
          out[i] = lastSolved[i]!;
          continue;
        }
        out[i] = fallback(i);
      }
      write(out);
    };

    // COM: ground (LOW) or a supply (HIGH), read the way an LED reads its cathode.
    if (useResolver) {
      const com = getPinResolver!('COM');
      if (com) {
        const read = (state: string) => (state === 'LOW' ? 'LOW' : state === 'HIGH' ? 'HIGH' : null);
        comState = read(com.getCurrentState());
        unsubscribers.push(
          com.onChange((state) => {
            comState = read(state);
            update();
          }),
        );
      }
    } else if (getArduinoPinHelper('COM') === -1) {
      comState = 'LOW'; // wired to a ground or rail pin: taken as ground, as before
    }

    RGB_LED_CHANNELS.forEach((ch, i) => {
      if (useResolver) {
        const resolver = getPinResolver!(ch.pin);
        if (resolver) {
          const state = resolver.getCurrentState();
          level[i] = state === 'HIGH' ? 1 : state === 'LOW' ? 0 : null;
          unsubscribers.push(
            resolver.onChange((st) => {
              level[i] = st === 'HIGH' ? 1 : st === 'LOW' ? 0 : null;
              update();
            }),
          );
        }
      } else {
        const pin = getArduinoPinHelper(ch.pin);
        if (pin !== null && pin >= 0) {
          level[i] = 0;
          unsubscribers.push(
            pinManager.onPinChange(pin, (_: number, state: boolean) => {
              level[i] = state ? 1 : 0;
              update();
            }),
          );
        }
      }
      // A PWM pin's duty, for the moments before a solve (the solve itself
      // weighs the pin's HIGH and LOW states by the duty).
      const rawPin = getArduinoPinHelper(ch.pin);
      if (rawPin !== null && rawPin >= 0) {
        unsubscribers.push(
          pinManager.onPwmChange(rawPin, (_: number, dc: number) => {
            level[i] = Math.max(0, Math.min(1, dc));
            update();
          }),
        );
      }
    });

    unsubscribers.push(
      useElectricalStore.subscribe((state, prev) => {
        if (
          state.branchCurrents !== prev.branchCurrents ||
          state.timeWaveforms !== prev.timeWaveforms ||
          state.window !== prev.window
        )
          update();
      }),
    );

    update();
    return () => unsubscribers.forEach((u) => u());
  },
});

// ─── Potentiometer (rotary) ──────────────────────────────────────────────────

/**
 * The knob's wiper reaches the ADC through one writer at a time.
 *
 * Wired to VCC and GND, the potentiometer is a divider in the netlist
 * (componentToSpice), and every solve writes SIG's volts into the ADC
 * (connectAnalogInputsToMcu). The part also wrote raw / 1023 * Vref there on
 * each input. A solve reports the knob where it was when the solve began, so
 * while the knob turned, a solve that landed after the next input wrote the
 * older position over the newer one: a rising knob read backwards for one
 * sample now and then (14% -> 7% -> 15%, 29% -> 20% -> 30% on an ESP32).
 *
 * So the part writes SIG only while the solve does not: before the first
 * solve lands, with no solver, with the pot not fully wired (SIG alone has no
 * netlist model), and on a board or pad the solve feed has no table for. What
 * the solve fed is read from what its latest pass wrote (solveFedAdcPads.ts),
 * never inferred from the store: a board the feed skips would otherwise be
 * left with no writer, the knob frozen at the first solve. Once a solve feeds
 * the pad, a turn of the knob only asks for the next solve; solves run one at
 * a time and land in order, so the reading follows the knob without going
 * back.
 */
PartSimulationRegistry.register('potentiometer', {
  attachEvents: (element, simulator, getArduinoPinHelper, componentId) => {
    const pin = getArduinoPinHelper('SIG');

    const refVoltage = analogRailVolts(simulator);

    const onInput = () => {
      const rawStr = (element as any).value ?? '0';
      const raw = parseInt(rawStr, 10);
      if (pin !== null && !solveFeedsAdcPad(simulator, pin)) {
        const volts = (raw / 1023.0) * refVoltage;
        setAdcVoltage(simulator, pin, volts);
      }
      // Mirror to store so the SPICE netlist re-solves (op-amp
      // comparators, divider-driven circuits etc. depend on this).
      emitPropertyChange(componentId, 'value', raw);
    };

    onInput();

    element.addEventListener('input', onInput);
    return () => element.removeEventListener('input', onInput);
  },
});

// ─── Slide Potentiometer ─────────────────────────────────────────────────────

PartSimulationRegistry.register('slide-potentiometer', {
  attachEvents: (element, avrSimulator, getArduinoPinHelper, componentId) => {
    const arduinoPin = getArduinoPinHelper('SIG') ?? getArduinoPinHelper('OUT');

    const el = element as any;
    const refVoltage = analogRailVolts(avrSimulator);

    const onInput = () => {
      const min = Number(el.min ?? 0);
      const max = Number(el.max ?? 1023);
      const value = Number(el.value ?? 0);
      const normalized = (value - min) / (max - min || 1);
      // One writer at a time, as with the rotary one above.
      if (arduinoPin !== null && !solveFeedsAdcPad(avrSimulator, arduinoPin)) {
        const volts = normalized * refVoltage;
        setAdcVoltage(avrSimulator, arduinoPin, volts);
      }
      emitPropertyChange(componentId, 'value', value);
    };

    onInput();

    element.addEventListener('input', onInput);
    return () => element.removeEventListener('input', onInput);
  },
});

// ─── Photoresistor Sensor ────────────────────────────────────────────────────

/**
 * Photoresistor sensor module (the LM393 light-sensor board): its light
 * level comes from the project's `lux`, the Sensors panel or the element.
 * The element exposes `ledDO` and `ledPower` for display only.
 *
 * AO is the circuit's. The SPICE mapper models the module (componentToSpice:
 * the fixed 10 kOhm from VCC to AO, the LDR from AO to GND), and the solve
 * writes AO into the ADC after every change of light
 * (connectAnalogInputsToMcu). This part used to write (lux / 1000) * 5 V there
 * as well, which knew neither the divider nor the board's supply: 2.5 V at
 * 500 lux on an ESP32, where the circuit gives 0.41 V. Between that write and
 * the next solve, its value is what the sketch read (velxio/velxio-prod#188).
 *
 * So the part writes AO only while no solve knows the pin (before the first
 * one lands, or with no solver at all), and then it writes what that solve
 * will give with the module on the board's own supply, from the same LDR
 * model (ldrModel.ts). Once a solve knows AO's net, the circuit owns AO, and
 * a light change only asks for the next solve.
 *
 * DO is the module's comparator (ldrModuleDoHigh): HIGH while AO is above
 * `threshold` (2.5 V), in the dark, LOW in the light. Its LED (`ledDO`)
 * lights when DO is LOW, as on the board and in Wokwi, whether DO is wired or
 * not. A board that takes its inputs from the solve (spiceDrivenInputs) reads
 * DO from the circuit, which models the comparator's open-collector output
 * and the board's 10 kOhm pull-up (componentToSpice); any other gets the level
 * from here. Before, nothing drove DO, and the LED copied the board pin's own
 * level (velxio/velxio-prod#227).
 */
PartSimulationRegistry.register('photoresistor-sensor', {
  attachEvents: (element, avrSimulator, getArduinoPinHelper, componentId) => {
    const pinAO = getArduinoPinHelper('AO') ?? getArduinoPinHelper('A0');
    const pinDO = getArduinoPinHelper('DO') ?? getArduinoPinHelper('D0');

    const unsubscribers: (() => void)[] = [];

    const solveKnowsAo = () =>
      useElectricalStore.getState().pinNetMap.has(`${componentId}:AO`);
    const writeAo = (lux: number) => {
      if (pinAO === null || solveKnowsAo()) return;
      const props =
        useSimulatorStore.getState().components.find((c) => c.id === componentId)?.properties ??
        {};
      setAdcVoltage(
        avrSimulator,
        pinAO,
        ldrModuleAoVolts(
          analogRailVolts(avrSimulator),
          ldrResistance(lux, ldrParams(props)),
          ldrModuleFixedOhms(props),
        ),
      );
    };

    // The project's illumination (the canvas copies properties.lux onto the
    // element; the panel keeps it in step while running), 500 lux when it
    // sets none, as in the SPICE mapper.
    const el = element as unknown as { lux?: unknown; ledDO?: boolean };
    let lux = elementNumber(el.lux, 500);
    writeAo(lux);

    // DO and its LED (see above). The comparator reads the divider's own
    // level on the module's supply, as the netlist's does (componentToSpice):
    // once a solve has landed, the supply is what it solved between VCC and
    // GND (none with either leg unwired); before one, the board's rail.
    const solvedVolts = (pin: string): number | undefined => {
      const { pinNetMap, nodeVoltages } = useElectricalStore.getState();
      const net = pinNetMap.get(`${componentId}:${pin}`);
      if (net === undefined) return undefined;
      if (net === '0') return 0;
      const v = nodeVoltages[net];
      return typeof v === 'number' && Number.isFinite(v) ? v : undefined;
    };
    const pushesDo =
      pinDO !== null &&
      pinDO >= 0 &&
      !(avrSimulator as { spiceDrivenInputs?: boolean }).spiceDrivenInputs;
    let pushedDo: boolean | undefined;
    const refreshDo = (luxNow?: number) => {
      const props =
        useSimulatorStore.getState().components.find((c) => c.id === componentId)?.properties ??
        {};
      const light = luxNow ?? elementNumber(props.lux, lux);
      const solved = useElectricalStore.getState().pinNetMap.size > 0;
      const gnd = solvedVolts('GND');
      const vcc = solvedVolts('VCC');
      const supply = !solved
        ? analogRailVolts(avrSimulator)
        : vcc !== undefined && gnd !== undefined
          ? vcc - gnd
          : 0;
      const level = ldrModuleAoVolts(
        supply,
        ldrResistance(light, ldrParams(props)),
        ldrModuleFixedOhms(props),
      );
      const powered = supply > 0.5;
      const high = powered && ldrModuleDoHigh(level, ldrModuleDoThreshold(props));
      el.ledDO = powered && !high;
      if (pushesDo && pushedDo !== high) {
        pushedDo = high;
        avrSimulator.setPinState(pinDO!, high);
      }
    };
    refreshDo(lux);
    unsubscribers.push(
      useElectricalStore.subscribe((state, prev) => {
        if (state.nodeVoltages !== prev.nodeVoltages || state.pinNetMap !== prev.pinNetMap) refreshDo();
      }),
    );

    // Watch element's 'input' events in case the element supports it
    const onInput = () => {
      const val = (element as any).value;
      if (val !== undefined) {
        // The slider position maps to lux LOGARITHMICALLY (same curve as the
        // Sensors popover): an LDR's whole useful range lives in the low
        // decades, and the linear map crammed it into the first few percent
        // of travel. Mirror it to the store, which re-solves the circuit.
        lux = logSliderToValue((val / 1023) * LOG_SLIDER_STEPS, 0, 1000);
        writeAo(lux);
        refreshDo(lux);
        emitPropertyChange(componentId, 'lux', lux);
      }
    };
    element.addEventListener('input', onInput);
    unsubscribers.push(() => element.removeEventListener('input', onInput));

    // SensorControlPanel: lux 0–1000. The property change re-solves the
    // circuit, which writes AO.
    registerSensorUpdate(componentId, (values) => {
      if ('lux' in values) {
        el.lux = values.lux;
        lux = values.lux as number;
        writeAo(lux);
        refreshDo(lux);
        emitPropertyChange(componentId, 'lux', values.lux);
      }
    });

    return () => {
      unsubscribers.forEach((u) => u());
      unregisterSensorUpdate(componentId);
    };
  },
});

// ─── Analog Joystick ─────────────────────────────────────────────────────────

/**
 * Analog Joystick — two axes (xValue/yValue 0-1023) + button press
 * Wokwi pins: VRX (X axis), VRY (Y axis), SW (button)
 */
PartSimulationRegistry.register('analog-joystick', {
  attachEvents: (element, avrSimulator, getArduinoPinHelper, componentId) => {
    // wokwi-analog-joystick uses VERT/HORZ/SEL pin names
    const pinX =
      getArduinoPinHelper('VERT') ?? getArduinoPinHelper('VRX') ?? getArduinoPinHelper('XOUT');
    const pinY =
      getArduinoPinHelper('HORZ') ?? getArduinoPinHelper('VRY') ?? getArduinoPinHelper('YOUT');
    const pinSW = getArduinoPinHelper('SEL') ?? getArduinoPinHelper('SW');
    const el = element as any;

    // wokwi-analog-joystick exposes xValue/yValue as DIRECTION (-1 / 0 / +1),
    // not pot-style 0..1023.  See @wokwi/elements analog-joystick-element.js:
    // arrow-zone clicks call mousedown(e, dx, dy) where dx,dy ∈ {-1, 0, +1};
    // mouseup snaps back to 0.  Map that tri-state to an ADC voltage:
    //   -1 → 0 V   |   0 → VCC/2 (center)   |   +1 → VCC
    const vcc = analogRailVolts(avrSimulator);
    const centerV = vcc / 2;
    const dirToVolts = (d: number) => ((Math.max(-1, Math.min(1, d)) + 1) / 2) * vcc;

    // Initialize to center position and button not pressed
    if (pinX !== null) setAdcVoltage(avrSimulator, pinX, centerV);
    if (pinY !== null) setAdcVoltage(avrSimulator, pinY, centerV);
    if (pinSW !== null) avrSimulator.setPinState(pinSW, true); // HIGH = not pressed

    const onMove = () => {
      if (pinX !== null) {
        setAdcVoltage(avrSimulator, pinX, dirToVolts(Number(el.xValue ?? 0)));
      }
      if (pinY !== null) {
        setAdcVoltage(avrSimulator, pinY, dirToVolts(Number(el.yValue ?? 0)));
      }
    };

    const onPress = () => {
      if (pinSW !== null) avrSimulator.setPinState(pinSW, false); // Active LOW
      el.pressed = true;
    };
    const onRelease = () => {
      if (pinSW !== null) avrSimulator.setPinState(pinSW, true);
      el.pressed = false;
    };

    element.addEventListener('input', onMove);
    element.addEventListener('joystick-move', onMove);
    element.addEventListener('button-press', onPress);
    element.addEventListener('button-release', onRelease);

    // SensorControlPanel: xAxis/yAxis -512..512 → voltage 0–VCC (center = VCC/2)
    registerSensorUpdate(componentId, (values) => {
      if ('xAxis' in values && pinX !== null) {
        setAdcVoltage(avrSimulator, pinX, (((values.xAxis as number) + 512) / 1023) * vcc);
      }
      if ('yAxis' in values && pinY !== null) {
        setAdcVoltage(avrSimulator, pinY, (((values.yAxis as number) + 512) / 1023) * vcc);
      }
    });

    return () => {
      element.removeEventListener('input', onMove);
      element.removeEventListener('joystick-move', onMove);
      element.removeEventListener('button-press', onPress);
      element.removeEventListener('button-release', onRelease);
      unregisterSensorUpdate(componentId);
    };
  },
});

// ─── Servo ───────────────────────────────────────────────────────────────────

/** A simulator's `onPinChangeWithTime` sink: every pin edge with its time. */
type PinTimeSink = (pin: number, state: boolean, timeMs: number) => void;

interface PinTimeTap {
  /** The parts listening (one per servo on the board). */
  listeners: Set<PinTimeSink>;
  /** The sink that was there before (the oscilloscope's), still called first. */
  prev: PinTimeSink | null;
  /** What the simulator's slot holds while any part listens. */
  dispatch: PinTimeSink;
}

const pinTimeTaps = new WeakMap<RP2040Simulator, PinTimeTap>();

/**
 * Listen to every pin edge of an RP2040 with its time, beside whatever else
 * does. The simulator has one `onPinChangeWithTime` slot, which the store
 * fills with the oscilloscope's sink; each servo used to overwrite it, so with
 * two servos on a Pico only the last one attached moved, the scope went blind
 * while a servo was on the canvas, and detaching any servo nulled the slot,
 * stopping the other servo and the scope for good. One dispatcher per
 * simulator now fans each edge out to the sink that was there and to every
 * listener; the last listener to leave puts the old sink back. Returns the
 * unsubscribe.
 */
function tapPinChangeWithTime(sim: RP2040Simulator, listener: PinTimeSink): () => void {
  let tap = pinTimeTaps.get(sim);
  if (!tap) {
    const t: PinTimeTap = {
      listeners: new Set(),
      prev: null,
      dispatch: (pin, state, timeMs) => {
        t.prev?.(pin, state, timeMs);
        for (const l of [...t.listeners]) l(pin, state, timeMs);
      },
    };
    pinTimeTaps.set(sim, (tap = t));
  }
  const t = tap;
  if (sim.onPinChangeWithTime !== t.dispatch) {
    // First listener, or the slot was filled again since (a new scope sink):
    // keep what is there and call it first.
    t.prev = sim.onPinChangeWithTime;
    sim.onPinChangeWithTime = t.dispatch;
  }
  t.listeners.add(listener);
  return () => {
    t.listeners.delete(listener);
    if (t.listeners.size === 0 && sim.onPinChangeWithTime === t.dispatch) {
      sim.onPinChangeWithTime = t.prev;
    }
  };
}

/** The names a servo's signal pin has had in saved projects. */
const SERVO_SIGNAL_PINS = ['PWM', 'SIG', '1'];

/**
 * Servo motor — measures actual PWM pulse width from pin state changes.
 *
 * Standard RC servo protocol:
 *   - 50 Hz signal (20 ms period)
 *   - Pulse width 544 µs → 0°, 1472 µs → 90°, 2400 µs → 180°
 *   (Arduino Servo.h uses 544–2400 µs, NOT the generic 1000–2000 µs range)
 *
 * Approach: subscribe to the servo's PWM pin state changes, record the CPU
 * cycle count at the rising edge, then compute pulse width on the falling edge.
 * avr8js re-schedules Timer1 every 8 CPU cycles (prescaler=8), so each HIGH
 * and LOW transition fires in a separate count() call with a distinct cpu.cycles
 * value → the measurement is cycle-accurate.
 *
 * Fallback: the signal's wire goes to something this part cannot follow to a
 * pin of the board (pinSIG === null): poll the OCR1A/ICR1 registers via
 * requestAnimationFrame (less accurate but still functional). With no wire on
 * the signal there is nothing to hear and the horn stays where it is.
 */
PartSimulationRegistry.register('servo', {
  attachEvents: (element, avrSimulator, getArduinoPinHelper, componentId) => {
    const pinSIG = SERVO_SIGNAL_PINS.reduce<number | null>(
      (pin, name) => pin ?? getArduinoPinHelper(name),
      null,
    );
    const el = element as any;

    // Arduino Servo.h actual pulse range (544µs = 0°, 2400µs = 180°)
    const MIN_PULSE_US = 544;
    const MAX_PULSE_US = 2400;
    const CPU_HZ = 16_000_000;

    // ── RP2040 path: measure GPIO pulse timing via onPinChangeWithTime ───────
    // Arduino-Pico Servo library uses PIO (not hardware PWM) — PIO toggles GPIO
    // directly, which fires gpio.addListener → onPinChangeWithTime with the
    // accurate simulation time from SimulationClock.nanosCounter. Shared with
    // the scope and the other servos (tapPinChangeWithTime).
    if (avrSimulator instanceof RP2040Simulator && pinSIG !== null) {
      let riseTimeMs = -1;

      // Self-calibrating pulse range: the PIO clock divider may not match
      // exactly, producing pulses offset from the standard 544-2400µs range.
      // Track the minimum observed pulse (= 0° reference) and map using the
      // known standard spread (MAX_PULSE_US - MIN_PULSE_US = 1856µs).
      let observedMin = Infinity;
      const EXPECTED_SPREAD = MAX_PULSE_US - MIN_PULSE_US; // 1856

      return tapPinChangeWithTime(avrSimulator, (pin, state, timeMs) => {
        if (pin !== pinSIG) return;
        if (state) {
          riseTimeMs = timeMs;
        } else if (riseTimeMs >= 0) {
          const pulseUs = (timeMs - riseTimeMs) * 1000;
          riseTimeMs = -1;

          // Reject noise: only consider pulses in a reasonable servo range
          if (pulseUs < 100 || pulseUs > 25000) return;

          // Update calibration baseline
          if (pulseUs < observedMin) observedMin = pulseUs;

          // Try standard range first
          if (pulseUs >= MIN_PULSE_US && pulseUs <= MAX_PULSE_US) {
            const angle = Math.round(((pulseUs - MIN_PULSE_US) / EXPECTED_SPREAD) * 180);
            el.angle = Math.max(0, Math.min(180, angle));
          } else if (observedMin < Infinity) {
            // Self-calibrated range: use observedMin as 0° reference
            const rangeMax = observedMin + EXPECTED_SPREAD;
            if (pulseUs >= observedMin - 50 && pulseUs <= rangeMax + 200) {
              const angle = Math.round(((pulseUs - observedMin) / EXPECTED_SPREAD) * 180);
              el.angle = Math.max(0, Math.min(180, angle));
            }
          }
        }
      });
    }

    // ── A board behind a bridge (ESP32, STM32): its PWM, or its edges ──
    // Esp32BridgeShim has pinManager but getCurrentCycles() returns -1. The
    // PWM a peripheral makes is told as a duty and moves no edge (LEDC); a
    // pulse the sketch makes itself, from a timer's interrupt (the STM32's
    // Servo library) or a loop, is edges only, timed on the guest's clock
    // where the engine runs in the browser. A pad whose PWM is on is read
    // from it alone: an engine may play its edges as well.
    if (pinSIG !== null && !(avrSimulator instanceof RP2040Simulator)) {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const pinManager = (avrSimulator as any).pinManager as
        | import('../PinManager').PinManager
        | undefined;

      const hasCpuCycles =
        typeof (avrSimulator as any).getCurrentCycles === 'function' &&
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        (avrSimulator as any).getCurrentCycles() >= 0;

      if (pinManager && !hasCpuCycles) {
        // A servo reads the PULSE WIDTH, not the duty cycle: the same 1.5 ms is
        // 7.5 % at 50 Hz and 49.5 % at 330 Hz. The engine reports the frequency
        // alongside the duty when it knows it (ESP32Servo runs servos at 50, 200
        // and 330 Hz); without one, assume the 50 Hz every Servo library defaults to.
        const DEFAULT_SERVO_HZ = 50;
        const turn = (pulseUs: number) => {
          // Outside what any RC servo accepts: a disabled output or plain PWM.
          if (!(pulseUs >= 200 && pulseUs <= 4000)) return;
          const angle = Math.round(((pulseUs - MIN_PULSE_US) / (MAX_PULSE_US - MIN_PULSE_US)) * 180);
          el.angle = Math.max(0, Math.min(180, angle));
        };
        const offPwm = pinManager.onPwmChange(pinSIG, (pin, dutyCycle) => {
          turn((dutyCycle * 1e6) / (pinManager.getPwmFreq(pin) || DEFAULT_SERVO_HZ));
        });
        let riseMs: number | null = null;
        const offEdges = pinManager.onPinChange(pinSIG, (pin, high) => {
          const now = pinManager.getPwmValue(pin) > 0 ? null : guestMillis(avrSimulator);
          if (!high && riseMs !== null && now !== null) turn((now - riseMs) * 1000);
          riseMs = high ? now : null;
        });
        return () => {
          offPwm();
          offEdges();
        };
      }
    }

    // ── AVR primary: cycle-accurate pulse width measurement ────────────
    if (pinSIG !== null) {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const pinManager = (avrSimulator as any).pinManager as
        | import('../PinManager').PinManager
        | undefined;
      if (pinManager) {
        let riseTime = -1; // cycle count at last rising edge

        const getCycles = () =>
          typeof (avrSimulator as any).getCurrentCycles === 'function'
            ? // eslint-disable-next-line @typescript-eslint/no-explicit-any
              ((avrSimulator as any).getCurrentCycles() as number)
            : // eslint-disable-next-line @typescript-eslint/no-explicit-any
              (((avrSimulator as any).cpu?.cycles ?? 0) as number);

        const clockHz =
          typeof (avrSimulator as any).getClockHz === 'function'
            ? // eslint-disable-next-line @typescript-eslint/no-explicit-any
              ((avrSimulator as any).getClockHz() as number)
            : CPU_HZ;

        const unsubscribe = pinManager.onPinChange(pinSIG, (_pin, state) => {
          if (state) {
            riseTime = getCycles();
          } else if (riseTime >= 0) {
            const pulseCycles = getCycles() - riseTime;
            const pulseUs = (pulseCycles / clockHz) * 1_000_000;
            riseTime = -1;
            // Any pulse a servo takes moves the horn, and past either end it
            // sits on the stop (velxio/velxio-prod#168). Only 544-2400 us used
            // to count: the Servo library's own 0 degree pulse jitters around
            // 544 us (543.4-544.6 us from its Timer1 ISR), so most of them were
            // dropped, and with attach(pin, 500, 2500) write(0) and write(180)
            // never moved it. A real servo has a dead band of about 10 us and
            // hard stops at both ends. Same window and clamp as the ESP32 path.
            if (pulseUs < 200 || pulseUs > 4000) return;
            const angle = Math.round(((pulseUs - MIN_PULSE_US) / (MAX_PULSE_US - MIN_PULSE_US)) * 180);
            el.angle = Math.max(0, Math.min(180, angle));
          }
        });

        return () => {
          unsubscribe();
        };
      }
    }

    // ── No wire on the signal: no pulse, and the horn does not move ─────
    // The registers below are Timer1's, whoever is wired to it: a servo with
    // its signal loose followed the sketch all the same, so somebody who had
    // forgotten that wire was never told.
    const hasSignalWire = useSimulatorStore
      .getState()
      .wires.some((w) =>
        [w.start, w.end].some((end) => end.componentId === componentId && SERVO_SIGNAL_PINS.includes(end.pinName)),
      );
    if (!hasSignalWire) return () => {};

    // ── Fallback: poll OCR1A/ICR1 registers when the wire cannot be followed ──
    // OCR1A low byte = 0x88, high byte = 0x89
    // ICR1L = 0x86, ICR1H = 0x87
    const OCR1AL = 0x88;
    const OCR1AH = 0x89;
    const ICR1L = 0x86;
    const ICR1H = 0x87;
    const SERVO_PERIOD_US = 20000;

    let rafId: number | null = null;
    let lastOcr1a = -1;

    const poll = () => {
      if (!avrSimulator.isRunning()) {
        rafId = requestAnimationFrame(poll);
        return;
      }

      const cpu = (avrSimulator as any).cpu;
      if (!cpu) {
        rafId = requestAnimationFrame(poll);
        return;
      }

      const ocr1a = cpu.data[OCR1AL] | (cpu.data[OCR1AH] << 8);
      if (ocr1a !== lastOcr1a) {
        lastOcr1a = ocr1a;
        const icr1 = cpu.data[ICR1L] | (cpu.data[ICR1H] << 8);

        let pulseUs: number;
        if (icr1 > 0) {
          pulseUs = (ocr1a / icr1) * SERVO_PERIOD_US;
        } else {
          // prescaler 8, 16MHz → 0.5µs per tick
          pulseUs = ocr1a * 0.5;
        }

        const clamped = Math.max(MIN_PULSE_US, Math.min(MAX_PULSE_US, pulseUs));
        const angle = Math.round(((clamped - MIN_PULSE_US) / (MAX_PULSE_US - MIN_PULSE_US)) * 180);
        el.angle = angle;
      }

      rafId = requestAnimationFrame(poll);
    };

    rafId = requestAnimationFrame(poll);

    return () => {
      if (rafId !== null) cancelAnimationFrame(rafId);
    };
  },
});

// ─── Buzzer ──────────────────────────────────────────────────────────────────

/**
 * Buzzer: plays the note of the pin that drives it, over the Web Audio API.
 *
 * The note is, in this order: the frequency the board's engine tells with a
 * PWM's duty; on an AVR, the one its tone() sets in Timer2; the one the pin's
 * edges show; and a steady note for a pin that is held.
 */
/** What a pin held HIGH plays, and edges that tell no pitch. */
const BUZZER_STEADY_HZ = 440;
/** How long a pin that starts to move may take to tell its pitch, before it plays the steady note: two periods of 50 Hz. */
const BUZZER_PITCH_WAIT_MS = 40;
/** Two rising edges further apart than this are not a pitch: 20 Hz. */
const BUZZER_LONGEST_PERIOD_MS = 50;
/** How long a pin rests before the note it was playing is over: more than half that period. */
const BUZZER_REST_MS = 30;
/** The same where the pin's edges are not timed one by one (see edgesAreTimed):
 *  a dozen publish windows of the solve, each of which may land on a rest. */
const BUZZER_COARSE_REST_MS = 400;

PartSimulationRegistry.register('buzzer', {
  attachEvents: (element, avrSimulator, getArduinoPinHelper, componentId, getPinResolver) => {
    // The lead the board pin is on: lead 1 when a pin reaches it, as the part
    // always looked, and otherwise lead 2 when lead 1 is on a rail. The
    // element's leads are 1 (black) and 2 (red), and the usual wiring puts the
    // red one on the pin and the black one on GND. Asking lead 1 alone, the
    // part followed GND there ("pin -1") and never sounded: 2,132 of the 3,769
    // saved buzzers beside a board were wired that way (2026-12-12), and the
    // classroom examples are too. With lead 1 in the air the circuit is open
    // and the buzzer is silent, as it was.
    const lead1 = getArduinoPinHelper('1');
    const onLead2 = lead1 !== null && lead1 < 0 && (getArduinoPinHelper('2') ?? -1) >= 0;
    const pinSIG = onLead2
      ? getArduinoPinHelper('2')
      : lead1 ?? getArduinoPinHelper('+') ?? getArduinoPinHelper('POS');
    const pinManager = (avrSimulator as any).pinManager;
    // PWM tracking still needs the integer pin number; resolver doesn't
    // expose duty. The HIGH/LOW path migrates to PinResolver below.
    const useResolver = typeof getPinResolver === 'function';
    const sigResolver = useResolver
      ? onLead2
        ? getPinResolver!('2')
        : getPinResolver!('1') ?? getPinResolver!('+') ?? getPinResolver!('POS')
      : null;

    let audioCtx: AudioContext | null = null;
    let activeOsc: OscillatorNode | null = null; // the note currently sounding (one per click)
    let activeGain: GainNode | null = null;
    let isSounding = false;
    // While the pin is driven by hardware PWM (analogWrite/Timer), the PWM
    // handler owns the audio. The digital HIGH/LOW path is only for tone()
    // (software pin toggling); on a PWM pin its ~490Hz carrier would otherwise
    // fire spurious onsets at the duty edges. This flag mutes that path.
    let pwmActive = false;
    let pwmHz = 0; // what that PWM last played
    const el = element as any;
    /** Whether it sounds, on its drawing: the buzzer element shows its music
     *  note while `hasSignal`. An overlay's part that sounds through this logic
     *  can draw it from `playing`. Each is written only where the element has it. */
    const drawSounding = (on: boolean) => {
      if (el.hasSignal !== undefined) el.hasSignal = on;
      if (el.playing !== undefined) el.playing = on;
    };

    // Timer2 register addresses
    const TCCR2A = 0xb0;
    const OCR2A = 0xb3;
    const TCCR2B = 0xb1;
    const F_CPU = 16_000_000;

    const prescalerTable: Record<number, number> = {
      1: 1,
      2: 8,
      3: 32,
      4: 64,
      5: 128,
      6: 256,
      7: 1024,
    };

    function getFrequency(cpu: any): number {
      const ocr2a = cpu.data[OCR2A] ?? 0;
      const tccr2b = cpu.data[TCCR2B] ?? 0;
      const csField = tccr2b & 0x07;
      const prescaler = prescalerTable[csField] ?? 64;
      // CTC mode: f = F_CPU / (2 × prescaler × (OCR2A + 1))
      return F_CPU / (2 * prescaler * (ocr2a + 1));
    }

    // ── Sample-accurate audio ────────────────────────────────────────────
    // PWM duty events arrive in per-frame batches (~16ms), so starting a note
    // "now" quantises every onset to the animation frame and a metronome
    // wobbles. We instead schedule each note on the AudioContext clock at the
    // time it happened in the simulation, with a small look-ahead. ONE
    // oscillator PER NOTE (created on the onset, stopped on the note-off) with a
    // short attack/release ramp: each note has a fresh fixed frequency and we
    // never automate gain/frequency on a long-lived node — Firefox in particular
    // clicks/pops on abrupt gain steps and glitches on live frequency changes.
    const LOOKAHEAD = 0.025; // target audio latency (~1-2 frames; aligns with the display)
    const ATTACK = 0.002; // 2 ms fade-in  — removes the start click/pop
    const RELEASE = 0.003; // 3 ms fade-out — removes the end click/pop
    let playWhen: number | null = null; // next scheduled audio time (monotonic)
    let lastSimMs: number | null = null; // simulated time of the previous onset
    let onWhen: number | null = null; // scheduled audio time of the current note's onset
    let onSimMs: number | null = null; // simulated time of the current note's onset

    function ensureCtx() {
      if (!audioCtx) audioCtx = new AudioContext();
      // Autoplay policy: the context starts 'suspended' until a user gesture.
      if (audioCtx.state === 'suspended') audioCtx.resume();
    }

    // Schedule onsets by their SIMULATED inter-onset spacing — exact and even,
    // because the firmware's clock is precise — advancing playWhen by the sim
    // gap (timeMs delta). A light pull holds the scheduling latency near
    // LOOKAHEAD, which bounds the slow sim↔audio clock drift and keeps the click
    // aligned with the on-screen playhead. Because the spacing comes straight
    // from the simulation (not a wall-clock average), turning a control (BPM,
    // K…) re-locks immediately and the rhythm stays even — no bursts, no
    // overlaps. whenFor sees ONLY onsets; note-offs are placed relative to their
    // own onset in stopTone.
    function whenFor(timeMs: number | undefined): number {
      const ctx = audioCtx!;
      const now = ctx.currentTime;
      if (timeMs === undefined || playWhen === null || lastSimMs === null) {
        playWhen = Math.max(now + LOOKAHEAD, (playWhen ?? 0) + 0.001);
        if (timeMs !== undefined) lastSimMs = timeMs;
        return playWhen;
      }
      const dSim = Math.max(0, (timeMs - lastSimMs) / 1000); // exact, even sim spacing
      let when = playWhen + dSim;
      when -= (when - now - LOOKAHEAD) * 0.2; // hold latency / absorb clock drift
      if (when < now + 0.003) when = now + 0.003;
      if (when <= playWhen) when = playWhen + 0.001; // strictly monotonic
      playWhen = when;
      lastSimMs = timeMs;
      return when;
    }

    // Ramp the note currently sounding down to silence ending at audio time
    // `off` and schedule its stop. Shared by stopTone (note-off) and the
    // monophonic guard in startTone (a pitch change with no note-off). Keeps the
    // envelope valid: never release before this note's own attack has finished,
    // nor in the past.
    //
    // Bounded-overlap note (guard path): on a normal metronome/melody — onsets
    // tens-to-hundreds of ms apart — the old note ends ~RELEASE before the next
    // onset. On a degenerate sub-4 ms onset (a >250-note/s trill, or two tone()
    // calls at the same simulated timestamp — neither of which a passive buzzer
    // produces) the `onWhen + ATTACK` floor pushes `off` past the next onset, so
    // two oscillators overlap for at most ~ATTACK+RELEASE (≈5 ms). That is
    // inaudible and still leak-free (one stop per note). We deliberately keep the
    // attack-finished envelope rather than clamp `off` down to the onset, which
    // would start the down-ramp from a gain that never reached its peak.
    function releaseActive(off: number) {
      const ctx = audioCtx;
      if (!ctx || !activeOsc || !activeGain) return;
      if (onWhen !== null && off < onWhen + ATTACK + 0.002) off = onWhen + ATTACK + 0.002;
      if (off < ctx.currentTime + 0.003) off = ctx.currentTime + 0.003;
      try {
        activeGain.gain.setValueAtTime(dutyLevel, off);
        activeGain.gain.linearRampToValueAtTime(0, off + RELEASE);
        activeOsc.stop(off + RELEASE + 0.001);
      } catch {
        /* already scheduled */
      }
      activeOsc = null;
      activeGain = null;
    }

    /** How loud a square wave of this duty cycle is.
     *
     *  A passive buzzer is driven by the pin, and what it puts out is the
     *  fundamental of that square wave — whose amplitude is sin(pi * duty).
     *  Loudest at 50%, and fading to nothing as the duty approaches either
     *  rail, where the pin is barely moving. So analogWrite() on a buzzer
     *  changes the volume, which is what people use it for, and tone() (a
     *  square wave at 50%) is unaffected: sin(pi/2) is 1.
     *
     *  Duty is only known on the PWM path; a tone driven by plain HIGH/LOW
     *  edges passes nothing and gets the full level. */
    const PEAK = 0.1;
    let dutyLevel = PEAK;
    const levelForDuty = (duty: number) =>
      PEAK * Math.sin(Math.PI * Math.min(1, Math.max(0, duty)));

    function startTone(freq: number, timeMs?: number) {
      ensureCtx();
      const ctx = audioCtx!;
      const when = whenFor(timeMs); // the scheduler tracks ONSETS only (clean rhythm)
      // Monophonic guard: a pitch change with no intervening note-off (a melody —
      // consecutive tone() calls) must REPLACE the current note, not stack a new
      // oscillator on top. Release the live note so it ends as the new one begins
      // (seamless legato) instead of orphaning it to play forever. Reads the
      // PREVIOUS note's onWhen, so it must run before onWhen is reassigned below.
      if (activeOsc && activeGain) releaseActive(when);
      onWhen = when;
      onSimMs = timeMs ?? null;
      const osc = ctx.createOscillator();
      osc.type = 'square';
      osc.frequency.value = freq; // fixed for the life of this note (no live change)
      const g = ctx.createGain();
      g.gain.setValueAtTime(0, when);
      g.gain.linearRampToValueAtTime(dutyLevel, when + ATTACK);
      osc.connect(g);
      g.connect(ctx.destination);
      osc.start(when);
      osc.onended = () => {
        try {
          osc.disconnect();
          g.disconnect();
        } catch {
          /* already torn down */
        }
      };
      activeOsc = osc;
      activeGain = g;
      isSounding = true;
      drawSounding(true);
    }

    function stopTone(timeMs?: number) {
      const ctx = audioCtx;
      if (ctx && activeOsc && activeGain) {
        // Note-off relative to its own onset, preserving the exact click length
        // from the simulation (not via the onset scheduler, which would smear
        // the short on→off and long off→on gaps together).
        const off =
          onWhen !== null && onSimMs !== null && timeMs !== undefined
            ? onWhen + Math.max(0.004, (timeMs - onSimMs) / 1000)
            : ctx.currentTime + 0.02;
        releaseActive(off);
      }
      isSounding = false;
      drawSounding(false);
    }

    // Poll via PWM duty cycle on the buzzer pin
    const unsubscribers: (() => void)[] = [];

    // Stop means silence. A buzzer makes sound because a pin is driving it, so
    // when the board stops there is nothing left to drive it — but parts
    // deliberately survive a Stop (a display keeps its picture, an I2C part
    // keeps its state), so nothing was ending the note: the last tone played
    // on for ever and only Reset, which remounts the part and runs its
    // cleanup, could silence it (issue #351).
    //
    // `every` rather than `some`: with two boards on the canvas, stopping one
    // must not cut off a buzzer the other one is still driving.
    let wasRunning = useSimulatorStore.getState().boards.some((b) => b.running);
    unsubscribers.push(
      useSimulatorStore.subscribe((state) => {
        const running = state.boards.some((b) => b.running);
        if (wasRunning && !running) {
          cancelTimers();
          stopTone();
          // The next run may be another sketch, and its clock is read afresh.
          pwmActive = false;
          timed = riseMs = null;
          agreeing = 0;
        }
        wasRunning = running;
      }),
    );

    // With no board on the canvas the circuit alone sounds the buzzer (the
    // bench block below). A chip's pad on its lead still reaches these
    // handlers there, and a note started from one played on top of the
    // circuit's, or on for ever where the circuit had none to stop.
    const onBench = () => useSimulatorStore.getState().boards.length === 0;

    // ── A pin that drives the buzzer with plain levels ───────────────────
    // tone() on most pins, delayMicroseconds() by hand, digitalWrite() on an
    // alarm. The buzzer plays while the pin puts a voltage across it: a pin
    // that keeps switching plays its own pitch, one held there plays a steady
    // note, and one that rests ends it. The note used to start at the first
    // HIGH and nothing ended it, noTone() and digitalWrite(LOW) included, and
    // a second tone() at another pitch was not heard while it played.
    /** The board's own time, ms, or the wall's where it has none to read. */
    const simMs = (): number => guestMillis(avrSimulator) ?? performance.now();
    // Whether the pin's edges reach here one by one, on the board's clock.
    // They do not on a board whose clock is in another process (a backend
    // QEMU: edges come in bursts over a socket, timed by the wall), nor
    // through a transistor, where the lead's level is read off the solve
    // once per publish window, wherever the pin happens to be. There a pitch
    // cannot be measured, and half a period cannot be told from a rest by
    // 30 ms: the note keeps the steady pitch it always had, and ends only
    // after the pin has rested for BUZZER_COARSE_REST_MS (review of
    // 2026-12-12: through a 2N2222 a tone() was cut into four notes, and on an
    // STM32 it stuttered).
    const edgesAreTimed = (): boolean => {
      if (guestMillis(avrSimulator) === null) return false;
      try {
        return !traceDetailed(useSimulatorStore.getState(), componentId, onLead2 ? '2' : '1', 0).crossedActiveDevice;
      } catch {
        return false;
      }
    };
    // Asked at the first edge of a run: a board whose engine starts with Run (an
    // ESP32, an STM32) has no clock to read before it.
    let timed: boolean | null = null;
    const isTimed = () => (timed ??= edgesAreTimed());
    const restMs = () => (isTimed() ? BUZZER_REST_MS : BUZZER_COARSE_REST_MS);
    /** True when the other lead is on a supply: then it is a LOW pin that puts
     *  the voltage across the buzzer. */
    const sinksToPin = (): boolean => {
      const net = useElectricalStore.getState().pinNetMap.get(`${componentId}:${onLead2 ? '1' : '2'}`);
      return net !== undefined && (net === 'vcc_rail' || isAuxRailNet(net));
    };
    /** The pitch of an AVR's tone(), which runs Timer2 in CTC, or null where
     *  none runs. An ATtiny85 has RAM where the ATmega has that timer. */
    const timerHz = (): number | null => {
      const { cpu, boardVariant } = avrSimulator as any;
      if (!cpu || boardVariant === 'tiny85' || (cpu.data[TCCR2A] & 3) !== 2) return null;
      const hz = getFrequency(cpu);
      return hz > 12000 ? null : Math.max(20, hz);
    };
    let noteHz = 0;
    let riseMs: number | null = null; // the last rising edge
    let period = 0; // the period before it
    let agreeing = 0; // periods in a row that agree
    let restSince: number | null = null; // when the pin came to rest, null while it drives
    let restTimer: ReturnType<typeof setTimeout> | null = null;
    let movingSince = 0; // the first edge of a pin whose pitch is not known yet
    let pitchTimer: ReturnType<typeof setTimeout> | null = null;
    const cancelTimers = () => {
      if (restTimer !== null) clearTimeout(restTimer);
      if (pitchTimer !== null) clearTimeout(pitchTimer);
      restTimer = pitchTimer = null;
    };
    const note = (hz: number) => {
      if (pitchTimer !== null) clearTimeout(pitchTimer);
      pitchTimer = null;
      noteHz = hz;
      startTone(Math.min(20000, hz));
    };
    // Half a period of a tone, or its end? Asked on the wall clock, one timer
    // for however many edges come, and answered on the board's: a simulation
    // slower than real time may still be in the middle of its half period.
    const rest = () => {
      restTimer = null;
      // A note the PWM path took over is its own to end.
      if (restSince === null || !isSounding || pwmActive) return;
      if (simMs() - restSince < restMs()) restTimer = setTimeout(rest, restMs() / 2);
      else stopTone();
    };
    // A tone whose pitch no timer says, or an alarm that holds its pin? A tone
    // tells its pitch in two periods, and is not begun on another note.
    const unpitched = () => {
      pitchTimer = null;
      if (isSounding || pwmActive) return;
      if (simMs() - movingSince < BUZZER_PITCH_WAIT_MS) {
        pitchTimer = setTimeout(unpitched, BUZZER_PITCH_WAIT_MS / 2);
        return;
      }
      note(BUZZER_STEADY_HZ);
      if (restSince !== null) restTimer ??= setTimeout(rest, restMs());
    };
    const onLevel = (high: boolean) => {
      if (onBench()) return;
      // PWM-driven: the duty handler owns audio. An AVR is asked of each edge,
      // for it polls its duty after them.
      if ((avrSimulator as any).timerDrives?.(pinSIG) ?? pwmActive) return;
      const now = simMs();
      if (high !== sinksToPin()) {
        restSince = null;
        const t = riseMs === null ? 0 : now - riseMs;
        riseMs = now;
        // A pitch is three periods in a row that agree: one that wanders (a
        // loop that also prints) keeps the note it has.
        agreeing =
          isTimed() && t > 0 && t <= BUZZER_LONGEST_PERIOD_MS && Math.abs(t - period) <= 0.02 * t ? agreeing + 1 : 0;
        period = t;
        if (isSounding) {
          if (agreeing >= 2 && Math.abs(1000 / t / noteHz - 1) > 0.03) note(1000 / t);
          return;
        }
        const hz = timerHz() ?? (agreeing >= 1 ? 1000 / t : isTimed() ? null : BUZZER_STEADY_HZ);
        if (hz !== null) note(hz);
        else if (pitchTimer === null) {
          movingSince = now;
          pitchTimer = setTimeout(unpitched, BUZZER_PITCH_WAIT_MS);
        }
        return;
      }
      restSince = now;
      if (isSounding && restTimer === null) restTimer = setTimeout(rest, restMs());
    };
    unsubscribers.push(cancelTimers);

    if (pinSIG !== null && pinManager) {
      unsubscribers.push(
        pinManager.onPwmChange(pinSIG, (_: number, dc: number, timeMs?: number) => {
          if (onBench()) return;
          cancelTimers();
          const cpu = (avrSimulator as any).cpu;
          if (dc > 0) {
            // The carrier the engine reports with the duty: the note of an
            // ESP32's tone() or of an STM32's or an AVR's timer.
            const carrier = pinManager.getPwmFreq?.(pinSIG);
            const freq = Math.max(20, Math.min(20000, carrier || (cpu ? getFrequency(cpu) : BUZZER_STEADY_HZ)));
            const level = levelForDuty(dc);
            // ledcWriteTone() sets the timer and then the duty: the same note, told twice.
            if (carrier && pwmActive && isSounding && freq === pwmHz && level === dutyLevel) return;
            pwmActive = true;
            pwmHz = freq;
            dutyLevel = level;
            startTone(freq, timeMs);
          } else {
            // The timer let the pin go, and levels may follow: a tone() made
            // of them, or a digitalWrite(). One that leaves an AVR's pin where
            // the wave had it makes no edge.
            pwmActive = false;
            stopTone(timeMs);
            if ((avrSimulator as any).timerDrives && isTimed()) onLevel(pinManager.getPinState(pinSIG));
          }
        }),
      );

      // Also respond to digital HIGH/LOW (tone() toggles the pin).
      // Prefer the resolver — a buzzer driven through a transistor sees
      // the real collector voltage and threshold-converts via the board
      // logic family.
      if (sigResolver) {
        unsubscribers.push(sigResolver.onChange((state) => onLevel(state === 'HIGH')));
      } else {
        unsubscribers.push(pinManager.onPinChange(pinSIG, (_: number, state: boolean) => onLevel(state)));
      }
    }

    // ── No board on the canvas: the circuit sounds it ────────────────────
    // There the buzzer is an active one in the netlist (simulation/benchParts,
    // and BENCH_MAPPERS in componentToSpice): it sounds its own note while
    // the solve puts its sounding current through it, and is silent while the
    // circuit is frozen. With a board the solve has no such branch and this
    // never sounds it.
    const benchKey = branchKey(buzzerSenseSource(componentId));
    let benchSounding = false;
    let unlock: (() => void) | null = null;
    // What can carry the gesture a browser asks for before it plays sound: a
    // mouse press counts when it goes down, a finger or a pen only when it
    // lifts, a key when it goes down.
    const UNLOCK_EVENTS = ['pointerdown', 'pointerup', 'touchend', 'click', 'keydown'] as const;
    const disarmUnlock = () => {
      if (!unlock) return;
      for (const type of UNLOCK_EVENTS) window.removeEventListener(type, unlock, true);
      unlock = null;
    };
    // A page that just loaded may not play sound before a first gesture: the
    // note is started anyway and the first gesture lets it out. It keeps
    // listening until the context runs: a browser refuses the events that are
    // no gesture to it, and one refusal must not leave the buzzer mute.
    const armUnlock = () => {
      if (unlock || typeof window === 'undefined' || audioCtx?.state !== 'suspended') return;
      unlock = () => {
        const ctx = audioCtx;
        if (!ctx || ctx.state === 'running') return disarmUnlock();
        if (!benchSounding) return;
        const settle = () => {
          if (ctx.state === 'running') disarmUnlock();
        };
        Promise.resolve(ctx.resume()).then(settle, () => {});
      };
      for (const type of UNLOCK_EVENTS) window.addEventListener(type, unlock, true);
    };
    const benchUpdate = () => {
      const bench = useSimulatorStore.getState().boards.length === 0;
      const live = bench && !useElectricalStore.getState().paused;
      const amps = live ? solvedBranchAmps(benchKey) : undefined;
      const sound = amps !== undefined && amps >= BUZZER_SOUND_A;
      // The canvas re-applies the saved `hasSignal` (off) to the element when
      // a property of the buzzer is edited: the mark says what the circuit
      // says. With a board it is the note's to set (startTone, stopTone).
      if (bench && el.hasSignal !== undefined && !!el.hasSignal !== sound) el.hasSignal = sound;
      if (sound === benchSounding) return;
      benchSounding = sound;
      if (sound) {
        dutyLevel = PEAK;
        startTone(BUZZER_TONE_HZ);
        armUnlock();
      } else {
        stopTone();
        disarmUnlock();
      }
    };
    unsubscribers.push(
      useElectricalStore.subscribe((state, prev) => {
        if (
          state.branchCurrents !== prev.branchCurrents ||
          state.timeWaveforms !== prev.timeWaveforms ||
          state.paused !== prev.paused
        )
          benchUpdate();
      }),
      useSimulatorStore.subscribe((state, prev) => {
        if ((state.boards.length === 0) !== (prev.boards.length === 0)) benchUpdate();
      }),
    );
    // Nothing sounds yet, whatever mark the project was saved with.
    drawSounding(false);
    benchUpdate();

    return () => {
      disarmUnlock();
      benchSounding = false;
      if (activeOsc) {
        try {
          activeOsc.stop();
          activeOsc.disconnect();
          activeGain?.disconnect();
        } catch {
          /* already stopped */
        }
        activeOsc = null;
        activeGain = null;
      }
      isSounding = false;
      pwmActive = false;
      drawSounding(false);
      playWhen = null;
      lastSimMs = null;
      onWhen = null;
      onSimMs = null;
      if (audioCtx) {
        audioCtx.close();
        audioCtx = null;
      }
      unsubscribers.forEach((u) => u());
    };
  },
});

// ─── LCD 1602 / 2004 ─────────────────────────────────────────────────────────

function createLcdSimulation(cols: number, rows: number) {
  return {
    attachEvents: (
      element: HTMLElement,
      avrSimulator: AnySimulator,
      getArduinoPinHelper: (pin: string) => number | null,
    ) => {
      const el = element as any;

      const ddram = new Uint8Array(128).fill(0x20);
      let ddramAddress = 0;
      // CGRAM: the eight custom 5x8 patterns createChar() writes, and whether
      // data writes go there (after Set CGRAM address) or to the text.
      const cgram = new Uint8Array(64);
      let cgramAddress = 0;
      let cgramMode = false;
      let entryIncrement = true;
      let displayOn = true;
      let cursorOn = false;
      let blinkOn = false;
      let nibbleState: 'high' | 'low' = 'high';
      let highNibble = 0;
      let initialized = false;
      let initCount = 0;

      let rsState = false;
      let eState = false;
      let d4State = false;
      let d5State = false;
      let d6State = false;
      let d7State = false;

      const lineOffsets = rows >= 4 ? [0x00, 0x40, 0x14, 0x54] : [0x00, 0x40];

      function ddramToLinear(addr: number): number {
        for (let row = 0; row < rows; row++) {
          const offset = lineOffsets[row];
          if (addr >= offset && addr < offset + cols) {
            return row * cols + (addr - offset);
          }
        }
        return -1;
      }

      function refreshDisplay() {
        if (!displayOn) {
          el.characters = new Uint8Array(cols * rows).fill(0x20);
          return;
        }
        const chars = new Uint8Array(cols * rows);
        for (let row = 0; row < rows; row++) {
          const offset = lineOffsets[row];
          for (let col = 0; col < cols; col++) {
            chars[row * cols + col] = ddram[offset + col];
          }
        }
        el.characters = chars;
        el.cursor = cursorOn;
        el.blink = blinkOn;
        const cursorLinear = ddramToLinear(ddramAddress);
        if (cursorLinear >= 0) {
          el.cursorX = cursorLinear % cols;
          el.cursorY = Math.floor(cursorLinear / cols);
        }
      }

      function processByte(rs: boolean, data: number) {
        if (!rs) {
          if (data & 0x80) {
            ddramAddress = data & 0x7f;
            cgramMode = false;
          } else if (data & 0x40) {
            // Set CGRAM address: the data bytes that follow are a custom
            // character's rows, not text (velxio/velxio-prod#162). They used
            // to land in the text at the cursor.
            cgramAddress = data & 0x3f;
            cgramMode = true;
          } else if (data & 0x20) {
            initialized = true;
          } else if (data & 0x10) {
            const sc = (data >> 3) & 1;
            const rl = (data >> 2) & 1;
            if (!sc) {
              ddramAddress = (ddramAddress + (rl ? 1 : -1)) & 0x7f;
            }
          } else if (data & 0x08) {
            displayOn = !!(data & 0x04);
            cursorOn = !!(data & 0x02);
            blinkOn = !!(data & 0x01);
          } else if (data & 0x04) {
            entryIncrement = !!(data & 0x02);
          } else if (data & 0x02) {
            ddramAddress = 0;
            cgramMode = false;
          } else if (data & 0x01) {
            ddram.fill(0x20);
            ddramAddress = 0;
            cgramMode = false;
          }
        } else if (cgramMode) {
          cgram[cgramAddress] = data;
          cgramAddress = (cgramAddress + (entryIncrement ? 1 : -1)) & 0x3f;
          // Codes 0-15 draw these patterns: hand the element its font with them.
          el.font = fontWithCgram(cgram, el.font);
          return;
        } else {
          ddram[ddramAddress & 0x7f] = data;
          ddramAddress = entryIncrement ? (ddramAddress + 1) & 0x7f : (ddramAddress - 1) & 0x7f;
        }
        refreshDisplay();
      }

      function onEnableFallingEdge() {
        const nibble =
          (d4State ? 0x01 : 0) | (d5State ? 0x02 : 0) | (d6State ? 0x04 : 0) | (d7State ? 0x08 : 0);

        if (!initialized) {
          initCount++;
          if (initCount >= 4) {
            initialized = true;
            nibbleState = 'high';
          }
          return;
        }

        if (nibbleState === 'high') {
          highNibble = nibble << 4;
          nibbleState = 'low';
        } else {
          processByte(rsState, highNibble | nibble);
          nibbleState = 'high';
        }
      }

      const pinRS = getArduinoPinHelper('RS');
      const pinE = getArduinoPinHelper('E');
      const pinD4 = getArduinoPinHelper('D4');
      const pinD5 = getArduinoPinHelper('D5');
      const pinD6 = getArduinoPinHelper('D6');
      const pinD7 = getArduinoPinHelper('D7');

      const pinManager = (avrSimulator as any).pinManager;
      if (!pinManager) return () => {};

      const unsubscribers: (() => void)[] = [];

      if (pinRS !== null)
        unsubscribers.push(
          pinManager.onPinChange(pinRS, (_: number, s: boolean) => {
            rsState = s;
          }),
        );
      if (pinD4 !== null)
        unsubscribers.push(
          pinManager.onPinChange(pinD4, (_: number, s: boolean) => {
            d4State = s;
          }),
        );
      if (pinD5 !== null)
        unsubscribers.push(
          pinManager.onPinChange(pinD5, (_: number, s: boolean) => {
            d5State = s;
          }),
        );
      if (pinD6 !== null)
        unsubscribers.push(
          pinManager.onPinChange(pinD6, (_: number, s: boolean) => {
            d6State = s;
          }),
        );
      if (pinD7 !== null)
        unsubscribers.push(
          pinManager.onPinChange(pinD7, (_: number, s: boolean) => {
            d7State = s;
          }),
        );

      if (pinE !== null) {
        unsubscribers.push(
          pinManager.onPinChange(pinE, (_: number, s: boolean) => {
            const wasHigh = eState;
            eState = s;
            if (wasHigh && !s) onEnableFallingEdge();
          }),
        );
      }

      refreshDisplay();

      return () => {
        unsubscribers.forEach((u) => u());
      };
    },
  };
}

PartSimulationRegistry.register('lcd1602', createLcdSimulation(16, 2));
PartSimulationRegistry.register('lcd2004', createLcdSimulation(20, 4));
PartSimulationRegistry.register('lcd2002', createLcdSimulation(20, 2));

// ─── ILI9341 TFT Display (SPI) ───────────────────────────────────────────────

/**
 * ILI9341 TFT display simulation.
 *
 * A write-only device on the board's SPI fabric (it registers its own SCK /
 * MOSI / MISO / CS pins and is clocked only while its chip select is active).
 * It decodes ILI9341 commands:
 *   - 0x2A CASET  – set column address window
 *   - 0x2B PASET  – set page (row) address window
 *   - 0x2C RAMWR  – rewind the cursor to the window's start and stream
 *                    RGB-565 pixel data
 *   - 0x36 MADCTL – memory access control (rotation MV / MX / MY bits)
 *   - 0x01 SWRESET – clear display
 *   - All others are silently accepted (DISPON, COLMOD, …)
 *
 * Coordinates in CASET/PASET are LOGICAL — driver libraries (Adafruit_
 * ILI9341 etc.) call `setRotation(1|3)` which emits MADCTL with MV set
 * and then writes CASET in 0..319 / PASET in 0..239. The emulator keeps
 * the underlying canvas at the panel's native 240×320 and remaps each
 * pixel through MV/MX/MY at write time. Without this, every landscape
 * sketch (rotation 1 or 3) used to render to nothing because the X
 * bound check filtered out anything past column 239.
 *
 * DC/RS pin: LOW = command byte, HIGH = data bytes.
 */
const ili9341Simulation: PartSimulationLogic = {
  attachEvents: (element, simulator, getArduinoPinHelper, componentId) => {
    const el = element as any;
    const pinManager = (simulator as any).pinManager;

    if (!pinManager) return () => {};

    // ── Canvas setup ──────────────────────────────────────────────────
    const SCREEN_W = 240;
    const SCREEN_H = 320;

    const initCanvas = (): CanvasRenderingContext2D | null => {
      // el.canvas is the getter defined in ili9341-element.ts:
      //   get canvas() { return this.shadowRoot?.querySelector('canvas'); }
      // The element already sets width=240 height=320 in its LitElement template.
      const canvas = el.canvas as HTMLCanvasElement | null;
      if (!canvas) return null;
      return canvas.getContext('2d');
    };

    let ctx = initCanvas();

    const onCanvasReady = () => {
      ctx = initCanvas();
    };
    el.addEventListener('canvas-ready', onCanvasReady);

    // ── Shared ImageData buffer ───────────────────────────────────────
    // Accumulate pixels here; flush to canvas once per animation frame.
    let imageData: ImageData | null = null;

    const getOrCreateImageData = (): ImageData => {
      if (!ctx) ctx = initCanvas();
      if (!imageData && ctx) imageData = ctx.createImageData(SCREEN_W, SCREEN_H);
      return imageData!;
    };

    // Flush is debounced rather than rAF-pinned: TFT firmwares emit each
    // frame as one long SPI burst that often takes >16 ms to drain
    // (rp2040js is sub-realtime), so painting every rAF would snapshot
    // the canvas mid-burst — the user would see only the pixels that
    // happened to land before that tick. We instead wait for SPI silence
    // (a real frame boundary), bounded by a hard cap so continuous-write
    // sketches still update.
    let pendingFlush = false;
    let idleTimerId: number | null = null;
    let firstWriteSinceFlush = 0;
    const IDLE_FLUSH_MS = 16;
    const MAX_FLUSH_INTERVAL_MS = 100;

    const doFlush = () => {
      if (idleTimerId !== null) {
        clearTimeout(idleTimerId);
        idleTimerId = null;
      }
      if (pendingFlush && ctx && imageData) {
        ctx.putImageData(imageData, 0, 0);
        pendingFlush = false;
        firstWriteSinceFlush = 0;
      }
    };

    // Called for every pixel: it only counts the write. One timer checks every
    // IDLE_FLUSH_MS whether writes came in since it was armed (then the burst is
    // still going: wait again, up to MAX_FLUSH_INTERVAL_MS) or not (flush). A
    // clearTimeout/setTimeout pair and a clock read per pixel were a third of
    // the tab's time on a full-screen game at 15 frames per second.
    let writeSeq = 0;
    let armedSeq = 0;
    const onIdleTimer = () => {
      idleTimerId = null;
      if (
        writeSeq !== armedSeq &&
        performance.now() - firstWriteSinceFlush < MAX_FLUSH_INTERVAL_MS
      ) {
        armedSeq = writeSeq;
        idleTimerId = window.setTimeout(onIdleTimer, IDLE_FLUSH_MS);
        return;
      }
      doFlush();
    };
    const scheduleFlush = () => {
      if (!pendingFlush) return;
      writeSeq++;
      if (idleTimerId !== null) return;
      if (firstWriteSinceFlush === 0) firstWriteSinceFlush = performance.now();
      armedSeq = writeSeq;
      idleTimerId = window.setTimeout(onIdleTimer, IDLE_FLUSH_MS);
    };

    // ── ILI9341 state ─────────────────────────────────────────────────
    let colStart = 0,
      colEnd = SCREEN_W - 1;
    let rowStart = 0,
      rowEnd = SCREEN_H - 1;
    let curX = 0,
      curY = 0;

    let currentCmd = -1;
    let dataBytes: number[] = [];
    let inRamWrite = false;
    let pixelHiByte = 0;
    let pixelByteCount = 0;

    // ── MADCTL state ──────────────────────────────────────────────────
    // ILI9341 0x36 command bits we care about (datasheet §8.2.29). Set
    // by setRotation() in every Adafruit-style driver; default is
    // rotation 0 = all bits clear (portrait, no swap, no mirror).
    let madMV = false; // row/column exchange — landscape orientation
    let madMX = false; // column address mirror
    let madMY = false; // row address mirror

    // ── DC pin tracking ───────────────────────────────────────────────
    let dcState = false; // LOW = command, HIGH = data
    const pinDC = getArduinoPinHelper('D/C');

    const unsubscribers: (() => void)[] = [];

    if (pinDC !== null) {
      unsubscribers.push(
        pinManager.onPinChange(pinDC, (_: number, s: boolean) => {
          dcState = s;
        }),
      );
    }

    // ── Pixel writer ──────────────────────────────────────────────────
    // curX / curY / col* / row* are LOGICAL coordinates — the values the
    // driver thinks it's writing to. In rotation 0 logical = physical.
    // In rotation 1/3 (MV set) the driver iterates X in 0..319 and Y in
    // 0..239; we swap them at the last possible moment before touching
    // the imageData buffer (which is always physically 240 wide × 320 tall).
    //
    // The mapping is rotation-specific because applying MX/MY/MV as three
    // independent flags double-mirrors the output (we tried that in
    // commit 6edc715 and the user saw "espejada" text). The four
    // Adafruit_ILI9341 setRotation() values map cleanly to four explicit
    // (curX, curY) → (physX, physY) formulae taken from the chip's
    // datasheet section 8.2.29 (Memory Access Control):
    //
    //   rot 0  M=0x48 (MX|BGR)            : (curX, curY)              [portrait]
    //   rot 1  M=0x28 (MV|BGR)            : (curY, (319 - curX))      [landscape]
    //   rot 2  M=0x88 (MY|BGR)            : ((239 - curX), (319 - curY))  [portrait flipped]
    //   rot 3  M=0xE8 (MX|MY|MV|BGR)      : ((239 - curY), curX)      [landscape flipped]
    //
    // The Adafruit driver computes the rotation register value, sends it
    // once via MADCTL, then writes pixels in the rotated framebuffer's
    // coordinate space — we mirror that on the receive side.
    const writePixel = (hi: number, lo: number) => {
      if (curX > colEnd || curY > rowEnd) return;

      // Map logical → physical via the (MV, MX, MY) rotation signature.
      let physX: number, physY: number;
      if (!madMV) {
        // Portrait (rotations 0 or 2)
        physX = madMY ? (SCREEN_W - 1) - curX : curX;
        physY = madMY ? (SCREEN_H - 1) - curY : curY;
      } else if (!madMX) {
        // Landscape, turned one way: MV with the column order left alone.
        // Adafruit's rotation 1 (m = MV | BGR) and LovyanGFX's rotation 3
        // (m = MV | MY | ML) both land here.
        physX = curY;
        physY = (SCREEN_H - 1) - curX;
      } else {
        // Landscape, turned the other way: MV with the column order reversed.
        // Adafruit's rotation 3 (m = MX | MY | MV | BGR) and LovyanGFX's
        // rotation 1 (m = MV | MX | MH).
        //
        // Asking "neither mirror bit" instead of "is MX set" is an
        // Adafruit-shaped question: it always sets MX and MY together, so its
        // pair agrees. LovyanGFX sets ONE of them per landscape rotation, so
        // both of its landscapes fell in the same branch and rendered
        // identically — and touch, which a driver rotates by the rotation the
        // panel is in, then disagreed with the picture (issue #338).
        physX = (SCREEN_W - 1) - curY;
        physY = curX;
      }

      if (physX < 0 || physX >= SCREEN_W || physY < 0 || physY >= SCREEN_H) {
        curX++;
        if (curX > colEnd) {
          curX = colStart;
          curY++;
        }
        return;
      }

      const id = getOrCreateImageData();
      const color = (hi << 8) | lo;
      const r = ((color >> 11) & 0x1f) * 8;
      const g = ((color >> 5) & 0x3f) * 4;
      const b = (color & 0x1f) * 8;

      const idx = (physY * SCREEN_W + physX) * 4;
      id.data[idx] = r;
      id.data[idx + 1] = g;
      id.data[idx + 2] = b;
      id.data[idx + 3] = 255;

      pendingFlush = true;
      curX++;
      if (curX > colEnd) {
        curX = colStart;
        curY++;
      }
    };

    // ── Command / data processing ─────────────────────────────────────
    const processCommand = (cmd: number) => {
      currentCmd = cmd;
      dataBytes = [];
      inRamWrite = cmd === 0x2c;
      pixelByteCount = 0;

      // RAMWR (2Ch) puts the frame-memory pointer back at the start of the
      // window (datasheet 8.2.22 Memory Write): the next pixel lands on
      // (SC, SP) whether or not CASET/PASET were sent again. Without this the
      // cursor only ever moved on a CASET/PASET, so a driver that keeps the
      // window and re-sends RAMWR alone (a second fillScreen of the same
      // area, TFT_eSPI skipping an unchanged setAddrWindow) went on writing
      // past rowEnd and drew nothing at all.
      if (cmd === 0x2c) {
        curX = colStart;
        curY = rowStart;
      }

      if (cmd === 0x01) {
        // SWRESET – clear framebuffer + reset MADCTL to defaults
        colStart = 0;
        colEnd = SCREEN_W - 1;
        rowStart = 0;
        rowEnd = SCREEN_H - 1;
        curX = 0;
        curY = 0;
        madMV = false;
        madMX = false;
        madMY = false;
        imageData = null;
        if (ctx) ctx.clearRect(0, 0, SCREEN_W, SCREEN_H);
      }
    };

    const processData = (value: number) => {
      if (inRamWrite) {
        // RGB-565: two bytes per pixel
        if (pixelByteCount === 0) {
          pixelHiByte = value;
          pixelByteCount = 1;
        } else {
          writePixel(pixelHiByte, value);
          scheduleFlush();
          pixelByteCount = 0;
        }
        return;
      }

      dataBytes.push(value);
      switch (currentCmd) {
        case 0x2a: // CASET – column address set
          if (dataBytes.length === 2) colStart = (dataBytes[0] << 8) | dataBytes[1];
          if (dataBytes.length === 4) {
            colEnd = (dataBytes[2] << 8) | dataBytes[3];
            curX = colStart;
          }
          break;
        case 0x2b: // PASET – page address set
          if (dataBytes.length === 2) rowStart = (dataBytes[0] << 8) | dataBytes[1];
          if (dataBytes.length === 4) {
            rowEnd = (dataBytes[2] << 8) | dataBytes[3];
            curY = rowStart;
          }
          break;
        case 0x36: // MADCTL – memory access control (rotation / mirror)
          if (dataBytes.length === 1) {
            const m = dataBytes[0];
            madMY = (m & 0x80) !== 0;
            madMX = (m & 0x40) !== 0;
            madMV = (m & 0x20) !== 0;
          }
          break;
        // All other commands (DISPON, COLMOD…) just buffer data
      }
    };

    // ── On the SPI bus ────────────────────────────────────────────────
    // The panel is a write-only sink: it never drives MISO, so it answers
    // null and the fabric resolves the line. The fabric hands it a frame
    // only while its OWN chip select is active, which is what a real panel
    // does and what the chain never did: a card or a touch controller on the
    // same SCK/MOSI used to paint its traffic as pixels (#343).
    //
    // CS rising deliberately does NOT end a RAM write. On the chip the frame
    // memory pointer and the active command survive CSX, which is what every
    // Adafruit driver relies on: setAddrWindow + RAMWR go out in one
    // transaction and the pixels in the next (pushColor). Only a new RAMWR
    // moves the cursor.
    const owner = componentId || (el?.id as string) || 'ili9341';
    const feed = (value: number) => {
      if (!dcState) processCommand(value);
      else processData(value);
    };
    const handle = attachSpiDevice(
      { owner, pins: { sck: 'SCK', mosi: 'MOSI', miso: 'MISO', cs: 'CS' } },
      {
        // The panel's SDO leg is real and stays declared, so a wire on it is
        // checked like any other. This model implements no read command
        // (RDDID, RDDST, RAMRD), so that leg never leaves high impedance, and
        // saying so is what keeps a TFT sharing its bus with a card or a
        // touch controller from being reported as a responder the QEMU
        // worker cannot host. A model that grows reads drops this, and then
        // needs a portable model of its own for the remote lanes.
        writeOnly: true,
        transfer: (value: number) => {
          feed(value);
          return null;
        },
        transferBlock: (bytes: Uint8Array) => {
          for (let i = 0; i < bytes.length; i++) feed(bytes[i]);
        },
        boardReset: () => {
          // The MCU rebooted: the next byte on the wire is a fresh command,
          // so the half-read parameter list and the half-read pixel go. The
          // window, the rotation and the picture are the panel's own and
          // stay, as they do on a board whose reset button is pressed.
          currentCmd = -1;
          dataBytes = [];
          inRamWrite = false;
          pixelByteCount = 0;
        },
      },
    );

    // ── Cleanup ───────────────────────────────────────────────────────
    return () => {
      handle.dispose();
      if (idleTimerId !== null) clearTimeout(idleTimerId);
      el.removeEventListener('canvas-ready', onCanvasReady);
      unsubscribers.forEach((u) => u());
    };
  },
};

PartSimulationRegistry.register('ili9341', ili9341Simulation);
// board-ili9341-cap-touch (Wokwi type) maps to 'ili9341-cap-touch' metadataId — same SPI simulation
PartSimulationRegistry.register('ili9341-cap-touch', ili9341Simulation);
