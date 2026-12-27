// @vitest-environment jsdom
/**
 * A second copy of an overlay board is a board (velxio/velxio-prod#445).
 *
 * The first board of a kind has the kind for its id and the next ones
 * '<kind>-2', '<kind>-3' (addBoard); a board placed by the agent has an id of
 * its own. The open boards are recognised by how their id starts, so a copy
 * always was one; a board an overlay registers was recognised by its exact
 * kind only. Two effects of the canvas and the example loader asked by name
 * alone, without looking at the boards the project holds: the ground of a
 * part wired to the copy was not seen, a button's press was not forwarded to
 * it, and an example whose wires name the copy loaded with those wires
 * reaching nothing.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import type { ComponentMetadata } from '../types/component-metadata';
import type { ExampleProject } from '../data/examples';
import type { BoardKind } from '../types/board';
import { registerProBoards } from '../lib/proBoardRegistry';
import { isBoardComponent } from '../utils/boardPinMapping';

// The registry fetches its catalogue as its module is imported: an empty one
// is enough, the parts used here are merged below.
await vi.hoisted(async () => {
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

/** Ends in digits, as real kinds do: the copy's number is the last one. */
const KIND = 'acme-s3-2350';
const COPY = `${KIND}-2`;
/** An id that says nothing about the board, as the agent mints them. */
const MINTED = '7d1f6c1e-52a4-4a35-9f0c-1c2f3f7f2b11';

const def = (kind: string) => ({
  kind,
  label: 'Acme S3',
  fqbn: null,
  description: 'test overlay board',
  tag: 'acme-s3',
  size: { w: 80, h: 160 },
  esp32Family: 'esp32-s3' as const,
  pinToNumber: (name: string) =>
    /^(GND|3V3)/.test(name) ? -1 : /^\d+$/.test(name) ? Number(name) : null,
});

const part = (id: string, tagName: string): ComponentMetadata => ({
  id,
  tagName,
  name: id,
  category: 'output',
  description: '',
  thumbnail: '',
  properties: [],
  defaultValues: {},
  pinCount: 2,
  tags: [],
});

const wire = (id: string, from: [string, string], to: [string, string]) => ({
  id,
  start: { componentId: from[0], pinName: from[1], x: 0, y: 0 },
  end: { componentId: to[0], pinName: to[1], x: 0, y: 0 },
  waypoints: [],
  color: '#00aa00',
});

type Store = typeof import('../store/useSimulatorStore');
let store: Store;
let SimulatorCanvas: React.ComponentType;

beforeAll(async () => {
  registerProBoards([def(KIND)]);
  store = await import('../store/useSimulatorStore');
  const registry = (await import('../services/ComponentRegistry')).default;
  await registry.loadPromise;
  // Parts with no logic of their own, so what a test sees is the canvas's doing.
  registry.mergeComponents([part('plain-lamp', 'plain-lamp'), part('plain-button', 'wokwi-pushbutton')]);
  ({ SimulatorCanvas } = (await import('../components/simulator/SimulatorCanvas')) as never);
}, 120_000);

const sim = () => store.useSimulatorStore.getState();

function clearProject() {
  for (const id of sim().boards.map((b) => b.id)) sim().removeBoard(id);
  store.useSimulatorStore.setState({ components: [], wires: [] });
}

beforeEach(clearProject);
afterAll(() => clearProject());

/** Two copies of the kind and a third board of it with an id of its own. */
function placeThree(): string[] {
  return [
    sim().addBoard(KIND as BoardKind, 100, 50),
    sim().addBoard(KIND as BoardKind, 300, 50),
    sim().addBoard(KIND as BoardKind, 500, 50, MINTED),
  ];
}

describe('by name', () => {
  it('every numbered copy of a registered kind is a board, as a copy of an open board is', () => {
    expect(isBoardComponent('arduino-uno-2')).toBe(true);
    expect(isBoardComponent(KIND)).toBe(true);
    expect(isBoardComponent(COPY)).toBe(true);
    expect(isBoardComponent(`${KIND}-13`)).toBe(true);
  });

  it('and nothing else that looks like one', () => {
    // The number the kind itself ends in is not a copy's.
    expect(isBoardComponent('acme-s3')).toBe(false);
    expect(isBoardComponent(`${KIND}-b`)).toBe(false);
    expect(isBoardComponent(`${KIND}-2-led`)).toBe(false);
    expect(isBoardComponent('led-2')).toBe(false);
    expect(isBoardComponent(MINTED)).toBe(false);
  });
});

