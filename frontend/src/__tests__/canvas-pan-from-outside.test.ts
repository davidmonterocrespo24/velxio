// @vitest-environment jsdom
/**
 * A panel that takes a strip of the canvas moves what the canvas shows, so
 * that the circuit stays in the middle (lib/canvasView.ts). The next pan with
 * the mouse goes on from there.
 */
import { afterEach, beforeEach, expect, it } from 'vitest';
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { panCanvas, registerCanvasPan } from '../lib/canvasView';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
(globalThis as { ResizeObserver?: unknown }).ResizeObserver ??= class {
  observe() {}
  unobserve() {}
  disconnect() {}
};
// The part catalogue the registry fetches at startup, served from the file
// (jsdom cannot fetch a relative URL). Installed before the canvas loads.
const META_TEXT = readFileSync(resolve(process.cwd(), 'public/components-metadata.json'), 'utf-8');
const realFetch = globalThis.fetch;
globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) =>
  String(input).endsWith('/components-metadata.json')
    ? new Response(META_TEXT, { status: 200, headers: { 'content-type': 'application/json' } })
    : realFetch(input, init)) as typeof fetch;

const { SimulatorCanvas } = await import('../components/simulator/SimulatorCanvas');

let host: HTMLDivElement;
let root: Root;
beforeEach(async () => {
  host = document.body.appendChild(document.createElement('div'));
  root = createRoot(host);
  await act(async () => root.render(createElement(SimulatorCanvas)));
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
});

/** Where the canvas shows the corner of its world, in pixels. */
function corner(): number[] {
  const style = (host.querySelector('.canvas-world') as HTMLElement).style.transform;
  return [...style.matchAll(/(-?[\d.]+)px/g)].map((m) => Number(m[1]));
}
const mouse = (type: string, x: number, y: number) =>
  host.querySelector('.canvas-content')!.dispatchEvent(new MouseEvent(type, { bubbles: true, cancelable: true, clientX: x, clientY: y, button: 0 }));

it('moves by the pixels it is told, and the mouse goes on from there', async () => {
  const [x, y] = corner();
  await act(async () => panCanvas(-73, 10));
  expect(corner()).toEqual([x - 73, y + 10]);
  await act(async () => {
    mouse('mousedown', 50, 50);
    mouse('mousemove', 80, 50);
    mouse('mouseup', 80, 50);
  });
  expect(corner()).toEqual([x - 43, y + 10]);
});

it('is nothing without a canvas, and the canvas that comes next has it before the old one has gone', async () => {
  await act(async () => root.unmount());
  expect(() => panCanvas(10, 0)).not.toThrow();
  root = createRoot(host);
  const moved: string[] = [];
  const first = registerCanvasPan(() => void moved.push('first'));
  const next = registerCanvasPan(() => void moved.push('next'));
  first();
  panCanvas(10, 0);
  expect(moved).toEqual(['next']);
  next();
  panCanvas(10, 0);
  expect(moved, 'nobody is there any more').toEqual(['next']);
});
