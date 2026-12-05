// @vitest-environment jsdom
/**
 * A wire's right-click menu while the simulation runs (velxio/velxio-prod#272).
 *
 * The menu did not open at all once a board was running, so "Add to scope"
 * could only be used before Run. It now opens with that item alone: nothing
 * that edits the circuit (add a node, colour, delete) while it runs.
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
  useSimulatorStore.setState({ components: [], wires: [] });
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

describe("a wire's menu (#272)", () => {
  it('stopped: every item', async () => {
    const p = screenOf(250, 100);
    await act(async () => rightClick(p.x, p.y));
    expect(menuText()).toMatch(/Add node here/);
    expect(menuText()).toMatch(/Add to scope/);
  });

  it('running: "Add to scope" alone', async () => {
    await act(async () => useSimulatorStore.getState().setRunning(true));
    const p = screenOf(250, 100);
    await act(async () => rightClick(p.x, p.y));
    expect(menuText()).toMatch(/Add to scope/);
    expect(menuText()).not.toMatch(/Add node here/);
    expect(useSimulatorStore.getState().wires).toHaveLength(1);
  });
});
