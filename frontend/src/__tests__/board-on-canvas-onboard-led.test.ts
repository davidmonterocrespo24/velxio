// @vitest-environment jsdom
/**
 * BoardOnCanvas hands the on-board LED visuals to every board element that
 * can draw them (issue #374).
 *
 * The ten ESP32 cases used to return `<Esp32 ... />` with no LED prop while
 * the Arduino and ATtiny cases passed `led13`; the LED state the canvas
 * computed never reached the picture. The prop is now one map for every kind,
 * and this test reads it back off the mounted element.
 */
import { describe, it, expect, afterEach } from 'vitest';
import { createElement, act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { BoardOnCanvas, LitBoardOnCanvas } from '../components/simulator/BoardOnCanvas';
import { useBoardLedStore } from '../store/useBoardLedStore';
import type { BoardInstance, BoardKind, BoardLedVisuals } from '../types/board';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const ESP32_KINDS: BoardKind[] = [
  'esp32',
  'esp32-devkit-c-v4',
  'esp32-cam',
  'wemos-lolin32-lite',
  'esp32-s3',
  'xiao-esp32-s3',
  'arduino-nano-esp32',
  'esp32-c3',
  'xiao-esp32-c3',
  'aitewinrobot-esp32c3-supermini',
];

function board(kind: BoardKind): BoardInstance {
  return {
    id: `b-${kind}`,
    boardKind: kind,
    x: 0,
    y: 0,
    running: true,
    compiledProgram: null,
    serialOutput: '',
    serialBaudRate: 115200,
    serialMonitorOpen: false,
    activeFileGroupId: 'g',
    languageMode: 'arduino',
  };
}

let root: Root | null = null;
let host: HTMLDivElement | null = null;

async function render(kind: BoardKind, onboardLeds: BoardLedVisuals | undefined) {
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
  await act(async () => {
    root!.render(
      createElement(BoardOnCanvas, {
        board: board(kind),
        running: true,
        onboardLeds,
        onMouseDown: () => {},
        onPinClick: () => {},
      }),
    );
  });
  return document.getElementById(`b-${kind}`) as
    | (HTMLElement & { onboardLeds?: BoardLedVisuals; led13?: boolean; led1?: boolean })
    | null;
}

afterEach(() => {
  if (root) act(() => root!.unmount());
  host?.remove();
  root = null;
  host = null;
});

describe('BoardOnCanvas: every ESP32 kind receives the LED visuals on its element', () => {
  it.each(ESP32_KINDS)('%s', async (kind) => {
    const visuals: BoardLedVisuals = { led: true, flash: true, rgb: { r: 0, g: 64, b: 0 } };
    const el = await render(kind, visuals);
    expect(el).not.toBeNull();
    expect(el!.tagName.toLowerCase()).toBe('velxio-esp32');
    expect(el!.onboardLeds).toEqual(visuals);
  });

  it('a stopped board (no visuals) leaves the element dark', async () => {
    const el = await render('esp32', undefined);
    expect(el!.onboardLeds ?? {}).toEqual({});
    const dots = Array.from(el!.shadowRoot!.querySelectorAll<HTMLElement>('[data-onboard-led]'));
    expect(dots.length).toBeGreaterThan(0);
    for (const d of dots) expect(d.style.opacity).toBe('0');
  });
});

describe('BoardOnCanvas: the Pico', () => {
  const dots = (el: HTMLElement) => [...el.shadowRoot!.querySelectorAll<HTMLElement>('[data-onboard-led]')];

  it('lights the LED its picture draws, and puts it out', async () => {
    const el = (await render('raspberry-pi-pico', { led: true }))!;
    expect(dots(el)).toHaveLength(1);
    const [dot] = dots(el);
    expect(dot.style.opacity).toBe('1');
    // On the LED's body: 21.9 to 25.4 by 31 to 34.7 of the 105 x 264 picture.
    const middle = (at: string, across: string) => parseFloat(at) + parseFloat(across) / 2;
    expect(middle(dot.style.left, dot.style.width)).toBeCloseTo(23.7, 1);
    expect(middle(dot.style.top, dot.style.height)).toBeCloseTo(32.9, 1);
    el.onboardLeds = { led: 0.25 };
    expect(dot.style.opacity).toBe('0.5');
    el.onboardLeds = undefined;
    expect(dot.style.opacity).toBe('0');
  });

  it("the Pico W's hangs from its wireless chip: GP25 lights nothing", async () => {
    const el = (await render('pi-pico-w', { led: true }))!;
    expect(dots(el)).toHaveLength(0);
  });
});

describe('BoardOnCanvas: the kinds that already worked read the same map', () => {
  it.each(['arduino-uno', 'arduino-nano', 'arduino-mega'] as const)('%s: led13 follows `led`', async (kind) => {
    const el = await render(kind, { led: true });
    expect(el!.led13).toBe(true);
  });

  it('attiny85: led1 follows `led`', async () => {
    const el = await render('attiny85', { led: true });
    expect(el!.led1).toBe(true);
  });

  it('arduino-uno with no visuals is off', async () => {
    const el = await render('arduino-uno', undefined);
    expect(el!.led13).toBe(false);
  });
});

describe('LitBoardOnCanvas: the LEDs come from their store', () => {
  const draw = (b: BoardInstance) =>
    act(async () =>
      root!.render(
        createElement(LitBoardOnCanvas, {
          board: b,
          running: b.running,
          onMouseDown: () => {},
          onPinClick: () => {},
        }),
      ),
    );

  it('a change of one LED reaches its board, and one with no power is dark', async () => {
    const b = board('esp32');
    const { light, powered } = useBoardLedStore.getState();
    host = document.createElement('div');
    document.body.appendChild(host);
    root = createRoot(host);
    await draw(b);
    const el = () => document.getElementById(b.id) as HTMLElement & { onboardLeds?: BoardLedVisuals };
    await act(async () => light(b.id, { led: 0.5 }));
    expect(el().onboardLeds).toEqual({ led: 0.5 });
    await act(async () => light('another', { led: true }));
    expect(el().onboardLeds).toEqual({ led: 0.5 });
    // nothing new: nothing is drawn again
    const before = useBoardLedStore.getState().leds;
    light(b.id, { led: 0.5 });
    expect(useBoardLedStore.getState().leds).toBe(before);

    await draw({ ...b, running: false });
    expect(el().onboardLeds ?? {}).toEqual({});
    powered(['another']);
    expect(useBoardLedStore.getState().leds).toEqual({ another: { led: true } });
    powered([]);
  });
});
