// @vitest-environment jsdom
/**
 * On a canvas the digital gate engine evaluates, the LED part leaves the LED
 * to the engine.
 *
 * The engine's controller paints the LEDs of such a canvas. The LED's own
 * logic wrote the same element whenever the electrical store published, from
 * a solve that does not exist there, so what it wrote was "dark". A solve
 * asked for before the canvas was the engine's (at the editor's mount, or
 * between two writes of a project's load) runs on it once ngspice has
 * booted, a second or so after the engine has painted: an LED on Qbar, lit
 * at power-up, went dark as its project opened, and a clock flipped in the
 * first seconds lit an LED that went dark again, until a switch was flipped.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { PartSimulationRegistry } from '../simulation/parts/PartSimulationRegistry';
import '../simulation/parts/BasicParts';
import { PinManager } from '../simulation/PinManager';
import { useElectricalStore } from '../store/useElectricalStore';
import { useSimulatorStore } from '../store/useSimulatorStore';
import { mountDigitalGateEngine } from '../simulation/digital/digitalGateController';
import { digitalEnginePaintsLeds } from '../simulation/digital/enginePaints';

type Led = HTMLDivElement & { value?: boolean; brightness?: number };

const W = (id: string, a: [string, string], b: [string, string]) => ({
  id,
  start: { componentId: a[0], pinName: a[1] },
  end: { componentId: b[0], pinName: b[1] },
  waypoints: [],
  color: '#000',
});
const part = (id: string, metadataId: string, properties: Record<string, unknown> = {}) => ({
  id,
  metadataId,
  properties,
  x: 0,
  y: 0,
});

/** A bench supply, a D flip-flop clocked from a switch, and an LED on Qbar
 *  through 220 ohm: lit from power-up, dark once the clock has latched D. */
const bench = () => ({
  components: [
    part('psu', 'power-supply', { mode: 'dc', voltage: 5, currentLimit: 1, frequency: 50 }),
    part('clk', 'slide-switch', { value: 0 }),
    part('ff', 'flip-flop-d'),
    part('led', 'led', { color: 'red' }),
    part('r', 'resistor-220'),
  ],
  wires: [
    W('w1', ['psu', 'SIG'], ['clk', '3']),
    W('w2', ['clk', '2'], ['ff', 'CLK']),
    W('w3', ['psu', 'SIG'], ['ff', 'D']),
    W('w4', ['ff', 'Qbar'], ['led', 'A']),
    W('w5', ['led', 'C'], ['r', '1']),
    W('w6', ['r', '2'], ['psu', 'GND']),
  ],
});

/** What a solve of some other deck publishes: nothing about this LED. */
const publishWithoutTheLed = () =>
  useElectricalStore.getState().setSolveResult({
    ...useElectricalStore.getState(),
    nodeVoltages: { n1: 5 },
    branchCurrents: {},
    window: undefined,
    timeWaveforms: undefined,
  } as never);
const publishLedCurrent = (amps: number) =>
  useElectricalStore.getState().setSolveResult({
    ...useElectricalStore.getState(),
    branchCurrents: { v_led_sense: amps },
    window: undefined,
    timeWaveforms: undefined,
  } as never);

describe('an LED on a canvas the digital gate engine evaluates', () => {
  let frames: Array<(t: number) => void> = [];
  let led: Led;
  const stops: Array<() => void> = [];

  const paint = () => {
    for (let i = 0; i < 3; i++) {
      const pending = frames.splice(0);
      for (const cb of pending) cb(1000 + i);
    }
  };
  /** As the page attaches the part: a pin manager, and a resolver for each
   *  pin, which on a canvas with no board holds no level. */
  const attachLed = () => {
    const floating = { getCurrentState: () => 'FLOATING', getCurrentVoltage: () => null, onChange: () => () => {} };
    stops.push(
      PartSimulationRegistry.get('led')!.attachEvents!(
        led,
        { pinManager: new PinManager() } as never,
        () => null,
        'led',
        (() => floating) as never,
      ),
    );
  };
  const load = (canvas: { components: unknown[]; wires: unknown[] }, boards: unknown[] = []) => {
    useSimulatorStore.setState({ boards, components: canvas.components, wires: canvas.wires } as never);
    stops.push(mountDigitalGateEngine());
    paint();
  };

  beforeEach(() => {
    frames = [];
    vi.stubGlobal('requestAnimationFrame', (cb: (t: number) => void) => {
      frames.push(cb);
      return frames.length;
    });
    vi.stubGlobal('cancelAnimationFrame', () => {});
    led = document.createElement('div') as Led;
    led.id = 'led';
    document.body.appendChild(led);
    useElectricalStore.getState().reset();
  });
  afterEach(() => {
    for (const stop of stops.splice(0)) stop();
    led.remove();
    useSimulatorStore.setState({ boards: [], components: [], wires: [] } as never);
    useElectricalStore.getState().reset();
    vi.unstubAllGlobals();
  });

  it('lit at power-up, it stays lit when its own logic attaches and when a solve is published', () => {
    load(bench());
    expect(digitalEnginePaintsLeds()).toBe(true);
    expect(led.value, 'Qbar is HIGH at power-up').toBe(true);
    // The part attaches once the element is on the page, after the engine
    // has painted.
    attachLed();
    expect(led.value, 'its own logic left it alone').toBe(true);
    // The solve asked for while the project was loading comes in.
    publishWithoutTheLed();
    expect(led.value, 'a publish that says nothing of this canvas').toBe(true);
    expect(led.brightness).toBe(1);
  });

  it('lit by a clock edge, it stays lit through a publish', () => {
    const canvas = bench();
    canvas.wires = canvas.wires.map((w) => (w.id === 'w4' ? W('w4', ['ff', 'Q'], ['led', 'A']) : w));
    load(canvas);
    attachLed();
    expect(!!led.value).toBe(false);
    window.dispatchEvent(
      new CustomEvent('velxio:property-change', { detail: { componentId: 'clk', propName: 'value', value: 1 } }),
    );
    paint();
    expect(led.value, 'the edge latched D').toBe(true);
    publishWithoutTheLed();
    expect(led.value).toBe(true);
  });

  it('a current solved for it under the same name is not its own either', () => {
    // What is left in the store of a deck solved before this canvas was the
    // engine's: the engine says dark, and dark it stays.
    const canvas = bench();
    canvas.wires = canvas.wires.map((w) => (w.id === 'w4' ? W('w4', ['ff', 'Q'], ['led', 'A']) : w));
    load(canvas);
    attachLed();
    publishLedCurrent(0.01);
    expect(!!led.value).toBe(false);
  });
});

