/**
 * Simulation Parts Tests
 *
 * Tests the component simulation logic registered in PartSimulationRegistry.
 * All DOM elements are mocked as plain objects; no real browser APIs are needed.
 *
 * Covers:
 * - PartSimulationRegistry lookup
 * - LED, Pushbutton, Pushbutton-6mm, Slide-switch, DIP-switch-8
 * - LED-bar-graph, 7segment
 * - RGB LED (digital + PWM, before a solve)
 * - Potentiometer, Slide-potentiometer, Photoresistor-sensor, Analog-joystick
 * - Servo (OCR register polling via RAF)
 * - Buzzer (Web Audio API mock)
 * - LCD1602 (4-bit mode pin registration)
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { PartSimulationRegistry } from '../simulation/parts/PartSimulationRegistry';
import { useElectricalStore } from '../store/useElectricalStore';
import { useSimulatorStore } from '../store/useSimulatorStore';

// Side-effect imports — register all parts
import '../simulation/parts/BasicParts';
import '../simulation/parts/ComplexParts';
import '../simulation/parts/ChipParts';
import '../simulation/parts/SensorParts';

// ─── RAF depth-limited mock ───────────────────────────────────────────────────
// Calls the callback once synchronously but prevents re-entrancy so that
// animation loops (servo poll → rAF → poll → rAF → …) don't recurse infinitely.
beforeEach(() => {
  let counter = 0;
  let depth = 0;
  vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) => {
    if (depth === 0) {
      depth++;
      cb(0);
      depth--;
    }
    return ++counter;
  });
  vi.stubGlobal('cancelAnimationFrame', vi.fn());
});
afterEach(() => vi.unstubAllGlobals());

// ─── Mock factories ───────────────────────────────────────────────────────────

/** Create a mock DOM element with vi.fn() event listeners */
function makeElement(props: Record<string, unknown> = {}): HTMLElement {
  return {
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
    ...props,
  } as unknown as HTMLElement;
}

/** Create a mock ADC with 8 channels */
function makeADC() {
  return { channelValues: new Array(8).fill(0) };
}

/** Create a mock simulator whose pinManager is accessible via (sim as any).pinManager */
function makeSimulator(adc?: ReturnType<typeof makeADC> | null) {
  const pinManager = {
    onPinChange: vi.fn().mockReturnValue(() => {}),
    onPwmChange: vi.fn().mockReturnValue(() => {}),
    getPwmValue: vi.fn().mockReturnValue(0),
    updatePwm: vi.fn(),
    triggerPinChange: vi.fn(),
  };
  return {
    pinManager,
    getADC: vi.fn().mockReturnValue(adc ?? null),
    setPinState: vi.fn(),
    isRunning: vi.fn().mockReturnValue(true),
    getCurrentCycles: vi.fn().mockReturnValue(1000),
    getClockHz: vi.fn().mockReturnValue(16_000_000),
    cpu: { data: new Uint8Array(512).fill(0), cycles: 1000 },
  };
}

/** Pin helper that always returns the same pin number regardless of pin name */
const pinHelper =
  (pin: number) =>
  (_name: string): number | null =>
    pin;

/** Pin helper that returns null for every name (no connections) */
const noPins = (_name: string): number | null => null;

/** Multi-pin helper: pass an object mapping pin names to pin numbers */
const pinMap =
  (map: Record<string, number>) =>
  (name: string): number | null =>
    name in map ? map[name] : null;

// ─── PartSimulationRegistry ───────────────────────────────────────────────────

describe('PartSimulationRegistry — registration', () => {
  const EXPECTED = [
    'pushbutton',
    'pushbutton-6mm',
    'slide-switch',
    'dip-switch-8',
    'led',
    'led-bar-graph',
    '7segment',
    'rgb-led',
    'potentiometer',
    'slide-potentiometer',
    'photoresistor-sensor',
    'analog-joystick',
    'servo',
    'buzzer',
    'lcd1602',
    'lcd2004',
  ];

  it('registers all expected component types', () => {
    for (const id of EXPECTED) {
      expect(PartSimulationRegistry.get(id), `missing: ${id}`).toBeDefined();
    }
  });

  it('returns undefined for an unknown component id', () => {
    expect(PartSimulationRegistry.get('wokwi-banana')).toBeUndefined();
  });

  it('each registered part has onPinStateChange or attachEvents (or both)', () => {
    for (const id of EXPECTED) {
      const logic = PartSimulationRegistry.get(id)!;
      const hasSomething = !!(logic.onPinStateChange || logic.attachEvents);
      expect(hasSomething, `${id} has no simulation logic`).toBe(true);
    }
  });
});

// ─── LED ─────────────────────────────────────────────────────────────────────

describe('LED — attachEvents (anode + cathode check)', () => {
  it('LED turns on when anode HIGH and cathode wired to GND', () => {
    const logic = PartSimulationRegistry.get('led')!;
    const el = makeElement({ value: false });
    const sim = makeSimulator();
    // A → GPIO pin 13, C → GND (-1)
    logic.attachEvents!(el, sim as any, pinMap({ A: 13, C: -1 }), 'led-1');

    // pinManager.onPinChange should be called for anode (pin 13)
    const calls = sim.pinManager.onPinChange.mock.calls;
    const anodeCall = calls.find((c: any) => c[0] === 13);
    expect(anodeCall).toBeDefined();

    // Simulate anode going HIGH
    anodeCall![1](13, true);
    expect((el as any).value).toBe(true);
  });

  it('LED stays off when anode HIGH but cathode not wired', () => {
    const logic = PartSimulationRegistry.get('led')!;
    const el = makeElement({ value: false });
    const sim = makeSimulator();
    // A → pin 13, C → not wired (null)
    logic.attachEvents!(el, sim as any, pinMap({ A: 13 }), 'led-2');

    const calls = sim.pinManager.onPinChange.mock.calls;
    const anodeCall = calls.find((c: any) => c[0] === 13);
    expect(anodeCall).toBeDefined();

    // Simulate anode going HIGH — should NOT light up
    anodeCall![1](13, true);
    expect((el as any).value).toBe(false);
  });

  it('LED turns off when anode goes LOW', () => {
    const logic = PartSimulationRegistry.get('led')!;
    const el = makeElement({ value: false });
    const sim = makeSimulator();
    logic.attachEvents!(el, sim as any, pinMap({ A: 13, C: -1 }), 'led-3');

    const anodeCall = sim.pinManager.onPinChange.mock.calls.find((c: any) => c[0] === 13);
    anodeCall![1](13, true);
    expect((el as any).value).toBe(true);
    anodeCall![1](13, false);
    expect((el as any).value).toBe(false);
  });
});

