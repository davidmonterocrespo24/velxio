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

  // ── The hand-worked parts and the display of a counter on the bench ───────
  const say = (id: string, propName: string, value: unknown) => {
    window.dispatchEvent(new CustomEvent(PROPERTY_CHANGE_EVENT, { detail: { componentId: id, propName, value } }));
    paint();
  };
  /** The latch with its clock on a pushbutton (rail -> button -> CLK, 10 k to the return). */
  const buttonClocked = () => {
    const canvas = latch();
    canvas.components = [
      ...canvas.components.filter((c) => c.id !== 'clk'),
      part('btn', 'pushbutton'),
      part('pd', 'resistor-10k'),
    ];
    canvas.wires = [
      ...canvas.wires.filter((w) => w.id !== 'w1' && w.id !== 'w2'),
      W('w1', ['psu', 'SIG'], ['btn', '1.l']),
      W('w2', ['btn', '2.l'], ['ff', 'CLK']),
      W('w8', ['ff', 'CLK'], ['pd', '1']),
      W('w9', ['pd', '2'], ['psu', 'GND']),
    ];
    return canvas;
  };

  it('a press of a pushbutton clocks the flip-flop, and its release leaves Q held', async () => {
    await mount(buttonClocked());
    expect(!!led.value).toBe(false);
    say('btn', 'pressed', true);
    expect(led.value).toBe(true);
    say('btn', 'pressed', false);
    expect(led.value, 'no rebuild on the release: Q is held').toBe(true);
  });

  it('a contact written to the store alone reaches the network: an undo, the property dialog, the agent', async () => {
    const store = await mount(buttonClocked());
    const write = (pressed: boolean) => {
      const { components } = store.getState();
      store.setState({
        components: components.map((c) => (c.id === 'btn' ? { ...c, properties: { ...c.properties, pressed } } : c)),
      } as never);
      paint();
    };
    expect(!!led.value).toBe(false);
    write(true);
    expect(led.value, 'the press is the rising edge').toBe(true);
    write(false);
    expect(led.value, 'Q is held: nothing was rebuilt').toBe(true);
  });

  it('with a board on the canvas, an edit that changes no structure paints no LED', async () => {
    // Gates and an LED beside a board: the LED on a pin is lit by its own
    // logic, and this network knows no pin.
    const canvas = {
      components: [
        part('gen', 'signal-generator', { waveform: 'dc', offset: 5 }),
        part('g', 'logic-gate-and'),
        part('led', 'led', { color: 'red' }),
        part('r', 'resistor'),
      ],
      wires: [W('w1', ['arduino-uno', '13'], ['r', '1']), W('w2', ['r', '2'], ['led', 'A']), W('w3', ['led', 'C'], ['arduino-uno', 'GND'])],
    };
    const store = await mount(canvas, [{ id: 'arduino-uno', boardKind: 'arduino-uno' }]);
    // The pin went HIGH: the LED's own logic lit it.
    led.value = true;
    const { components } = store.getState();
    store.setState({
      components: components.map((c) => (c.id === 'g' ? { ...c, x: 40 } : c)),
    } as never);
    paint();
    expect(led.value, 'the edit left the LED as its own logic had it').toBe(true);
  });

  it('a DIP switch flipped moves its own contact', async () => {
    // Switch 1 of the DIP switch in place of the clock's slide switch.
    const canvas = latch();
    canvas.components = [
      ...canvas.components.filter((c) => c.id !== 'clk'),
      part('dip', 'dip-switch-8'),
      part('pd', 'resistor-10k'),
    ];
    canvas.wires = [
      ...canvas.wires.filter((w) => w.id !== 'w1' && w.id !== 'w2'),
      W('w1', ['psu', 'SIG'], ['dip', '1a']),
      W('w2', ['dip', '1b'], ['ff', 'CLK']),
      W('w8', ['ff', 'CLK'], ['pd', '1']),
      W('w9', ['pd', '2'], ['psu', 'GND']),
    ];
    await mount(canvas);
    say('dip', 'values', [0, 1, 0, 0, 0, 0, 0, 0]);
    expect(!!led.value, 'switch 2 is not the clock').toBe(false);
    say('dip', 'values', [1, 1, 0, 0, 0, 0, 0, 0]);
    expect(led.value).toBe(true);
  });

  it('under a clock a display shows the segments lit for a share of the frame, and its colon', async () => {
    const seg = document.createElement('div') as HTMLDivElement & { values?: number[]; colon?: boolean; colonValue?: boolean };
    seg.id = 'seg';
    document.body.appendChild(seg);
    try {
      // Segment A straight on a 400 Hz clock (HIGH for the first 1.25 ms of
      // each 2.5 ms), the colon on the rail. The frames of this harness are
      // 1 ms apart: the last one ends at 2 ms, with the clock LOW.
      const canvas = {
        components: [
          psu(5),
          part('ff', 'flip-flop-d'),
          part('gen', 'signal-generator', { waveform: 'square', frequency: 400, amplitude: 2.5, offset: 2.5 }),
          part('seg', '7segment', { digits: 4 }),
        ],
        wires: [
          W('w1', ['gen', 'GND'], ['psu', 'GND']),
          W('w2', ['gen', 'SIG'], ['seg', 'A']),
          W('w3', ['seg', 'DIG1'], ['psu', 'GND']),
          W('w4', ['psu', 'SIG'], ['seg', 'CLN']),
          W('w5', ['seg', 'COM'], ['psu', 'GND']),
        ],
      };
      await mount(canvas);
      expect(seg.values?.[0], 'lit a quarter of the last frame').toBe(1);
      expect(seg.colon).toBe(true);
      expect(seg.colonValue).toBe(true);
    } finally {
      seg.remove();
    }
  });

  it('under a clock, an LED lit all the time is lit again after an edit wrote its saved value', async () => {
    // The LED on the rail, a clock elsewhere on the canvas: it is lit for the
    // whole of every frame. An edit of the LED (its colour) makes the canvas
    // re-apply its saved properties to the element, `value: false` and
    // `brightness: 1` as the picker stores them: the same brightness the
    // network paints, and dark.
    const canvas = {
      components: [
        psu(5),
        part('ff', 'flip-flop-d'),
        part('gen', 'signal-generator', { waveform: 'square', frequency: 400, amplitude: 2.5, offset: 2.5 }),
        part('led', 'led', { color: 'red', value: false, brightness: 1 }),
        part('r', 'resistor-220'),
      ],
      wires: [
        W('w1', ['gen', 'GND'], ['psu', 'GND']),
        W('w2', ['gen', 'SIG'], ['ff', 'CLK']),
        W('w3', ['psu', 'SIG'], ['led', 'A']),
        W('w4', ['led', 'C'], ['r', '1']),
        W('w5', ['r', '2'], ['psu', 'GND']),
      ],
    };
    const store = await mount(canvas);
    expect(led.value).toBe(true);
    expect(led.brightness).toBe(1);
    led.value = false;
    led.brightness = 1;
    const { components } = store.getState();
    store.setState({ components: components.map((c) => (c.id === 'led' ? { ...c, properties: { ...c.properties, color: 'green' } } : c)) } as never);
    paint();
    expect(led.value, 'lit again').toBe(true);
    expect(led.brightness).toBe(1);
  });

  it('a 7-segment display is painted with the segments the flip-flop lights, again if something else wrote it', async () => {
    const seg = document.createElement('div') as HTMLDivElement & { values?: number[] };
    seg.id = 'seg';
    document.body.appendChild(seg);
    try {
      const canvas = latch();
      canvas.components.push(part('seg', '7segment'));
      canvas.wires.push(W('w8', ['ff', 'Q'], ['seg', 'A']), W('w9', ['seg', 'COM.1'], ['psu', 'GND']));
      const store = await mount(canvas);
      expect(seg.values).toEqual([0, 0, 0, 0, 0, 0, 0, 0]);
      flip('clk', 1);
      expect(seg.values).toEqual([1, 0, 0, 0, 0, 0, 0, 0]);
      // The part's own logic writes the element when it attaches: the next
      // paint puts the display back.
      seg.values = [0, 0, 0, 0, 0, 0, 0, 0];
      flip('d', 0);
      expect(seg.values, 'Q still holds 1').toEqual([1, 0, 0, 0, 0, 0, 0, 0]);
      // An edit of the display that leaves the network as it is (its colour)
      // blanks the element the same way: the edit itself repaints it.
      const edit = (properties: Record<string, unknown>) => {
        const { components } = store.getState();
        store.setState({ components: components.map((c) => (c.id === 'seg' ? { ...c, properties: { ...c.properties, ...properties } } : c)) } as never);
        paint();
      };
      seg.values = [0, 0, 0, 0, 0, 0, 0, 0];
      edit({ color: 'green' });
      expect(seg.values, 'Q held through the edit: no rebuild').toEqual([1, 0, 0, 0, 0, 0, 0, 0]);
      // Turned to a common anode it is another circuit: rebuilt from power-up,
      // where its common on the return lights nothing.
      edit({ common: 'anode' });
      expect(seg.values).toEqual([0, 0, 0, 0, 0, 0, 0, 0]);
    } finally {
      seg.remove();
    }
  });
});
