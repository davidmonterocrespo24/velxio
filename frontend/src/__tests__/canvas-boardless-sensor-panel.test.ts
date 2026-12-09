// @vitest-environment jsdom
/**
 * A click on a sensor in a circuit with no board opens its panel while the
 * solver runs the circuit (velxio/velxio-prod#267): on velxio.dev the click
 * on the light module of a light meter selected it, the release deselected
 * it, and no panel came. The canvas waited for a submittedNetlist the app's
 * store port never fills, so a board-less circuit never counted as running.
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
const { useElectricalStore } = await import('../store/useElectricalStore');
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

const pinNetMap = new Map([
  ['PS1:+', 'n1'],
  ['M1:VCC', 'n1'],
  ['M1:GND', '0'],
  ['M1:AO', 'n2'],
]);

beforeEach(async () => {
  resetStore();
  useSimulatorStore.setState({
    components: [
      { id: 'PS1', metadataId: 'power-supply', x: 40, y: 200, properties: { voltage: 5 } },
      { id: 'M1', metadataId: 'photoresistor-sensor', x: 300, y: 180, properties: {} },
    ] as never,
  });
  useElectricalStore.setState({ pinNetMap, paused: false });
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
  useElectricalStore.setState({ pinNetMap: new Map(), paused: false });
});

async function clickPart(id: string) {
  const el = host.querySelector(`[data-component-id="${id}"]`)!;
  const canvas = host.querySelector('.canvas-content')!;
  const at = { bubbles: true, cancelable: true, clientX: 320, clientY: 200, button: 0 };
  // One act per event: the release reads the press's state from a render.
  await act(async () => el.dispatchEvent(new MouseEvent('mousedown', at)));
  await act(async () => canvas.dispatchEvent(new MouseEvent('mouseup', at)));
  await act(async () => el.dispatchEvent(new MouseEvent('click', at)));
}

describe('a sensor in a circuit with no board (#267)', () => {
  it('opens its panel while the solver runs the circuit', async () => {
    await clickPart('M1');
    expect(host.textContent).toMatch(/Illumination/);
  });

  it('only selects it once the circuit is stopped', async () => {
    await act(async () => useElectricalStore.setState({ paused: true }));
    await clickPart('M1');
    expect(host.textContent).not.toMatch(/Illumination/);
    expect(host.querySelector('[data-component-id="M1"]')!.className).toMatch(/velxio-ants/);
  });
});
