// @vitest-environment jsdom
/**
 * The canvas and the remote boards (Raspberry Pi 3, 4 and 5, and the ESP32,
 * ESP32-S3 and ESP32-C3 DevKits): the real canvas and the real store, with
 * stand-ins for the engines.
 *
 * A board that somebody started runs until somebody stops it. The canvas took
 * the store's `running`, which is the selected board's, for "the simulation
 * runs": a click on a stopped board stopped every ESP32 and Raspberry Pi that
 * ran, a board that was not the selected one could not run at all, and a
 * click on a board whose run had ended and a click back started it again
 * (velxio/velxio-prod#735). What brings a board along is as it was: the
 * selected board runs. Such a board leaves with the boards it came with, and
 * only for as long as the run is the one the canvas started.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, createElement, StrictMode } from 'react';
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
const { installEsp32BridgeFactory } = await import('../simulation/Esp32BridgeFactory');
const { Esp32Bridge } = await import('../simulation/Esp32Bridge');
const { canvasRemoteBoards } = await import('../simulation/remoteBoardAutostart');
const { expectInstantEngine, registerInstantEngine } = await import('../lib/instantEngine');
await (
  await import('../services/ComponentRegistry')
).default.loadPromise;

/**
 * An ESP32's engine. The stock bridge opens a run at every connect() and the
 * overlay's does nothing while one is on: `starts` counts the calls, so a
 * board that is started twice shows whichever is behind it.
 */
class Engine extends Esp32Bridge {
  starts = 0;
  running = false;
  connect(): void {
    this.starts++;
    this.running = true;
  }
  disconnect(): void {
    this.running = false;
  }
  /** The server refuses the run, or gives up in the middle of it: the run ends by itself. */
  fail(): void {
    this.onError?.('The ESP32 simulation stopped: gave up');
  }
}

/** The engine in the tab that runs a Raspberry Pi's script: a run lasts until the case ends it. */
function tabEngine() {
  let open: Array<{ boardId: string; end: () => void }> = [];
  const runs: string[] = [];
  registerInstantEngine({
    decide: () => ({ engine: 'instant', reason: '' }),
    run: (boardId) => {
      runs.push(boardId);
      return new Promise<void>((end) => open.push({ boardId, end }));
    },
    stop: (boardId) => {
      for (const run of open) if (run.boardId === boardId) run.end();
      open = open.filter((run) => run.boardId !== boardId);
    },
  });
  return {
    /** The boards it was asked to run, one entry a run. */
    runs,
    /** Every script that runs comes to its end. */
    scriptsEnd: () =>
      act(async () => {
        for (const run of open.splice(0)) run.end();
        await settled();
      }),
  };
}

type Kind = 'arduino-uno' | 'esp32' | 'esp32-s3' | 'raspberry-pi-4';
const store = () => useSimulatorStore.getState();
const settled = () => new Promise<void>((r) => setTimeout(r, 0));
const engines = new Map<string, Engine>();
/** What was written to console.error. */
let errors: string[];
let host: HTMLDivElement;
let root: Root;

async function mount(strict = false): Promise<void> {
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
  const canvas = createElement(SimulatorCanvas);
  await act(async () => root.render(strict ? createElement(StrictMode, null, canvas) : canvas));
}
async function unmount(): Promise<void> {
  await act(async () => root.unmount());
  host.remove();
}

beforeEach(async () => {
  errors = [];
  vi.spyOn(console, 'error').mockImplementation((...args) => void errors.push(String(args[0])));
  vi.spyOn(console, 'info').mockImplementation(() => {});
  installEsp32BridgeFactory((id, kind) => {
    const engine = new Engine(id, kind);
    engines.set(id, engine);
    return engine;
  });
  // The store begins with a board of its own: each case names every board it has.
  for (const { id } of store().boards) store().removeBoard(id);
  canvasRemoteBoards.started.clear();
  canvasRemoteBoards.own.clear();
  await mount();
});
afterEach(async () => {
  await unmount();
  installEsp32BridgeFactory(null);
  registerInstantEngine(null);
  store().dismissEsp32Crash();
  for (const { id } of store().boards) store().removeBoard(id);
  engines.clear();
  vi.restoreAllMocks();
  // Nothing but the line of a run that a case made fail.
  expect(errors.filter((line) => !line.includes('gave up'))).toEqual([]);
});

/** Boards of these kinds on the canvas, the last one selected. */
async function canvasWith(...kinds: Kind[]): Promise<string[]> {
  const ids: string[] = [];
  await act(async () => {
    for (const kind of kinds) ids.push(store().addBoard(kind, 0, 0));
    store().setActiveBoardId(ids[ids.length - 1]);
  });
  return ids;
}
const select = (id: string) => act(async () => store().setActiveBoardId(id));
/** Somebody starts these boards in one go: the toolbar, the assistant, a board's own Run. */
const start = (...ids: string[]) =>
  act(async () => {
    for (const id of ids) {
      // An Uno has no program here, and none is needed: that it runs is all
      // the canvas is told, and it is told as the store tells it.
      if (store().boards.find((b) => b.id === id)!.boardKind === 'arduino-uno') {
        useSimulatorStore.setState((s) => ({
          running: s.activeBoardId === id ? true : s.running,
          boards: s.boards.map((b) => (b.id === id ? { ...b, running: true } : b)),
        }));
      } else store().startBoard(id);
    }
  });
