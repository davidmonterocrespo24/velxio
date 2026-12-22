// @vitest-environment jsdom
/**
 * A wire from a pin to itself is never made (2026-12-22): clicking the same
 * pin twice made one, and one in three of the people who wire by hand did it
 * within a week. Nor does the second click of a double click pick a wire up
 * from the pin where the first one ended one.
 *
 * On the real canvas, by every way a pin is picked: the square over it, with
 * the mouse and with a finger, the part's inspector, and the list of pins a
 * tap on a part opens.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
(globalThis as { ResizeObserver?: unknown }).ResizeObserver ??= class {
  observe() {}
  unobserve() {}
  disconnect() {}
};
const META_TEXT = readFileSync(resolve(process.cwd(), 'public/components-metadata.json'), 'utf-8');
const realFetch = globalThis.fetch;
globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) =>
  String(input).endsWith('/components-metadata.json')
    ? new Response(META_TEXT, { status: 200, headers: { 'content-type': 'application/json' } })
    : realFetch(input, init)) as typeof fetch;

const { SimulatorCanvas } = await import('../components/simulator/SimulatorCanvas');
const { useSimulatorStore } = await import('../store/useSimulatorStore');
const { DOUBLE_CLICK_MS } = await import('../utils/wireStartPin');
const registry = (await import('../services/ComponentRegistry')).default;
await registry.loadPromise;

let host: HTMLDivElement;
let root: Root;
let clock = 1_800_000_000_000;
/** Is the primary pointer a finger? The canvas then hides the squares and lists the pins. */
let coarse = false;
const gtag = vi.fn();

const store = () => useSimulatorStore.getState();
const tick = (ms: number) => (clock += ms);
/** 'led1.A > r1.1' for every wire. */
const wires = () =>
  store().wires.filter((w) => !w.bb).map((w) =>
    `${w.start.componentId}.${w.start.pinName} > ${w.end.componentId}.${w.end.pinName}`);
const inHand = () => {
  const w = store().wireInProgress;
  return w ? `${w.startEndpoint.componentId}.${w.startEndpoint.pinName}` : null;
};
const wiresCounted = () => gtag.mock.calls.filter((c) => c[1] === 'create_wire').length;

/** A touch event with one finger down, or just lifted. jsdom has no TouchEvent to build. */
function touchEvent(type: 'touchstart' | 'touchend', target: Element): Event {
  const finger = { clientX: 310, clientY: 90, target };
  return Object.assign(new Event(type, { bubbles: true, cancelable: true }), {
    touches: type === 'touchstart' ? [finger] : [],
    changedTouches: [finger],
  });
}

/** The square over a pin: shown while the pointer is on the part, or a wire is in the hand. */
async function pinSquare(part: string, pin: string): Promise<Element> {
  const body = host.querySelector(`[data-component-id="${part}"], [data-board-id="${part}"]`)!;
  // A board turns inside a wrapper of its own, with the squares beside it.
  const drawn = body.closest('[data-board-rotation]') ?? body;
  await act(async () => {
    body.dispatchEvent(new MouseEvent('mouseover', { bubbles: true, relatedTarget: document.body }));
  });
  const square = [...drawn.parentElement!.querySelectorAll('[data-pin-overlay]')].find((e) =>
    (e.getAttribute('title') ?? '').split(' ')[0] === pin);
  if (!square) throw new Error(`no square over ${part}.${pin}`);
  return square;
}

/** `detail`: the clicks in a row the browser counted. `busy`: how long the page keeps the event waiting, ms. */
async function press(kind: 'click' | 'touchend', part: string, pin: string, { detail = 0, busy = 0 } = {}) {
  const square = await pinSquare(part, pin);
  const event =
    kind === 'click'
      ? new MouseEvent('click', { bubbles: true, cancelable: true, detail })
      : touchEvent('touchend', square);
  tick(busy);
  await act(async () => void square.dispatchEvent(event));
}

beforeEach(async () => {
  coarse = false;
  gtag.mockClear();
  (window as { gtag?: unknown }).gtag = gtag;
  window.matchMedia = ((query: string) => ({
    matches: coarse && /pointer: coarse/.test(query),
    media: query,
    addEventListener() {},
    removeEventListener() {},
    addListener() {},
    removeListener() {},
  })) as unknown as typeof window.matchMedia;
  vi.spyOn(Date, 'now').mockImplementation(() => clock);
  for (const id of store().boards.map((b) => b.id)) store().removeBoard(id);
  store().setComponents([
    { id: 'led1', metadataId: 'led', x: 300, y: 80, properties: {} },
    { id: 'r1', metadataId: 'resistor', x: 500, y: 80, properties: { value: '220' } },
    { id: 'bb1', metadataId: 'breadboard-mini', x: 100, y: 300, properties: {} },
  ] as never);
  store().setWires([]);
  store().cancelWireCreation();
  store().setRunning(false);
  store().addBoard('arduino-uno', 700, 400);
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
});

