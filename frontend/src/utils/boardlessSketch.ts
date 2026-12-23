/**
 * The program of a canvas with no board: where the editor keeps it, and the
 * board that takes it (velxio/velxio-prod#478, #620).
 *
 * A board keeps its files in a group of its own, `group-<boardId>`, and a
 * programmable chip in `group-chip-<id>`. A canvas with no board can have a
 * program all the same: a Wokwi project whose board Velxio does not have, a
 * project saved after its board was removed. The editor store has it
 *
 *  - in group '' after a Wokwi import on a fresh /editor: the pristine visit
 *    leaves no group and the active group '' (NewProjectDialog
 *    clearWorkspaceForStarter), and the import's loadFiles fills the active
 *    group;
 *  - in BOARDLESS_SKETCH_GROUP_ID after a board-less gallery example that
 *    ships files (loadExample.ts puts them in the editor's default group), and
 *    after loading a project saved with no board;
 *  - in group-<board_type> after loading a row older than that.
 *
 * The editor may show a chip's group instead (the user clicked its section,
 * or a load landed there), so the program is found by group, never by what
 * the editor shows: the active group when it is not a chip's, else the stable
 * group, else '', else the first other group that is not a chip's. Nor is it
 * read from the `files` mirror, which goes on showing the files of a removed
 * board only because nothing clears it.
 *
 * WHAT THE CANVAS BEFORE LEFT is not this canvas's. A project load replaces
 * every group (replaceFileGroups) and a new project deletes them all, but a
 * gallery example deletes the groups of boards and chips only, and a
 * board-less one writes its placeholder into the file the editor had open: the
 * program of a board-less project opened before was still in the editor under
 * it. loadExample names its example (useProjectStore.setCurrentExampleId)
 * before it touches the canvas, and at that moment every file and folder list
 * the editor holds is put aside (`leftBehind`). The store never changes a file
 * in place: one a load brings, or one the person writes later, is a new object
 * and is not put aside. Unbinding a project (clearCurrentProject) puts nothing
 * aside: a project that fails to load leaves the canvas as it was, and that
 * canvas is still the person's.
 *
 * THE FIRST BOARD TAKES IT (2026-12-23). addBoard gives a board the example of
 * its kind, in a new group, and a save sends the groups of the boards: the
 * first board added to such a canvas showed a blink where the program was, and
 * the next save wrote the blink over it, with nothing said and no way back.
 * Only an Uno kept it, because its group happens to have the stable group's
 * name. Now the board a person adds, or an assistant for them, opens with the
 * canvas's files (addBoard's `keepProgram`). Who adds it decides, not what the
 * editor holds: a loader or an importer adds a board for the files it brings.
 *
 * THE LAST BOARD LEAVES IT. Removing a board takes its files with it, but on a
 * canvas whose program a board took they are that program: they stay on the
 * canvas as they are by then, and the next board opens with them
 * (programAfter). The version the first board found is kept too
 * (useEditorStore.programBeforeBoard), and comes back when nobody's work is on
 * the last board. Not over work: after an hour on the board it looks like the
 * same program, and the next save stores it.
 */

import {
  CHIP_GROUP_PREFIX,
  STARTER_CONTENTS,
  useEditorStore,
  type KeptGroup,
  type WorkspaceFile,
} from '../store/useEditorStore';
import { useProjectStore } from '../store/useProjectStore';
import { OWN_SEED_FILES } from '../lib/ownBoardSeeds';
import { listProBoards } from '../lib/proBoardRegistry';
import {
  BOARD_SUPPORTS_ESPIDF,
  BOARD_SUPPORTS_MICROPYTHON,
  type BoardKind,
  type LanguageMode,
} from '../types/board';
import { generateUUID } from './uuid';

/** The group a board-less canvas's program is saved under. */
export const BOARDLESS_SKETCH_GROUP_ID = 'group-arduino-uno';

type Named = { name: string; content: string };
type Groups<T extends Named = Named> = Record<string, ReadonlyArray<T>>;

