// @vitest-environment jsdom
/**
 * A project the editor did not write opens (velxio/velxio-prod#630).
 *
 * Any program can save a project through the API. Some wrote their parts the
 * way a Wokwi diagram has them, with a `type` and no `metadataId`: reading the
 * missing name while drawing threw, and the whole page was black.
 */
import { afterEach, describe, expect, it } from 'vitest';
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
(globalThis as { ResizeObserver?: unknown }).ResizeObserver ??= class {
  observe() {}
  unobserve() {}
  disconnect() {}
};
const META_TEXT = readFileSync(resolve(process.cwd(), 'public/components-metadata.json'), 'utf-8');
const realFetch = globalThis.fetch;
globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) =>
  String(input).endsWith('/components-metadata.json')
    ? new Response(META_TEXT, { status: 200, headers: { 'content-type': 'application/json' } })
    : realFetch(input, init)) as typeof fetch;

const { SimulatorCanvas } = await import('../components/simulator/SimulatorCanvas');
const { useEditorStore } = await import('../store/useEditorStore');
const { useSimulatorStore } = await import('../store/useSimulatorStore');
const { buildLoadPayload } = await import('../pages/ProjectByIdPage');
const { buildSavePayload } = await import('../utils/projectPayload');
const { toOurFormat } = await import('../utils/savedProject');
const { calculatePinPosition } = await import('../utils/pinPositionCalculator');
const registry = (await import('../services/ComponentRegistry')).default;
await registry.loadPromise;

/** What the server answers for a saved project. */
function saved(over: {
  boards?: unknown;
  components?: unknown;
  wires?: unknown;
  board_type?: string;
}) {
  const board_type = over.board_type ?? 'arduino-uno';
  return {
    board_type,
    code: '// mine',
    files: [],
    file_groups: [
      { groupId: `group-${board_type}`, files: [{ name: 'sketch.ino', content: '// mine' }] },
    ],
    boards_json: JSON.stringify(over.boards ?? []),
    components_json: JSON.stringify(over.components ?? []),
    wires_json: JSON.stringify(over.wires ?? []),
  };
}

let host: HTMLDivElement | null = null;
let root: Root | null = null;

const after = (ms: number) =>
  act(async () => void (await new Promise((done) => setTimeout(done, ms))));

/** Opens it as the project page does, and draws the canvas. */
async function open(project: ReturnType<typeof saved>) {
  useSimulatorStore.getState().loadProjectState(buildLoadPayload(project));
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
  await act(async () => root!.render(createElement(SimulatorCanvas)));
  // The wires find their pins on the next frame.
  await after(50);
}

afterEach(async () => {
  await act(async () => root?.unmount());
  host?.remove();
  host = root = null;
  const s = useSimulatorStore.getState();
  useSimulatorStore.setState({ components: [], wires: [] });
  for (const id of s.boards.map((b) => b.id)) s.removeBoard(id);
});

const drawn = () =>
  [...host!.querySelectorAll('[data-component-id]')].map((el) =>
    el.getAttribute('data-component-id'),
  );
const parts = () => useSimulatorStore.getState().components;
const boards = () =>
  useSimulatorStore.getState().boards.map(({ id, boardKind, x, y }) => ({ id, boardKind, x, y }));
const wires = () =>
  useSimulatorStore
    .getState()
    .wires.map((w) => [
      `${w.start.componentId}:${w.start.pinName}`,
      `${w.end.componentId}:${w.end.pinName}`,
      w.color,
    ]);

/** Where the canvas draws the pin that an end of a wire names. */
const pinOf = (end: { componentId: string; pinName: string }) => {
  const { components, boards } = useSimulatorStore.getState();
  const part = components.find((c) => c.id === end.componentId);
  const at = part
    ? { x: part.x + 6, y: part.y + 6 }
    : boards.find((b) => b.id === end.componentId)!;
  return calculatePinPosition(end.componentId, end.pinName, at.x, at.y);
};
/** Every wire goes from the pin it names to the other one. */
const expectOnTheirPins = () => {
  for (const w of useSimulatorStore.getState().wires) {
    for (const end of [w.start, w.end]) {
      expect(pinOf(end)).toEqual({ x: expect.any(Number), y: expect.any(Number) });
      expect(end).toMatchObject(pinOf(end)!);
    }
  }
};

const LAMP = { id: 'lamp', metadataId: 'led', x: 300, y: 80, properties: { color: 'red' } };
const UNO = { id: 'arduino-uno', boardKind: 'arduino-uno', x: 40, y: 60 };
/** A wire of ours, from the Uno to the lamp. */
const wire = (over: Record<string, unknown> = {}) => ({
  id: 'a',
  start: { componentId: 'arduino-uno', pinName: '13', x: 0, y: 0 },
  end: { componentId: 'lamp', pinName: 'A', x: 0, y: 0 },
  waypoints: [],
  color: '#ff0000',
  ...over,
});

