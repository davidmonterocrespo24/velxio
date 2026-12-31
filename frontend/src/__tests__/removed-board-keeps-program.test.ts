// @vitest-environment jsdom
/**
 * A board that a person removes leaves its program in the project, and a
 * change of language puts the files aside (velxio/velxio-prod#657, #664).
 *
 * Until 2026-12-30 somebody who took the Uno off to put an ESP32 in its place
 * got the ESP32's blink where the program was, and the autosave wrote the
 * blink over the project. In the other order (the ESP32 first) the program
 * went with the Uno. And the language menu replaced the files with the
 * starter of the new language without a word. utils/boardlessSketch.ts.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

// The registry fetches its catalogue as its module is imported: an empty one is enough.
vi.hoisted(() => {
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async (url: unknown, init?: unknown) =>
    String(url).endsWith('/components-metadata.json')
      ? ({ ok: true, json: async () => ({ components: [] }) } as Response)
      : realFetch(url as never, init as never)) as typeof fetch;
});

import { clearWorkspaceForStarter } from '../components/editor/NewProjectDialog';
import { chipFileGroupId, useEditorStore } from '../store/useEditorStore';
import { useSimulatorStore } from '../store/useSimulatorStore';
import type { BoardKind } from '../types/board';
import { fateOfProgram, groupHoldsWork, hasWaitingFiles, putProgramAside } from '../utils/boardlessSketch';
import { buildLoadPayload } from '../pages/ProjectByIdPage';
import { buildSavePayload } from '../utils/projectPayload';
import { buildVlxPayload } from '../utils/vlxFile';

const sim = () => useSimulatorStore.getState();
const ed = () => useEditorStore.getState();
const f = (name: string, content: string) => ({ name, content });

const INO = f('sketch.ino', '#include "src/lamp.h"\nvoid setup() { lamp(); }\nvoid loop() {}\n');
const LIB = f('src/lamp.h', '#pragma once\nvoid lamp();\n');
const PY = f('main.py', 'from machine import Pin\nPin(4, Pin.OUT).on()\n');

/** What the picker does. */
const add = (kind: string) => sim().addBoard(kind as BoardKind, 50, 50, undefined, { keepProgram: true });
/** What the window that confirms a removal does. */
const remove = (id: string) => sim().removeBoard(id, { keepProgram: true });
const board = (id: string) => sim().boards.find((b) => b.id === id)!;
const filesOf = (gid: string) => (ed().fileGroups[gid] ?? []).map(({ name, content }) => f(name, content));
const shown = () => ed().files.find((x) => x.id === ed().activeFileId)?.content;
const saved = (gid: string) => buildSavePayload().file_groups?.find((g) => g.groupId === gid)?.files;
/** Everything the next save sends. */
const project = () => JSON.stringify(buildSavePayload());
/** The person writes their program on the board that is open. */
function write(...files: Array<{ name: string; content: string }>): void {
  ed().setFileContent(ed().activeFileId, files[0].content);
  for (const extra of files.slice(1)) ed().setFileContent(ed().createFile(extra.name), extra.content);
}
const others = (id: string) =>
  sim()
    .boards.filter((b) => b.id !== id)
    .map((b) => ({
      id: b.id,
      kind: b.boardKind,
      groupId: b.activeFileGroupId,
      running: b.running,
      waiting: hasWaitingFiles(b),
    }));

beforeEach(() => clearWorkspaceForStarter());