/**
 * The files and folder lists the editor held when a gallery example last
 * started to load: they belong to the canvas before it. Watched from the
 * moment this module loads, which is before anything can be opened: the
 * simulator store imports it.
 */
const leftBehind = new WeakSet<object>();
let seenExample: string | null | undefined;
function watchExamples(): void {
  // The app's store always has both; a page test that mocks the project store
  // as a bare hook has neither, and importing a page must not throw there.
  if (typeof useProjectStore.getState !== 'function' || typeof useProjectStore.subscribe !== 'function') {
    return;
  }
  seenExample = useProjectStore.getState().currentExampleId;
  useProjectStore.subscribe((s) => {
    if (s.currentExampleId === seenExample) return;
    seenExample = s.currentExampleId;
    // null: a project took over, or loadExample's clearCurrentProject just
    // before it names the example. Nothing new is on the canvas yet.
    if (seenExample === null) return;
    const { fileGroups, folderGroups, programBeforeBoard } = useEditorStore.getState();
    for (const files of Object.values(fileGroups)) for (const f of files) leftBehind.add(f);
    for (const folders of Object.values(folderGroups)) leftBehind.add(folders);
    for (const f of programBeforeBoard?.files ?? []) leftBehind.add(f);
  });
}
watchExamples();

/** Whether the canvas before this one left it: a file, or a group's list of folders. */
export const isLeftBehind = (held: object): boolean => leftBehind.has(held);

/** The files of `group` that this canvas brought or the person wrote: the group itself when that is all of it. */
export function ofThisCanvas<T extends object>(group: ReadonlyArray<T> | undefined): ReadonlyArray<T> {
  if (!group || group.length === 0) return [];
  return group.some(isLeftBehind) ? group.filter((f) => !isLeftBehind(f)) : group;
}

/** An editor group that can hold the board-less program: not a chip's, and with a file of this canvas. */
function sketchCandidate(groups: Groups, gid: string): boolean {
  return ofThisCanvas(groups[gid]).length > 0 && !gid.startsWith(CHIP_GROUP_PREFIX);
}

/**
 * The editor group holding the program of a canvas with no board, or null when
 * there is none. Only meaningful with no board on the canvas: the caller
 * checks that. The last rule, any other group that is not a chip's, finds a
 * program the server named after another board_type (group-esp32) while a
 * chip's section is open.
 */
export function boardlessSketchGroupId(editor: { fileGroups: Groups; activeGroupId: string }): string | null {
  const groups = editor.fileGroups;
  for (const gid of [editor.activeGroupId, BOARDLESS_SKETCH_GROUP_ID, '']) {
    if (sketchCandidate(groups, gid)) return gid;
  }
  return Object.keys(groups).find((gid) => sketchCandidate(groups, gid)) ?? null;
}

/**
 * The program's files as the editor holds them (its own file objects, so a
 * caller can remember work by object), without the ones the canvas before
 * left behind; null when there is none. No board check, as above.
 */
export function boardlessSketchFiles<T extends Named>(editor: {
  fileGroups: Groups<T>;
  activeGroupId: string;
}): ReadonlyArray<T> | null {
  const gid = boardlessSketchGroupId(editor);
  return gid === null ? null : ofThisCanvas(editor.fileGroups[gid]);
}

// ── whose text it is ────────────────────────────────────────────────────────

/** A file can have no text at all: a gallery example with no `code` writes that. */
const plain = (text: string | undefined): string => (text ?? '').replace(/\r\n/g, '\n').trim();

/** The first line of the note a board-less gallery circuit has for a sketch,
 *  in each of its wordings since 2026-04. Told by its words, not by the
 *  example that is open: a saved copy of the circuit has it too. */
const GALLERY_NOTE = /^\/\/.*(no microcontroller|no MCU|no Arduino sketch|self-contained, no board)/;

