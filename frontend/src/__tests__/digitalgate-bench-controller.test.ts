// @vitest-environment jsdom
/**
 * The canvas controller of the digital gate engine, on a flip-flop circuit
 * built from bench parts (digitalgate-bench-parts.test.ts has the engine).
 *
 * Three things the controller decides, each of which a review of the change
 * found it deciding wrongly:
 * - whose circuit the canvas is: with a board on it, the bench parts are the
 *   board's and stay on ngspice, so no network is built or painted;
 * - when the network is stale: a part moved to other holes of a breadboard
 *   keeps the count of its wires and changes their ends, and the network has
 *   to be rebuilt for it;
 * - when it is not: a supply retyped from 5 V to 9 V holds the same rail, and
 *   rebuilding would reset every flip-flop.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { PROPERTY_CHANGE_EVENT } from '../simulation/parts/partUtils';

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
const psu = (volts: number) => part('psu', 'power-supply', { mode: 'dc', voltage: volts, currentLimit: 1, frequency: 50 });

/** psu -> switches -> D and CLK of a D flip-flop; Q -> LED -> 220 ohm -> return. */
const latch = (volts = 5) => ({
  components: [
    psu(volts),
    part('clk', 'slide-switch', { value: 0 }),
    part('d', 'slide-switch', { value: 1 }),
    part('ff', 'flip-flop-d'),
    part('led', 'led', { color: 'red' }),
    part('r', 'resistor-220'),
  ],
  wires: [
    W('w1', ['psu', 'SIG'], ['clk', '3']),
    W('w2', ['clk', '2'], ['ff', 'CLK']),
    W('w3', ['psu', 'SIG'], ['d', '3']),
    W('w4', ['d', '2'], ['ff', 'D']),
    W('w5', ['ff', 'Q'], ['led', 'A']),
    W('w6', ['led', 'C'], ['r', '1']),
    W('w7', ['r', '2'], ['psu', 'GND']),
  ],
});

describe('the canvas controller on a flip-flop circuit built from bench parts', () => {
  let frames: Array<(t: number) => void> = [];
  let led: Led;
  let unmount: (() => void) | null = null;

  const paint = () => {
    for (let i = 0; i < 3; i++) {
      const pending = frames.splice(0);
      for (const cb of pending) cb(1000 + i);
    }
  };
  const flip = (id: string, value: 0 | 1) => {
    window.dispatchEvent(new CustomEvent(PROPERTY_CHANGE_EVENT, { detail: { componentId: id, propName: 'value', value } }));
    paint();
  };
  async function mount(canvas: { components: unknown[]; wires: unknown[] }, boards: unknown[] = []) {
    const { useSimulatorStore } = await import('../store/useSimulatorStore');
    const { mountDigitalGateEngine } = await import('../simulation/digital/digitalGateController');
    useSimulatorStore.setState({ boards, components: canvas.components, wires: canvas.wires } as never);
    unmount = mountDigitalGateEngine();
    paint();
    return useSimulatorStore;
  }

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
  });
  afterEach(() => {
    unmount?.();
    unmount = null;
    led.remove();
    vi.unstubAllGlobals();
  });

  it('with no board it runs the circuit: the clock latches D and the LED follows Q', async () => {
    await mount(latch());
    expect(!!led.value).toBe(false);
    flip('clk', 1);
    expect(led.value).toBe(true);
  });

  it('with a board on the canvas it builds nothing: the circuit is the board\'s, on ngspice', async () => {
    await mount(latch(), [{ id: 'arduino-uno', boardKind: 'arduino-uno' }]);
    flip('clk', 1);
    // Nothing painted the LED: no network.
    expect(led.value).toBeUndefined();
  });

  it('a board put on the canvas later takes the circuit away from it', async () => {
    const store = await mount(latch());
    flip('clk', 1);
    expect(led.value).toBe(true);
    led.value = undefined;
    store.setState({ boards: [{ id: 'arduino-uno', boardKind: 'arduino-uno' }] } as never);
    paint();
    flip('clk', 0);
    flip('clk', 1);
    expect(led.value, 'no network paints the LED any more').toBeUndefined();
  });

  it('a part moved to other holes of a breadboard: the network follows its wires, not their count', async () => {
    // The LED's anode sits on the rail through column 10 of a breadboard.
    const canvas = latch();
    canvas.components.push(part('bb', 'breadboard'));
    canvas.wires = [
      ...canvas.wires.filter((w) => w.id !== 'w5'),
      W('w8', ['psu', 'SIG'], ['bb', '10t.a']),
      W('w9', ['bb', '10t.c'], ['led', 'A']),
    ];
    const store = await mount(canvas);
    expect(led.value, 'on the rail through the strip').toBe(true);
    // The same wire, moved to column 11: the same number of wires.
    store.setState({
      wires: canvas.wires.map((w) => (w.id === 'w9' ? W('w9', ['bb', '11t.c'], ['led', 'A']) : w)),
    } as never);
    paint();
    expect(led.value, 'column 11 is another strip').toBe(false);
  });

  it('the supply retyped to another voltage that is still HIGH keeps the flip-flops as they are', async () => {
    const store = await mount(latch(5));
    flip('clk', 1);
    expect(led.value).toBe(true);
    const retype = (volts: number) => {
      const { components } = store.getState();
      store.setState({ components: components.map((c) => (c.id === 'psu' ? { ...c, properties: { ...c.properties, voltage: volts } } : c)) } as never);
      paint();
    };
    retype(9);
    retype(12);
    expect(led.value, 'Q held through 5 -> 9 -> 12 V').toBe(true);
    // Down to 1 V the rail is LOW: another circuit, rebuilt from power-up.
    retype(1);
    expect(led.value).toBe(false);
  });
});
