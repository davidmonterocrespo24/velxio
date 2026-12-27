// @vitest-environment jsdom
/**
 * An ESP32 board whose engine in the tab fails in the middle of a run (an
 * overlay's, through Esp32BridgeFactory). The run ends with what the engine
 * said, in the monitor and in the notice on the canvas, and the next Run
 * starts the board again. The engine here is a stand-in with the bridge's
 * surface.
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
globalThis.fetch = (async () =>
  new Response(META_TEXT, { headers: { 'content-type': 'application/json' } })) as typeof fetch;

await import('../i18n');
const { SimulatorCanvas } = await import('../components/simulator/SimulatorCanvas');
const { useSimulatorStore } = await import('../store/useSimulatorStore');
const { installSimulatorNoteTap } = await import('../store/serialTap');
const { installEsp32BridgeFactory } = await import('../simulation/Esp32BridgeFactory');
const { Esp32Bridge } = await import('../simulation/Esp32Bridge');
await (
  await import('../services/ComponentRegistry')
).default.loadPromise;

/** As the overlay's bridges are: connect() does nothing while a run is on. */
class Engine extends Esp32Bridge {
  runs = 0;
  running = false;
  connect(): void {
    if (this.running) return;
    this.running = true;
    this.runs++;
  }
  disconnect(): void {
    this.running = false;
  }
  /** What tellEngineFailure does of the overlay's bridges (esp32sim/workerHosting.ts). */
  fail(said: string): void {
    this.onCrash?.({ message: said });
    this.onError?.(`The ESP32 simulation stopped: ${said}`);
  }
}

const SAID = 'unimplemented instruction 0x0 at pc=0x400d1234';
const store = () => useSimulatorStore.getState();
const boardOf = (id: string) => store().boards.find((b) => b.id === id)!;
const notes: Array<{ kind: string; text: string }> = [];
let engine: Engine;
let host: HTMLDivElement;
let root: Root;

beforeEach(async () => {
  vi.spyOn(console, 'error').mockImplementation(() => {});
  installEsp32BridgeFactory((id, kind) => (engine = new Engine(id, kind)));
  installSimulatorNoteTap((_board, note) => notes.push(note));
  notes.length = 0;
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
  await act(async () => root.render(createElement(SimulatorCanvas)));
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  installEsp32BridgeFactory(null);
  installSimulatorNoteTap(null);
  store().dismissEsp32Crash();
  for (const { id } of store().boards) store().removeBoard(id);
  vi.restoreAllMocks();
});

/** A board of `kind`, selected: the canvas stops an ESP32 that runs while the selected board does not. */
function add(kind: 'esp32' | 'arduino-uno'): string {
  const id = store().addBoard(kind, 0, 0);
  store().setActiveBoardId(id);
  return id;
}

/** The three places of the store that make the bridge of an ESP32 board. */
const MADE_BY: Array<[string, () => void]> = [
  ['addBoard', () => add('esp32')],
  [
    'setBoardType',
    () => {
      add('arduino-uno');
      store().setBoardType('esp32');
    },
  ],
  [
    'initSimulator',
    () => {
      add('esp32');
      store().initSimulator();
    },
  ],
];

describe('an ESP32 whose engine fails', () => {
  it.each(MADE_BY)(
    'ends its run with the reason, and runs again at the next Run (a board of %s)',
    async (_by, make) => {
      let id = '';
      await act(async () => {
        make();
        id = store().activeBoardId!;
        store().startBoard(id);
      });
      expect([boardOf(id).running, engine.runs]).toEqual([true, 1]);

      await act(async () => engine.fail(SAID));
      expect([boardOf(id).running, engine.running]).toEqual([false, false]);
      expect(boardOf(id).serialOutput).toContain(`[Velxio] The ESP32 simulation stopped: ${SAID}`);
      expect(store().serialMonitorOpen).toBe(true);
      expect(notes).toEqual([{ kind: 'error', text: `The ESP32 simulation stopped: ${SAID}` }]);
      expect(host.textContent).toContain(`stopped: ${SAID}`);
      expect(host.textContent).not.toMatch(/IDF|cache/);

      await act(async () => store().startBoard(id));
      expect([boardOf(id).running, engine.runs]).toEqual([true, 2]);
      expect(host.textContent).not.toContain(SAID);
    },
  );

  it('is named in the notice as its owner named it', async () => {
    await act(async () => {
      const id = add('esp32');
      useSimulatorStore.setState((s) => ({
        boards: s.boards.map((b) => ({ ...b, name: 'Greenhouse' })),
      }));
      store().startBoard(id);
      engine.fail(SAID);
    });
    expect(host.textContent).toContain(`The simulation of Greenhouse stopped: ${SAID}`);
  });

  it('is told from the crash that the server reads in the firmware output', async () => {
    await act(async () => {
      store().startBoard(add('esp32'));
      engine.onCrash?.({ event: 'crash', reason: 'cache_error', reboot: 1 });
    });
    expect(host.textContent).toContain('cache error (IDF incompatibility)');
    expect(engine.running).toBe(true);
  });
});