const draw = () => act(async () => root.render(createElement(SimulatorCanvas)));

afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  vi.restoreAllMocks();
  delete (window as { gtag?: unknown }).gtag;
});

for (const kind of ['click', 'touchend'] as const) {
  describe(`the square over a pin, by ${kind}`, () => {
    it('a double click on the start pin picks one wire up, and it is still in the hand', async () => {
      await draw();
      await press(kind, 'led1', 'A');
      tick(DOUBLE_CLICK_MS);
      await press(kind, 'led1', 'A');
      expect(inHand()).toBe('led1.A');
      expect(wires()).toEqual([]);
      expect(store().canUndo()).toBe(false);
      expect(wiresCounted()).toBe(0);
      // ...and goes to the next pin as any other wire does.
      tick(900);
      await press(kind, 'r1', '1');
      expect(wires()).toEqual(['led1.A > r1.1']);
      expect(wiresCounted()).toBe(1);
      await act(async () => store().undo());
      expect(wires()).toEqual([]);
    });

    it('...also when the page was busy drawing between the two', async () => {
      // A big circuit takes longer to draw than the hand to click twice.
      await draw();
      await press(kind, 'led1', 'A');
      tick(120);
      await press(kind, 'led1', 'A', { busy: 2400 });
      expect(inHand()).toBe('led1.A');
      expect(wires()).toEqual([]);
    });

    it('a later click on the start pin puts the wire down', async () => {
      store().setWires([
        {
          id: 'w0',
          start: { componentId: 'led1', pinName: 'C', x: 0, y: 0 },
          end: { componentId: 'r1', pinName: '2', x: 0, y: 0 },
          waypoints: [],
          color: '#000000',
        },
      ]);
      await draw();
      await press(kind, 'led1', 'A');
      tick(DOUBLE_CLICK_MS + 1);
      await press(kind, 'led1', 'A');
      expect(inHand()).toBeNull();
      expect(wires()).toEqual(['led1.C > r1.2']);
      expect(wiresCounted()).toBe(0);
      // Nothing to undo: an undo here took away the wire that was there before.
      expect(store().canUndo()).toBe(false);
      await act(async () => store().undo());
      expect(wires()).toEqual(['led1.C > r1.2']);
    });

    /** Two clicks on a pin 150 ms apart, a while after the last ones. */
    async function twice(part: string, pin: string) {
      const [one, two] = kind === 'click' ? [{ detail: 1 }, { detail: 2 }] : [{}, {}];
      tick(900);
      await press(kind, part, pin, one);
      tick(150);
      await press(kind, part, pin, two);
    }

    it('a double click on every pin, start and end: a wire a pair, and none in the hand', async () => {
      await draw();
      await twice('led1', 'A');
      await twice('r1', '1');
      expect(wires()).toEqual(['led1.A > r1.1']);
      expect(inHand()).toBeNull();
      await twice('r1', '2');
      await twice('arduino-uno', 'GND.1');
      expect(wires()).toEqual(['led1.A > r1.1', 'r1.2 > arduino-uno.GND.1']);
      expect(inHand()).toBeNull();
      expect(wiresCounted()).toBe(2);
      // Later that pin gives a wire as always: a chain of grounds is wired so.
      tick(900);
      await press(kind, 'arduino-uno', 'GND.1', kind === 'click' ? { detail: 1 } : {});
      expect(inHand()).toBe('arduino-uno.GND.1');
    });

    it('a double click that puts a wire down does not pick it up again', async () => {
      await draw();
      await press(kind, 'led1', 'A');
      await twice('led1', 'A');
      expect(inHand()).toBeNull();
      expect(wires()).toEqual([]);
    });
  });
}