/** That note: such a line, and nothing but comments and an empty setup() and loop(). */
function isGalleryNote(text: string): boolean {
  if (!GALLERY_NOTE.test(text)) return false;
  return !text.replace(/\/\/.*/g, '').replace(/void\s+(setup|loop)\s*\(\s*\)\s*\{\s*\}/g, '').trim();
}

/** The texts a board opens with: the editor's starters and the boards' own
 *  examples. Read each time: an overlay registers its boards after this module
 *  loads. */
function exampleTexts(): ReadonlySet<string> {
  const examples = new Set(STARTER_CONTENTS.map(plain));
  for (const byLanguage of [...Object.values(OWN_SEED_FILES), ...listProBoards().map((def) => def.defaultFiles)]) {
    for (const seed of Object.values(byLanguage ?? {})) {
      for (const f of seed ?? []) examples.add(plain(f.content));
    }
  }
  examples.delete('');
  return examples;
}

/** Whether any of `files` is somebody's: not blank, and no text the app put
 *  there itself (a board's example, the gallery's note). */
function holdWork(files: ReadonlyArray<Named>): boolean {
  const examples = exampleTexts();
  return files.some(({ content }) => {
    const text = plain(content);
    return text !== '' && !examples.has(text) && !isGalleryNote(text);
  });
}

// ── the board that takes it ─────────────────────────────────────────────────

/** Whether a board can start from a file of this name. Files with none among
 *  them (a World, notes) go to the board next to its example. */
export const isProgramFile = (name: string): boolean => /\.(ino|c|cpp|py)$/i.test(name);

/**
 * The language the files of a program are in when it is not Arduino, and the
 * boards that run it. A board of any other kind keeps the files and starts in
 * its own language.
 */
export function programLanguage(
  files: ReadonlyArray<{ name: string }>,
): { mode: LanguageMode; kinds: ReadonlySet<BoardKind> } | null {
  if (files.some((f) => f.name.endsWith('.ino'))) return null;
  if (files.some((f) => f.name === 'main.py')) return { mode: 'micropython', kinds: BOARD_SUPPORTS_MICROPYTHON };
  if (files.some((f) => f.name === 'main.c')) return { mode: 'espidf', kinds: BOARD_SUPPORTS_ESPIDF };
  return null;
}

/** `files` of the editor's group `from`, to be kept as group `groupId`: with
 *  the empty folders and the open tabs of theirs. */
function keep(files: WorkspaceFile[], from: string, groupId = from): KeptGroup {
  const s = useEditorStore.getState();
  const has = (id: string | undefined): id is string => files.some((f) => f.id === id);
  const folders = s.folderGroups[from] ?? [];
  const activeFileId = s.activeGroupFileId[from];
  return {
    groupId,
    files,
    folders: isLeftBehind(folders) ? [] : folders,
    openFileIds: (s.openGroupFileIds[from] ?? []).filter(has),
    activeFileId: has(activeFileId) ? activeFileId : files[0].id,
  };
}

/**
 * What the first board takes from a canvas with no board: every file of this
 * canvas in the program's group, with its empty folders and open tabs, or null
 * when nothing in it is anybody's. Only meaningful with no board on the canvas.
 */
export function boardlessProgram(): KeptGroup | null {
  const s = useEditorStore.getState();
  const groupId = boardlessSketchGroupId(s);
  if (groupId === null) return null;
  const files = ofThisCanvas(s.fileGroups[groupId]) as WorkspaceFile[];
  return holdWork(files) ? keep(files, groupId) : null;
}

/**
 * The program a canvas is left with when the board of `boardGroupId` is the
 * last to go: the files on it, as they are now. Not the example a board opened
 * with: the file of that name the program had, if any. The program as the first
 * board found it when nobody's work is on this one (a change of language starts
 * all the files again) or when that board brought its own. null on a canvas
 * that had none before its first board: there the files go with the board.
 */