// ─── LED overcurrent burnout (SPICE forward current) ──────────────────────────
describe('LED — overcurrent burnout', () => {
  afterEach(() => {
    useElectricalStore.setState({ branchCurrents: {}, timeWaveforms: undefined });
  });

  function attachLed(id: string) {
    const logic = PartSimulationRegistry.get('led')!;
    const el = makeElement({ value: false, brightness: 0 });
    const sim = makeSimulator();
    logic.attachEvents!(el, sim as any, pinMap({ A: 13, C: -1 }), id);
    const anode = sim.pinManager.onPinChange.mock.calls.find((c: any) => c[0] === 13)![1];
    return { el: el as any, trigger: () => anode(13, true) };
  }

  it('burns out (goes dark) at destructive forward current', () => {
    const { el, trigger } = attachLed('led-burn');
    useElectricalStore.setState({ branchCurrents: { 'v_led-burn_sense': 4.6 } }); // 9V/no resistor
    trigger();
    expect(el.brightness).toBe(0);
    expect(el.value).toBe(false);
    // latched: stays dark even if the current later drops to a safe value
    useElectricalStore.setState({ branchCurrents: { 'v_led-burn_sense': 0.01 } });
    trigger();
    expect(el.brightness).toBe(0);
    expect(el.value).toBe(false);
  });

  it('does NOT burn out at a normal bright current (15 mA)', () => {
    const { el, trigger } = attachLed('led-ok');
    useElectricalStore.setState({ branchCurrents: { 'v_led-ok_sense': 0.015 } });
    trigger();
    expect(el.value).toBe(true);
    expect(el.brightness).toBeCloseTo(0.75, 2); // 15 mA / 20 mA rated
  });

  it('does NOT burn out just over the rated max (25 mA) — only destructive current', () => {
    const { el, trigger } = attachLed('led-warm');
    useElectricalStore.setState({ branchCurrents: { 'v_led-warm_sense': 0.025 } });
    trigger();
    expect(el.value).toBe(true);
    expect(el.brightness).toBe(1); // bright (clamped), still alive
  });

  it('does NOT burn out at a legitimate high-power current (80 mA)', () => {
    // High-power / RGB channels can pull ~100-150 mA legitimately; the burnout
    // threshold (100 mA) must sit above the bright-but-fine range.
    const { el, trigger } = attachLed('led-hp');
    useElectricalStore.setState({ branchCurrents: { 'v_led-hp_sense': 0.08 } });
    trigger();
    expect(el.value).toBe(true);
    expect(el.brightness).toBe(1);
  });

  it('burns out when the solver returns a non-finite current (no-resistor short)', () => {
    // A diode straight across a supply with no series resistor often has no
    // stable operating point → ngspice returns NaN/Infinity. That must burn
    // the LED out, NOT fall through to the digital fallback and glow.
    const { el, trigger } = attachLed('led-nan');
    useElectricalStore.setState({ branchCurrents: { 'v_led-nan_sense': NaN } });
    trigger();
    expect(el.value).toBe(false);
    expect(el.brightness).toBe(0);
    // latched
    useElectricalStore.setState({ branchCurrents: { 'v_led-nan_sense': 0.01 } });
    trigger();
    expect(el.value).toBe(false);
  });

  it('recovers after a fresh re-attach (Reset bumps hexEpoch → new closure)', () => {
    // Burn one instance...
    const first = attachLed('led-fix');
    useElectricalStore.setState({ branchCurrents: { 'v_led-fix_sense': 4.6 } });
    first.trigger();
    expect(first.el.value).toBe(false);
    // ...fix the circuit, then re-attach (what a Reset does via hexEpoch).
    // The new closure starts un-burnt, so the now-safe circuit lights again.
    useElectricalStore.setState({ branchCurrents: { 'v_led-fix_sense': 0.015 } });
    const second = attachLed('led-fix');
    second.trigger();
    expect(second.el.value).toBe(true);
    expect(second.el.brightness).toBeCloseTo(0.75, 2);
  });
});

// ─── Pushbutton ──────────────────────────────────────────────────────────────

describe('Pushbutton — attachEvents', () => {
  it('registers button-press and button-release event listeners', () => {
    const logic = PartSimulationRegistry.get('pushbutton')!;
    const el = makeElement({ pressed: false });
    const sim = makeSimulator();
    logic.attachEvents!(el, sim as any, pinHelper(7));

    const events = (el.addEventListener as ReturnType<typeof vi.fn>).mock.calls.map(
      (c: unknown[]) => c[0],
    );
    expect(events).toContain('button-press');
    expect(events).toContain('button-release');
  });

  it('calls setPinState(pin, false) on button-press (active LOW)', () => {
    const logic = PartSimulationRegistry.get('pushbutton')!;
    const el = makeElement({ pressed: false });
    const sim = makeSimulator();

    let pressHandler!: () => void;
    (el.addEventListener as ReturnType<typeof vi.fn>).mockImplementation(
      (event: string, handler: () => void) => {
        if (event === 'button-press') pressHandler = handler;
      },
    );

    logic.attachEvents!(el, sim as any, pinHelper(7));
    pressHandler();

    expect(sim.setPinState).toHaveBeenCalledWith(7, false);
    expect((el as any).pressed).toBe(true);
  });

  it('calls setPinState(pin, true) on button-release', () => {
    const logic = PartSimulationRegistry.get('pushbutton')!;
    const el = makeElement({ pressed: true });
    const sim = makeSimulator();

    let releaseHandler!: () => void;
    (el.addEventListener as ReturnType<typeof vi.fn>).mockImplementation(
      (event: string, handler: () => void) => {
        if (event === 'button-release') releaseHandler = handler;
      },
    );

    logic.attachEvents!(el, sim as any, pinHelper(7));
    releaseHandler();

    expect(sim.setPinState).toHaveBeenCalledWith(7, true);
    expect((el as any).pressed).toBe(false);
  });

  it('cleanup removes both event listeners', () => {
    const logic = PartSimulationRegistry.get('pushbutton')!;
    const el = makeElement();
    const sim = makeSimulator();
    const cleanup = logic.attachEvents!(el, sim as any, pinHelper(2));
    cleanup();
    expect(
      (el.removeEventListener as ReturnType<typeof vi.fn>).mock.calls.length,
    ).toBeGreaterThanOrEqual(2);
  });

  it('returns no-op cleanup when no pin is connected', () => {
    const logic = PartSimulationRegistry.get('pushbutton')!;
    const el = makeElement();
    const sim = makeSimulator();
    expect(() => logic.attachEvents!(el, sim as any, noPins)()).not.toThrow();
  });
});

// ─── Pushbutton-6mm ──────────────────────────────────────────────────────────

describe('Pushbutton-6mm — attachEvents', () => {
  it('behaves identically to pushbutton (active LOW on press)', () => {
    const logic = PartSimulationRegistry.get('pushbutton-6mm')!;
    const el = makeElement({ pressed: false });
    const sim = makeSimulator();

    let pressHandler!: () => void;
    (el.addEventListener as ReturnType<typeof vi.fn>).mockImplementation(
      (event: string, handler: () => void) => {
        if (event === 'button-press') pressHandler = handler;
      },
    );

    logic.attachEvents!(el, sim as any, pinHelper(4));
    pressHandler();
    expect(sim.setPinState).toHaveBeenCalledWith(4, false);
    expect((el as any).pressed).toBe(true);
  });
});

// ─── Slide-switch ─────────────────────────────────────────────────────────────

describe('Slide-switch — attachEvents', () => {
  it('reads initial value=1 and drives pin HIGH immediately', () => {
    const logic = PartSimulationRegistry.get('slide-switch')!;
    const el = makeElement({ value: 1 });
    const sim = makeSimulator();
    logic.attachEvents!(el, sim as any, pinHelper(5));
    expect(sim.setPinState).toHaveBeenCalledWith(5, true);
  });

  it('reads initial value=0 and drives pin LOW immediately', () => {
    const logic = PartSimulationRegistry.get('slide-switch')!;
    const el = makeElement({ value: 0 });
    const sim = makeSimulator();
    logic.attachEvents!(el, sim as any, pinHelper(5));
    expect(sim.setPinState).toHaveBeenCalledWith(5, false);
  });

  it('updates pin state when change event fires', () => {
    const logic = PartSimulationRegistry.get('slide-switch')!;
    const el = makeElement({ value: 0 });
    const sim = makeSimulator();

    let changeHandler!: () => void;
    (el.addEventListener as ReturnType<typeof vi.fn>).mockImplementation(
      (event: string, handler: () => void) => {
        if (event === 'change') changeHandler = handler;
      },
    );

    logic.attachEvents!(el, sim as any, pinHelper(6));
    (el as any).value = 1;
    changeHandler();

    expect(sim.setPinState).toHaveBeenLastCalledWith(6, true);
  });

  it('returns no-op when no pin is connected', () => {
    const logic = PartSimulationRegistry.get('slide-switch')!;
    const el = makeElement({ value: 0 });
    const sim = makeSimulator();
    expect(() => logic.attachEvents!(el, sim as any, noPins)()).not.toThrow();
  });
});