const stop = (id: string) => act(async () => store().stopBoard(id));
const runs = (id: string) => store().boards.find((b) => b.id === id)!.running;
/** An ESP32, its engine and how often it was started, as [runs, engine runs, starts]. */
const esp = (id: string) => [runs(id), engines.get(id)!.running, engines.get(id)!.starts];

describe('a board that somebody started', () => {
  it('goes on when a board that does not run is selected', async () => {
    const [uno, esp32] = await canvasWith('arduino-uno', 'esp32');
    await start(esp32);
    expect(esp(esp32)).toEqual([true, true, 1]);

    await select(uno);
    expect(store().running).toBe(false);
    expect(esp(esp32)).toEqual([true, true, 1]);
  });

  it('runs when it is not the selected one', async () => {
    const [esp32] = await canvasWith('esp32', 'arduino-uno');
    await start(esp32);
    expect(esp(esp32)).toEqual([true, true, 1]);
  });

  it('goes on when the script of the Raspberry Pi that is selected ends', async () => {
    const engine = tabEngine();
    const [esp32, pi] = await canvasWith('esp32', 'raspberry-pi-4');
    await start(pi, esp32);
    expect(runs(pi)).toBe(true);

    await engine.scriptsEnd();
    expect(runs(pi)).toBe(false);
    expect(store().running).toBe(false);
    expect(esp(esp32)).toEqual([true, true, 1]);
  });

  it('goes on when the run of another ESP32, the selected one, ends', async () => {
    const [first, second] = await canvasWith('esp32', 'esp32-s3');
    await start(first, second);
    await act(async () => engines.get(second)!.fail());
    expect(esp(second)).toEqual([false, false, 1]);
    expect(esp(first)).toEqual([true, true, 1]);
  });

  it('is not started again, once its script has ended, by a click on it and a click back', async () => {
    const engine = tabEngine();
    const [pi, uno] = await canvasWith('raspberry-pi-4', 'arduino-uno');
    await start(uno, pi);
    await engine.scriptsEnd();
    expect(runs(pi)).toBe(false);

    for (let i = 0; i < 3; i++) {
      await select(pi);
      await select(uno);
    }
    expect(runs(pi)).toBe(false);
    expect(engine.runs).toEqual([pi]);
  });
});

describe('a board that nobody started', () => {
  it('comes along with the selected board when that one is started, once, and leaves with it', async () => {
    const [esp32, uno] = await canvasWith('esp32', 'arduino-uno');
    await start(uno);
    expect(esp(esp32)).toEqual([true, true, 1]);

    // Whatever else the canvas sees meanwhile, it is not started a second time.
    await select(esp32);
    await select(uno);
    await act(async () => store().setBoardPosition({ x: 40, y: 40 }, uno));
    expect(esp(esp32)).toEqual([true, true, 1]);

    await stop(uno);
    expect(esp(esp32)).toEqual([false, false, 1]);
  });

  it('comes along once when it is a Raspberry Pi: its script, once ended, stays ended', async () => {
    const engine = tabEngine();
    const [pi, uno] = await canvasWith('raspberry-pi-4', 'arduino-uno');
    await start(uno);
    expect(runs(pi)).toBe(true);

    await engine.scriptsEnd();
    await select(pi);
    await select(uno);
    expect(runs(pi)).toBe(false);
    expect(engine.runs).toEqual([pi]);
  });

  it('does not come along while the selected board is one that does not run, and does once the one that runs is selected', async () => {
    const [esp32, runsAlready] = await canvasWith('esp32', 'arduino-uno', 'arduino-uno');
    await start(runsAlready);
    expect(store().running).toBe(false);
    expect(runs(esp32)).toBe(false);
    expect(engines.get(esp32)?.starts ?? 0).toBe(0);

    await select(runsAlready);
    expect(esp(esp32)).toEqual([true, true, 1]);
  });

  it('leaves with the board it came with when it is the selected one by then', async () => {
    const [esp32, uno] = await canvasWith('esp32', 'arduino-uno');
    await start(uno);
    expect(esp(esp32)).toEqual([true, true, 1]);

    await select(esp32);
    expect(store().running).toBe(true);
    await stop(uno);
    expect(esp(esp32)).toEqual([false, false, 1]);
  });

  it('stays while another board that somebody started runs', async () => {
    const [esp32, other, selected] = await canvasWith('esp32', 'arduino-uno', 'arduino-uno');
    await start(selected);
    await start(other);
    expect(esp(esp32)).toEqual([true, true, 1]);

    await stop(selected);
    expect(esp(esp32)).toEqual([true, true, 1]);
    await stop(other);
    expect(esp(esp32)).toEqual([false, false, 1]);
  });

  it('can be started by itself once the board it came along with has stopped', async () => {
    const [esp32, uno] = await canvasWith('esp32', 'arduino-uno');
    await start(uno);
    await stop(uno);
    expect(esp(esp32)).toEqual([false, false, 1]);

    await start(esp32);
    expect(esp(esp32)).toEqual([true, true, 2]);
  });
});

