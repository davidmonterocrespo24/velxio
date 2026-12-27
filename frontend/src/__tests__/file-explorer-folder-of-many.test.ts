// @vitest-environment jsdom
/**
 * A page with a library in a folder of its own (`world/bench/`, some twenty
 * files) opens on the few files somebody wrote for it: the folder is in sight,
 * closed, and opens with a click. The folders of a sketch start open.
 */
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { FileExplorer } from '../components/editor/FileExplorer';
import { useEditorStore } from '../store/useEditorStore';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const GROUP = 'group-arduino-uno';
let root: Root;
let host: HTMLDivElement;

const many = (folder: string, n: number) =>
  Array.from({ length: n }, (_, i) => ({ name: `${folder}/piece${i}.js`, content: `export const n = ${i};\n` }));

async function open(files: Array<{ name: string; content: string }>) {
  await act(async () => {
    useEditorStore.getState().setActiveGroup(GROUP);
    useEditorStore.getState().loadFiles([{ name: 'sketch.ino', content: '' }, ...files]);
    root.render(createElement(FileExplorer, { onSaveClick: () => {}, onNewClick: () => {} }));
  });
}
/** The names of the rows, from top to bottom. */
const rows = () => [...host.querySelectorAll('.fe-board-files .file-explorer-name')].map((el) => el.textContent);
const click = (name: string) =>
  act(() => {
    const row = [...host.querySelectorAll<HTMLElement>('.fe-file-item')].find(
      (el) => el.querySelector('.file-explorer-name')?.textContent === name,
    );
    row!.dispatchEvent(new MouseEvent('click', { bubbles: true }));
  });

beforeEach(() => {
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
});

describe('a folder of many files inside world/', () => {
  it('starts closed, and opens and closes with a click', async () => {
    await open([{ name: 'world/main.js', content: '' }, ...many('world/bench', 12)]);
    expect(rows().slice(0, 4)).toEqual(['world', 'bench', 'main.js', 'sketch.ino']);
    click('bench');
    expect(rows()).toContain('piece11.js');
    click('bench');
    expect(rows()).not.toContain('piece11.js');
  });

  it('is open while one of its files is the one on screen', async () => {
    await open([{ name: 'world/main.js', content: '' }, ...many('world/bench', 12)]);
    const { fileGroups, openFile } = useEditorStore.getState();
    act(() => openFile(fileGroups[GROUP].find((f) => f.name === 'world/bench/piece3.js')!.id));
    expect(rows()).toContain('piece3.js');
    // Somebody who closes it by hand has it closed.
    click('bench');
    expect(rows()).not.toContain('piece3.js');
  });

  it('stays open when another file is opened, so that the list does not move under the pointer', async () => {
    await open([{ name: 'world/main.js', content: '' }, ...many('world/bench', 12)]);
    const { fileGroups, openFile } = useEditorStore.getState();
    act(() => openFile(fileGroups[GROUP].find((f) => f.name === 'world/bench/piece3.js')!.id));
    const before = rows();
    click('main.js');
    expect(rows()).toEqual(before);
  });

  it('stays open when it gets its tenth file', async () => {
    await open([{ name: 'world/main.js', content: '' }, ...many('world/bench', 9)]);
    act(() => useEditorStore.getState().createFile('world/bench/tenth.js'));
    click('main.js');
    expect(rows()).toContain('tenth.js');
  });

  it('opens when something is made in it', async () => {
    await open([{ name: 'world/main.js', content: '' }, ...many('world/bench', 12)]);
    const make = (title: RegExp, name: string) => {
      const row = [...host.querySelectorAll<HTMLElement>('.fe-folder-item')].find((el) => el.title === 'world/bench')!;
      act(() => [...row.querySelectorAll<HTMLElement>('button')].find((b) => title.test(b.title))!.click());
      const input = host.querySelector<HTMLInputElement>('.fe-board-files input')!;
      act(() => {
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, name);
        input.dispatchEvent(new Event('input', { bubbles: true }));
      });
      act(() => input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })));
    };
    make(/folder/i, 'extra');
    expect(rows()).toContain('extra');
    click('bench'); // closed by hand
    make(/file/i, 'new.js');
    expect(rows()).toContain('new.js');
    // The folder it is in was closed above it while the name was typed.
    const row = [...host.querySelectorAll<HTMLElement>('.fe-folder-item')].find((el) => el.title === 'world/bench')!;
    act(() => [...row.querySelectorAll<HTMLElement>('button')].find((b) => /file/i.test(b.title))!.click());
    click('world');
    const input = host.querySelector<HTMLInputElement>('.fe-board-files input')!;
    act(() => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, 'last.js');
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
    act(() => input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })));
    expect(rows()).toContain('last.js');
  });

  it('says nothing about the next project, which has a few files there', async () => {
    await open([{ name: 'world/main.js', content: '' }, ...many('world/bench', 20)]);
    expect(rows()).not.toContain('piece1.js');
    await open([{ name: 'world/main.js', content: '' }, ...many('world/bench', 2)]);
    expect(rows()).toContain('piece1.js');
  });

  it('is the only one: a folder of a few files, one at the top and those of a sketch start open', async () => {
    await open([...many('world/lib', 9), ...many('assets', 12), ...many('firmware/apps', 22), ...many('src/lib', 12)]);
    expect(rows().filter((r) => r === 'piece8.js')).toHaveLength(4);
  });
});