// ─── DIP-switch-8 ────────────────────────────────────────────────────────────

describe('DIP-switch-8 — attachEvents', () => {
  it('syncs all 8 initial switch states on attach', () => {
    const logic = PartSimulationRegistry.get('dip-switch-8')!;
    const values = [1, 0, 1, 0, 1, 0, 1, 0];
    const el = makeElement({ values });
    const sim = makeSimulator();

    const helper = pinMap({
      '1A': 2,
      '2A': 3,
      '3A': 4,
      '4A': 5,
      '5A': 6,
      '6A': 7,
      '7A': 8,
      '8A': 9,
    });
    logic.attachEvents!(el, sim as any, helper);

    expect(sim.setPinState.mock.calls.length).toBe(8);
    expect(sim.setPinState).toHaveBeenCalledWith(2, true); // switch 1 ON
    expect(sim.setPinState).toHaveBeenCalledWith(3, false); // switch 2 OFF
    expect(sim.setPinState).toHaveBeenCalledWith(9, false); // switch 8 OFF
  });

  it('updates pins when change event fires', () => {
    const logic = PartSimulationRegistry.get('dip-switch-8')!;
    const el = makeElement({ values: new Array(8).fill(0) });
    const sim = makeSimulator();

    let changeHandler!: () => void;
    (el.addEventListener as ReturnType<typeof vi.fn>).mockImplementation(
      (event: string, handler: () => void) => {
        if (event === 'change') changeHandler = handler;
      },
    );

    const helper = pinMap({ '1A': 2 });
    logic.attachEvents!(el, sim as any, helper);

    (el as any).values = [1, 0, 0, 0, 0, 0, 0, 0];
    changeHandler();
    expect(sim.setPinState).toHaveBeenLastCalledWith(2, true);
  });
});

// ─── LED Bar Graph ────────────────────────────────────────────────────────────

describe('LED-bar-graph — attachEvents', () => {
  it('registers onPinChange for all 10 LED pins (A1-A10)', () => {
    const logic = PartSimulationRegistry.get('led-bar-graph')!;
    const el = makeElement({ values: new Array(10).fill(0) });
    const sim = makeSimulator();

    const helper = (name: string): number | null => {
      const idx = parseInt(name.replace('A', ''));
      return isNaN(idx) || idx < 1 || idx > 10 ? null : idx + 1;
    };

    logic.attachEvents!(el, sim as any, helper);
    expect(sim.pinManager.onPinChange.mock.calls.length).toBe(10);
  });

  it('updates element.values[0] when LED A1 pin goes HIGH', () => {
    const logic = PartSimulationRegistry.get('led-bar-graph')!;
    const el = makeElement({ values: new Array(10).fill(0) });
    const sim = makeSimulator();

    const callbacks: Array<(pin: number, state: boolean) => void> = [];
    sim.pinManager.onPinChange.mockImplementation(
      (_pin: number, cb: (pin: number, state: boolean) => void) => {
        callbacks.push(cb);
        return () => {};
      },
    );

    logic.attachEvents!(el, sim as any, pinMap({ A1: 2 }));
    callbacks[0](2, true);
    expect((el as any).values[0]).toBe(1);
  });

  it('cleanup unsubscribes all 10 listeners', () => {
    const unsubMock = vi.fn();
    const logic = PartSimulationRegistry.get('led-bar-graph')!;
    const el = makeElement({ values: new Array(10).fill(0) });
    const sim = makeSimulator();
    sim.pinManager.onPinChange.mockReturnValue(unsubMock);

    const helper = (name: string): number | null => {
      const idx = parseInt(name.replace('A', ''));
      return isNaN(idx) ? null : idx;
    };

    const cleanup = logic.attachEvents!(el, sim as any, helper);
    cleanup();
    expect(unsubMock).toHaveBeenCalledTimes(10);
  });
});

// ─── 7-Segment Display ───────────────────────────────────────────────────────

describe('7segment — attachEvents', () => {
  it('registers onPinChange for all 8 segments (A B C D E F G DP)', () => {
    const logic = PartSimulationRegistry.get('7segment')!;
    const el = makeElement({ values: new Array(8).fill(0) });
    const sim = makeSimulator();

    const helper = pinMap({ A: 2, B: 3, C: 4, D: 5, E: 6, F: 7, G: 8, DP: 9 });
    logic.attachEvents!(el, sim as any, helper);

    expect(sim.pinManager.onPinChange.mock.calls.length).toBe(8);
  });

  it('updates element.values[0] when segment A pin goes HIGH', () => {
    const logic = PartSimulationRegistry.get('7segment')!;
    const el = makeElement({ values: new Array(8).fill(0) });
    const sim = makeSimulator();

    let segACallback!: (pin: number, state: boolean) => void;
    sim.pinManager.onPinChange.mockImplementation(
      (_pin: number, cb: (pin: number, state: boolean) => void) => {
        if (!segACallback) segACallback = cb;
        return () => {};
      },
    );

    logic.attachEvents!(el, sim as any, pinMap({ A: 2 }));
    segACallback(2, true);
    expect((el as any).values[0]).toBe(1); // 'A' is index 0
  });

  it('cleanup unsubscribes all 8 segment listeners', () => {
    const unsubMock = vi.fn();
    const logic = PartSimulationRegistry.get('7segment')!;
    const el = makeElement({ values: new Array(8).fill(0) });
    const sim = makeSimulator();
    sim.pinManager.onPinChange.mockReturnValue(unsubMock);

    const helper = pinMap({ A: 2, B: 3, C: 4, D: 5, E: 6, F: 7, G: 8, DP: 9 });
    const cleanup = logic.attachEvents!(el, sim as any, helper);
    cleanup();
    expect(unsubMock).toHaveBeenCalledTimes(8);
  });

  it('re-attach after digits changes 1→4 subscribes DIG pins (agent build order)', () => {
    // The agent adds the display with default digits=1, THEN sets digits=4,
    // then wires, compiles (hexEpoch bump → re-attach) and runs. The cached
    // per-element state must rebuild for the new digit count, or the
    // re-attach keeps subscribing COM.1/COM.2 and the display stays blank
    // until a page reload.
    const logic = PartSimulationRegistry.get('7segment')!;
    const el = makeElement({ values: new Array(8).fill(0), digits: 1 });
    const sim = makeSimulator();
    const subscribed: number[] = [];
    sim.pinManager.onPinChange.mockImplementation((pin: number) => {
      subscribed.push(pin);
      return () => {};
    });

    // First attach while digits=1 (mid-build): subscribes COM pins only.
    const pins1 = pinMap({ 'COM.1': 30, 'COM.2': 31, DIG1: 10, DIG2: 11, DIG3: 12, DIG4: 13, A: 2 });
    const cleanup1 = logic.attachEvents!(el, sim as any, pins1);
    expect(subscribed).toContain(30); // COM.1 (single-digit mode)
    expect(subscribed).not.toContain(10); // DIG1 not subscribed yet
    cleanup1();

    // Property set later: digits=4. Re-attach (compile/run does this).
    (el as any).digits = 4;
    subscribed.length = 0;
    const callbacks = new Map<number, (pin: number, state: boolean) => void>();
    sim.pinManager.onPinChange.mockImplementation(
      (pin: number, cb: (pin: number, state: boolean) => void) => {
        subscribed.push(pin);
        callbacks.set(pin, cb);
        return () => {};
      },
    );
    logic.attachEvents!(el, sim as any, pins1);
    expect(subscribed).toEqual(expect.arrayContaining([10, 11, 12, 13])); // DIG1..4

    // And the display actually lights: segment A high + DIG1 selected.
    callbacks.get(2)!(2, true);    // segment A high
    callbacks.get(10)!(10, false); // DIG1 LOW sinks the common cathode: selected, latches segments
    const values = (el as any).values as number[];
    expect(values.length).toBe(32); // 4 digits × 8 segments
    expect(values[0]).toBe(1); // digit 0, segment A lit
  });

  it('CLN pin drives colon + colonValue (attachEvents and onPinStateChange)', () => {
    const logic = PartSimulationRegistry.get('7segment')!;

    // attachEvents path (a clock face wired to a local-sim board).
    const el = makeElement({ values: new Array(8).fill(0), colon: false, colonValue: false });
    const sim = makeSimulator();
    let clnCallback!: (pin: number, state: boolean) => void;
    sim.pinManager.onPinChange.mockImplementation(
      (pin: number, cb: (pin: number, state: boolean) => void) => {
        if (pin === 10) clnCallback = cb;
        return () => {};
      },
    );
    logic.attachEvents!(el, sim as any, pinMap({ A: 2, CLN: 10 }));
    clnCallback(10, true);
    expect((el as any).colon).toBe(true);
    expect((el as any).colonValue).toBe(true);
    clnCallback(10, false);
    expect((el as any).colonValue).toBe(false);

    // onPinStateChange path (QEMU-backed boards dispatch by pin name).
    const el2 = makeElement({ values: new Array(8).fill(0), colon: false, colonValue: false });
    logic.onPinStateChange!('CLN', true, el2);
    expect((el2 as any).colon).toBe(true);
    expect((el2 as any).colonValue).toBe(true);
  });
});