describe('a board that came along, and that somebody then starts', () => {
  it('goes on when the board it came with stops, once somebody has stopped it and started it again', async () => {
    const [esp32, uno] = await canvasWith('esp32', 'arduino-uno');
    await start(uno);
    await select(esp32);
    // The Run of a board that runs: stop, a moment, start.
    await stop(esp32);
    await start(esp32);
    expect(esp(esp32)).toEqual([true, true, 2]);

    await stop(uno);
    expect(esp(esp32)).toEqual([true, true, 2]);
  });

  it('goes on when the board it came with stops, once somebody has started it again while it ran', async () => {
    const [esp32, uno] = await canvasWith('esp32', 'arduino-uno');
    // The Uno runs, and the ESP32, which does not, is the selected board. Its
    // Run is pressed and it builds. Meanwhile the Uno is selected, so the
    // ESP32 comes along. Then the build is done and the toolbar starts it.
    await select(esp32);
    await start(uno);
    expect(esp(esp32)).toEqual([false, false, 0]);
    await select(uno);
    expect(esp(esp32)).toEqual([true, true, 1]);
    await start(esp32);
    expect(esp(esp32)).toEqual([true, true, 2]);

    await stop(uno);
    expect(esp(esp32)).toEqual([true, true, 2]);
  });

  it('goes on when the board it came with stops, though it was stopped and started again with no moment between', async () => {
    const [esp32, uno] = await canvasWith('esp32', 'arduino-uno');
    await start(uno);
    // In one go: the canvas has no look at its boards between the two.
    await act(async () => {
      store().stopBoard(esp32);
      store().startBoard(esp32);
    });
    expect(esp(esp32)).toEqual([true, true, 2]);

    await stop(uno);
    expect(esp(esp32)).toEqual([true, true, 2]);
  });

  it('goes on when the board it came with stops, when the run the canvas started for it had failed and somebody started it again', async () => {
    const [esp32, uno] = await canvasWith('esp32', 'arduino-uno');
    await start(uno);
    await act(async () => engines.get(esp32)!.fail());
    expect(esp(esp32)).toEqual([false, false, 1]);

    await select(esp32);
    await start(esp32);
    await stop(uno);
    expect(esp(esp32)).toEqual([true, true, 2]);
  });

  it('goes on, a Raspberry Pi whose start waited for the engine in the tab when the canvas asked for it too', async () => {
    let loaded!: () => void;
    expectInstantEngine(new Promise<void>((done) => (loaded = done)));
    const [pi, uno] = await canvasWith('raspberry-pi-4', 'arduino-uno');
    // Run all in the first seconds of the page: the Pi's start is put off, and
    // the canvas, which sees a board that does not run, asks for it as well.
    await start(uno, pi);
    expect(runs(pi)).toBe(false);
    expect([...canvasRemoteBoards.own], 'a start that waits is not a run of the canvas').toEqual(
      [],
    );

    const engine = tabEngine();
    await act(async () => {
      loaded();
      await settled();
    });
    expect(runs(pi)).toBe(true);
    expect(engine.runs).toEqual([pi]);

    await stop(uno);
    expect(runs(pi)).toBe(true);
    expect(engine.runs).toEqual([pi]);
  });
});

describe('a canvas that is mounted again while its boards run', () => {
  it('still knows which board came along: it leaves with the board it came with', async () => {
    const [esp32, uno] = await canvasWith('esp32', 'arduino-uno');
    await start(uno);
    expect(esp(esp32)).toEqual([true, true, 1]);

    // The editor is left for another page, and the way back mounts a new canvas.
    await unmount();
    await mount();
    expect(esp(esp32)).toEqual([true, true, 1]);

    await stop(uno);
    expect(esp(esp32)).toEqual([false, false, 1]);
  });

  it('does not run again a Raspberry Pi whose script had ended', async () => {
    const engine = tabEngine();
    const [pi, uno] = await canvasWith('raspberry-pi-4', 'arduino-uno');
    await start(uno);
    await engine.scriptsEnd();
    expect(runs(pi)).toBe(false);

    await unmount();
    await mount();
    await act(settled);
    expect(runs(pi)).toBe(false);
    expect(engine.runs).toEqual([pi]);
  });

  it('brings a board along once, and knows it for its own, when React runs its effects twice', async () => {
    const [esp32, uno] = await canvasWith('esp32', 'arduino-uno');
    await unmount();
    await start(uno);
    // Strict mode runs an effect, undoes it and runs it again with what the
    // first run saw: a board that did not run yet.
    await mount(true);
    expect(esp(esp32)).toEqual([true, true, 1]);

    await stop(uno);
    expect(esp(esp32)).toEqual([false, false, 1]);
  });
});