describe('the only board, taken off to put another in its place (#657)', () => {
  it('leaves its program on the canvas, and the next board opens with it', () => {
    add('arduino-uno');
    write(INO, LIB);
    sim().updateBoard('arduino-uno', { libraries: ['Lamps'] });
    expect(fateOfProgram('group-arduino-uno', []).kind).toBe('stays');

    remove('arduino-uno');
    expect(sim().boards).toEqual([]);
    expect(filesOf('group-arduino-uno')).toEqual([INO, LIB]);
    expect(shown()).toBe(LIB.content);
    // A save with no board keeps it.
    expect(project()).toContain('lamp()');

    add('esp32');
    expect(saved('group-esp32')).toEqual([INO, LIB]);
    expect(project()).not.toContain('Blink');
    expect(board('esp32').libraries).toEqual(['Lamps']);
  });

  it('whatever its kind, under a name no board of that kind has', () => {
    add('esp32');
    write(INO);
    remove('esp32');
    expect(Object.keys(ed().fileGroups)).toEqual(['group-arduino-uno']);
    add('esp32');
    expect(saved('group-esp32')).toEqual([INO]);
    expect(Object.keys(ed().fileGroups)).toEqual(['group-esp32']);
  });

  it('in its language, on a board that runs it', () => {
    add('raspberry-pi-pico');
    sim().setBoardLanguageMode('raspberry-pi-pico', 'micropython');
    write(PY);
    remove('raspberry-pi-pico');
    add('esp32');
    expect(board('esp32').languageMode).toBe('micropython');
    expect(saved('group-esp32')).toEqual([PY]);
  });

  it('nothing when all it had was its example', () => {
    add('arduino-uno');
    expect(fateOfProgram('group-arduino-uno', []).kind).toBe('none');
    remove('arduino-uno');
    expect(ed().fileGroups).toEqual({});
    add('esp32');
    expect(shown()).toContain('Blink');
  });

  it('with the starter it never touched, when the work is in a file next to it', () => {
    add('arduino-uno');
    const starter = filesOf('group-arduino-uno');
    const motor = f('motor.cpp', 'void motor() {}\n');
    ed().setFileContent(ed().createFile(motor.name), motor.content);
    remove('arduino-uno');
    expect(filesOf('group-arduino-uno')).toEqual([...starter, motor]);
  });

  it('the work on it, and not an older program that a circuit placed on the canvas had put aside', () => {
    sim().loadProjectState({
      boards: [],
      fileGroups: { 'group-arduino-uno': [f('sketch.ino', 'void setup() { older(); }\n')] },
      components: [],
      wires: [],
      activeBoardId: null,
    } as never);
    putProgramAside();
    sim().addBoard('esp32' as BoardKind, 0, 0);
    write(INO);
    expect(fateOfProgram('group-esp32', []).kind).toBe('stays');
    remove('esp32');
    expect(filesOf('group-arduino-uno')).toEqual([INO]);
    expect(project()).not.toContain('older()');
  });

  it('its libraries do not reach the program of another project', () => {
    add('arduino-uno');
    write(INO);
    sim().updateBoard('arduino-uno', { libraries: ['Lamps'] });
    remove('arduino-uno');
    expect(ed().programLibraries).toEqual({ groupId: 'group-arduino-uno', libraries: ['Lamps'] });
    clearWorkspaceForStarter();
    expect(ed().programLibraries).toBeNull();
    sim().loadProjectState({
      boards: [],
      fileGroups: { 'group-arduino-uno': [f('sketch.ino', 'void setup() { another(); }\n')] },
      components: [],
      wires: [],
      activeBoardId: null,
    } as never);
    add('esp32');
    expect(board('esp32').libraries).toBeUndefined();
  });

  it('a loader that tears the canvas down takes the files with the boards', () => {
    add('arduino-uno');
    write(INO);
    sim().removeBoard('arduino-uno');
    expect(JSON.stringify(ed().fileGroups)).not.toContain('lamp()');
  });

  it('with a programmable chip on the canvas the editor does not land on the chip', () => {
    add('arduino-uno');
    ed().createFileGroup(chipFileGroupId('chip1'), [f('chip.c', '// the chip\n')]);
    remove('arduino-uno');
    expect(ed().activeGroupId).toBe('');
    expect(ed().files).toEqual([]);
    // And with a program, on the program.
    add('arduino-uno');
    write(INO);
    remove('arduino-uno');
    expect(ed().activeGroupId).toBe('group-arduino-uno');
    expect(filesOf(chipFileGroupId('chip1'))).toEqual([f('chip.c', '// the chip\n')]);
  });
});

