// @vitest-environment jsdom
/**
 * A canvas with no board can have a program: a Wokwi project whose board is
 * unknown, a project saved after its board was removed. The first board a
 * person added to it opened with the example of its kind, and the next save
 * stored that example over the program (velxio/velxio-prod#620). Now that board
 * takes the program, and the last one leaves it on the canvas:
 * utils/boardlessSketch.ts.
 */
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

// The registry fetches its catalogue as its module is imported: an empty one is enough.
vi.hoisted(() => {
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async (url: unknown, init?: unknown) =>
    String(url).endsWith('/components-metadata.json')
      ? ({ ok: true, json: async () => ({ components: [] }) } as Response)
      : realFetch(url as never, init as never)) as typeof fetch;
});
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
(globalThis as { ResizeObserver?: unknown }).ResizeObserver ??= class {
  observe() {}
  unobserve() {}
  disconnect() {}
};
(globalThis as { IntersectionObserver?: unknown }).IntersectionObserver ??= class {
  observe() {}
  unobserve() {}
  disconnect() {}
};

import { clearWorkspaceForStarter } from '../components/editor/NewProjectDialog';
import { exampleProjects } from '../data/examples';
import { installDesktopMenuListener } from '../desktop/menu';
import { registerProBoards } from '../lib/proBoardRegistry';
import { useEditorStore } from '../store/useEditorStore';
import { useSimulatorStore } from '../store/useSimulatorStore';
import type { BoardKind } from '../types/board';
import { boardlessProgram, boardlessSketchFiles, putProgramAside } from '../utils/boardlessSketch';
import { exampleIsBoardless } from '../utils/exampleToBuildNetlistInput';
import { loadExample } from '../utils/loadExample';
import { buildSavePayload } from '../utils/projectPayload';

const sim = () => useSimulatorStore.getState();
const ed = () => useEditorStore.getState();
const f = (name: string, content: string) => ({ name, content });

const INO = f('sketch.ino', '#include "src/lamp.h"\nvoid setup() { lamp(); }\nvoid loop() {}\n');
const LIB = f('src/lamp.h', '#pragma once\nvoid lamp();\n');
const PY = f('main.py', 'from machine import Pin\nPin(4, Pin.OUT).on()\n');
const WORLD = f('world.html', '<!doctype html><title>my world</title>');

/** A project opened, or a file imported, with no board: its files in `home`. */
function open(files: Array<{ name: string; content: string }>, home = 'group-arduino-uno', folders?: string[]): void {
  sim().loadProjectState({
    boards: [],
    fileGroups: { [home]: files },
    folderGroups: folders ? { [home]: folders } : undefined,
    components: [],
    wires: [],
    activeBoardId: null,
  } as never);
  ed().setActiveGroup(home);
}

/** What the picker does. */
const add = (kind: string, id?: string) => sim().addBoard(kind as BoardKind, 50, 50, id, { keepProgram: true });
const board = (id: string) => sim().boards.find((b) => b.id === id)!;
const filesOf = (gid: string) => (ed().fileGroups[gid] ?? []).map(({ name, content }) => f(name, content));
/** The text the code editor shows. */
const shown = () => ed().files.find((x) => x.id === ed().activeFileId)?.content;
/** What the next save sends for a board's group. */
const saved = (gid: string) => buildSavePayload().file_groups?.find((g) => g.groupId === gid)?.files;
/** What this project shows and saves. */
const project = () => JSON.stringify([ed().files, buildSavePayload()]);

beforeEach(() => clearWorkspaceForStarter());

