// @vitest-environment jsdom
/**
 * Run all starts the boards together, the real toolbar on the real store.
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

vi.mock('../simulation/verify/verifyFromStore', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../simulation/verify/verifyFromStore')>()),
  // The circuit check has nothing to say of boards with no parts.
  verifyCircuitFromStore: async () => null,
}));

import { EditorToolbar } from '../components/editor/EditorToolbar';
import { useEditorStore } from '../store/useEditorStore';
import { useSimulatorStore } from '../store/useSimulatorStore';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const sim = () => useSimulatorStore.getState();
const real = { startBoard: sim().startBoard, loadMicroPythonProgram: sim().loadMicroPythonProgram };

let host: HTMLDivElement;
let root: Root;

beforeEach(() => {
  for (const b of [...sim().boards]) sim().removeBoard(b.id);
  // Nothing was typed since the last build: Run all has nothing to compile.
  useEditorStore.setState({ codeChangedSinceLastCompile: false });
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
  useSimulatorStore.setState(real);
  for (const b of [...sim().boards]) sim().removeBoard(b.id);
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

const pressRun = () =>
  act(async () => {
    host.querySelector<HTMLButtonElement>('button.tb-btn-run')!.click();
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

    await pressRun();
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

    await pressRun();
    await vi.waitFor(() =>
      expect(host.textContent).toContain('The MicroPython firmware could not be fetched'),
    );
    expect(started).toEqual([]);
  });
});
