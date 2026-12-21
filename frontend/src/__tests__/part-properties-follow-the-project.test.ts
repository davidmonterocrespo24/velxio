// @vitest-environment jsdom
/**
 * A part on the canvas shows what its project says, also when a key leaves
 * the properties; the Part Inspector's read-only rows show the part's own
 * values.
 *
 * Parts are keyed by id, so a project loaded over one with a part of the same
 * id reuses its element. The canvas handed the element the keys the new
 * project has and never touched the others: a custom chip loaded over one
 * drawn as a breakout stayed a breakout, its pins where the classic layout
 * does not put them, while its project (no layout) said classic. A key that
 * leaves the properties now puts the part's declared default back.
 *
 * The inspector listed a part's remaining read-only fields with the
 * catalogue's defaults: a chip named "24C01 EEPROM" read "My Chip".
 */
import { describe, it, expect, beforeAll, beforeEach, afterEach, vi } from 'vitest';
import { createElement, act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import metadata from '../../public/components-metadata.json';
import { DynamicComponent } from '../components/DynamicComponent';
import { PartInspectorDialog } from '../components/simulator/PartInspectorDialog';
import { useSimulatorStore } from '../store/useSimulatorStore';
import type { ComponentMetadata } from '../types/component-metadata';
import { registerSensorUpdate, unregisterSensorUpdate } from '../simulation/SensorUpdateRegistry';
import '../velxio-elements/custom-chip-element';

// The registry fetches its catalogue as its module is imported, and the
// canvas imports it: answer that fetch with the real file before any import.
await vi.hoisted(async () => {
  const { readFileSync } = await import('node:fs');
  const { resolve } = await import('node:path');
  const text = readFileSync(resolve(process.cwd(), 'public/components-metadata.json'), 'utf-8');
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async (url: unknown, init?: unknown) =>
    String(url).endsWith('/components-metadata.json')
      ? ({ ok: true, json: async () => JSON.parse(text) } as Response)
      : realFetch(url as never, init as never)) as typeof fetch;
});

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
(globalThis as { ResizeObserver?: unknown }).ResizeObserver ??= class {
  observe() {}
  unobserve() {}
  disconnect() {}
};

const CATALOGUE = (metadata as { components: ComponentMetadata[] }).components;
const resistor = CATALOGUE.find((c) => c.id === 'resistor')!;
const generator = CATALOGUE.find((c) => c.id === 'signal-generator')!;

let chip: ComponentMetadata;
beforeAll(async () => {
  const registry = (await import('../services/ComponentRegistry')).default;
  await registry.load();
  chip = registry.getById('custom-chip')!;
  expect(chip).toBeDefined();
});

let host: HTMLDivElement;
let root: Root;
beforeEach(() => {
  useSimulatorStore.setState({ components: [], wires: [] } as never);
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
  document.body.innerHTML = '';
  useSimulatorStore.setState({ components: [], wires: [] } as never);
});

const place = (meta: ComponentMetadata, properties: Record<string, unknown>) =>
  act(async () => {
    root.render(createElement(DynamicComponent, { id: 'p1', metadata: meta, properties, x: 0, y: 0 }));
  });

const EEPROM = JSON.stringify({ name: '24C01 EEPROM', pins: ['A0', 'A1', 'A2', 'GND', 'VCC', 'WP', 'SCL', 'SDA'] });

type ChipEl = HTMLElement & { layout: string; pinInfo: Array<{ name: string; x: number; y: number }> };

