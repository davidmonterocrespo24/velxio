// @vitest-environment jsdom
/**
 * Importing a file leaves the project that was open as it was.
 *
 * Two things went wrong with a saved project open (2026-12-22). The address
 * stayed the project's, so a reload brought the old project back and the
 * imported work was gone. And a Wokwi .zip was put on the canvas while the old
 * project was still the current one: whatever saves the current project when
 * the stores change wrote the imported circuit over it.
 *
 * Driven as the user does: a real file through the toolbar's Import and the
 * file explorer's Open project.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import JSZip from 'jszip';
import { EditorToolbar } from '../components/editor/EditorToolbar';
import { FileExplorer } from '../components/editor/FileExplorer';
import { useEditorStore } from '../store/useEditorStore';
import { useMessageDialogStore } from '../store/useMessageDialogStore';
import { useProjectStore } from '../store/useProjectStore';
import { useSimulatorStore } from '../store/useSimulatorStore';
import { PROJECT_FILE_ACCEPT } from '../utils/importProject';
import { buildVlxPayload } from '../utils/vlxFile';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const OPEN = { id: 'open-1', slug: 'mine', ownerUsername: 'ana', isPublic: false };
const sim = () => useSimulatorStore.getState();

async function zip(): Promise<File> {
  const bundle = new JSZip();
  bundle.file(
    'diagram.json',
    JSON.stringify({
      version: 1,
      author: 'test',
      editor: 'wokwi',
      parts: [
        { type: 'wokwi-arduino-uno', id: 'uno', top: 0, left: 0, attrs: {} },
        { type: 'wokwi-led', id: 'imported', top: 100, left: 300, attrs: { color: 'red' } },
      ],
      connections: [['imported:C', 'uno:GND.1', 'black', []]],
    }),
  );
  bundle.file('sketch.ino', 'void setup() {}\nvoid loop() {}\n');
  return new File([await bundle.generateAsync({ type: 'blob' })], 'next.zip', { type: 'application/zip' });
}

async function vlx(): Promise<File> {
  const payload = buildVlxPayload();
  payload.components = [{ id: 'imported', metadataId: 'led', x: 1, y: 1, properties: {} }] as typeof payload.components;
  return new File([JSON.stringify(payload)], 'next.vlx', { type: 'application/json' });
}

let host: HTMLDivElement;
let root: Root;
/** What was the current project each time the canvas or the files changed. */
let ownerAtChange: Set<string>;
let stop: Array<() => void>;

beforeEach(() => {
  for (const b of [...sim().boards]) sim().removeBoard(b.id);
  sim().addBoard('arduino-uno', 0, 0, 'arduino-uno');
  sim().setComponents([{ id: 'mine', metadataId: 'led', x: 0, y: 0, properties: {} }] as never);
  sim().setWires([]);
  useProjectStore.getState().setCurrentProject(OPEN);
  window.history.replaceState(null, '', '/es/project/open-1');
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
  ownerAtChange = new Set();
  const note = () => ownerAtChange.add(useProjectStore.getState().currentProject?.id ?? 'nobody');
  stop = [
    useSimulatorStore.subscribe((s, was) => {
      if (s.components !== was.components || s.wires !== was.wires || s.boards !== was.boards) note();
    }),
    useEditorStore.subscribe((s, was) => {
      if (s.fileGroups !== was.fileGroups) note();
    }),
  ];
});

afterEach(async () => {
  for (const off of stop) off();
  // A project that was opened lays its wires out a frame later. That is this
  // test's work: under load it came in the next one, which had not changed
  // anything.
  await new Promise((r) => requestAnimationFrame(r));
  act(() => root.unmount());
  host.remove();
  useMessageDialogStore.getState().close(false);
  useProjectStore.getState().clearCurrentProject();
  window.history.replaceState(null, '', '/');
  vi.restoreAllMocks();
});

/** What the browser does when a file is picked in the hidden input of the two buttons. */
async function pick(file: File): Promise<void> {
  const input = [...host.querySelectorAll<HTMLInputElement>('input[type="file"]')].find(
    (i) => i.accept === PROJECT_FILE_ACCEPT,
  )!;
  Object.defineProperty(input, 'files', { value: [file], configurable: true });
  await act(async () => {
    input.dispatchEvent(new Event('change', { bubbles: true }));
  });
  if (useMessageDialogStore.getState().open) {
    await act(async () => useMessageDialogStore.getState().close(true)); // "Open it"
  }
}

const BUTTONS = [
  ["the toolbar's Import", EditorToolbar],
  ["the file explorer's Open project", FileExplorer],
] as const;
const FILES = [
  ['a .vlx', vlx],
  ['a Wokwi .zip', zip],
] as const;
const CASES = BUTTONS.flatMap(([button, part]) => FILES.map(([kind, file]) => [button, kind, part, file] as const));

describe.each(CASES)('%s, %s', (_button, _kind, part, file) => {
  it('opens it as no saved project, before anything on the canvas changes', async () => {
    const next = await file();
    await act(async () => root.render(createElement(part as never)));
    ownerAtChange.clear();
    await pick(next);
    await vi.waitFor(() => expect(sim().components.map((c) => c.id)).toEqual(['imported']));
    expect(useProjectStore.getState().currentProject).toBeNull();
    expect([...ownerAtChange]).toEqual(['nobody']);
  });

  it("is at the editor's address, in the person's language", async () => {
    const next = await file();
    const entries = window.history.length;
    await act(async () => root.render(createElement(part as never)));
    await pick(next);
    await vi.waitFor(() => expect(sim().components.map((c) => c.id)).toEqual(['imported']));
    expect(window.location.pathname).toBe('/es/editor');
    expect(window.history.length).toBe(entries); // no way back to the old address
  });

  it('changes nothing when the file cannot be read', async () => {
    const name = (await file()).name;
    await act(async () => root.render(createElement(part as never)));
    ownerAtChange.clear();
    await pick(new File(['not a project'], name));
    await act(async () => {
      await new Promise((r) => setTimeout(r, 20));
    });
    expect(useProjectStore.getState().currentProject).toEqual(OPEN);
    expect(window.location.pathname).toBe('/es/project/open-1');
    expect(sim().components.map((c) => c.id)).toEqual(['mine']);
    expect(ownerAtChange.size).toBe(0);
  });
});