describe('the first board a person adds takes the program of the canvas', () => {
  it.each(['', 'group-arduino-uno', 'group-esp32'])('from group "%s": the editor shows it and the next save has it', (home) => {
    open([INO], home);
    const id = add('esp32');
    expect(shown()).toBe(INO.content);
    expect(ed().activeGroupId).toBe(`group-${id}`);
    expect(saved(`group-${id}`)).toEqual([INO]);
  });

  it('every file of it, with its folders, and the tab that was open', () => {
    open([INO, LIB], '', ['notes']);
    ed().openFile(ed().files[1].id);
    add('esp32');
    expect(saved('group-esp32')).toEqual([INO, LIB]);
    expect(ed().folderGroups['group-esp32']).toEqual(['notes']);
    expect(shown()).toBe(LIB.content);
    expect(ed().openFileIds).toHaveLength(2);
  });

  it('with a chip open in the editor too, and the chip keeps its own program', () => {
    open([INO]);
    ed().createFileGroup('group-chip-1', [f('chip.c', 'int main;')]);
    ed().setActiveGroup('group-chip-1');
    add('esp32');
    expect(shown()).toBe(INO.content);
    expect(filesOf('group-chip-1')).toEqual([f('chip.c', 'int main;')]);
  });

  it('without the libraries its example would have needed', () => {
    registerProBoards([
      { kind: 'acme-one', label: 'Acme One', fqbn: 'a:b:c', description: '', tag: 'acme-one', size: { w: 1, h: 1 }, defaultLibraries: ['Acme'] },
    ] as never);
    open([INO]);
    add('acme-one');
    expect(board('acme-one').libraries).toBeUndefined();
    clearWorkspaceForStarter();
    add('acme-one');
    expect(board('acme-one').libraries).toEqual(['Acme']);
  });

  it('a World with no program goes with the board, next to its example', () => {
    open([WORLD]);
    add('esp32');
    expect(filesOf('group-esp32').map((x) => x.name)).toEqual(['sketch.ino', 'world.html']);
    expect(shown()).toBe(WORLD.content);
  });

  it('under ids of its own, so that a board of the old name has no file of the same', () => {
    open([INO]);
    add('esp32');
    add('arduino-uno');
    const ids = Object.values(ed().fileGroups).flat().map((x) => x.id);
    expect(new Set(ids).size).toBe(ids.length);
  });
});

describe('the language', () => {
  it('Python goes to a board that runs it, which starts in it', () => {
    open([PY]);
    add('esp32');
    expect(board('esp32').languageMode).toBe('micropython');
    expect(saved('group-esp32')).toEqual([PY]);
  });

  it('and stays as it is on a board that does not, with no example on top', () => {
    open([PY]);
    add('arduino-nano');
    expect(board('arduino-nano').languageMode).toBe('arduino');
    expect(saved('group-arduino-nano')).toEqual([PY]);
  });

  it('a main.c is an ESP-IDF project on a board that builds one', () => {
    open([f('main.c', 'void app_main(void) { for (;;); }\n')]);
    add('esp32');
    expect(board('esp32').languageMode).toBe('espidf');
  });

  it('a sketch with Python next to it is an Arduino project', () => {
    open([PY, INO]);
    add('esp32');
    expect(board('esp32').languageMode).toBe('arduino');
  });

  it('a board that runs Linux keeps the files too', () => {
    open([INO, LIB]);
    add('raspberry-pi-3');
    expect(saved('group-raspberry-pi-3')).toEqual([INO, LIB]);
  });
});

describe('who adds the board, and where', () => {
  it('a loader or an importer brings its own files: the example, and the canvas\'s program stays where it is', () => {
    open([INO], '');
    sim().addBoard('esp32', 50, 50);
    expect(filesOf('')).toEqual([INO]);
    expect(filesOf('group-esp32')[0].content).toContain('// Arduino Blink Example');
  });

  it('an empty project: the example of its kind', () => {
    add('esp32');
    expect(shown()).toContain('// Arduino Blink Example');
  });

  it('the second board: the example of its kind', () => {
    open([INO]);
    add('esp32');
    add('arduino-uno');
    expect(filesOf('group-esp32')).toEqual([INO]);
    expect(filesOf('group-arduino-uno')[0].content).toContain('// Arduino Blink Example');
  });

  it.each(['esp32', 'esp32-c3', 'arduino-uno', 'raspberry-pi-3', 'acme-seeded'])('the untouched example of a %s is nobody\'s program', (kind) => {
    registerProBoards([
      { kind: 'acme-seeded', label: 'Acme', fqbn: 'a:b:c', description: '', tag: 'acme-seeded', size: { w: 1, h: 1 },
        defaultFiles: { arduino: [f('sketch.ino', '// what an Acme board opens with\nvoid setup() {}\nvoid loop() {}\n')] } },
    ] as never);
    const [example] = (sim().addBoard(kind as BoardKind, 0, 0, 'seed'), filesOf('group-seed'));
    open([f(example.name, example.content.replace(/\n/g, '\r\n'))]);
    expect(boardlessProgram()).toBeNull();
    add('esp32-s3');
    expect(filesOf('group-esp32-s3')[0].content).not.toBe(example.content.replace(/\n/g, '\r\n'));
  });
});