describe('the second click of a double click, by the count of the browser', () => {
  it('that drifts to the pin beside: the wire stays in the hand, and where it ended', async () => {
    await draw();
    await press('click', 'arduino-uno', '13', { detail: 1 });
    tick(150);
    await press('click', 'arduino-uno', '12', { detail: 2 });
    expect(inHand()).toBe('arduino-uno.13');
    expect(wires()).toEqual([]);
    tick(900);
    await press('click', 'led1', 'A', { detail: 1 });
    tick(150);
    await press('click', 'led1', 'C', { detail: 2 });
    expect(wires()).toEqual(['arduino-uno.13 > led1.A']);
    expect(inHand()).toBeNull();
  });

  it('after one beside the pin: it is the first on that pin, and counts', async () => {
    await draw();
    await press('click', 'arduino-uno', '13', { detail: 1 });
    tick(900);
    await press('click', 'led1', 'A', { detail: 1 });
    tick(900);
    const board = host.querySelector('[data-board-id="arduino-uno"]')!;
    await act(async () => {
      board.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, detail: 1 }));
      board.dispatchEvent(new MouseEvent('mouseup', { bubbles: true, detail: 1 }));
    });
    tick(150);
    await press('click', 'arduino-uno', '13', { detail: 2 });
    expect(inHand()).toBe('arduino-uno.13');
  });

  it('puts no bend in the wire the first one ended', async () => {
    await draw();
    await press('click', 'led1', 'A', { detail: 1 });
    tick(900);
    await press('click', 'r1', '1', { detail: 1 });
    const [made] = store().wires;
    const square = await pinSquare('r1', '1');
    await act(async () => {
      square.dispatchEvent(
        new MouseEvent('dblclick', { bubbles: true, detail: 2, clientX: made.end.x, clientY: made.end.y }));
    });
    expect(store().wires).toEqual([made]);
  });
});

it('a slow hand: what the browser counts as a double click is one, however long it took', async () => {
  // Systems let their owner wait longer for the second click (Windows up to 900 ms).
  await draw();
  await press('click', 'led1', 'A', { detail: 1 });
  tick(800);
  await press('click', 'led1', 'A', { detail: 2 });
  expect(inHand()).toBe('led1.A');
  tick(800);
  await press('click', 'led1', 'A', { detail: 1 });
  expect(inHand()).toBeNull();
  expect(wires()).toEqual([]);
});

describe('the other ways to pick a pin', () => {
  /** Picks a pin by its label in the inspector of a part, opened with the right button. */
  async function inspectorPin(part: string, pin: string) {
    const body = host.querySelector(`[data-component-id="${part}"]`)!;
    await act(async () => {
      body.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, button: 2 }));
    });
    // The labels are laid out once the part's drawing has been measured.
    const label = await vi.waitFor(async () => {
      await act(async () => new Promise((r) => setTimeout(r, 20)));
      const found = [...document.querySelectorAll('.pid-pin-label')].find((b) => b.textContent === pin);
      if (!found) throw new Error(`the inspector of ${part} shows no pin ${pin}`);
      return found;
    }, 5000);
    await act(async () => label.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true })));
  }

  it("the inspector's pins: picked again, the wire is put down", async () => {
    // jsdom lays nothing out, and the inspector draws no pins on a part of no size.
    vi.spyOn(HTMLElement.prototype, 'offsetWidth', 'get').mockReturnValue(80);
    vi.spyOn(HTMLElement.prototype, 'offsetHeight', 'get').mockReturnValue(80);
    await draw();
    await inspectorPin('led1', 'A');
    expect(inHand()).toBe('led1.A');
    // It closed at the first pick: opened again and picked again is no double click.
    await inspectorPin('led1', 'A');
    expect(inHand()).toBeNull();
    expect(wires()).toEqual([]);
    expect(store().canUndo()).toBe(false);
  });

  it('a double click on one of them, the second on the square it covered: the wire stays in the hand', async () => {
    vi.spyOn(HTMLElement.prototype, 'offsetWidth', 'get').mockReturnValue(80);
    vi.spyOn(HTMLElement.prototype, 'offsetHeight', 'get').mockReturnValue(80);
    await draw();
    await inspectorPin('led1', 'A');
    tick(150);
    await press('click', 'led1', 'A', { detail: 2 });
    expect(inHand()).toBe('led1.A');
    expect(wires()).toEqual([]);
  });

  it("the list a tap on a part opens: the pin the wire starts from makes no wire", async () => {
    coarse = true;
    await draw();
    await act(async () => store().startWireCreation({ componentId: 'led1', pinName: 'A', x: 0, y: 0 }, '#00aa00'));
    tick(3000);
    const body = host.querySelector('[data-component-id="led1"]')!;
    document.elementFromPoint = () => body;
    await act(async () => {
      body.dispatchEvent(touchEvent('touchstart', body));
      body.dispatchEvent(touchEvent('touchend', body));
    });
    const row = [...document.querySelectorAll('[role="dialog"] button')].find((b) =>
      [...b.querySelectorAll('*')].some((e) => e.textContent === 'A'));
    expect(row, 'the list of pins opened').toBeTruthy();
    await act(async () => row!.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true })));
    expect(wires()).toEqual([]);
    expect(inHand()).toBeNull();
    expect(store().canUndo()).toBe(false);
  });
});

