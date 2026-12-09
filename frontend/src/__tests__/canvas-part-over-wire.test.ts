// @vitest-environment jsdom
/**
 * A part takes a click before a wire that runs over or beside it
 * (velxio/velxio-prod#275): a click on a slide switch's knob also selected
 * the wire under it, and a right-click on a resistor opened the wire's menu
 * instead of the resistor's inspector.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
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
const registry = (await import('../services/ComponentRegistry')).default;
await registry.loadPromise;

let host: HTMLDivElement;
let root: Root;

function resetStore() {
  const s = useSimulatorStore.getState();
  for (const id of s.boards.map((b) => b.id)) s.removeBoard(id);
  useSimulatorStore.setState({ components: [], wires: [], selectedWireId: null });
  s.setRunning(false);
}

/** Screen point of a world point, from the canvas world's transform. */
function screenOf(wx: number, wy: number): { x: number; y: number } {
  const tf = (host.querySelector('.canvas-world') as HTMLElement).style.transform;
  const m = tf.match(/translate\(\s*(-?[\d.]+)px,\s*(-?[\d.]+)px\)\s*scale\(\s*([\d.]+)\s*\)/);
  const [px, py, z] = m ? [Number(m[1]), Number(m[2]), Number(m[3])] : [0, 0, 1];
  return { x: px + wx * z, y: py + wy * z };
}

function rightClick(x: number, y: number) {
  const canvas = host.querySelector('.canvas-content')!;
  canvas.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: x, clientY: y, button: 2 }));
}

const menuText = () => [...document.querySelectorAll('button')].map((b) => b.textContent ?? '').join('|');

beforeEach(async () => {
  resetStore();
  useSimulatorStore.setState({
    components: [{ id: 'R1', metadataId: 'resistor', x: 200, y: 80, properties: { value: '220' } }] as never,
    wires: [
      {
        id: 'w1',
        start: { componentId: 'ghost-a', pinName: '1', x: 100, y: 100 },
        end: { componentId: 'ghost-b', pinName: '1', x: 400, y: 100 },
        waypoints: [],
        color: '#00aa00',
      },
    ] as never,
  });
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
  await act(async () => {
    root.render(createElement(SimulatorCanvas));
  });
});

afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  resetStore();
});

const wrapper = () => host.querySelector('[data-component-id="R1"]') as HTMLElement;

describe('a part over a wire (#275)', () => {
  it("a click on the part does not select the wire under it", async () => {
    const p = screenOf(250, 100);
    const el = wrapper();
    expect(el).not.toBeNull();
    await act(async () => {
      el.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, clientX: p.x, clientY: p.y }));
    });
    expect(useSimulatorStore.getState().selectedWireId ?? null).toBeNull();
  });

  it("a right-click on a transparent spot of the part's box opens the part, not the wire's menu", async () => {
    const p = screenOf(250, 100);
    // jsdom lays nothing out: give the part the box it has on screen.
    wrapper().getBoundingClientRect = () =>
      ({ left: p.x - 30, right: p.x + 30, top: p.y - 10, bottom: p.y + 10, width: 60, height: 20, x: p.x - 30, y: p.y - 10 }) as DOMRect;
    await act(async () => rightClick(p.x, p.y));
    expect(menuText()).not.toMatch(/Add node here/);
  });

  it('a click beside the part still selects the wire', async () => {
    const p = screenOf(120, 100);
    const canvas = host.querySelector('.canvas-content')!;
    await act(async () => {
      canvas.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, clientX: p.x, clientY: p.y }));
    });
    expect(useSimulatorStore.getState().selectedWireId).toBe('w1');
  });
});