describe('7segment — common anode (lit on LOW)', () => {
  // element.values is written at most every 8 ms (SEVEN_SEG_FLUSH_GAP_MS);
  // settle() lets the trailing write land.
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());
  const settle = () => vi.advanceTimersByTime(20);

  /** Attach through the pinManager path; returns each segment pin's change callback by pin number. */
  function attachDirect(el: HTMLElement, map: Record<string, number>) {
    const logic = PartSimulationRegistry.get('7segment')!;
    const sim = makeSimulator();
    const callbacks = new Map<number, (pin: number, state: boolean) => void>();
    sim.pinManager.onPinChange.mockImplementation(
      (pin: number, cb: (pin: number, state: boolean) => void) => {
        callbacks.set(pin, cb);
        return () => {};
      },
    );
    logic.attachEvents!(el, sim as any, pinMap(map), '7seg-direct');
    return (pin: number, state: boolean) => {
      callbacks.get(pin)!(pin, state);
      settle();
    };
  }

  it('a project saved before the property is common cathode: lit on HIGH, dark on LOW', () => {
    const el = makeElement({ values: new Array(8).fill(0) });
    const drive = attachDirect(el, { A: 2 });
    drive(2, true);
    expect((el as any).values[0]).toBe(1);
    drive(2, false);
    expect((el as any).values[0]).toBe(0);
  });

  it("common: 'anode' lights a segment while its pin is LOW (an active-low driver sinking it)", () => {
    const el = makeElement({ values: new Array(8).fill(0), common: 'anode' });
    const drive = attachDirect(el, { A: 2, B: 3 });
    drive(2, false); // A sunk: lit
    drive(3, true); // B held HIGH: dark
    expect((el as any).values.slice(0, 3)).toEqual([1, 0, 0]);
    drive(2, true);
    expect((el as any).values[0]).toBe(0);
  });

  it('on the resolver path: LOW lights, HIGH and a floating pin do not; unwired segments stay dark', () => {
    const logic = PartSimulationRegistry.get('7segment')!;
    const el = makeElement({ values: new Array(8).fill(0), common: 'anode' });
    const sim = makeSimulator();
    const listeners = new Map<string, (s: string) => void>();
    const initial: Record<string, string> = { A: 'LOW', B: 'HIGH', C: 'FLOATING' };
    const getPinResolver = (pin: string) =>
      pin in initial
        ? {
            getCurrentState: () => initial[pin],
            onChange: (cb: (s: string) => void) => {
              listeners.set(pin, cb);
              return () => {};
            },
          }
        : null;
    logic.attachEvents!(el, sim as any, noPins, '7seg-anode', getPinResolver as any);
    settle();
    // Seeded from the current levels: A lit; B, C and the unwired D..DP dark.
    expect((el as any).values).toEqual([1, 0, 0, 0, 0, 0, 0, 0]);
    listeners.get('C')!('LOW');
    listeners.get('A')!('FLOATING');
    settle();
    expect((el as any).values.slice(0, 3)).toEqual([0, 0, 1]);
  });

  it('a board that reports pins by name (onPinStateChange) follows the same rule', () => {
    const logic = PartSimulationRegistry.get('7segment')!;
    const anode = makeElement({ values: new Array(8).fill(0), common: 'anode' });
    logic.onPinStateChange!('A', false, anode);
    expect((anode as any).values[0]).toBe(1);
    const cathode = makeElement({ values: new Array(8).fill(0), common: 'cathode' });
    logic.onPinStateChange!('A', false, cathode);
    expect((cathode as any).values[0]).toBe(0);
  });

  it('the colon (CLN) shares the common: lit on LOW for an anode, on HIGH by default', () => {
    const logic = PartSimulationRegistry.get('7segment')!;
    const anode = makeElement({ values: new Array(8).fill(0), common: 'anode' });
    const driveAnode = attachDirect(anode, { CLN: 7 });
    driveAnode(7, false);
    expect((anode as any).colonValue).toBe(true);
    driveAnode(7, true);
    expect((anode as any).colonValue).toBe(false);

    const old = makeElement({ values: new Array(8).fill(0) });
    const driveOld = attachDirect(old, { CLN: 7 });
    driveOld(7, true);
    expect((old as any).colonValue).toBe(true);
    driveOld(7, false);
    expect((old as any).colonValue).toBe(false);

    const byName = makeElement({ values: new Array(8).fill(0), common: 'anode' });
    logic.onPinStateChange!('CLN', false, byName);
    expect((byName as any).colonValue).toBe(true);
  });

  it('the property dialog offers the two values the part reads, cathode by default', async () => {
    const { default: metadata } = await import('../../public/components-metadata.json');
    const seg = (metadata as { components: any[] }).components.find((c) => c.id === '7segment');
    const common = seg.properties.find((p: { name: string }) => p.name === 'common');
    expect(common).toMatchObject({ control: 'select', defaultValue: 'cathode' });
    expect(common.options).toEqual(['cathode', 'anode']);
    expect(seg.defaultValues.common).toBe('cathode');
  });
});

