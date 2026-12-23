// @vitest-environment jsdom
/**
 * An example whose files are on their way while the person opens something
 * else (2026-12-23).
 *
 * loadExample lets go of the open project, waits for the example's files (some
 * weigh 700 KB) and then writes the canvas. Whoever went back to a project of
 * their own inside that wait had it replaced by the example some seconds
 * later, with the project still the open one: the next Save wrote the example
 * over it. The starter window waits twice, for the gallery and for the
 * example, and with no example for a board it put that board into whatever was
 * open by then.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';

const LATE = '// THE EXAMPLE\n';
const h = vi.hoisted(() => ({
  /** What the gallery's chunk, and the table of wire corners, wait for. */
  gallery: Promise.resolve(),
  corners: Promise.resolve(),
}));

vi.mock('../data/example-wire-routes', () => ({ default: { examples: {} } }));

import { NewProjectDialog } from '../components/editor/NewProjectDialog';
import type { ExampleProject } from '../data/examples';
import { useEditorStore } from '../store/useEditorStore';
import { useProjectStore } from '../store/useProjectStore';
import { useSimulatorStore } from '../store/useSimulatorStore';
import { registerExampleWireRoutes } from '../utils/exampleWireRoutes';
import { loadExample } from '../utils/loadExample';
import { buildVlxPayload } from '../utils/vlxFile';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

function example(id: string, code = LATE): ExampleProject {
  return {
    id, title: id, description: '', category: 'basics', difficulty: 'beginner', code, boardType: 'arduino-uno',
    components: [{ type: 'wokwi-led', id: 'late', x: 300, y: 100, properties: { color: 'red' } }],
    wires: [{ id: 'w', start: { componentId: 'arduino-uno', pinName: '13' }, end: { componentId: 'late', pinName: 'A' }, color: '#f00' }],
  } as unknown as ExampleProject;
}

const OPEN = { id: 'open-1', slug: 'mine', ownerUsername: 'ana', isPublic: false };
const sim = () => useSimulatorStore.getState();
const code = () => useEditorStore.getState().files.map((f) => f.content).join('');
const settle = () => act(async () => void (await new Promise((done) => setTimeout(done, 20))));
const held = () => {
  let come = () => {};
  const wait = new Promise<void>((done) => (come = done));
  return { wait, come };
};

let saved: ReturnType<typeof buildVlxPayload>;
/** The person's own project, as a project page opens it. */
function openMine(): void {
  const mine = structuredClone(saved);
  mine.components = [{ id: 'mine', metadataId: 'led', x: 0, y: 0, properties: {} }] as typeof mine.components;
  for (const group of Object.keys(mine.fileGroups)) mine.fileGroups[group] = [{ name: 'sketch.ino', content: '// MINE\n' }];
  useProjectStore.getState().clearCurrentProject();
  sim().loadProjectState(mine as never);
  useProjectStore.getState().setCurrentProject(OPEN);
  window.history.replaceState(null, '', '/es/project/open-1');
}

const expectMine = () => {
  expect(useProjectStore.getState().currentProject).toEqual(OPEN);
  expect(sim().components.map((c) => c.id)).toEqual(['mine']);
  expect(sim().boards.map((b) => b.id)).toEqual(['arduino-uno']);
  expect(code()).toBe('// MINE\n');
  expect(window.location.pathname).toBe('/es/project/open-1');
};

beforeEach(() => {
  for (const b of [...sim().boards]) sim().removeBoard(b.id);
  sim().addBoard('arduino-uno', 0, 0, 'arduino-uno');
  saved = buildVlxPayload();
  h.gallery = Promise.resolve();
  h.corners = Promise.resolve();
  // Forgets the table read before, so that every example waits for this one.
  registerExampleWireRoutes(() => h.corners.then(() => ({ examples: {} })));
});

describe('an example that comes after something else was opened', () => {
  it('writes nothing over the project that is open, and says so', async () => {
    const corners = held();
    h.corners = corners.wait;
    const loading = loadExample(example('late'));
    await settle();
    openMine();
    corners.come();
    expect(await loading).toBe(false);
    expectMine();
  });

  it('nor over the example chosen after it', async () => {
    const corners = held();
    h.corners = corners.wait;
    const first = loadExample(example('first', '// THE FIRST\n'));
    const second = loadExample(example('second', '// THE SECOND\n'));
    corners.come();
    expect(await Promise.all([first, second])).toEqual([false, true]);
    expect(code()).toBe('// THE SECOND\n');
    expect(useProjectStore.getState().currentExampleId).toBe('second');
  });

  it('is loaded, and says so, when nothing else came', async () => {
    expect(await loadExample(example('late'))).toBe(true);
    expect(code()).toBe(LATE);
  });
});

describe('a starter of the New project window that comes late', () => {
  let host: HTMLDivElement;
  let root: Root;
  let asked = 0;
  const pick = async (board: string) => {
    await act(async () => root.render(createElement(NewProjectDialog, { isOpen: true, onClose: () => {} })));
    const card = [...document.querySelectorAll<HTMLButtonElement>('.new-project-dialog button')]
      .find((b) => b.textContent?.includes(board))!;
    await act(async () => card.click());
    await settle();
  };

  beforeEach(() => {
    // The gallery's chunk is asked for again, and has the Uno's blink only.
    vi.resetModules();
    asked = 0;
    vi.doMock('../data/examples', async () => {
      asked += 1;
      await h.gallery;
      return { exampleProjects: [example('blink-led')] };
    });
    window.history.replaceState(null, '', '/es/editor');
    host = document.body.appendChild(document.createElement('div'));
    root = createRoot(host);
  });
  afterEach(async () => {
    await act(async () => root.unmount());
    host.remove();
  });

  it.each([
    ['whose gallery is late', 'gallery', 'Arduino Uno'],
    ['whose example is late', 'corners', 'Arduino Uno'],
    ['with no example of its own, while the gallery is late', 'gallery', 'Arduino Mega'],
  ] as const)('%s: the project opened meanwhile stays as it is, its address too', async (_what, late, board) => {
    const chunk = held();
    h[late] = chunk.wait;
    await pick(board);
    await vi.waitFor(() => expect(asked).toBe(1));
    openMine();
    chunk.come();
    await settle();
    expectMine();
  });

  it.each(['Arduino Uno', 'Arduino Mega'])('%s: opens when nothing else came', async (board) => {
    window.history.replaceState(null, '', '/es/project/open-1');
    await pick(board);
    await vi.waitFor(() => expect(sim().boards).toHaveLength(1));
    expect(useProjectStore.getState().currentProject).toBeNull();
    expect(window.location.pathname).toBe('/es/editor');
  });
});
