// @vitest-environment jsdom
/**
 * The New project window when a page sends the person to the editor to start
 * something new (2026-12-23). By itself the editor opens it once per page load
 * and only on the starter circuit: whoever had opened a project before came to
 * an empty canvas, with no board and no window to choose one.
 */
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { MemoryRouter } from 'react-router-dom';

vi.mock('../simulation/spice/start', () => ({ startSimulation: () => () => {} }));
vi.mock('../components/editor/CodeEditor', () => ({ CodeEditor: () => null }));
vi.mock('../components/editor/EditorToolbar', () => ({ EditorToolbar: () => null }));
vi.mock('../components/editor/FileExplorer', () => ({ FileExplorer: () => null }));
vi.mock('../components/editor/CompilationConsole', () => ({ CompilationConsole: () => null }));
vi.mock('../components/editor/CompileProgressCard', () => ({ CompileProgressCard: () => null }));
vi.mock('../components/editor/EditorMenuBar', () => ({ EditorMenuBar: () => null }));
vi.mock('../components/simulator/SimulatorCanvas', () => ({ SimulatorCanvas: () => null }));
vi.mock('../components/simulator/SerialMonitor', () => ({ SerialMonitor: () => null }));
vi.mock('../components/simulator/Oscilloscope', () => ({ Oscilloscope: () => null }));
vi.mock('../components/layout/AppHeader', () => ({ AppHeader: () => null }));
vi.mock('../components/layout/NewsAnnouncer', () => ({ NewsAnnouncer: () => null }));

import { clearWorkspaceForStarter } from '../components/editor/NewProjectDialog';
import { markNewsNone } from '../lib/newsGate';
import { requestNewProject } from '../lib/newProjectRequest';
import { EditorPage } from '../pages/EditorPage';
import { useProjectStore } from '../store/useProjectStore';
import { useSimulatorStore } from '../store/useSimulatorStore';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
window.matchMedia ??= (() => ({ matches: false, addEventListener() {}, removeEventListener() {} })) as never;

const sim = () => useSimulatorStore.getState();
const dialog = () => document.querySelector('.new-project-dialog');
let root: Root | null = null;

async function openEditor(address: string): Promise<void> {
  window.history.replaceState(null, '', address);
  root = createRoot(document.body.appendChild(document.createElement('div')));
  await act(async () => root!.render(createElement(MemoryRouter, null, createElement(EditorPage))));
}
async function closeEditor(): Promise<void> {
  await act(async () => root?.unmount());
  root = null;
  document.body.innerHTML = '';
}

beforeEach(async () => {
  markNewsNone();
  // The one time the editor opens it by itself is over.
  await openEditor('/es/editor');
  await closeEditor();
  clearWorkspaceForStarter();
});
afterEach(closeEditor);

it('opens on the empty canvas when it was asked for, once', async () => {
  requestNewProject();
  await openEditor('/es/editor');
  expect(dialog()).not.toBeNull();
  await closeEditor();
  await openEditor('/es/editor');
  expect(dialog()).toBeNull();
});

it('does not open when nobody asked', async () => {
  await openEditor('/es/editor');
  expect(dialog()).toBeNull();
});

it('opens over work that was never saved, and closing it leaves the work as it is', async () => {
  sim().addBoard('arduino-uno', 0, 0, 'arduino-uno');
  sim().setComponents([{ id: 'mine', metadataId: 'led', x: 0, y: 0, properties: {} }] as never);
  requestNewProject();
  await openEditor('/es/editor');
  expect(dialog()).not.toBeNull();
  await act(async () => void window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' })));
  expect(dialog()).toBeNull();
  expect(sim().boards.map((b) => b.id)).toEqual(['arduino-uno']);
  expect(sim().components.map((c) => c.id)).toEqual(['mine']);
});

it('is not for the project opened instead, nor for the editor opened after it', async () => {
  requestNewProject();
  useProjectStore.getState().setCurrentProject({ id: 'p-1', slug: 'p', ownerUsername: 'ana', isPublic: true });
  await openEditor('/es/project/p-1');
  expect(dialog()).toBeNull();
  await closeEditor();
  useProjectStore.getState().clearCurrentProject();
  await openEditor('/es/editor');
  expect(dialog()).toBeNull();
});
