// @vitest-environment jsdom
/**
 * A canvas that mounts on no board makes no simulator.
 *
 * An example with no board, and a saved project with none, are loaded before
 * the canvas is on the page. The canvas asks the store for a simulator as it
 * mounts, which is how the project of one board that the page begins with
 * gets its own. With no board the store made one all the same: for the first
 * Uno, which was not there, or an ESP32's bridge under the Uno's name when the
 * last board had been an ESP32. Every part that reaches no board was handed
 * it, and a chip counted its timers on a clock that nobody runs: the gallery's
 * computers with no board compiled and did nothing (velxio/velxio-prod#432).
 */
import { afterEach, describe, expect, it } from 'vitest';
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
globalThis.fetch = (async () =>
  new Response(META_TEXT, { headers: { 'content-type': 'application/json' } })) as typeof fetch;

await import('../i18n');
const { SimulatorCanvas } = await import('../components/simulator/SimulatorCanvas');
const { getBoardSimulator, getEsp32Bridge, useSimulatorStore } =
  await import('../store/useSimulatorStore');
await (
  await import('../services/ComponentRegistry')
).default.loadPromise;

const FIRST_UNO = 'arduino-uno';
const store = () => useSimulatorStore.getState();
let host: HTMLDivElement | null = null;
let root: Root | null = null;

/** What a loader does to the canvas it finds, before it puts its own boards on it. */
function removeEveryBoard(): void {
  for (const id of store().boards.map((b) => b.id)) store().removeBoard(id);
  expect(store().boards).toEqual([]);
}

/** The editor comes on the page: its canvas mounts. */
async function mountCanvas(): Promise<void> {
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
  await act(async () => {
    root!.render(createElement(SimulatorCanvas));
  });
}

afterEach(async () => {
  if (root) await act(async () => root!.unmount());
  root = null;
  host?.remove();
  host = null;
  removeEveryBoard();
});

describe('a canvas that mounts on no board', () => {
  it('makes no simulator for the first Uno, which is not there', async () => {
    // The page begins with its Uno, and an example with no board takes it off.
    expect(store().boards.map((b) => b.id)).toEqual([FIRST_UNO]);
    removeEveryBoard();

    await mountCanvas();

    expect(store().boards).toEqual([]);
    expect(store().simulator === null, 'no simulator is in the store').toBe(true);
    expect(
      getBoardSimulator(FIRST_UNO) === undefined,
      'and none under the name of the first Uno',
    ).toBe(true);
  });

  it('nor the bridge of an ESP32 under its name, when the last board was one', async () => {
    removeEveryBoard();
    const esp32 = store().addBoard('esp32', 100, 100);
    store().setActiveBoardId(esp32);
    expect(store().boardType).toBe('esp32');
    removeEveryBoard();

    await mountCanvas();

    expect(
      getEsp32Bridge(FIRST_UNO) === undefined,
      'no bridge under the name of the first Uno',
    ).toBe(true);
    expect(getBoardSimulator(FIRST_UNO) === undefined, 'and no simulator').toBe(true);
    expect(store().simulator === null, 'no simulator is in the store').toBe(true);
  });

  // This one held before: a board that is there keeps what it has.
  it('and leaves a board that is there with the simulator it has', async () => {
    removeEveryBoard();
    const uno = store().addBoard('arduino-uno', 100, 100);
    const its = getBoardSimulator(uno);
    expect(its === undefined, 'the Uno has a simulator').toBe(false);

    await mountCanvas();

    expect(getBoardSimulator(uno) === its, 'the Uno has the simulator it had').toBe(true);
    expect(store().simulator === its, "and the store's is that one").toBe(true);
  });
});
