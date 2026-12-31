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
import { expectInstantEngine, registerInstantEngine } from '../lib/instantEngine';
import { useEditorStore } from '../store/useEditorStore';
import { useMessageDialogStore } from '../store/useMessageDialogStore';
import { useProjectStore } from '../store/useProjectStore';
import { useSimulatorStore } from '../store/useSimulatorStore';
import { PROJECT_FILE_ACCEPT } from '../utils/importProject';
import { buildSavePayload } from '../utils/projectPayload';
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

describe.each(CASES)('%s, %s, and then its board changed for another', (_button, _kind, part, file) => {
  const PROGRAM = '// what the old project does\n';
  it.each([
    ['had a program and no board', false],
    ['had given its program to its first board', true],
  ])('has nothing of a project that %s', async (_name, onBoard) => {
    const next = await file();
    sim().removeBoard('arduino-uno');
    useEditorStore.getState().replaceFileGroups({ '': [{ name: 'sketch.ino', content: PROGRAM }] });
    useEditorStore.getState().setActiveGroup('');
    if (onBoard) sim().addBoard('esp32', 0, 0, undefined, { keepProgram: true });
    await act(async () => root.render(createElement(part as never)));
    await pick(next);
    await vi.waitFor(() => expect(sim().components.map((c) => c.id)).toEqual(['imported']));
    expect(sim().boards).toHaveLength(1);

    sim().removeBoard(sim().boards[0].id);
    expect(JSON.stringify([useEditorStore.getState().files, buildSavePayload()])).not.toContain('old project');
    sim().addBoard('esp32', 0, 0, undefined, { keepProgram: true });
    expect(JSON.stringify([useEditorStore.getState().files, buildSavePayload()])).not.toContain('old project');
  });
});

describe.each(BUTTONS)('%s, a Wokwi .zip over boards that run', (_button, part) => {
  it('stops every board that runs, not only the selected one', async () => {
    // The file brings another circuit under all of them. Only the selected
    // board was stopped, and the canvas used to stop an ESP32 or a Raspberry
    // Pi that ran, as it did whenever the selected board did not run
    // (velxio/velxio-prod#735): any other board ran on over wires that were
    // no longer its own.
    const next = await zip();
    const others = [sim().addBoard('arduino-uno', 300, 0), sim().addBoard('esp32', 600, 0)];
    sim().setActiveBoardId('arduino-uno');
    useSimulatorStore.setState((s) => ({
      running: true,
      boards: s.boards.map((b) => ({ ...b, running: true })),
    }));
    await act(async () => root.render(createElement(part as never)));
    await pick(next);
    await vi.waitFor(() => expect(sim().components.map((c) => c.id)).toEqual(['imported']));
    expect(sim().boards.map((b) => b.id)).toEqual(['arduino-uno', ...others]);
    expect(
      sim()
        .boards.filter((b) => b.running)
        .map((b) => b.id),
    ).toEqual([]);
    for (const id of others) sim().removeBoard(id);
  });

  it('gives up the start of a Raspberry Pi that still waits for its engine', async () => {
    // In the first seconds of the page the start of a Raspberry Pi waits for
    // the engine in the tab. The board does not run yet, so stopping the
    // boards that run left that start on its way: it landed after the import,
    // over the circuit of the file.
    let loaded!: () => void;
    expectInstantEngine(new Promise<void>((done) => (loaded = done)));
    const run = vi.fn(() => new Promise<void>(() => {}));
    try {
      const next = await zip();
      const pi = sim().addBoard('raspberry-pi-4', 300, 0);
      sim().setActiveBoardId('arduino-uno');
      sim().startBoard(pi);
      expect(sim().boards.find((b) => b.id === pi)!.running).toBeFalsy();
      await act(async () => root.render(createElement(part as never)));
      await pick(next);
      await vi.waitFor(() => expect(sim().components.map((c) => c.id)).toEqual(['imported']));
    } finally {
      // The engine lands, here or not: no later case waits for it.
      registerInstantEngine({
        decide: () => ({ engine: 'instant', reason: '' }),
        run,
        stop: () => {},
      });
      await act(async () => {
        loaded();
        await new Promise((r) => setTimeout(r, 0));
      });
      registerInstantEngine(null);
    }
    expect(run).not.toHaveBeenCalled();
    expect(sim().boards.some((b) => b.running)).toBe(false);
  });
});

it('an import of a circuit alone, with no board and no file: the program the editor still shows is the canvas\'s', async () => {
  const bundle = new JSZip();
  bundle.file('diagram.json', JSON.stringify({ version: 1, parts: [{ type: 'wokwi-led', id: 'imported', attrs: {} }], connections: [] }));
  const next = new File([await bundle.generateAsync({ type: 'blob' })], 'next.zip', { type: 'application/zip' });
  sim().removeBoard('arduino-uno');
  useEditorStore.getState().replaceFileGroups({ '': [{ name: 'sketch.ino', content: '// mine\n' }] });
  useEditorStore.getState().setActiveGroup('');
  await act(async () => root.render(createElement(EditorToolbar as never)));
  await pick(next);
  await vi.waitFor(() => expect(sim().components.map((c) => c.id)).toEqual(['imported']));
  expect(useEditorStore.getState().files.map((f) => f.content)).toEqual(['// mine\n']);
  sim().addBoard('esp32', 0, 0, undefined, { keepProgram: true });
  expect(useEditorStore.getState().files.map((f) => f.content)).toEqual(['// mine\n']);
});

it('an import with no board, over a program and a chip: its sketch is the canvas\'s program', async () => {
  const bundle = new JSZip();
  bundle.file('diagram.json', JSON.stringify({ version: 1, parts: [{ type: 'wokwi-led', id: 'imported', attrs: {} }], connections: [] }));
  bundle.file('sketch.ino', '// theirs\n');
  const next = new File([await bundle.generateAsync({ type: 'blob' })], 'next.zip', { type: 'application/zip' });
  sim().removeBoard('arduino-uno');
  useEditorStore.getState().replaceFileGroups({
    'group-arduino-uno': [{ name: 'sketch.ino', content: '// what the old project does\n' }],
    'group-chip-c1': [{ name: 'chip.c', content: 'int main;' }],
  });
  useEditorStore.getState().setActiveGroup('group-arduino-uno');
  await act(async () => root.render(createElement(EditorToolbar as never)));
  await pick(next);
  await vi.waitFor(() => expect(sim().components.map((c) => c.id)).toEqual(['imported']));
  sim().addBoard('esp32', 0, 0, undefined, { keepProgram: true });
  expect(useEditorStore.getState().fileGroups['group-esp32'].map((f) => f.content)).toEqual(['// theirs\n']);
});