describe('a breadboard hole', () => {
  it('that holds a leg already: both clicks go to the free hole beside it, and make no wire', async () => {
    // r1 with its first leg in 3t.a: the canvas seats it when it is drawn there.
    const at = (tag: string, pin: string) =>
      (document.createElement(tag) as HTMLElement & { pinInfo: Array<{ name: string; x: number; y: number }> })
        .pinInfo.find((p) => p.name === pin)!;
    const hole = at('velxio-breadboard-mini', '3t.a');
    const leg = at('wokwi-resistor', '1');
    store().updateComponent('r1', { x: 100 + hole.x - leg.x, y: 300 + hole.y - leg.y });
    await draw();
    await act(async () => store().reseatComponentOnBreadboard('r1'));
    expect(store().wires.filter((w) => w.bb).map((w) => w.end.pinName)).toContain('3t.a');
    await press('click', 'bb1', '3t.a');
    expect(inHand()).toBe('bb1.3t.b');
    tick(200);
    await press('click', 'bb1', '3t.a');
    expect(inHand()).toBe('bb1.3t.b');
    tick(1000);
    await press('click', 'bb1', '3t.a');
    expect(inHand()).toBeNull();
    expect(wires()).toEqual([]);
  });
});

describe('wires that stay allowed', () => {
  it.each([
    ['two pads of one part', 'r1', '1', '2'],
    ['two holes of one strip', 'bb1', '5t.a', '5t.c'],
    ['two GND of a board', 'arduino-uno', 'GND.1', 'GND.2'],
  ])('%s', async (_what, part, from, to) => {
    await draw();
    await press('click', part, from);
    tick(100);
    await press('click', part, to);
    expect(wires()).toEqual([`${part}.${from} > ${part}.${to}`]);
    expect(inHand()).toBeNull();
    expect(store().canUndo()).toBe(true);
  });
});

describe('pads that share one name', () => {
  // A Raspberry Pi has eight GND, a Blue Pill three: one name, several places.
  it('are one pin to a wire, which keeps the name alone: no wire between them', async () => {
    store().addBoard('raspberry-pi-3', 100, 600);
    await draw();
    const pi = store().boards.find((b) => b.boardKind === 'raspberry-pi-3')!.id;
    await pinSquare(pi, 'GND');
    const body = host.querySelector(`[data-board-id="${pi}"]`)!;
    const squares = [...body.closest('[data-board-rotation]')!.parentElement!.querySelectorAll('[data-pin-overlay]')]
      .filter((e) => (e.getAttribute('title') ?? '').split(' ')[0] === 'GND') as HTMLElement[];
    expect(new Set(squares.map((e) => `${e.style.left} ${e.style.top}`)).size).toBe(8);
    const click = (square: Element) =>
      act(async () => void square.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true })));
    await click(squares[0]);
    tick(2000);
    await click(squares[7]);
    expect(wires()).toEqual([]);
    expect(inHand()).toBeNull();
    expect(store().canUndo()).toBe(false);
  });
});

describe('the store', () => {
  const at = (componentId: string, pinName: string) => ({ componentId, pinName, x: 0, y: 0 });

  it('refuses by itself, says so, and leaves the wire in the hand', () => {
    store().startWireCreation(at('led1', 'A'), '#00aa00');
    expect(store().finishWireCreation(at('led1', 'A'))).toBeNull();
    expect(inHand()).toBe('led1.A');
    expect(store().wires).toEqual([]);
    const made = store().finishWireCreation(at('r1', '1'));
    expect(made).toBe(store().wires[0]);
    expect(inHand()).toBeNull();
    expect(store().finishWireCreation(at('r1', '1')), 'no wire in the hand').toBeNull();
  });

  it('keeps a wire of this kind that a saved project has, and brings it back when its removal is undone', () => {
    const old = { id: 'w-old', start: at('led1', 'A'), end: at('led1', 'A'), waypoints: [], color: '#00aa00' };
    store().setWires([old]);
    expect(wires()).toEqual(['led1.A > led1.A']);
    store().recordRemoveWire('w-old');
    expect(wires()).toEqual([]);
    store().undo();
    expect(wires()).toEqual(['led1.A > led1.A']);
  });
});