export function programAfter(boardGroupId: string): KeptGroup | null {
  const s = useEditorStore.getState();
  const before = s.programBeforeBoard;
  const now = s.fileGroups[boardGroupId] ?? [];
  if (!before || before.aside || !holdWork(now)) return before;
  const examples = exampleTexts();
  const files = now.flatMap((f) =>
    examples.has(plain(f.content)) ? before.files.filter((b) => b.name === f.name) : [f],
  );
  return keep(files, boardGroupId, before.groupId);
}

/** Take the program out of its group, for the board being added. */
export function takeBoardlessProgram(): KeptGroup | null {
  const program = boardlessProgram();
  if (program) useEditorStore.getState().deleteFileGroup(program.groupId);
  return program;
}

/** The first board is coming with a program of its own (a circuit of the
 *  gallery that an assistant places on this canvas): the canvas's is in none
 *  of its files, and comes back when the last board goes. Only meaningful with
 *  no board on the canvas. */
export function putProgramAside(): void {
  const program = takeBoardlessProgram();
  if (program) useEditorStore.setState({ programBeforeBoard: { ...program, aside: true } });
}

/** Another project's files are coming in over this canvas (an imported .zip, a
 *  new project of the Desktop menu): the program goes with the project it was
 *  of, or a board added later would open with it. The files that come go where
 *  the active group is, and with no board that is not a chip's. */
export function forgetProgram(boards: number): void {
  useEditorStore.setState({ programBeforeBoard: null });
  if (boards === 0 && takeBoardlessProgram()) useEditorStore.getState().setActiveGroup('');
}

/** Remove a group nobody's work is in, so that a new board of its name opens
 *  with the example of its kind: createFileGroup leaves a group that exists as
 *  it is, and an Uno added after a gallery example got the files of the
 *  project that was open before. */
export function dropIdleGroup(groupId: string): void {
  const s = useEditorStore.getState();
  if (s.fileGroups[groupId] && !holdWork(ofThisCanvas(s.fileGroups[groupId]))) s.deleteFileGroup(groupId);
}

/** Write a group, after the files a group of that name has. */
function placeGroup(kept: KeptGroup, programBeforeBoard: KeptGroup | null): void {
  const { groupId } = kept;
  useEditorStore.setState((s) => {
    const there = s.fileGroups[groupId] ?? [];
    return {
      fileGroups: { ...s.fileGroups, [groupId]: [...there, ...kept.files] },
      folderGroups: { ...s.folderGroups, [groupId]: kept.folders },
      openGroupFileIds: { ...s.openGroupFileIds, [groupId]: [...there.map((f) => f.id), ...kept.openFileIds] },
      activeGroupFileId: { ...s.activeGroupFileId, [groupId]: kept.activeFileId },
      programBeforeBoard,
    };
  });
}

/** Put the program in the group of the board that took it. Under ids of their
 *  own: a first file's is made of its group's name, and a board of the name
 *  the program was under can still come. */
export function giveProgramToBoard(program: KeptGroup, groupId: string): void {
  const ids = new Map(program.files.map((f) => [f.id, generateUUID()]));
  placeGroup(
    {
      groupId,
      files: program.files.map((f) => ({ ...f, id: ids.get(f.id)! })),
      folders: program.folders,
      openFileIds: program.openFileIds.map((id) => ids.get(id)!),
      activeFileId: ids.get(program.activeFileId)!,
    },
    program,
  );
}

/** The last board is gone: `program`, what it left (programAfter), is the
 *  canvas's. Not when an example is loading: the program belongs to the canvas
 *  before, and only the file the example writes its note into stays in the
 *  editor. The version the first board found tells: a file typed while the
 *  example loads is a new one. */
export function giveProgramBack(program: KeptGroup | null): void {
  if (!program) return;
  if (useEditorStore.getState().programBeforeBoard?.files.some(isLeftBehind)) {
    useEditorStore.setState((s) => ({
      programBeforeBoard: null,
      files: s.files.filter((f) => f.id === s.activeFileId),
      openFileIds: [s.activeFileId],
    }));
    return;
  }
  placeGroup(program, null);
  useEditorStore.getState().setActiveGroup(program.groupId);
}