describe('a circuit of the gallery with no board', () => {
  const boardless = exampleProjects.filter(exampleIsBoardless);
  const [first] = boardless.filter((e) => e.id === 'an-voltage-divider');

  it('every one has a note for a sketch, or nothing: no program', async () => {
    expect(boardless.length).toBeGreaterThan(70);
    for (const example of boardless) {
      clearWorkspaceForStarter();
      ed().createFileGroup('group-arduino-uno');
      ed().setActiveGroup('group-arduino-uno');
      await loadExample(example);
      expect(boardlessProgram(), example.id).toBeNull();
      // The same circuit opened from a copy somebody saved.
      open((boardlessSketchFiles(ed()) ?? []).map(({ name, content }) => f(name, content ?? '')));
      expect(boardlessProgram(), `${example.id}, saved`).toBeNull();
    }
  }, 60_000);

  it.each(['esp32', 'arduino-uno'])('opened after a project with no board, nothing of that project arrives in a %s', async (kind) => {
    open([INO, LIB]);
    await loadExample(first);
    add(kind);
    expect(project()).not.toContain('lamp()');
    expect(shown()).toContain('// Arduino Blink Example');
  });

  it('nor when the board had taken the program before', async () => {
    open([INO, LIB]);
    add('esp32');
    await loadExample(first);
    expect(project()).not.toContain('lamp()');
    add('arduino-uno');
    expect(project()).not.toContain('lamp()');
  });

  it('what the person writes there is a program', async () => {
    ed().createFileGroup('group-arduino-uno');
    ed().setActiveGroup('group-arduino-uno');
    await loadExample(first);
    ed().setFileContent(ed().activeFileId, `${first.code}\n${INO.content}`);
    add('esp32');
    expect(shown()).toContain('lamp()');
  });

  it('and it goes alone: no file, folder or tab of the project before', async () => {
    open([INO, LIB], 'group-arduino-uno', ['notes']);
    ed().openFile(ed().files[1].id);
    ed().setActiveFile(ed().files[0].id);
    await loadExample(first);
    ed().setFileContent(ed().activeFileId, PY.content);
    add('esp32');
    expect(ed().files.map((x) => x.content)).toEqual([PY.content]);
    expect(ed().folderGroups['group-esp32']).toEqual([]);
    expect(ed().openFileIds).toEqual(ed().files.map((x) => x.id));
  });
});

it('a new project of the Desktop menu, with a chip open in the editor: nothing of the one before', async () => {
  open([INO, LIB]);
  ed().createFileGroup('group-chip-1', [f('chip.c', 'int main;')]);
  ed().setActiveGroup('group-chip-1');
  let choose: (event: { payload: { action: string } }) => void = () => {};
  vi.stubGlobal('__TAURI__', { event: { listen: async (_name: string, cb: typeof choose) => ((choose = cb), () => {}) } });
  vi.stubGlobal('confirm', () => true);
  await installDesktopMenuListener();
  choose({ payload: { action: 'new-project' } });
  vi.unstubAllGlobals();
  add('esp32');
  expect(project()).not.toContain('lamp()');
  expect(shown()).toContain('// Arduino Blink Example');
});