describe('7segment: a digit is selected through its common, on LOW for a cathode and on HIGH for an anode', () => {
  // A segment conducts from anode to cathode: a common cathode's digit is
  // selected while its pin sinks the current (LOW), a common anode's while it
  // sources it (HIGH). These simulators have no bus binding, so no guest
  // clock: every edge applies at once.
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());
  const settle = () => vi.advanceTimersByTime(20);
  const values = (el: HTMLElement) => (el as any).values as number[];
  const DARK = [0, 0, 0, 0, 0, 0, 0, 0];
  const A_LIT = [1, 0, 0, 0, 0, 0, 0, 0];

  /** A 4-digit display on the pinManager path: A and B on pins 2 and 3, DIG1 and DIG2 on 10 and 11. */
  function attachDirect(el: HTMLElement) {
    const logic = PartSimulationRegistry.get('7segment')!;
    const sim = makeSimulator();
    const callbacks = new Map<number, (pin: number, state: boolean) => void>();
    sim.pinManager.onPinChange.mockImplementation(
      (pin: number, cb: (pin: number, state: boolean) => void) => {
        callbacks.set(pin, cb);
        return () => {};
      },
    );
    logic.attachEvents!(el, sim as any, pinMap({ A: 2, B: 3, DIG1: 10, DIG2: 11 }), '7seg-select');
    return (pin: number, state: boolean) => {
      callbacks.get(pin)!(pin, state);
      settle();
    };
  }

  it('common cathode (the default): a digit is selected while its pin is LOW', () => {
    const el = makeElement({ values: new Array(32).fill(0), digits: 4 });
    const drive = attachDirect(el);
    drive(2, true); // A lit on its pin, no digit selected yet
    expect(values(el).slice(0, 8)).toEqual(DARK);
    drive(10, false); // DIG1 sinks: digit 1 shows A
    expect(values(el).slice(0, 8)).toEqual(A_LIT);
    drive(10, true); // DIG1 at 5 V: deselected, it keeps what it showed
    drive(3, true); // B lit with no digit selected: nobody takes it
    expect(values(el).slice(0, 8)).toEqual(A_LIT);
    drive(11, false); // DIG2 sinks: digit 2 shows A and B
    expect(values(el).slice(8, 16)).toEqual([1, 1, 0, 0, 0, 0, 0, 0]);
  });

  it("common: 'anode': a digit is selected while its pin is HIGH", () => {
    const el = makeElement({ values: new Array(32).fill(0), digits: 4, common: 'anode' });
    const drive = attachDirect(el);
    drive(2, false); // A sunk on its pin, no digit selected yet
    drive(10, false); // DIG1 at 0 V sources nothing
    expect(values(el).slice(0, 8)).toEqual(DARK);
    drive(10, true); // DIG1 sources: digit 1 shows A
    expect(values(el).slice(0, 8)).toEqual(A_LIT);
    drive(10, false);
    drive(3, false);
    expect(values(el).slice(0, 8)).toEqual(A_LIT);
    drive(11, true);
    expect(values(el).slice(8, 16)).toEqual([1, 1, 0, 0, 0, 0, 0, 0]);
  });

  it('on the resolver path a select pin nothing drives (FLOATING) or two drive (CONFLICT) selects nothing', () => {
    const logic = PartSimulationRegistry.get('7segment')!;
    for (const common of ['cathode', 'anode'] as const) {
      const lit = common === 'anode' ? 'LOW' : 'HIGH';
      const dark = common === 'anode' ? 'HIGH' : 'LOW';
      const selects = common === 'anode' ? 'HIGH' : 'LOW';
      const el = makeElement({ values: new Array(32).fill(0), digits: 4, common });
      const levels: Record<string, string> = { A: lit, DIG1: 'FLOATING' };
      const listeners = new Map<string, (s: string) => void>();
      const getPinResolver = (pin: string) =>
        pin in levels
          ? {
              getCurrentState: () => levels[pin],
              onChange: (cb: (s: string) => void) => {
                listeners.set(pin, cb);
                return () => {};
              },
            }
          : null;
      logic.attachEvents!(el, makeSimulator() as any, pinMap({ DIG1: 10 }), `7seg-float-${common}`, getPinResolver as any);
      settle();
      // Seeded: A lit on its pin, DIG1 floating, so digit 1 stays dark.
      expect({ common, digit1: values(el).slice(0, 8) }).toEqual({ common, digit1: DARK });
      listeners.get('DIG1')!(selects);
      settle();
      expect({ common, digit1: values(el).slice(0, 8) }).toEqual({ common, digit1: A_LIT });
      // Two drivers fighting on DIG1: deselected, so A going dark on its pin
      // does not reach digit 1, which keeps what it showed.
      listeners.get('DIG1')!('CONFLICT');
      listeners.get('A')!(dark);
      settle();
      expect({ common, digit1: values(el).slice(0, 8) }).toEqual({ common, digit1: A_LIT });
    }
  });

  it('a board that reports pins by name (onPinStateChange) selects by the same rule: DIGn, COM.1 and COM.2', () => {
    const logic = PartSimulationRegistry.get('7segment')!;
    for (const [common, selects, lit] of [
      ['cathode', false, true],
      ['anode', true, false],
    ] as const) {
      // Four digits: A lit (the fallback puts it on digit 1), then DIG2.
      const four = makeElement({ values: new Array(32).fill(0), digits: 4, common });
      logic.onPinStateChange!('A', lit, four);
      logic.onPinStateChange!('DIG2', !selects, four);
      settle();
      expect({ common, digit2: values(four).slice(8, 16) }).toEqual({ common, digit2: DARK });
      logic.onPinStateChange!('DIG2', selects, four);
      settle();
      expect({ common, digit2: values(four).slice(8, 16) }).toEqual({ common, digit2: A_LIT });

      // One digit: deselected by COM.1, the element blanked (the canvas puts
      // the saved values back on a property edit), selected again by COM.2,
      // which latches the live segments and writes them.
      const one = makeElement({ values: new Array(8).fill(0), digits: 1, common });
      logic.onPinStateChange!('A', lit, one);
      logic.onPinStateChange!('COM.1', !selects, one);
      settle();
      (one as any).values = [...DARK];
      logic.onPinStateChange!('COM.2', selects, one);
      settle();
      expect({ common, digit: values(one) }).toEqual({ common, digit: A_LIT });
    }
  });

  it('the select levels are read at every edge, like the segments: a common changed mid-run takes effect at the next one', () => {
    const el = makeElement({ values: new Array(32).fill(0), digits: 4 });
    const drive = attachDirect(el);
    drive(2, true);
    drive(10, true); // cathode: HIGH deselects
    expect(values(el).slice(0, 8)).toEqual(DARK);
    (el as any).common = 'anode';
    drive(2, false); // now lit on LOW
    drive(10, false);
    drive(10, true); // anode: HIGH selects
    expect(values(el).slice(0, 8)).toEqual(A_LIT);
  });
});

// ─── RGB LED ──────────────────────────────────────────────────────────────────

describe('RGB LED — attachEvents', () => {
  it('subscribes to 3 digital (onPinChange) and 3 PWM (onPwmChange) listeners', () => {
    const logic = PartSimulationRegistry.get('rgb-led')!;
    const el = makeElement({ ledRed: 0, ledGreen: 0, ledBlue: 0 });
    const sim = makeSimulator();

    logic.attachEvents!(el, sim as any, pinMap({ R: 9, G: 10, B: 11 }));

    expect(sim.pinManager.onPinChange.mock.calls.length).toBe(3);
    expect(sim.pinManager.onPwmChange.mock.calls.length).toBe(3);
  });

  // Before the first solve a colour follows its pin's level, on the element's
  // 0-1 brightness scale (velxio/velxio-prod#174: it used to write 0-255, which
  // wokwi-rgb-led draws as full brightness for any duty). Once the circuit is
  // solved, each colour's current decides (rgb-led-circuit.test.ts).
  it('sets ledRed to 1 on digital HIGH, 0 on LOW (COM on GND)', () => {
    const logic = PartSimulationRegistry.get('rgb-led')!;
    const el = makeElement({ ledRed: 0, ledGreen: 0, ledBlue: 0 });
    const sim = makeSimulator();

    const digitalCbs: Record<number, (pin: number, state: boolean) => void> = {};
    sim.pinManager.onPinChange.mockImplementation(
      (pin: number, cb: (pin: number, state: boolean) => void) => {
        digitalCbs[pin] = cb;
        return () => {};
      },
    );
    sim.pinManager.onPwmChange.mockReturnValue(() => {});

    logic.attachEvents!(el, sim as any, pinMap({ R: 9, COM: -1 }));
    digitalCbs[9](9, true);
    expect((el as any).ledRed).toBe(1);
    digitalCbs[9](9, false);
    expect((el as any).ledRed).toBe(0);
  });

  it('sets ledGreen via PWM duty cycle (0.5 → 0.5)', () => {
    const logic = PartSimulationRegistry.get('rgb-led')!;
    const el = makeElement({ ledRed: 0, ledGreen: 0, ledBlue: 0 });
    const sim = makeSimulator();

    const pwmCbs: Record<number, (pin: number, dc: number) => void> = {};
    sim.pinManager.onPinChange.mockReturnValue(() => {});
    sim.pinManager.onPwmChange.mockImplementation(
      (pin: number, cb: (pin: number, dc: number) => void) => {
        pwmCbs[pin] = cb;
        return () => {};
      },
    );

    logic.attachEvents!(el, sim as any, pinMap({ G: 10, COM: -1 }));
    pwmCbs[10](10, 0.5);
    expect((el as any).ledGreen).toBe(0.5); // the element's 0-1 brightness
  });

  it('sets ledBlue via PWM full brightness (1.0 → 1)', () => {
    const logic = PartSimulationRegistry.get('rgb-led')!;
    const el = makeElement({ ledBlue: 0 });
    const sim = makeSimulator();

    const pwmCbs: Record<number, (pin: number, dc: number) => void> = {};
    sim.pinManager.onPinChange.mockReturnValue(() => {});
    sim.pinManager.onPwmChange.mockImplementation(
      (pin: number, cb: (pin: number, dc: number) => void) => {
        pwmCbs[pin] = cb;
        return () => {};
      },
    );

    logic.attachEvents!(el, sim as any, pinMap({ B: 11, COM: -1 }));
    pwmCbs[11](11, 1.0);
    expect((el as any).ledBlue).toBe(1);
  });

  it('cleanup unsubscribes all 6 listeners', () => {
    const unsubMock = vi.fn();
    const logic = PartSimulationRegistry.get('rgb-led')!;
    const el = makeElement({ ledRed: 0, ledGreen: 0, ledBlue: 0 });
    const sim = makeSimulator();
    sim.pinManager.onPinChange.mockReturnValue(unsubMock);
    sim.pinManager.onPwmChange.mockReturnValue(unsubMock);

    const cleanup = logic.attachEvents!(el, sim as any, pinMap({ R: 9, G: 10, B: 11 }));
    cleanup();
    expect(unsubMock).toHaveBeenCalledTimes(6);
  });
});