describe('the new board first, then the old one off (#657)', () => {
  it('the program goes to the board that has only its example', () => {
    add('arduino-uno');
    write(INO, LIB);
    sim().updateBoard('arduino-uno', { libraries: ['Lamps'] });
    add('esp32');
    sim().updateBoard('esp32', { compiledProgram: 'blink' });
    const fate = fateOfProgram('group-arduino-uno', others('arduino-uno'));
    expect(fate.kind === 'moves' && fate.to.id).toBe('esp32');

    remove('arduino-uno');
    expect(sim().boards.map((b) => b.id)).toEqual(['esp32']);
    expect(saved('group-esp32')).toEqual([INO, LIB]);
    expect(ed().activeGroupId).toBe('group-esp32');
    expect(ed().files.map((x) => x.name)).toEqual(['sketch.ino', 'src/lamp.h']);
    expect(project()).not.toContain('Blink');
    expect(board('esp32')).toMatchObject({ libraries: ['Lamps'], compiledProgram: null, languageMode: 'arduino' });
    // The ESP32 is the selected board now, and the store's flat field is its
    // build: the example's went with the example.
    expect(sim().activeBoardId).toBe('esp32');
    expect(sim().compiledHex).toBeNull();
  });

  it('and the selected board keeps its build when the program goes to another one', () => {
    add('arduino-uno');
    sim().updateBoard('arduino-uno', { compiledProgram: 'the build of the Uno' });
    // A click on the Uno: the store's flat field is its build from here on.
    sim().setActiveBoardId('arduino-uno');
    add('arduino-nano');
    ed().setActiveGroup('group-arduino-nano');
    write(INO);
    add('esp32');
    const fate = fateOfProgram('group-arduino-nano', others('arduino-nano'));
    expect(fate.kind === 'moves' && fate.to.id).toBe('esp32');

    remove('arduino-nano');
    expect(saved('group-esp32')).toEqual([INO]);
    expect(sim().activeBoardId).toBe('arduino-uno');
    expect(sim().compiledHex).toBe('the build of the Uno');
  });

  it('nor does the example stay built in the store when the new board was selected first', () => {
    add('arduino-uno');
    write(INO);
    add('esp32');
    sim().updateBoard('esp32', { compiledProgram: 'blink' });
    // A click on the new board before the old one is taken off, which is the
    // order the assistant works in too: the flat field is the example's build.
    sim().setActiveBoardId('esp32');
    expect(sim().compiledHex).toBe('blink');
    const fate = fateOfProgram('group-arduino-uno', others('arduino-uno'));
    expect(fate.kind === 'moves' && fate.to.id).toBe('esp32');

    remove('arduino-uno');
    expect(saved('group-esp32')).toEqual([INO]);
    expect(board('esp32').compiledProgram).toBeNull();
    expect(sim().activeBoardId).toBe('esp32');
    expect(sim().compiledHex).toBeNull();
  });

  it('and it stays built there when what goes to that board is no program', () => {
    add('arduino-uno');
    // The work is in a file no board starts from: it goes next to the new
    // board's example, which is still what that board runs.
    const notes = f('notes.md', 'the lamp goes on pin 4\n');
    ed().setFileContent(ed().createFile(notes.name), notes.content);
    add('esp32');
    const example = filesOf('group-esp32');
    sim().updateBoard('esp32', { compiledProgram: 'blink' });
    sim().setActiveBoardId('esp32');
    expect(sim().compiledHex).toBe('blink');
    const fate = fateOfProgram('group-arduino-uno', others('arduino-uno'));
    expect(fate.kind === 'moves' && fate.to.id).toBe('esp32');

    remove('arduino-uno');
    expect(filesOf('group-esp32')).toEqual([...example, notes]);
    expect(board('esp32').compiledProgram).toBe('blink');
    expect(sim().activeBoardId).toBe('esp32');
    expect(sim().compiledHex).toBe('blink');
  });

  it('to the newest of them, and never to one that has work of its own', () => {
    add('arduino-uno');
    write(INO);
    add('arduino-nano');
    ed().setActiveGroup('group-arduino-nano');
    write(f('sketch.ino', 'void setup() { nano(); }\n'));
    add('esp32');
    add('esp32-s3');
    remove('arduino-uno');
    expect(saved('group-esp32-s3')).toEqual([INO]);
    expect(saved('group-esp32')?.[0].content).toContain('Blink');
    expect(saved('group-arduino-nano')?.[0].content).toContain('nano()');
  });

  it('when every board that stays has its own, the program goes and the window says so', () => {
    add('arduino-uno');
    write(INO);
    add('esp32');
    ed().setActiveGroup('group-esp32');
    write(f('sketch.ino', 'void setup() { other(); }\n'));
    expect(fateOfProgram('group-arduino-uno', others('arduino-uno')).kind).toBe('goes');
    remove('arduino-uno');
    expect(project()).not.toContain('lamp()');
    expect(saved('group-esp32')?.[0].content).toContain('other()');
  });

  it('not to a board that is running its example', () => {
    add('arduino-uno');
    write(INO);
    add('esp32');
    sim().updateBoard('esp32', { running: true });
    expect(fateOfProgram('group-arduino-uno', others('arduino-uno')).kind).toBe('goes');
  });

  it('a Python program puts the board that takes it in Python', () => {
    add('raspberry-pi-pico');
    sim().setBoardLanguageMode('raspberry-pi-pico', 'micropython');
    write(PY);
    add('esp32');
    remove('raspberry-pi-pico');
    expect(board('esp32').languageMode).toBe('micropython');
    expect(saved('group-esp32')).toEqual([PY]);
  });

  it('never to a board that cannot run it', () => {
    // A sketch, and the only other board runs Linux.
    add('arduino-uno');
    write(INO);
    add('raspberry-pi-3');
    expect(fateOfProgram('group-arduino-uno', others('arduino-uno')).kind).toBe('goes');
    const script = saved('group-raspberry-pi-3');
    remove('arduino-uno');
    expect(saved('group-raspberry-pi-3')).toEqual(script);
    clearWorkspaceForStarter();
    // MicroPython, and the only other board has no port of it.
    add('raspberry-pi-pico');
    sim().setBoardLanguageMode('raspberry-pi-pico', 'micropython');
    write(PY);
    add('arduino-uno');
    expect(fateOfProgram('group-raspberry-pi-pico', others('raspberry-pi-pico')).kind).toBe('goes');
  });

  it('nor to one whose own work waits in another language', () => {
    add('arduino-uno');
    write(INO);
    add('esp32');
    ed().setActiveGroup('group-esp32');
    write(f('sketch.ino', 'void setup() { waiting(); }\n'));
    sim().setBoardLanguageMode('esp32', 'micropython');
    expect(fateOfProgram('group-arduino-uno', others('arduino-uno')).kind).toBe('goes');
  });

  it('the editor goes where the program went, not to the first board', () => {
    add('arduino-nano');
    ed().setActiveGroup('group-arduino-nano');
    write(f('sketch.ino', 'void setup() { nano(); }\n'));
    add('arduino-uno');
    sim().setActiveBoardId('arduino-uno');
    write(INO);
    add('esp32');
    remove('arduino-uno');
    expect(sim().activeBoardId).toBe('esp32');
    expect(ed().activeGroupId).toBe('group-esp32');
    expect(shown()).toBe(INO.content);
  });

  it('a board with only its example leaves the others as they are', () => {
    add('arduino-uno');
    add('esp32');
    const before = saved('group-esp32');
    remove('arduino-uno');
    expect(saved('group-esp32')).toEqual(before);
  });
});