describe('the last board, removed', () => {
  it.each(['esp32', 'arduino-uno'])('leaves the canvas its program (%s)', (kind) => {
    open([INO, LIB], 'group-arduino-uno', ['notes']);
    sim().removeBoard(add(kind));
    expect(Object.keys(ed().fileGroups)).toEqual(['group-arduino-uno']);
    expect(filesOf('group-arduino-uno')).toEqual([INO, LIB]);
    expect(ed().folderGroups['group-arduino-uno']).toEqual(['notes']);
    expect(shown()).toBe(INO.content);
    // And the next board takes it again.
    add('esp32-s3');
    expect(saved('group-esp32-s3')).toEqual([INO, LIB]);
  });

  it.each(['esp32', 'arduino-uno'])('as it is on the board by then, and not as it was an hour ago (%s)', (kind) => {
    open([INO, LIB], '', ['notes']);
    add(kind);
    const later = f('sketch.ino', 'void setup() { anHourLater(); }\n');
    ed().setFileContent(ed().activeFileId, later.content);
    ed().deleteFile(ed().files[1].id);
    ed().createFolder('more');
    const added = f('src/pins.h', '#define LAMP 4\n');
    ed().setFileContent(ed().createFile(added.name), added.content);
    const blank = f('src/todo.txt', '');
    ed().createFile(blank.name);
    ed().openFile(ed().files[1].id);

    sim().removeBoard(kind);
    expect(ed().activeGroupId).toBe('');
    expect(filesOf('')).toEqual([later, added, blank]);
    expect(ed().folderGroups['']).toEqual(['notes', 'more']);
    expect(shown()).toBe(added.content);
    expect(ed().programBeforeBoard).toBeNull();
    add('esp32-s3');
    expect(saved('group-esp32-s3')).toEqual([later, added, blank]);
  });

  it('without the example it had opened with, unless somebody wrote in it', () => {
    open([WORLD]);
    sim().removeBoard(add('esp32'));
    expect(filesOf('group-arduino-uno')).toEqual([WORLD]);
    add('esp32');
    ed().setFileContent(ed().files.find((x) => x.name === 'sketch.ino')!.id, INO.content);
    sim().removeBoard('esp32');
    expect(filesOf('group-arduino-uno')).toEqual([INO, WORLD]);
  });

  it('leaves the program as its first board found it when there is nobody\'s work on it', () => {
    open([INO, LIB]);
    add('esp32');
    sim().setBoardLanguageMode('esp32', 'micropython');
    expect(shown()).not.toBe(INO.content);
    sim().removeBoard('esp32');
    expect(filesOf('group-arduino-uno')).toEqual([INO, LIB]);
  });

  it('or when that board brought a program of its own, which goes with it', () => {
    open([INO, LIB], 'group-arduino-uno', ['notes']);
    putProgramAside();
    sim().addBoard('esp32', 0, 0);
    ed().setFileContent(ed().activeFileId, 'void setup() { ofTheCircuitPlaced(); }\n');
    expect(Object.keys(ed().fileGroups)).toEqual(['group-esp32']);
    expect(project()).not.toContain('lamp()');
    sim().removeBoard('esp32');
    expect(filesOf('group-arduino-uno')).toEqual([INO, LIB]);
    expect(ed().folderGroups['group-arduino-uno']).toEqual(['notes']);
    expect(shown()).toBe(INO.content);
  });

  it('not on another project, opened while the board was there', () => {
    open([INO]);
    add('esp32');
    sim().loadProjectState({
      boards: [{ id: 'other', boardKind: 'arduino-nano', x: 0, y: 0, activeFileGroupId: 'group-other', languageMode: 'arduino' }],
      fileGroups: { 'group-other': [f('sketch.ino', '// theirs\n')] },
      components: [],
      wires: [],
      activeBoardId: 'other',
    } as never);
    sim().removeBoard('other');
    expect(JSON.stringify([ed().fileGroups, ed().programBeforeBoard])).not.toContain('lamp()');
    add('esp32');
    expect(shown()).toContain('// Arduino Blink Example');
  });

  it('not while another board is there, whose own example never takes its place', () => {
    open([INO]);
    add('esp32');
    add('arduino-nano');
    sim().removeBoard('esp32');
    expect(project()).not.toContain('lamp()');
    ed().setFileContent(ed().createFile('notes.txt'), 'of the Nano');
    sim().removeBoard('arduino-nano');
    expect(filesOf('group-arduino-uno')).toEqual([INO, f('notes.txt', 'of the Nano')]);
  });

  it('nothing for the example that is loading, with what was typed while it did', async () => {
    open([INO, LIB]);
    add('esp32');
    const loading = loadExample(exampleProjects.find((e) => e.id === 'an-voltage-divider')!);
    for (const { id, content } of ed().files) ed().setFileContent(id, `${content}// typed meanwhile\n`);
    await loading;
    expect(project()).not.toContain('lamp()');
    add('esp32');
    expect(shown()).toContain('// Arduino Blink Example');
  });
});