describe('a key that leaves the properties puts the part default back', () => {
  it('draws a chip loaded over a breakout one of the same id as its project says: classic', async () => {
    await place(chip, { chipName: '24C01 EEPROM', chipJson: EEPROM, layout: 'breakout' });
    const el = host.querySelector('velxio-custom-chip') as ChipEl;
    expect(el.layout).toBe('breakout');
    expect(el.pinInfo.find((p) => p.name === 'VCC')).toMatchObject({ x: 120, y: 8.64 });

    // The next project's chip has the same id and no layout.
    await place(chip, { chipName: '24C01 EEPROM', chipJson: EEPROM });
    expect(host.querySelector('velxio-custom-chip')).toBe(el); // the element was reused
    expect(el.layout).toBe('classic');
    // Where the classic layout puts VCC, and where saved wires were laid to it.
    expect(el.pinInfo.find((p) => p.name === 'VCC')).toMatchObject({ x: 98, y: 14 });
  });

  it('tells the part simulators, as an edit does', async () => {
    // Past the first sync after the mount, which announces every value once:
    // what is heard below is the layout going back, and nothing else.
    await place(chip, { chipName: 'C', chipJson: EEPROM, layout: 'breakout' });
    await place(chip, { chipName: 'C', chipJson: EEPROM, layout: 'breakout' });
    const el = host.querySelector('velxio-custom-chip') as ChipEl;
    const heard: string[] = [];
    el.addEventListener('input', () => heard.push('input'));
    el.addEventListener('change', () => heard.push('change'));
    await place(chip, { chipName: 'C', chipJson: EEPROM });
    expect(heard).toEqual(['input', 'change']);
  });

  it('hands a number that goes back to its default to the running part', async () => {
    await place(generator, { frequency: 5000 });
    await place(generator, { frequency: 5000 });
    const heard: Array<Record<string, number | boolean>> = [];
    registerSensorUpdate('p1', (values) => heard.push(values));
    try {
      await place(generator, {});
      expect(heard).toEqual([{ frequency: 1000 }]);
    } finally {
      unregisterSensorUpdate('p1');
    }
  });

  it('puts the declared default back on any part: a resistor whose value leaves', async () => {
    await place(resistor, { value: '4k7' });
    const el = host.querySelector('wokwi-resistor') as HTMLElement & { value: string };
    expect(el.value).toBe('4700');
    await place(resistor, {});
    expect(el.value).toBe('1000');
  });

  it('leaves a key with no declared default as it is', async () => {
    await place(chip, { chipName: 'C', chipJson: EEPROM, notAField: 'kept' });
    const el = host.querySelector('velxio-custom-chip') as unknown as Record<string, unknown>;
    expect(el.notAField).toBe('kept');
    await place(chip, { chipName: 'C', chipJson: EEPROM });
    expect(el.notAField).toBe('kept');
  });

  it('puts nothing back for a key that is only set to the same value again', async () => {
    // The first sync after the mount announces every value once (the mount
    // sets them without recording them); the renders after it are quiet.
    await place(chip, { chipName: 'C', chipJson: EEPROM, layout: 'breakout' });
    await place(chip, { chipName: 'C', chipJson: EEPROM, layout: 'breakout' });
    const el = host.querySelector('velxio-custom-chip') as ChipEl;
    const heard: string[] = [];
    el.addEventListener('input', () => heard.push('input'));
    await place(chip, { chipName: 'C', chipJson: EEPROM, layout: 'breakout' });
    expect(el.layout).toBe('breakout');
    expect(heard).toEqual([]);
  });
});

describe("the inspector's read-only rows show the part's own values", () => {
  const openInspector = (properties: Record<string, unknown>) =>
    act(async () => {
      root.render(
        createElement(PartInspectorDialog, {
          componentId: 'p1',
          componentMetadata: chip,
          componentProperties: properties,
          position: { x: 0, y: 0 },
          pinInfo: [],
          onClose: () => {},
          onDelete: () => {},
          onPropertyChange: () => {},
        }),
      );
    });
  const row = (label: string) => {
    const rows = [...document.querySelectorAll('.pid-defaults .pid-row')];
    const r = rows.find((x) => x.querySelector('.pid-row-label')?.textContent === label);
    return r?.querySelector('.pid-row-value')?.textContent;
  };

  it("reads a chip's own name, not the catalogue's", async () => {
    await openInspector({ chipName: '24C01 EEPROM', chipJson: EEPROM, layout: 'breakout' });
    expect(row('chipName')).toBe('24C01 EEPROM');
    expect(row('image')).toBe('—');
  });

  it('reads an embedded picture as its type, not as base64', async () => {
    await openInspector({ chipName: 'Sensor', chipJson: EEPROM, image: 'data:image/png;base64,iVBORw0KGgo=' });
    expect(row('image')).toBe('image/png');
    await openInspector({ chipName: 'Sensor', chipJson: EEPROM, image: 'data:image/svg+xml,%3Csvg%3E' });
    expect(row('image')).toBe('image/svg+xml');
  });

  it('reads a value the part has cleared as none, as the board prints none', async () => {
    await openInspector({ chipName: '', chipJson: EEPROM });
    expect(row('chipName')).toBe('—');
  });

  it('falls back to the catalogue default for a field the part does not set', async () => {
    await openInspector({ chipJson: EEPROM });
    expect(row('chipName')).toBe('My Chip');
  });
});
