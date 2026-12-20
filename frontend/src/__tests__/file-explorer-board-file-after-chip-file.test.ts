// @vitest-environment jsdom
/**
 * A board's file opened right after a chip's file is the one the editor shows.
 *
 * Opening a chip's file makes the chip's file group active and leaves the
 * board active: a chip is no board. The explorer switched groups on a board's
 * file only when the BOARD changed, so the sketch clicked next opened inside
 * the chip's group, where the editor has no such file. The editor came up
 * blank, and what the student typed there went nowhere.
 */
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { FileExplorer } from '../components/editor/FileExplorer';
import { useSimulatorStore } from '../store/useSimulatorStore';
import { useEditorStore } from '../store/useEditorStore';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const CHIP = 'chip-under-test';
const BOARD_GROUP = 'group-arduino-uno';

let root: Root;
let host: HTMLDivElement;

/** The explorer row whose name is `name`, inside the section that names `section`. */
function row(section: string, name: string): HTMLElement {
  const sections = [...host.querySelectorAll<HTMLElement>('.fe-board-section')].filter((s) =>
    (s.textContent ?? '').includes(section),
  );
  for (const s of sections) {
    const hit = [...s.querySelectorAll<HTMLElement>('.fe-file-item')].find(
      (el) => el.querySelector('.file-explorer-name')?.textContent === name,
    );
    if (hit) return hit;
  }
  throw new Error(`no row ${name} under ${section}; explorer says: ${host.textContent}`);
}

const click = (el: Element) => act(() => el.dispatchEvent(new MouseEvent('click', { bubbles: true })));

/** What the editor would show: the active file, looked up in the active group. */
function shown(): { group: string; file: string; content: string | undefined } {
  const ed = useEditorStore.getState();
  const file = ed.files.find((f) => f.id === ed.activeFileId);
  return { group: ed.activeGroupId, file: ed.activeFileId, content: file?.content };
}

beforeEach(async () => {
  useSimulatorStore.getState().addComponent({
    id: CHIP,
    metadataId: 'custom-chip',
    x: 0,
    y: 0,
    properties: {
      chipName: 'Test chip',
      sourceC: '// the chip\n',
      chipJson: JSON.stringify({ name: 'Test chip', pins: ['IN', 'OUT'] }),
      wasmBase64: '',
    },
  } as never);
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
  await act(async () => {
    root.render(createElement(FileExplorer, { onSaveClick: () => {}, onNewClick: () => {} }));
  });
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
  useSimulatorStore.getState().removeComponent(CHIP);
  useEditorStore.getState().setActiveGroup(BOARD_GROUP);
});

describe("a board's file after a chip's file", () => {
  it('opens in the editor, in the board\'s group', async () => {
    const sketch = useEditorStore.getState().fileGroups[BOARD_GROUP][0];
    expect(sketch.name).toBe('sketch.ino');

    click(row('Test chip', 'chip.c'));
    const onChip = shown();
    expect(onChip.group).not.toBe(BOARD_GROUP);
    expect(onChip.content).toBe('// the chip\n');

    click(row('Arduino Uno', 'sketch.ino'));
    expect(shown()).toEqual({ group: BOARD_GROUP, file: sketch.id, content: sketch.content });
    // The board was the active one all along: nothing about it changed.
    expect(useSimulatorStore.getState().activeBoardId).toBe('arduino-uno');
  });

  it('keeps what is typed into it', async () => {
    const sketch = useEditorStore.getState().fileGroups[BOARD_GROUP][0];
    click(row('Test chip', 'chip.c'));
    click(row('Arduino Uno', 'sketch.ino'));
    act(() => useEditorStore.getState().setFileContent(sketch.id, 'void setup() {}\nvoid loop() {}\n'));
    expect(useEditorStore.getState().fileGroups[BOARD_GROUP][0].content).toBe('void setup() {}\nvoid loop() {}\n');
  });
});