describe('a board that is pasted', () => {
  function copyOf(kind: string, files: Array<{ name: string; content: string }>): void {
    const id = sim().addBoard(kind as BoardKind, 0, 0);
    ed().loadFiles(files);
    sim().updateBoard(id, { libraries: ['Copied'] });
    sim().copyBoard(id);
  }

  it('leaves its own code behind on a canvas with a program and no board', () => {
    copyOf('esp32', [f('sketch.ino', 'void setup() { copied(); }\n'), f('copied.h', '')]);
    open([INO, LIB]);
    const { id } = sim().pasteClipboard()!;
    expect(saved(`group-${id}`)).toEqual([INO, LIB]);
    expect(shown()).toBe(INO.content);
    expect(board(id).libraries).toBeUndefined();
  });

  it('brings it to an empty one, and next to a World', () => {
    const code = f('sketch.ino', 'void setup() { copied(); }\n');
    copyOf('esp32', [code]);
    clearWorkspaceForStarter();
    expect(saved(`group-${sim().pasteClipboard()!.id}`)).toEqual([code]);
    open([WORLD]);
    expect(saved(`group-${sim().pasteClipboard()!.id}`)).toEqual([code, WORLD]);
  });

  it.each(['esp32', 'arduino-uno'])('copied, removed and pasted (%s): as it was, with its libraries', (kind) => {
    open([INO]);
    add(kind);
    const later = { ...INO, content: 'void setup() { later(); }\n' };
    ed().setFileContent(ed().activeFileId, later.content);
    sim().updateBoard(kind, { libraries: ['Lamps'] });
    sim().copyBoard(kind);
    sim().removeBoard(kind);
    const { id } = sim().pasteClipboard()!;
    expect(saved(`group-${id}`)).toEqual([later]);
    expect(shown()).toBe(later.content);
    expect(board(id).libraries).toEqual(['Lamps']);
    // It took the program, so it leaves it again.
    ed().setFileContent(ed().activeFileId, INO.content);
    sim().removeBoard(id);
    expect(filesOf('group-arduino-uno')).toEqual([INO]);
  });

  it('copied, worked on, removed and pasted: the later work', () => {
    open([INO]);
    add('esp32');
    sim().copyBoard('esp32');
    const later = { ...INO, content: 'void setup() { later(); }\n' };
    ed().setFileContent(ed().activeFileId, later.content);
    sim().removeBoard('esp32');
    expect(saved(`group-${sim().pasteClipboard()!.id}`)).toEqual([later]);
  });
});

describe('the "+" of the canvas', () => {
  let SimulatorCanvas: React.ComponentType;
  beforeAll(async () => {
    ({ SimulatorCanvas } = (await import('../components/simulator/SimulatorCanvas')) as never);
  }, 120_000);

  it('the board picked there takes the program', async () => {
    open([INO, LIB]);
    const host = document.body.appendChild(document.createElement('div'));
    const root = createRoot(host);
    await act(async () => root.render(createElement(SimulatorCanvas)));
    await act(async () => host.querySelector<HTMLButtonElement>('.add-component-btn')!.click());
    const card = [...document.querySelectorAll<HTMLButtonElement>('button.component-card')].find(
      (c) => c.querySelector('.card-name')?.textContent === 'Arduino Mega 2560',
    )!;
    await act(async () => card.click());
    expect(sim().boards.map((b) => b.boardKind)).toEqual(['arduino-mega']);
    expect(saved('group-arduino-mega')).toEqual([INO, LIB]);
    expect(shown()).toBe(INO.content);
    await act(async () => root.unmount());
    host.remove();
  });
});
