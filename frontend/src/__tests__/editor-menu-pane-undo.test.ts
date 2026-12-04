// @vitest-environment jsdom
/**
 * Edit > Undo acts on the pane edited last, and the code editor's commands
 * are off where the code editor is hidden.
 *
 * #422 picked the pane by focus: the canvas marks itself when it takes
 * focus, the code editor when it does. A part added with the Add button or
 * the component picker never focuses the canvas, so Undo then undid the
 * code typed before instead of the part. And in the Circuit-only view
 * Cut, Copy, Paste, Find, Replace and Format document stayed enabled while
 * acting on the hidden editor.
 */
import { createElement, act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (_key: string, fallback?: string) => fallback ?? _key }),
}));

import { EditorMenuBar } from '../components/editor/EditorMenuBar';
import { registerEditorCommand, setEditingPane } from '../lib/editorCommands';
import { useEditorStore } from '../store/useEditorStore';
import { useSimulatorStore } from '../store/useSimulatorStore';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let host: HTMLDivElement;
let root: Root;
const offs: Array<() => void> = [];

beforeEach(async () => {
  useSimulatorStore.setState({ history: [], historyIndex: -1 } as never);
  useEditorStore.setState({ viewMode: 'both' } as never);
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
  await act(async () => {
    root.render(createElement(MemoryRouter, null, createElement(EditorMenuBar)));
  });
});

afterEach(async () => {
  offs.splice(0).forEach((off) => off());
  await act(async () => root.unmount());
  host.remove();
});

const openMenu = async (label: string) => {
  const trigger = [...host.querySelectorAll<HTMLButtonElement>('.emb-trigger')].find(
    (b) => b.textContent?.trim() === label,
  )!;
  await act(async () => trigger.click());
};
const item = (label: string) =>
  [...host.querySelectorAll<HTMLButtonElement>('.emb-item')].find((b) =>
    b.textContent?.startsWith(label),
  )!;

describe('Edit > Undo', () => {
  it('undoes a part added from outside the canvas after code was typed', async () => {
    let codeUndos = 0;
    let circuitUndos = 0;
    offs.push(registerEditorCommand('edit.undo', () => codeUndos++));
    // Typing in the code editor:
    act(() => setEditingPane('code'));
    // Then a part from the Add button: a history entry, no canvas focus.
    act(() =>
      useSimulatorStore.getState().pushCommand({
        description: 'Add LED',
        execute: () => {},
        undo: () => circuitUndos++,
      }),
    );
    await openMenu('Edit');
    await act(async () => item('Undo').click());
    expect(circuitUndos).toBe(1);
    expect(codeUndos).toBe(0);
  });

  it('undoes the code when it was typed after the circuit changed', async () => {
    let codeUndos = 0;
    offs.push(registerEditorCommand('edit.undo', () => codeUndos++));
    act(() =>
      useSimulatorStore.getState().pushCommand({ description: 'Add LED', execute: () => {}, undo: () => {} }),
    );
    act(() => setEditingPane('code'));
    await openMenu('Edit');
    await act(async () => item('Undo').click());
    expect(codeUndos).toBe(1);
  });

  it('an undo of the circuit does not take the pane back from the code', async () => {
    let codeUndos = 0;
    offs.push(registerEditorCommand('edit.undo', () => codeUndos++));
    act(() =>
      useSimulatorStore.getState().pushCommand({ description: 'Add LED', execute: () => {}, undo: () => {} }),
    );
    act(() => setEditingPane('code'));
    act(() => useSimulatorStore.getState().undo());
    await openMenu('Edit');
    await act(async () => item('Undo').click());
    expect(codeUndos).toBe(1);
  });
});

describe("the code editor's commands", () => {
  it.each(['Cut', 'Copy', 'Paste', 'Find', 'Replace', 'Format document'])(
    '%s is off in the Circuit view and on where the code shows',
    async (label) => {
      for (const id of ['edit.cut', 'edit.copy', 'edit.paste', 'edit.find', 'edit.replace', 'edit.formatDocument'] as const) {
        offs.push(registerEditorCommand(id, () => {}));
      }
      act(() => useEditorStore.setState({ viewMode: 'circuit' } as never));
      await openMenu('Edit');
      expect(item(label).disabled).toBe(true);
      await openMenu('Edit');
      act(() => useEditorStore.setState({ viewMode: 'both' } as never));
      await openMenu('Edit');
      expect(item(label).disabled).toBe(false);
    },
  );
});
