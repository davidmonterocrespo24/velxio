// @vitest-environment jsdom
/**
 * Run all starts the boards together: the real toolbar on the real store, and
 * then with the real canvas beside it.
 *
 * It started each board as it came in its list and waited, in the middle of
 * that list, for the program of a MicroPython board to load. With a board
 * already running, the canvas took that wait to bring the remote boards along:
 * an ESP32 further down the list was started before its program was in,
 * started once more by Run all, and counted by the canvas as a board it had
 * started itself, to be stopped when the others stop (velxio/velxio-prod#735).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

vi.mock('../simulation/verify/verifyFromStore', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../simulation/verify/verifyFromStore')>()),
  // The circuit check has nothing to say of boards with no parts.
  verifyCircuitFromStore: async () => null,
}));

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
const { EditorToolbar } = await import('../components/editor/EditorToolbar');
const { useEditorStore } = await import('../store/useEditorStore');
const { useSimulatorStore } = await import('../store/useSimulatorStore');
const { installEsp32BridgeFactory } = await import('../simulation/Esp32BridgeFactory');
const { Esp32Bridge } = await import('../simulation/Esp32Bridge');
const { canvasRemoteBoards } = await import('../simulation/remoteBoardAutostart');
await (
  await import('../services/ComponentRegistry')
).default.loadPromise;

/** An ESP32's engine: `starts` counts the runs it was asked for. */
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
}

const sim = () => useSimulatorStore.getState();
const settled = () => new Promise<void>((r) => setTimeout(r, 0));
const real = { startBoard: sim().startBoard, loadMicroPythonProgram: sim().loadMicroPythonProgram };
const engines = new Map<string, Engine>();

let host: HTMLDivElement;
let root: Root;

beforeEach(() => {
  vi.spyOn(console, 'info').mockImplementation(() => {});
  installEsp32BridgeFactory((id, kind) => {
    const engine = new Engine(id, kind);
    engines.set(id, engine);
    return engine;
  });
  for (const b of [...sim().boards]) sim().removeBoard(b.id);
  canvasRemoteBoards.started.clear();
  canvasRemoteBoards.own.clear();
  // Nothing was typed since the last build: Run all has nothing to compile.
  useEditorStore.setState({ codeChangedSinceLastCompile: false });
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
});

afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  useSimulatorStore.setState(real);
  installEsp32BridgeFactory(null);
  for (const b of [...sim().boards]) sim().removeBoard(b.id);
  engines.clear();
  vi.restoreAllMocks();
});

/** An Uno with a program and, after it in the list, an ESP32 in MicroPython. */
function unoThenMicroPythonEsp32(): [string, string] {
  const uno = sim().addBoard('arduino-uno', 0, 0);
  sim().updateBoard(uno, { compiledProgram: ':00000001FF\n' });
  const esp32 = sim().addBoard('esp32', 400, 0);
  sim().setBoardLanguageMode(esp32, 'micropython');
  sim().setActiveBoardId(uno);
  return [uno, esp32];
}

const runs = (id: string) => !!sim().boards.find((b) => b.id === id)!.running;
const press = (button: 'tb-btn-run' | 'tb-btn-stop') =>
  act(async () => {
    host.querySelector<HTMLButtonElement>(`button.${button}`)!.click();
  });

describe('Run all', () => {
  it('loads the program of every MicroPython board before it starts the first board', async () => {
    const [uno, esp32] = unoThenMicroPythonEsp32();
    const calls: string[] = [];
    let loaded!: () => void;
    const load = new Promise<void>((done) => (loaded = done));
    useSimulatorStore.setState({
      startBoard: (id: string) => void calls.push(`start ${id}`),
      loadMicroPythonProgram: async (id: string) => {
        calls.push(`load ${id}`);
        await load;
        calls.push(`loaded ${id}`);
      },
    });
    await act(async () => root.render(createElement(EditorToolbar)));

    await press('tb-btn-run');
    await vi.waitFor(() => expect(calls).toContain(`load ${esp32}`));
    // While that program loads no board runs yet: none for the canvas to
    // bring the others along with.
    expect(calls).toEqual([`load ${esp32}`]);

    await act(async () => loaded());
    await vi.waitFor(() => expect(calls).toHaveLength(4));
    expect(calls).toEqual([`load ${esp32}`, `loaded ${esp32}`, `start ${uno}`, `start ${esp32}`]);
  });

  it('starts no board, and says why, when a MicroPython program does not load', async () => {
    unoThenMicroPythonEsp32();
    const started: string[] = [];
    useSimulatorStore.setState({
      startBoard: (id: string) => void started.push(id),
      loadMicroPythonProgram: async () => {
        throw new Error('The MicroPython firmware could not be fetched');
      },
    });
    await act(async () => root.render(createElement(EditorToolbar)));

    await press('tb-btn-run');
    await vi.waitFor(() =>
      expect(host.textContent).toContain('The MicroPython firmware could not be fetched'),
    );
    expect(started).toEqual([]);
  });
});

describe('Run all, with the canvas beside the toolbar', () => {
  it('starts an ESP32 that comes after another board once, and as a board that somebody started', async () => {
    const [uno, esp32] = unoThenMicroPythonEsp32();
    let loaded!: () => void;
    const load = new Promise<void>((done) => (loaded = done));
    const loads: string[] = [];
    useSimulatorStore.setState({
      loadMicroPythonProgram: async (id: string) => {
        loads.push(id);
        await load;
      },
    });
    await act(async () =>
      root.render(
        createElement('div', null, createElement(EditorToolbar), createElement(SimulatorCanvas)),
      ),
    );

    await press('tb-btn-run');
    await vi.waitFor(() => expect(loads).toEqual([esp32]));
    await act(settled);
    // While the program loads nothing runs, and the canvas has brought nothing along.
    expect(sim().boards.some((b) => b.running)).toBe(false);
    expect(engines.get(esp32)!.starts).toBe(0);

    await act(async () => {
      loaded();
      await settled();
    });
    await vi.waitFor(() => expect(runs(uno) && runs(esp32)).toBe(true));
    await act(settled);
    expect(engines.get(esp32)!.starts).toBe(1);

    // Run all started it, not the canvas: the Uno stopped by itself, it goes on.
    await act(async () => sim().stopBoard(uno));
    expect([runs(uno), runs(esp32), engines.get(esp32)!.starts]).toEqual([false, true, 1]);

    await press('tb-btn-stop');
    expect(sim().boards.some((b) => b.running)).toBe(false);
    expect(engines.get(esp32)!.running).toBe(false);
  });
});