describe('another language (#664)', () => {
  it('the files wait, and come back with the language', () => {
    add('esp32');
    write(INO, LIB);
    expect(groupHoldsWork('group-esp32')).toBe(true);
    expect(board('esp32').otherLanguages).toBeUndefined();
    sim().setBoardLanguageMode('esp32', 'micropython');
    expect(saved('group-esp32')?.map((x) => x.name)).toEqual(['main.py']);
    write(PY);
    // The window that asks says which of the two happens.
    expect(Object.keys(board('esp32').otherLanguages ?? {})).toEqual(['arduino']);

    sim().setBoardLanguageMode('esp32', 'arduino');
    expect(saved('group-esp32')).toEqual([INO, LIB]);
    // The program's own file is the one in front.
    expect(shown()).toBe(INO.content);
    expect(Object.keys(board('esp32').otherLanguages ?? {})).toEqual(['micropython']);
    sim().setBoardLanguageMode('esp32', 'micropython');
    expect(saved('group-esp32')).toEqual([PY]);
  });

  it('an example does not wait: the language starts from its starter again', () => {
    add('esp32');
    expect(groupHoldsWork('group-esp32')).toBe(false);
    sim().setBoardLanguageMode('esp32', 'micropython');
    sim().setBoardLanguageMode('esp32', 'arduino');
    expect(shown()).toContain('Blink');
    expect(board('esp32').otherLanguages).toBeUndefined();
  });

  it('asked for the language it is in, a board gets the starter as before', () => {
    add('esp32');
    sim().setBoardLanguageMode('esp32', 'micropython');
    write(f('main.py', 'print("mine")\n'));
    sim().setBoardLanguageMode('esp32', 'micropython');
    expect(saved('group-esp32')?.[0].content).not.toContain('mine');
  });

  it('nothing waits for a board that is gone: another board of its name starts clean', () => {
    add('esp32');
    write(INO);
    sim().setBoardLanguageMode('esp32', 'micropython');
    sim().removeBoard('esp32');
    add('esp32');
    expect(board('esp32').otherLanguages).toBeUndefined();
    sim().setBoardLanguageMode('esp32', 'micropython');
    sim().setBoardLanguageMode('esp32', 'arduino');
    expect(shown()).toContain('Blink');
  });

  it('they are saved with the project and come back in another session', () => {
    add('esp32');
    write(INO, LIB);
    const before = JSON.parse(buildSavePayload().boards_json)[0];
    expect('otherLanguages' in before).toBe(false);
    sim().setBoardLanguageMode('esp32', 'micropython');
    write(PY);
    const payload = buildSavePayload();
    expect(JSON.parse(payload.boards_json)[0].otherLanguages).toEqual({
      arduino: { files: [INO, LIB] },
    });

    // Another session: the project as the server gives it back.
    clearWorkspaceForStarter();
    sim().loadProjectState(buildLoadPayload({ ...payload, id: 'p', board_type: 'esp32' } as never) as never);
    expect(saved('group-esp32')).toEqual([PY]);
    sim().setBoardLanguageMode('esp32', 'arduino');
    expect(saved('group-esp32')).toEqual([INO, LIB]);
    sim().setBoardLanguageMode('esp32', 'micropython');
    expect(saved('group-esp32')).toEqual([PY]);
  });

  it('and with the copy the page keeps of unsaved work, a sign-in and an exported file', () => {
    // All three are buildVlxPayload, which wrote a board without them: a
    // visitor who signed in came back to a board with nothing waiting.
    add('esp32');
    write(INO, LIB);
    expect('otherLanguages' in buildVlxPayload().boards[0]).toBe(false);
    sim().setBoardLanguageMode('esp32', 'micropython');
    write(PY);
    const copy = JSON.parse(JSON.stringify(buildVlxPayload()));
    expect(copy.boards[0].otherLanguages).toEqual({ arduino: { files: [INO, LIB] } });

    clearWorkspaceForStarter();
    sim().loadProjectState({ ...copy });
    sim().setBoardLanguageMode('esp32', 'arduino');
    expect(saved('group-esp32')).toEqual([INO, LIB]);
  });

  it('a saved project that says something else there is read as nothing waiting', () => {
    for (const otherLanguages of ['x', { arduino: 3 }, { arduino: { files: [] } }, { cobol: { files: [INO] } }, null]) {
      sim().loadProjectState({
        boards: [
          { id: 'esp32', boardKind: 'esp32', x: 0, y: 0, activeFileGroupId: 'group-esp32', languageMode: 'micropython', otherLanguages },
        ],
        fileGroups: { 'group-esp32': [PY] },
        components: [],
        wires: [],
        activeBoardId: 'esp32',
      } as never);
      expect(board('esp32').otherLanguages).toBeUndefined();
      sim().setBoardLanguageMode('esp32', 'arduino');
      expect(shown()).toContain('Blink');
    }
  });

  it('the last board leaves the program of the language it is in', () => {
    add('esp32');
    write(INO);
    sim().setBoardLanguageMode('esp32', 'micropython');
    write(PY);
    remove('esp32');
    expect(filesOf('group-arduino-uno')).toEqual([PY]);
  });
});