describe('on the canvas', () => {
  let host: HTMLDivElement;
  let root: Root;

  const mount = async () => {
    host = document.createElement('div');
    document.body.appendChild(host);
    root = createRoot(host);
    await act(async () => {
      root.render(createElement(SimulatorCanvas));
    });
  };

  afterEach(async () => {
    await act(async () => root.unmount());
    host.remove();
  });

  it('a part takes its ground from whichever board of the project it is wired to', async () => {
    const ids = placeThree();
    expect(ids).toEqual([KIND, COPY, MINTED]);

    const lit: Record<string, unknown> = {};
    for (const id of ids) {
      store.useSimulatorStore.setState({
        components: [
          { id: 'grounded', metadataId: 'plain-lamp', x: 100, y: 300, properties: {} },
          { id: 'floating', metadataId: 'plain-lamp', x: 200, y: 300, properties: {} },
        ] as never,
        wires: [
          wire('w1', ['grounded', 'A'], [id, '4']),
          wire('w2', ['grounded', 'C'], [id, 'GND']),
          wire('w3', ['floating', 'A'], [id, '4']),
        ] as never,
      });
      sim().setActiveBoardId(id);
      await mount();
      await act(async () => store.getBoardPinManager(id)!.triggerPinChange(4, true));
      const state = (part: string) =>
        sim().components.find((c) => c.id === part)!.properties.state;
      // One wire is no circuit: a part with no ground stays dark.
      expect(state('floating'), id).toBe(false);
      lit[id] = state('grounded');
      await act(async () => root.unmount());
      host.remove();
      store.getBoardPinManager(id)!.triggerPinChange(4, false);
    }
    await mount();
    expect(lit).toEqual({ [KIND]: true, [COPY]: true, [MINTED]: true });
  });

  it('a press reaches whichever board of the project the button is wired to', async () => {
    const ids = placeThree();
    const sent: Record<string, Array<[number, boolean]>> = {};
    for (const id of ids) {
      sent[id] = [];
      // The canvas forwards to a board whose inputs the circuit does not drive.
      (store.getBoardSimulator(id) as { spiceDrivenInputs?: boolean }).spiceDrivenInputs = false;
      store.getEsp32Bridge(id)!.sendPinEvent = (pin: number, level: boolean) => {
        sent[id].push([pin, level]);
      };
    }
    store.useSimulatorStore.setState({
      components: ids.map((_, i) => ({
        id: `button-${i}`,
        metadataId: 'plain-button',
        x: 100 + 200 * i,
        y: 300,
        properties: {},
      })) as never,
      wires: ids.flatMap((id, i) => [
        wire(`p${i}`, [`button-${i}`, '1.l'], [id, '5']),
        wire(`g${i}`, [`button-${i}`, '2.l'], [id, 'GND']),
      ]) as never,
    });
    vi.useFakeTimers();
    try {
      await mount();
      // The canvas gives the element time to render before it listens.
      await act(async () => {
        await vi.advanceTimersByTimeAsync(2000);
      });
      ids.forEach((_, i) => {
        const el = document.getElementById(`button-${i}`)!;
        el.dispatchEvent(new CustomEvent('button-press'));
        el.dispatchEvent(new CustomEvent('button-release'));
      });
    } finally {
      vi.useRealTimers();
    }
    const both = [
      [5, true],
      [5, false],
    ];
    expect(sent).toEqual({ [KIND]: both, [COPY]: both, [MINTED]: both });
  });
});

describe('loading an example', () => {
  const example = (boardType: string, boardId: string): ExampleProject =>
    ({
      id: 'second-overlay-board',
      title: 'Second overlay board',
      description: '',
      category: 'basics',
      difficulty: 'beginner',
      boardType,
      code: 'void setup() {}\nvoid loop() {}\n',
      components: [{ type: 'plain-lamp', id: 'lamp', x: 0, y: 300, properties: {} }],
      wires: [
        {
          id: 'w1',
          start: { componentId: 'lamp', pinName: 'A' },
          end: { componentId: boardId, pinName: '4' },
          color: 'green',
        },
        {
          id: 'w2',
          start: { componentId: boardId, pinName: 'GND' },
          end: { componentId: 'lamp', pinName: 'C' },
          color: 'black',
        },
      ],
    }) as unknown as ExampleProject;

  /** The far end of every wire of the lamp, once the example is loaded. */
  const wiredTo = async (ex: ExampleProject) => {
    const { loadExample } = await import('../utils/loadExample');
    await loadExample(ex);
    return sim().wires.map((w) =>
      w.start.componentId === 'lamp' ? w.end.componentId : w.start.componentId,
    );
  };

  it('the wires reach the one board it brings, whichever copy they name', async () => {
    expect(await wiredTo(example(KIND, KIND))).toEqual([KIND, KIND]);
    expect(sim().boards.map((b) => b.id)).toEqual([KIND]);
    expect(await wiredTo(example(KIND, COPY))).toEqual([KIND, KIND]);
    expect(sim().boards.map((b) => b.id)).toEqual([KIND]);
  });

  it('also when the overlay has not registered the board yet, as on a direct link', async () => {
    const late = 'acme-late-s3';
    expect(isBoardComponent(late)).toBe(false);
    expect(await wiredTo(example(late, late))).toEqual([late, late]);
    expect(await wiredTo(example(late, `${late}-2`))).toEqual([late, late]);
  });

  it('a wire to a part is left on that part', async () => {
    // A name that starts like the board's and is a part of the circuit.
    const ex = example(KIND, `${KIND}-led`);
    expect(await wiredTo(ex)).toEqual([`${KIND}-led`, `${KIND}-led`]);
  });

  it('an example with two boards of the kind keeps each wire on its own board', async () => {
    const ex = {
      ...example(KIND, COPY),
      boards: [
        { boardKind: KIND, x: 0, y: 0, code: 'void setup() {}\nvoid loop() {}\n' },
        { boardKind: KIND, x: 200, y: 0, code: 'void setup() {}\nvoid loop() {}\n' },
      ],
    } as unknown as ExampleProject;
    expect(await wiredTo(ex)).toEqual([COPY, COPY]);
    expect(sim().boards.map((b) => b.id)).toEqual([KIND, COPY]);
  });
});