describe('where the LED is still its own', () => {
  let led: Led;
  const stops: Array<() => void> = [];
  const attachLed = () => {
    stops.push(
      PartSimulationRegistry.get('led')!.attachEvents!(led, { pinManager: new PinManager() } as never, () => null, 'led'),
    );
  };
  beforeEach(() => {
    led = document.createElement('div') as Led;
    led.id = 'led';
    document.body.appendChild(led);
    useElectricalStore.getState().reset();
  });
  afterEach(() => {
    for (const stop of stops.splice(0)) stop();
    led.remove();
    useSimulatorStore.setState({ boards: [], components: [], wires: [] } as never);
    useElectricalStore.getState().reset();
  });

  it('with a board on the canvas it follows the solve, whatever logic parts are beside it', () => {
    const canvas = bench();
    useSimulatorStore.setState({
      boards: [{ id: 'arduino-uno', boardKind: 'arduino-uno' }],
      components: canvas.components,
      wires: canvas.wires,
    } as never);
    expect(digitalEnginePaintsLeds()).toBe(false);
    attachLed();
    publishLedCurrent(0.01);
    expect(led.value).toBe(true);
    publishLedCurrent(0);
    expect(!!led.value).toBe(false);
  });

  it('with no board and a part the engine does not know, the circuit is solved and the LED follows it', () => {
    const canvas = bench();
    useSimulatorStore.setState({
      boards: [],
      components: [...canvas.components, part('pot', 'potentiometer')],
      wires: canvas.wires,
    } as never);
    expect(digitalEnginePaintsLeds()).toBe(false);
    attachLed();
    publishLedCurrent(0.01);
    expect(led.value).toBe(true);
  });

  it('a board put on the canvas, and nothing else written, hands its LEDs back', () => {
    // Adding a board writes the boards alone: the parts are the same array.
    const canvas = bench();
    useSimulatorStore.setState({ boards: [], components: canvas.components, wires: canvas.wires } as never);
    expect(digitalEnginePaintsLeds()).toBe(true);
    useSimulatorStore.setState({ boards: [{ id: 'arduino-uno', boardKind: 'arduino-uno' }] } as never);
    expect(digitalEnginePaintsLeds()).toBe(false);
    attachLed();
    publishLedCurrent(0.01);
    expect(led.value).toBe(true);
  });

  it('with the engine switched off the circuit is solved, and the LED follows it', () => {
    localStorage.setItem('velxio.digitalgates', 'off');
    try {
      const canvas = bench();
      useSimulatorStore.setState({ boards: [], components: canvas.components, wires: canvas.wires } as never);
      expect(digitalEnginePaintsLeds()).toBe(false);
      attachLed();
      publishLedCurrent(0.01);
      expect(led.value).toBe(true);
    } finally {
      localStorage.removeItem('velxio.digitalgates');
    }
  });

  it('a canvas that stops being the engine\'s hands its LEDs back at the next publish', () => {
    const canvas = bench();
    useSimulatorStore.setState({ boards: [], components: canvas.components, wires: canvas.wires } as never);
    expect(digitalEnginePaintsLeds()).toBe(true);
    attachLed();
    publishLedCurrent(0.01);
    expect(!!led.value, 'the engine\'s canvas: not this logic\'s to write').toBe(false);
    useSimulatorStore.setState({ components: [...canvas.components, part('pot', 'potentiometer')] } as never);
    expect(digitalEnginePaintsLeds()).toBe(false);
    publishLedCurrent(0.012);
    expect(led.value).toBe(true);
  });
});
