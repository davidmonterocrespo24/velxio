// @vitest-environment jsdom
/**
 * The scope's rows share the panel's height (velxio/velxio-prod#271): each
 * row was 60 px fixed, so a taller panel only added blank space under them;
 * and a row redraws when its box changes, not only on a new sample.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { Oscilloscope } from '../components/simulator/Oscilloscope';
import { useOscilloscopeStore } from '../store/useOscilloscopeStore';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const css = readFileSync(resolve(__dirname, '../components/simulator/Oscilloscope.css'), 'utf8');
const rule = (selector: string) => {
  const m = css.match(new RegExp(`\\n${selector.replace('.', '\\.')} \\{([^}]*)\\}`));
  return m?.[1] ?? '';
};

let rowH = 60;
let observed: Array<(entries: Array<{ contentRect: { width: number; height: number } }>) => void> = [];
let host: HTMLDivElement;
let root: Root;

beforeEach(() => {
  rowH = 60;
  observed = [];
  (globalThis as { ResizeObserver?: unknown }).ResizeObserver = class {
    constructor(cb: (entries: Array<{ contentRect: { width: number; height: number } }>) => void) {
      observed.push(cb);
    }
    observe() {}
    unobserve() {}
    disconnect() {}
  };
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockImplementation(
    () =>
      new Proxy({}, { get: () => () => ({ width: 10 }) }) as unknown as CanvasRenderingContext2D,
  );
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
    const h = this.closest('.osc-ruler') ? 20 : rowH;
    return { x: 0, y: 0, left: 0, top: 0, right: 800, bottom: h, width: 800, height: h, toJSON() {} } as DOMRect;
  });
  useOscilloscopeStore.setState({ open: true, running: true, timeDivMs: 1, channels: [], samples: {} });
  useOscilloscopeStore.getState().addNetChannel('n1', 'n1');
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
  vi.restoreAllMocks();
});

describe('scope rows and the panel height (#271)', () => {
  it('the rows grow from 60 px to share the panel, and scroll past what fits', () => {
    expect(rule('.osc-waveforms')).toMatch(/flex-direction:\s*column/);
    expect(rule('.osc-channel-row')).toMatch(/flex:\s*1 0 60px/);
    expect(rule('.osc-channel-row')).not.toMatch(/(^|[\s;])height:\s*60px/);
  });

  it('a row redraws at its new size when the panel grows', () => {
    act(() => root.render(createElement(Oscilloscope)));
    const canvas = host.querySelector('.osc-channel-row canvas') as HTMLCanvasElement;
    expect(canvas.height).toBe(Math.round(60 * (window.devicePixelRatio || 1)));
    rowH = 180;
    act(() => observed.forEach((cb) => cb([{ contentRect: { width: 800, height: 180 } }])));
    expect(canvas.height).toBe(Math.round(180 * (window.devicePixelRatio || 1)));
  });
});
