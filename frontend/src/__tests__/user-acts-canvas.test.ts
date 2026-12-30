// @vitest-environment jsdom
/**
 * The three places of the canvas that ask an overlay's way for the acts of a user
 * (simulation/parts/userActs.ts): a part's attachment and the drawing that is
 * written from the project (DynamicComponent), and the panel of a sensor
 * (SensorControlPanel).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { DynamicComponent } from '../components/DynamicComponent';
import { SensorControlPanel } from '../components/simulator/SensorControlPanel';
import { PartSimulationRegistry } from '../simulation/parts/PartSimulationRegistry';
import { installUserActs, type UserActs } from '../simulation/parts/userActs';
import { registerSensorControls } from '../simulation/sensorControlConfig';
import { registerSensorUpdate, unregisterSensorUpdate } from '../simulation/SensorUpdateRegistry';
import { useSimulatorStore } from '../store/useSimulatorStore';
import type { ComponentMetadata } from '../types/component-metadata';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const TAG = 'test-user-acts-part';
customElements.define(TAG, class extends HTMLElement {});
const META = { id: TAG, tagName: TAG, name: TAG, category: 'input', thumbnail: '', properties: [], defaultValues: {}, pinCount: 0, tags: [] } as unknown as ComponentMetadata;
const detach = vi.fn();
const logic = { attachEvents: vi.fn(() => detach) };
PartSimulationRegistry.register(TAG, logic);
registerSensorControls({
  [TAG]: {
    title: 'Test',
    controls: [
      { type: 'slider', key: 'distance', label: 'Distance', min: 0, max: 400, step: 1, unit: 'cm', defaultValue: 10 },
      { type: 'button', key: 'trigger', label: 'Trigger' },
    ],
    defaultValues: { distance: 10 },
  },
});

let root: Root;
let host: HTMLDivElement;
const own = {
  attach: vi.fn<UserActs['attach']>(),
  act: vi.fn<UserActs['act']>(),
  ahead: vi.fn<UserActs['ahead']>(() => false),
  after: vi.fn<UserActs['after']>(),
  every: vi.fn<UserActs['every']>(),
};

beforeEach(() => {
  vi.clearAllMocks();
  useSimulatorStore.getState().setComponents([{ id: 'p', metadataId: TAG, x: 0, y: 0, properties: { value: 0 } }] as never);
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
  installUserActs(null);
  useSimulatorStore.getState().setComponents([]);
});

describe('a sensor with its panel open', () => {
  const told: unknown[] = [];
  const open = (): void => act(() => root.render(createElement(SensorControlPanel, { componentId: 'p', metadataId: TAG, sensorName: 'Test', onClose: () => {} })));
  const drag = (to: number): void =>
    act(() => {
      const slider = host.querySelector('input[type=range]') as HTMLInputElement;
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(slider, String(to));
      slider.dispatchEvent(new Event('input', { bubbles: true }));
    });
  const press = (): void => act(() => (host.querySelector('.sensor-trigger-button') as HTMLElement).click());

  beforeEach(() => {
    registerSensorUpdate('p', (values) => void told.push(values));
    open();
    told.length = 0;
  });
  afterEach(() => unregisterSensorUpdate('p'));

  it('is told at once where its slider is and that its button was pressed', () => {
    drag(120);
    press();
    expect(told).toEqual([{ distance: 120 }, { trigger: true }]);
  });

  it('is told by the overlay when it is time, and the slider is where the hand has it', () => {
    installUserActs(own);
    drag(120);
    drag(130);
    press();
    expect(told).toEqual([]);
    expect((host.querySelector('input[type=range]') as HTMLInputElement).value).toBe('130');
    // A slider that is dragged is told from a button by its name.
    expect(own.act.mock.calls.map(([id, , slider]) => [id, slider])).toEqual([['p', 'distance'], ['p', 'distance'], ['p', undefined]]);
    for (const [, run] of own.act.mock.calls) run();
    expect(told).toEqual([{ distance: 120 }, { distance: 130 }, { trigger: true }]);
  });
});

describe('a part on the canvas', () => {
  const show = (properties: Record<string, unknown>): Promise<void> =>
    act(async () => root.render(createElement(DynamicComponent, { id: 'p', metadata: META, properties, x: 0, y: 0 })));
  const drawn = (): Record<string, unknown> => document.getElementById('p') as never;
  /** Parts are attached a moment after they are there. */
  const settle = (): Promise<void> => act(async () => void (await new Promise((done) => setTimeout(done, 200))));

  it('is attached and detached by the overlay, which is told which board its wires reach', async () => {
    const off = vi.fn();
    own.attach.mockReturnValue(off);
    installUserActs(own);
    await show({ value: 0 });
    await settle();
    expect(logic.attachEvents).not.toHaveBeenCalled();
    const [board, its, part] = own.attach.mock.calls.at(-1)!;
    expect([board, its, part[0], part[3]]).toEqual([null, logic, drawn(), 'p']);
    off.mockClear();
    act(() => root.unmount());
    expect(off).toHaveBeenCalledTimes(1);
    root = createRoot(host);
  });

  it('is written from the project, but not where the overlay says that the hand is ahead of it', async () => {
    own.attach.mockReturnValue(() => {});
    installUserActs(own);
    await show({ value: 1, color: 'red' });
    expect([drawn().value, drawn().color]).toEqual([1, 'red']);
    own.ahead.mockImplementation((id, property) => id === 'p' && property === 'value');
    await show({ value: 2, color: 'blue' });
    expect([drawn().value, drawn().color]).toEqual([1, 'blue']);
    own.ahead.mockReturnValue(false);
    await show({ value: 3, color: 'blue' });
    expect(drawn().value).toBe(3);
  });
});
