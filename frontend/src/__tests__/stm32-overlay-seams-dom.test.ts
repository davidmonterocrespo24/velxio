// @vitest-environment jsdom
/**
 * The two overlay seams that need a DOM (the others are in
 * stm32-overlay-seams.test.ts): the canvas hands a pro board's renderer the
 * LEDs it worked out (C2), and the STM32 element draws one more board from a
 * config an overlay registers (C3). Kinds and pictures here are made up.
 */
import { describe, it, expect, afterEach } from 'vitest';
import { createElement, act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { BoardOnCanvas, LitBoardOnCanvas } from '../components/simulator/BoardOnCanvas';
import { registerProBoards, type ProBoardDef } from '../lib/proBoardRegistry';
import { useBoardLedStore } from '../store/useBoardLedStore';
import {
  registerStm32BoardConfig,
  type Stm32BoardConfig,
} from '../components/velxio-components/Stm32BluePillElement';
import type { BoardInstance, BoardLedVisuals } from '../types/board';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

type Pin = { name: string; x: number; y: number; description?: string };
type Board = HTMLElement & { pinInfo: Pin[]; onboardLeds?: BoardLedVisuals; powered: boolean };

function board(kind: string, running: boolean): BoardInstance {
  return {
    id: `b-${kind}`,
    boardKind: kind,
    x: 10,
    y: 20,
    running,
    compiledProgram: null,
    serialOutput: '',
    serialBaudRate: 115200,
    serialMonitorOpen: false,
    activeFileGroupId: 'g',
    languageMode: 'arduino',
  } as BoardInstance;
}

let root: Root | null = null;
let host: HTMLDivElement | null = null;

async function mountCanvas(node: React.ReactElement) {
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
  await act(async () => root!.render(node));
}

afterEach(() => {
  if (root) act(() => root!.unmount());
  host?.remove();
  root = null;
  host = null;
});

describe('C2: a pro board renderer receives the LEDs', () => {
  const seen: Array<Parameters<NonNullable<ProBoardDef['render']>>[0]> = [];
  registerProBoards([
    {
      kind: 'stm32-seam-render',
      label: 'Seam render board',
      description: 'x',
      fqbn: null,
      tag: 'velxio-stm32-seam-render',
      size: { w: 100, h: 100 },
      render: (p) => {
        seen.push(p);
        return createElement('div', { id: p.id });
      },
    },
  ]);

  it('BoardOnCanvas passes them through', async () => {
    seen.length = 0;
    await mountCanvas(
      createElement(BoardOnCanvas, {
        board: board('stm32-seam-render', true),
        running: true,
        onboardLeds: { status: true, rgb: { r: 255, g: 0, b: 0 } },
        onMouseDown: () => {},
        onPinClick: () => {},
      }),
    );
    expect(seen.at(-1)).toMatchObject({
      id: 'b-stm32-seam-render',
      x: 10,
      y: 20,
      running: true,
      onboardLeds: { status: true, rgb: { r: 255, g: 0, b: 0 } },
    });
  });

  it('LitBoardOnCanvas passes the store LEDs while the board runs, none when it stops', async () => {
    useBoardLedStore.getState().light('b-stm32-seam-render', { status: 0.5 });
    seen.length = 0;
    const props = { running: true, onMouseDown: () => {}, onPinClick: () => {} };
    await mountCanvas(
      createElement(LitBoardOnCanvas, { ...props, board: board('stm32-seam-render', true) }),
    );
    expect(seen.at(-1)?.onboardLeds).toEqual({ status: 0.5 });
    await act(async () =>
      root!.render(
        createElement(LitBoardOnCanvas, { ...props, board: board('stm32-seam-render', false) }),
      ),
    );
    expect(seen.at(-1)?.running).toBe(false);
    expect(seen.at(-1)?.onboardLeds).toBeUndefined();
  });
});

describe('C3: one more STM32 board drawn by the shared element', () => {
  const CONFIG: Stm32BoardConfig = {
    svgUrl: '/boards/stm32-seam-element.svg',
    w: 120,
    h: 90,
    pins: [
      { name: 'PB3', x: 10, y: 10, description: 'H1 pin 6' },
      { name: 'PB3.1', x: 20, y: 10, description: 'H2 pin 11' },
      { name: 'GND', x: 30, y: 10 },
    ],
    leds: {
      status: { x: 40, y: 40, color: '#00e676' },
      pwr: { x: 60, y: 8, color: '#ff3b30', powered: true },
    },
    buttons: [
      { x: 50, y: 60, title: 'USER (PB4)', gpio: 20, drawn: true },
      { x: 80, y: 60, title: 'RESET', drawn: true },
    ],
  };
  const TAG = 'velxio-stm32-seam-element';

  function mount(tag: string, kind?: string): Board {
    const el = document.createElement(tag) as Board;
    if (kind) el.setAttribute('board-kind', kind);
    document.body.appendChild(el);
    return el;
  }

  it('the tag is defined and draws the registered config', () => {
    expect(customElements.get(TAG)).toBeUndefined();
    registerStm32BoardConfig('stm32-seam-element', CONFIG);
    const ctor = customElements.get(TAG);
    expect(ctor).toBeDefined();
    const el = mount(TAG);
    expect(el.pinInfo).toBe(CONFIG.pins);
    expect(el.shadowRoot!.querySelector('img')!.getAttribute('src')).toBe(CONFIG.svgUrl);
    expect(el.shadowRoot!.querySelector('img')!.getAttribute('width')).toBe('120');
    // its LEDs, lit as the open boards' are
    const status = el.shadowRoot!.getElementById('led-status')!;
    expect(status.style.opacity).toBe('0');
    el.onboardLeds = { status: true };
    expect(status.style.opacity).toBe('1');
    const pwr = el.shadowRoot!.getElementById('led-pwr')!;
    expect(pwr.style.opacity).toBe('0');
    el.powered = true;
    expect(pwr.style.opacity).toBe('1');
    // its buttons tell their pin, and the reset asks for a reset
    const heard: Array<[string, unknown]> = [];
    for (const t of ['button-press', 'button-release', 'board-reset']) {
      el.addEventListener(t, (e) => heard.push([t, (e as CustomEvent).detail?.gpio]));
    }
    const pointer = (type: string) =>
      Object.assign(new Event(type, { bubbles: true, cancelable: true }), {
        button: 0,
        pointerId: 1,
      });
    for (const b of el.shadowRoot!.querySelectorAll<HTMLElement>('.btn')) {
      b.dispatchEvent(pointer('pointerdown'));
      b.dispatchEvent(pointer('pointerup'));
    }
    expect(heard).toEqual([
      ['button-press', 20],
      ['button-release', 20],
      ['board-reset', undefined],
    ]);
  });

  it('a second registration does not define the tag again', () => {
    registerStm32BoardConfig('stm32-seam-element', CONFIG);
    const ctor = customElements.get(TAG);
    expect(() => registerStm32BoardConfig('stm32-seam-element', CONFIG)).not.toThrow();
    expect(customElements.get(TAG)).toBe(ctor);
  });

  it('the kind is drawn by any of the element tags through board-kind (the picker thumbnail)', () => {
    registerStm32BoardConfig('stm32-seam-element', CONFIG);
    expect(mount('velxio-stm32-bluepill', 'stm32-seam-element').pinInfo).toBe(CONFIG.pins);
  });

  it("an RGB LED shows the colour it is driven with, a single-colour LED its own", () => {
    registerStm32BoardConfig('stm32-seam-rgb', {
      ...CONFIG,
      leds: { ...CONFIG.leds, rgb: { x: 70, y: 70, color: '#ffffff' } },
    });
    const el = mount('velxio-stm32-seam-rgb');
    const rgb = el.shadowRoot!.getElementById('led-rgb')!;
    const status = el.shadowRoot!.getElementById('led-status')!;
    // the first pixel of a WS2812 frame at the core's brightness 64: lit in its own hue
    el.onboardLeds = { rgb: { r: 0, g: 64, b: 0 }, status: true };
    expect(rgb.style.opacity).toBe('1');
    expect(rgb.style.backgroundColor).toBe('rgb(0, 255, 0)');
    expect(rgb.style.boxShadow).toContain('rgb(0, 255, 0)');
    el.onboardLeds = { rgb: { r: 255, g: 0, b: 64 }, status: true };
    expect(rgb.style.backgroundColor).toBe('rgb(255, 0, 64)');
    expect(status.style.backgroundColor).toBe('rgb(0, 230, 118)');
    // all zero is dark
    el.onboardLeds = { rgb: { r: 0, g: 0, b: 0 } };
    expect(rgb.style.opacity).toBe('0');
  });

  it('a kind nobody registered still falls back to the Blue Pill', () => {
    const bluepill = mount('velxio-stm32-bluepill').pinInfo;
    expect(mount('velxio-stm32-bluepill', 'stm32-seam-never-registered').pinInfo).toBe(bluepill);
    expect(customElements.get('velxio-stm32-seam-never-registered')).toBeUndefined();
  });
});