describe('a project in the shape of a Wokwi diagram', () => {
  const DIMMER = saved({
    boards: [{ id: 'arduino-uno', kind: 'arduino-uno' }],
    components: [
      { type: 'wokwi-arduino-uno', id: 'mcu', top: 200, left: 60, attrs: [] },
      { type: 'wokwi-potentiometer', id: 'knob', top: 40, left: 90, attrs: { value: '512' } },
      { type: 'wokwi-led', id: 'lamp', top: 30, left: 420, rotate: 90, attrs: { color: 'white' } },
    ],
    wires: [
      { id: 'a', s: ['mcu', 'A0'], e: ['knob', 'SIG'], c: 'green', wp: [] },
      { id: 'b', s: ['lamp', 'A'], e: ['mcu', '9'], c: '#FF8800', wp: [{ x: 400, y: 180 }] },
    ],
  });

  it('opens with its board, its sketch and its parts', async () => {
    await open(DIMMER);
    expect(boards()).toMatchObject([{ id: 'arduino-uno', boardKind: 'arduino-uno' }]);
    expect(host!.querySelector('[data-board-id="arduino-uno"]')).not.toBeNull();
    expect(useEditorStore.getState().files.map((f) => f.content)).toEqual(['// mine']);
    expect(drawn()).toEqual(['knob', 'lamp']);
    expect(parts()).toEqual([
      { id: 'knob', metadataId: 'potentiometer', x: 90, y: 40, properties: { value: '512' } },
      {
        id: 'lamp',
        metadataId: 'led',
        x: 420,
        y: 30,
        properties: { color: 'white', rotation: 90 },
      },
    ]);
  });

  it('and with its wires, on the board', async () => {
    await open(DIMMER);
    expect(wires()).toEqual([
      ['arduino-uno:A0', 'knob:SIG', '#00c800'],
      ['lamp:A', 'arduino-uno:9', '#ff8800'],
    ]);
    expect(useSimulatorStore.getState().wires[1].waypoints).toEqual([{ x: 400, y: 180 }]);
    expect(host!.querySelectorAll('[data-wire-id]')).toHaveLength(2);
  });

  it('a wire is on the pin as our part names it', () => {
    const { wires } = toOurFormat(
      buildLoadPayload(
        saved({
          components: [{ type: 'wokwi-ssd1306', id: 'oled', top: 120, left: 420, attrs: {} }, LAMP],
          wires: [{ id: 'a', s: ['lamp', 'C'], e: ['oled', 'SDA'], c: 'blue', wp: [] }],
        }),
      ),
    ) as { wires: Array<{ end: { pinName: string } }> };
    expect(wires[0].end.pinName).toBe('DATA');
  });

  it('a wire keeps its corners, not the directions Wokwi writes there', async () => {
    const wire = (id: string, wp: unknown) => ({ id, s: ['lamp', 'A'], e: ['knob', 'SIG'], wp });
    const read = toOurFormat(
      buildLoadPayload(
        saved({
          components: [LAMP],
          wires: [wire('a', [{ x: 4, y: 5 }]), wire('b', ['v10', 'h-5']), wire('c', undefined)],
        }),
      ),
    ) as { wires: Array<{ waypoints: unknown }> };
    expect(read.wires.map((w) => w.waypoints)).toEqual([[{ x: 4, y: 5 }], [], []]);
  });

  it('saves from then on as any project of ours', async () => {
    await open(DIMMER);
    const now = buildSavePayload();
    const again = buildLoadPayload({ ...DIMMER, ...now } as never);
    expect(toOurFormat(again)).toBe(again);
    expect(now.components_json).not.toMatch(/"type"|"attrs"|"left"/);
    expect(now.wires_json).not.toMatch(/"s"|"wp"/);
  });

  it('a part keeps its place where something filled in ours with nothing', async () => {
    const lamp = { type: 'wokwi-led', id: 'lamp', top: 30, left: 420, attrs: { color: 'white' } };
    await open(saved({ components: [{ ...lamp, metadataId: '', x: 0, y: 0, properties: {} }] }));
    expect(parts()).toEqual([
      { id: 'lamp', metadataId: 'led', x: 420, y: 30, properties: { color: 'white' } },
    ]);
  });

  it('a board only the parts name goes to the boards, where it was, with the sketch', async () => {
    await open(
      saved({
        components: [
          { type: 'wokwi-arduino-mega', id: 'mega', top: 210, left: 70, attrs: {} },
          LAMP,
        ],
        wires: [{ id: 'a', s: ['mega', '13'], e: ['lamp', 'A'], c: 'red', wp: [] }],
      }),
    );
    expect(boards()).toEqual([{ id: 'arduino-mega', boardKind: 'arduino-mega', x: 70, y: 210 }]);
    expect(useEditorStore.getState().files.map((f) => f.content)).toEqual(['// mine']);
    expect(drawn()).toEqual(['lamp']);
    expect(wires()).toEqual([['arduino-mega:13', 'lamp:A', '#ff0000']]);
  });
});