// ─── Potentiometer ───────────────────────────────────────────────────────────

describe('Potentiometer — attachEvents', () => {
  it('injects ADC voltage on input event (512/1023 * 5V ≈ 2.5V)', () => {
    const logic = PartSimulationRegistry.get('potentiometer')!;
    const adc = makeADC();
    const el = makeElement({ value: '512' });
    const sim = makeSimulator(adc);

    let inputHandler!: () => void;
    (el.addEventListener as ReturnType<typeof vi.fn>).mockImplementation(
      (event: string, handler: () => void) => {
        if (event === 'input') inputHandler = handler;
      },
    );

    logic.attachEvents!(el, sim as any, pinMap({ SIG: 14 })); // A0 = pin 14
    inputHandler();

    expect(adc.channelValues[0]).toBeCloseTo(2.5, 1); // channel 0 = A0
  });

  it('injects 0V when value is 0', () => {
    const logic = PartSimulationRegistry.get('potentiometer')!;
    const adc = makeADC();
    const el = makeElement({ value: '0' });
    const sim = makeSimulator(adc);

    let inputHandler!: () => void;
    (el.addEventListener as ReturnType<typeof vi.fn>).mockImplementation(
      (event: string, handler: () => void) => {
        if (event === 'input') inputHandler = handler;
      },
    );

    logic.attachEvents!(el, sim as any, pinMap({ SIG: 14 }));
    inputHandler();

    expect(adc.channelValues[0]).toBeCloseTo(0, 5);
  });

  it('injects 5V when value is 1023', () => {
    const logic = PartSimulationRegistry.get('potentiometer')!;
    const adc = makeADC();
    const el = makeElement({ value: '1023' });
    const sim = makeSimulator(adc);

    let inputHandler!: () => void;
    (el.addEventListener as ReturnType<typeof vi.fn>).mockImplementation(
      (event: string, handler: () => void) => {
        if (event === 'input') inputHandler = handler;
      },
    );

    logic.attachEvents!(el, sim as any, pinMap({ SIG: 14 }));
    inputHandler();

    expect(adc.channelValues[0]).toBeCloseTo(5.0, 2);
  });

  it('returns no-op when SIG pin is not connected', () => {
    const logic = PartSimulationRegistry.get('potentiometer')!;
    const el = makeElement({ value: '100' });
    const sim = makeSimulator(makeADC());
    expect(() => logic.attachEvents!(el, sim as any, noPins)()).not.toThrow();
  });
});

// ─── Slide Potentiometer ─────────────────────────────────────────────────────

describe('Slide-potentiometer — attachEvents', () => {
  it('injects mid-range voltage on input event', () => {
    const logic = PartSimulationRegistry.get('slide-potentiometer')!;
    const adc = makeADC();
    const el = makeElement({ value: 512, min: 0, max: 1023 });
    const sim = makeSimulator(adc);

    let inputHandler!: () => void;
    (el.addEventListener as ReturnType<typeof vi.fn>).mockImplementation(
      (event: string, handler: () => void) => {
        if (event === 'input') inputHandler = handler;
      },
    );

    logic.attachEvents!(el, sim as any, pinMap({ SIG: 14 }));
    inputHandler();

    expect(adc.channelValues[0]).toBeCloseTo(2.5, 1);
  });
});

// ─── Photoresistor Sensor ────────────────────────────────────────────────────

describe('Photoresistor-sensor — attachEvents', () => {
  // Before any solve the part writes the module's divider for its light (a
  // GL5528 under 10 kOhm on the board's 5 V): 0.627 V at the default 500 lux.
  // It used to write (lux / 1000) * 5 V, 2.5 V (velxio/velxio-prod#188).
  it('injects the module divider at the default 500 lux on the AO pin immediately', () => {
    const logic = PartSimulationRegistry.get('photoresistor-sensor')!;
    const adc = makeADC();
    const el = makeElement();
    const sim = makeSimulator(adc);

    logic.attachEvents!(el, sim as any, pinMap({ AO: 14 }), 'ldr-sp1');
    expect(adc.channelValues[0]).toBeCloseTo(0.627, 2);
  });

  it('moves AO down on an input event at full light (1000 lux: 0.43 V, not 5 V)', () => {
    const logic = PartSimulationRegistry.get('photoresistor-sensor')!;
    const adc = makeADC();
    const el = makeElement({ value: 1023 });
    const sim = makeSimulator(adc);

    let inputHandler!: () => void;
    (el.addEventListener as ReturnType<typeof vi.fn>).mockImplementation(
      (event: string, handler: () => void) => {
        if (event === 'input') inputHandler = handler;
      },
    );

    logic.attachEvents!(el, sim as any, pinMap({ AO: 14 }), 'ldr-sp2');
    inputHandler();
    expect(adc.channelValues[0]).toBeCloseTo(0.432, 2);
  });

  // DO is the module's comparator, not a copy of the board pin: at the
  // default 500 lux it is light, so DO is LOW and its LED lights
  // (velxio/velxio-prod#227; photoresistor-module-do.test.ts).
  it('drives DO from its comparator and lights the DO LED in the light', () => {
    const logic = PartSimulationRegistry.get('photoresistor-sensor')!;
    const el = makeElement({ ledDO: false });
    const sim = makeSimulator(makeADC());

    logic.attachEvents!(el, sim as any, pinMap({ AO: 14, DO: 4 }));
    expect((el as unknown as { ledDO: boolean }).ledDO).toBe(true);
    expect(sim.setPinState).toHaveBeenCalledWith(4, false);
    expect(sim.pinManager.onPinChange).not.toHaveBeenCalled();
  });
});

// ─── Analog Joystick ─────────────────────────────────────────────────────────