describe('a project whose parts have a type and our places', () => {
  it('opens, and a wire waits for the board it names', async () => {
    await open(
      saved({
        board_type: 'esp32',
        components: [
          { type: 'wokwi-resistor', id: 'r1', x: 200, y: 90, properties: { value: '330' } },
          { type: 'wokwi-led', id: 'lamp', x: 340, y: 80, properties: { color: 'blue' } },
        ],
        wires: [
          {
            id: 'a',
            start: { componentId: 'arduino-uno', pinName: '7' },
            end: { componentId: 'r1', pinName: '1' },
            color: '#e67e22',
          },
          {
            id: 'b',
            start: { componentId: 'r1', pinName: '2' },
            end: { componentId: 'lamp', pinName: 'A' },
            color: '#e67e22',
          },
        ],
      }),
    );
    expect(boards()).toEqual([]);
    expect(drawn()).toEqual(['r1', 'lamp']);
    expect(parts()).toEqual([
      { id: 'r1', metadataId: 'resistor', x: 200, y: 90, properties: { value: '330' } },
      { id: 'lamp', metadataId: 'led', x: 340, y: 80, properties: { color: 'blue' } },
    ]);
    expect(wires()).toEqual([
      ['arduino-uno:7', 'r1:1', '#e67e22'],
      ['r1:2', 'lamp:A', '#e67e22'],
    ]);
    // They add that board, once the canvas has settled: the wire goes to its pin.
    await after(600);
    await act(async () => void useSimulatorStore.getState().addBoard('arduino-uno', 90, 400));
    await after(200);
    expectOnTheirPins();
  });
});

describe('whatever a part is, the project opens', () => {
  const NAMELESS = { id: 'odd', x: 10, y: 10, properties: {} };

  it.each([
    ['nothing at all', null],
    ['a word', 'led'],
    ['an empty object', {}],
    ['a part with no name', NAMELESS],
    ['a part named with a number', { ...NAMELESS, metadataId: 5, type: 7 }],
  ])('%s is left out', async (_what, odd) => {
    await open(saved({ components: [odd, LAMP] }));
    expect(drawn()).toEqual(['lamp']);
    expect(parts()).toEqual([LAMP]);
  });

  it('what is left out takes its wires with it', async () => {
    const from = (componentId: string) =>
      wire({ start: { componentId, pinName: '1', x: 0, y: 0 } });
    await open(saved({ components: [NAMELESS, LAMP], wires: [from('odd'), from('r1'), null, {}] }));
    expect(wires()).toEqual([['r1:1', 'lamp:A', '#ff0000']]);
  });

  it.each([
    ['no place', { x: undefined, y: undefined }, { x: 0, y: 0 }],
    ['its place written as text', { x: '300', y: '80' }, {}],
    ['a number for an id', { id: 5 }, { id: '5' }],
    ['no id', { id: undefined }, { id: 'led-1' }],
  ])('a part with %s is drawn, with its wire', async (_what, odd, read) => {
    const end = { componentId: 'id' in odd ? (odd.id ?? 'led-1') : 'lamp', pinName: 'A' };
    await open(saved({ boards: [UNO], components: [{ ...LAMP, ...odd }], wires: [wire({ end })] }));
    expect(parts()).toEqual([{ ...LAMP, ...read }]);
    expect(drawn()).toEqual([parts()[0].id]);
    expect(wires()).toHaveLength(1);
    expectOnTheirPins();
  });

  it('a part with a name and no properties is drawn', async () => {
    await open(saved({ components: [{ id: 'lamp', metadataId: 'led', x: 300, y: 80 }] }));
    expect(drawn()).toEqual(['lamp']);
    expect(parts()).toEqual([{ ...LAMP, properties: {} }]);
  });

  it('a part of a name we do not have stays in the project', async () => {
    await open(
      saved({ components: [{ type: 'wokwi-flux-capacitor', id: 'flux', left: 9, top: 8 }, LAMP] }),
    );
    expect(drawn()).toEqual(['lamp']);
    expect(parts()[0]).toEqual({
      id: 'flux',
      metadataId: 'flux-capacitor',
      x: 9,
      y: 8,
      properties: {},
    });
  });

  it('a board that says `kind` is that board', async () => {
    await open(
      saved({ boards: [{ id: 'main', kind: 'arduino-nano', x: 30, y: 40 }], components: [LAMP] }),
    );
    expect(boards()).toEqual([{ id: 'main', boardKind: 'arduino-nano', x: 30, y: 40 }]);
    expect(drawn()).toEqual(['lamp']);
  });

  it.each([
    ['a number for an id', { id: 7 }, { id: '7' }],
    ['a number for a name', { name: 7 }, {}],
    ['its place written as text', { x: '40', y: '60' }, {}],
  ])('a board with %s is drawn, with its wire', async (_what, odd, read) => {
    const board = { ...UNO, ...odd };
    const start = { componentId: board.id, pinName: '13' };
    await open(saved({ boards: [board], components: [LAMP], wires: [wire({ start })] }));
    expect(boards()).toEqual([{ ...UNO, ...read }]);
    expect(useEditorStore.getState().files.map((f) => f.content)).toEqual(['// mine']);
    expect(wires()).toEqual([[`${board.id}:13`, 'lamp:A', '#ff0000']]);
    expectOnTheirPins();
  });

  it('a board with no kind is left out', async () => {
    await open(saved({ boards: [{ id: 'arduino-uno' }], components: [LAMP] }));
    expect(boards()).toEqual([]);
    expect(drawn()).toEqual(['lamp']);
  });

  it('the catalogue has no part for no name', () => {
    expect(registry.getById(undefined as never)).toBeUndefined();
    expect(registry.getById(5 as never)).toBeUndefined();
    expect(registry.getById('wokwi-led')?.id).toBe('led');
  });
});

describe('whatever a wire is, the project opens', () => {
  const GOOD = wire({ id: 'good' });

  it.each([
    ['no id', { id: undefined }],
    ['a number for an id', { id: 5 }],
    ['a corner that is null', { waypoints: [null, { x: 5, y: 6 }] }],
    ['a corner with no place', { waypoints: [{ x: 5, y: null }, {}] }],
    ['a word for its corners', { waypoints: 'v10' }],
    ['a pin written as a number', { start: { componentId: 'arduino-uno', pinName: 13 } }],
  ])('one with %s is drawn', async (_what, odd) => {
    await open(saved({ boards: [UNO], components: [LAMP], wires: [wire(odd), GOOD] }));
    const both = useSimulatorStore.getState().wires;
    expect(both.map((w) => w.id)).toEqual(['id' in odd ? 'wire-1' : 'a', 'good']);
    expect(host!.querySelectorAll('[data-wire-id]')).toHaveLength(2);
    expect(host!.innerHTML).not.toContain('NaN');
    expect(wires()[0]).toEqual(wires()[1]);
    expectOnTheirPins();
  });

  it.each([
    ['no pin', { end: { componentId: 'lamp' } }],
    ['nothing for a part', { end: { componentId: null, pinName: 'A' } }],
    ['nothing at all', { end: null }],
  ])('one with %s at an end is left out, and the others are on their pins', async (_what, odd) => {
    await open(saved({ boards: [UNO], components: [LAMP], wires: [wire(odd), GOOD] }));
    expect(useSimulatorStore.getState().wires.map((w) => w.id)).toEqual(['good']);
    expectOnTheirPins();
  });

  it('one of ours keeps what else it says, and an end with no place has the one to be found', () => {
    const own = { waypoints: [{ x: 5, y: 6 }], color: 'green', autoRouted: true, bb: true };
    const start = { componentId: 'arduino-uno', pinName: '13' };
    const { wires } = toOurFormat(
      buildLoadPayload(saved({ components: [LAMP], wires: [wire({ ...own, id: null, start })] })),
    );
    expect(wires).toEqual([wire({ ...own, id: 'wire-1', start: { ...start, x: 0, y: 0 } })]);
  });
});

describe('a project of ours', () => {
  it('comes out as it went in', async () => {
    const OURS = saved({
      boards: [UNO],
      components: [
        LAMP,
        { id: 'r1', metadataId: 'wokwi-resistor', x: 300, y: 200, properties: { rotation: '90' } },
        { id: 'flux', metadataId: 'flux-capacitor', x: 1, y: 2, properties: {}, note: 'kept' },
      ],
      wires: [
        {
          id: 'a',
          start: { componentId: 'gone', pinName: '7', x: 1, y: 2 },
          end: { componentId: 'r1', pinName: '1', x: 3, y: 4 },
          waypoints: [],
          color: 'green',
        },
        // As the oldest ones are: no corners.
        wire({ id: 'old', waypoints: undefined }),
      ],
    });
    const payload = buildLoadPayload(OURS);
    expect(toOurFormat(payload)).toBe(payload);
    await open(OURS);
    expect(buildSavePayload().components_json).toBe(OURS.components_json);
    expect(wires()).toEqual([
      ['gone:7', 'r1:1', 'green'],
      ['arduino-uno:13', 'lamp:A', '#ff0000'],
    ]);
  });
});