describe('Analog-joystick — attachEvents', () => {
  it('injects 2.5V on both X and Y axes initially (center)', () => {
    const logic = PartSimulationRegistry.get('analog-joystick')!;
    const adc = makeADC();
    const el = makeElement();
    const sim = makeSimulator(adc);

    logic.attachEvents!(el, sim as any, pinMap({ VRX: 14, VRY: 15 }));

    expect(adc.channelValues[0]).toBeCloseTo(2.5, 1); // A0 = X
    expect(adc.channelValues[1]).toBeCloseTo(2.5, 1); // A1 = Y
  });

  it('calls setPinState(pin, false) on button-press (active LOW)', () => {
    const logic = PartSimulationRegistry.get('analog-joystick')!;
    const el = makeElement({ pressed: false });
    const sim = makeSimulator(makeADC());

    let pressHandler!: () => void;
    (el.addEventListener as ReturnType<typeof vi.fn>).mockImplementation(
      (event: string, handler: () => void) => {
        if (event === 'button-press') pressHandler = handler;
      },
    );

    logic.attachEvents!(el, sim as any, pinMap({ SW: 2 }));
    pressHandler();
    expect(sim.setPinState).toHaveBeenCalledWith(2, false);
    expect((el as any).pressed).toBe(true);
  });

  it('calls setPinState(pin, true) on button-release', () => {
    const logic = PartSimulationRegistry.get('analog-joystick')!;
    const el = makeElement({ pressed: true });
    const sim = makeSimulator(makeADC());

    let releaseHandler!: () => void;
    (el.addEventListener as ReturnType<typeof vi.fn>).mockImplementation(
      (event: string, handler: () => void) => {
        if (event === 'button-release') releaseHandler = handler;
      },
    );

    logic.attachEvents!(el, sim as any, pinMap({ SW: 2 }));
    releaseHandler();
    expect(sim.setPinState).toHaveBeenCalledWith(2, true);
    expect((el as any).pressed).toBe(false);
  });

  it('updates ADC voltages on joystick-move event', () => {
    // wokwi-analog-joystick exposes xValue / yValue as direction {-1, 0, +1},
    // NOT 0..1023.  The handler maps -1 → 0V, 0 → Vcc/2, +1 → Vcc.
    // AVR mock simulator → Vcc = 5V.
    const logic = PartSimulationRegistry.get('analog-joystick')!;
    const adc = makeADC();
    const el = makeElement({ xValue: -1, yValue: 1 });
    const sim = makeSimulator(adc);

    let moveHandler!: () => void;
    (el.addEventListener as ReturnType<typeof vi.fn>).mockImplementation(
      (event: string, handler: () => void) => {
        if (event === 'joystick-move') moveHandler = handler;
      },
    );

    logic.attachEvents!(el, sim as any, pinMap({ VRX: 14, VRY: 15 }));
    moveHandler();

    expect(adc.channelValues[0]).toBeCloseTo(0.0, 1); // X = -1 → 0V (full left)
    expect(adc.channelValues[1]).toBeCloseTo(5.0, 1); // Y = +1 → 5V (full down)
  });
});

// ─── Servo ───────────────────────────────────────────────────────────────────

describe('Servo — attachEvents', () => {
  const wireTo = (pinName: string) => ({
    id: `w-${pinName}`,
    start: { componentId: 'servo-1', pinName, x: 0, y: 0 },
    end: { componentId: 'q-1', pinName: 'C', x: 0, y: 0 },
    waypoints: [],
    color: '#f97316',
  });
  const wires = (...list: Array<ReturnType<typeof wireTo>>) =>
    useSimulatorStore.setState({ wires: list as never });

  // Its signal goes to a part whose way to a board pin the servo cannot follow.
  beforeEach(() => wires(wireTo('PWM'), wireTo('V+'), wireTo('GND')));
  afterEach(() => wires());

  /** A sketch that holds 90 degrees on Timer1, whoever is wired to it. */
  const at90 = (sim: ReturnType<typeof makeSimulator>) => {
    sim.cpu.data[0x88] = 2944 & 0xff;
    sim.cpu.data[0x89] = (2944 >> 8) & 0xff;
    sim.cpu.data[0x86] = 40000 & 0xff;
    sim.cpu.data[0x87] = (40000 >> 8) & 0xff;
  };

  it.each([
    ['its two supply wires only', ['V+', 'GND']],
    ['no wire at all', []],
  ])('with %s it hears no pulse and stays where it is', (_, names) => {
    wires(...names.map(wireTo));
    const el = makeElement({ angle: 12 });
    const sim = makeSimulator();
    at90(sim);
    const cleanup = PartSimulationRegistry.get('servo')!.attachEvents!(el, sim as any, noPins, 'servo-1');
    expect((el as any).angle).toBe(12);
    expect(() => cleanup()).not.toThrow();
  });

  it("another servo's signal wire is not its own", () => {
    wires({ ...wireTo('PWM'), start: { componentId: 'servo-2', pinName: 'PWM', x: 0, y: 0 } });
    const el = makeElement({ angle: 12 });
    const sim = makeSimulator();
    at90(sim);
    PartSimulationRegistry.get('servo')!.attachEvents!(el, sim as any, noPins, 'servo-1');
    expect((el as any).angle).toBe(12);
  });

  it('starts polling via requestAnimationFrame immediately', () => {
    const logic = PartSimulationRegistry.get('servo')!;
    const el = makeElement({ angle: 0 });
    const sim = makeSimulator();
    const rafSpy = vi.spyOn(globalThis, 'requestAnimationFrame');

    logic.attachEvents!(el, sim as any, noPins, 'servo-1');
    expect(rafSpy).toHaveBeenCalled();
  });

  it('calculates 90° when OCR1A = ICR1/2 (servo midpoint)', () => {
    // Real Arduino Servo.h: prescaler=8, 16 MHz → 0.5 µs/tick
    // ICR1 = 40000 ticks = 20 ms period (50 Hz)
    // 90° midpoint: 1472 µs → OCR1A = 1472 / 0.5 = 2944
    // pulseUs = (2944/40000)*20000 = 1472 µs → angle = (1472-544)/1856*180 = 90°
    const logic = PartSimulationRegistry.get('servo')!;
    const el = makeElement({ angle: -1 });
    const sim = makeSimulator();

    // ICR1L=0x86, ICR1H=0x87; OCR1AL=0x88, OCR1AH=0x89
    sim.cpu.data[0x88] = 2944 & 0xff; // OCR1AL
    sim.cpu.data[0x89] = (2944 >> 8) & 0xff; // OCR1AH
    sim.cpu.data[0x86] = 40000 & 0xff; // ICR1L
    sim.cpu.data[0x87] = (40000 >> 8) & 0xff; // ICR1H

    logic.attachEvents!(el, sim as any, noPins, 'servo-1');
    expect((el as any).angle).toBe(90);
  });

  it('calculates 0° when OCR1A = 0 (minimum pulse)', () => {
    // OCR1A=0 → pulseUs=0 → clamped to MIN_PULSE_US=544 µs → 0°
    const logic = PartSimulationRegistry.get('servo')!;
    const el = makeElement({ angle: -1 });
    const sim = makeSimulator();

    sim.cpu.data[0x86] = 40000 & 0xff;
    sim.cpu.data[0x87] = (40000 >> 8) & 0xff;
    // OCR1A = 0 (default)

    logic.attachEvents!(el, sim as any, noPins, 'servo-1');
    expect((el as any).angle).toBe(0);
  });

  it('calculates 180° when OCR1A = ICR1 (maximum pulse)', () => {
    // 180° maximum: 2400 µs → OCR1A = 2400 / 0.5 = 4800 (ICR1=40000, 50 Hz)
    // pulseUs = (4800/40000)*20000 = 2400 µs → angle = (2400-544)/1856*180 = 180°
    const logic = PartSimulationRegistry.get('servo')!;
    const el = makeElement({ angle: -1 });
    const sim = makeSimulator();

    sim.cpu.data[0x88] = 4800 & 0xff;
    sim.cpu.data[0x89] = (4800 >> 8) & 0xff;
    sim.cpu.data[0x86] = 40000 & 0xff;
    sim.cpu.data[0x87] = (40000 >> 8) & 0xff;

    logic.attachEvents!(el, sim as any, noPins, 'servo-1');
    expect((el as any).angle).toBe(180);
  });

  it('cleanup cancels the RAF loop', () => {
    const logic = PartSimulationRegistry.get('servo')!;
    const el = makeElement({ angle: 0 });
    const sim = makeSimulator();
    const cancelSpy = vi.spyOn(globalThis, 'cancelAnimationFrame');

    const cleanup = logic.attachEvents!(el, sim as any, noPins, 'servo-1');
    cleanup();
    expect(cancelSpy).toHaveBeenCalled();
  });
});

// ─── Buzzer ──────────────────────────────────────────────────────────────────

describe('Buzzer — attachEvents', () => {
  // Mock Web Audio API before each test in this suite.
  // Must use a real function/class (not arrow) so `new AudioContext()` works.
  beforeEach(() => {
    const mockOscillator = {
      type: 'square',
      frequency: {
        value: 440,
        setTargetAtTime: vi.fn(),
        setValueAtTime: vi.fn(),
        linearRampToValueAtTime: vi.fn(),
      },
      connect: vi.fn(),
      start: vi.fn(),
      stop: vi.fn(),
      disconnect: vi.fn(),
      onended: null,
    };
    const mockGain = {
      gain: {
        value: 0.1,
        setTargetAtTime: vi.fn(),
        setValueAtTime: vi.fn(),
        linearRampToValueAtTime: vi.fn(),
      },
      connect: vi.fn(),
      disconnect: vi.fn(),
    };
    function MockAudioContext(this: any) {
      this.createOscillator = vi.fn().mockReturnValue(mockOscillator);
      this.createGain = vi.fn().mockReturnValue(mockGain);
      this.destination = {};
      this.currentTime = 0;
      this.close = vi.fn().mockResolvedValue(undefined);
    }
    vi.stubGlobal('AudioContext', MockAudioContext);
  });

  it('subscribes to onPwmChange and onPinChange for the buzzer pin', () => {
    const logic = PartSimulationRegistry.get('buzzer')!;
    const el = makeElement({ playing: false });
    const sim = makeSimulator();

    logic.attachEvents!(el, sim as any, pinMap({ '1': 3 }));

    expect(sim.pinManager.onPwmChange.mock.calls.length).toBeGreaterThanOrEqual(1);
    expect(sim.pinManager.onPinChange.mock.calls.length).toBeGreaterThanOrEqual(1);
  });

  it('creates AudioContext when PWM duty cycle goes above 0', () => {
    const logic = PartSimulationRegistry.get('buzzer')!;
    const el = makeElement({ playing: false });
    const sim = makeSimulator();

    let pwmCallback!: (pin: number, dc: number) => void;
    sim.pinManager.onPwmChange.mockImplementation(
      (_pin: number, cb: (pin: number, dc: number) => void) => {
        pwmCallback = cb;
        return () => {};
      },
    );
    sim.pinManager.onPinChange.mockReturnValue(() => {});

    // Track instantiation via a flag (AudioContext is a regular function, not a spy)
    let audioCtxCreated = false;
    const PrevMock = (globalThis as any).AudioContext;
    function TrackingCtx(this: any) {
      audioCtxCreated = true;
      PrevMock.call(this);
    }
    TrackingCtx.prototype = Object.create(PrevMock.prototype);
    vi.stubGlobal('AudioContext', TrackingCtx);

    logic.attachEvents!(el, sim as any, pinMap({ '1': 3 }));
    pwmCallback(3, 0.5); // 50% duty cycle → should start tone

    expect(audioCtxCreated).toBe(true);
  });

  it('cleanup calls unsubscribers for both PWM and digital listeners', () => {
    const unsubMock = vi.fn();
    const logic = PartSimulationRegistry.get('buzzer')!;
    const el = makeElement({ playing: false });
    const sim = makeSimulator();
    sim.pinManager.onPwmChange.mockReturnValue(unsubMock);
    sim.pinManager.onPinChange.mockReturnValue(unsubMock);

    const cleanup = logic.attachEvents!(el, sim as any, pinMap({ '1': 3 }));
    cleanup();
    expect(unsubMock).toHaveBeenCalledTimes(2);
  });

  // The usual wiring: the red lead (2) on the pin, the black one (1) on GND.
  // The part asked lead 1 alone, got GND (-1) and followed it: silent.
  it('follows the pin on lead 2 when lead 1 is on GND', () => {
    const logic = PartSimulationRegistry.get('buzzer')!;
    const el = makeElement({ playing: false });
    const sim = makeSimulator();
    logic.attachEvents!(el, sim as any, (name: string) => (name === '1' ? -1 : name === '2' ? 8 : null));
    expect(sim.pinManager.onPwmChange.mock.calls.map((c: unknown[]) => c[0])).toEqual([8]);
    expect(sim.pinManager.onPinChange.mock.calls.map((c: unknown[]) => c[0])).toEqual([8]);
  });

  it('is silent with lead 1 in the air: the circuit is open', () => {
    const logic = PartSimulationRegistry.get('buzzer')!;
    const sim = makeSimulator();
    logic.attachEvents!(makeElement({ playing: false }), sim as any, pinMap({ '2': 8 }));
    expect(sim.pinManager.onPinChange).not.toHaveBeenCalled();
  });

  it('keeps following lead 1 when both leads reach a pin', () => {
    const logic = PartSimulationRegistry.get('buzzer')!;
    const el = makeElement({ playing: false });
    const sim = makeSimulator();
    logic.attachEvents!(el, sim as any, pinMap({ '1': 3, '2': 8 }));
    expect(sim.pinManager.onPinChange.mock.calls.map((c: unknown[]) => c[0])).toEqual([3]);
  });

  it('returns no-op cleanup when no pin is connected', () => {
    const logic = PartSimulationRegistry.get('buzzer')!;
    const el = makeElement({ playing: false });
    const sim = makeSimulator();
    expect(() => logic.attachEvents!(el, sim as any, noPins)()).not.toThrow();
  });
});

// ─── LCD1602 ─────────────────────────────────────────────────────────────────

describe('LCD1602 — attachEvents', () => {
  const LCD_PINS = pinMap({ RS: 2, E: 3, D4: 4, D5: 5, D6: 6, D7: 7 });

  it('registers onPinChange for RS, E, D4-D7 (6 pins total)', () => {
    const logic = PartSimulationRegistry.get('lcd1602')!;
    const el = makeElement({ characters: null, cursor: false, blink: false });
    const sim = makeSimulator();

    logic.attachEvents!(el, sim as any, LCD_PINS);
    expect(sim.pinManager.onPinChange.mock.calls.length).toBe(6);
  });

  it('cleanup unsubscribes all 6 pin listeners', () => {
    const unsubMock = vi.fn();
    const logic = PartSimulationRegistry.get('lcd1602')!;
    const el = makeElement({ characters: null });
    const sim = makeSimulator();
    sim.pinManager.onPinChange.mockReturnValue(unsubMock);

    const cleanup = logic.attachEvents!(el, sim as any, LCD_PINS);
    cleanup();
    expect(unsubMock).toHaveBeenCalledTimes(6);
  });

  it('returns no-op cleanup when pinManager is unavailable', () => {
    const logic = PartSimulationRegistry.get('lcd1602')!;
    const el = makeElement({ characters: null });
    // Simulator without pinManager
    const sim = { getADC: vi.fn(), setPinState: vi.fn(), cpu: { data: new Uint8Array(512) } };
    expect(() => logic.attachEvents!(el, sim as any, LCD_PINS)()).not.toThrow();
  });
});

// ─── LCD2004 ─────────────────────────────────────────────────────────────────

describe('LCD2004 — attachEvents', () => {
  it('registers 6 pin listeners (same pinout as LCD1602)', () => {
    const logic = PartSimulationRegistry.get('lcd2004')!;
    const el = makeElement({ characters: null });
    const sim = makeSimulator();

    const pins = pinMap({ RS: 2, E: 3, D4: 4, D5: 5, D6: 6, D7: 7 });
    logic.attachEvents!(el, sim as any, pins);
    expect(sim.pinManager.onPinChange.mock.calls.length).toBe(6);
  });
});
