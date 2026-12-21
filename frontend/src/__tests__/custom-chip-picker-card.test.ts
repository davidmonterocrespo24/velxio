// @vitest-environment jsdom
/**
 * The picker's custom chip cards show the chip a placement gives, fitted to
 * the card.
 *
 * The picker scaled every live preview by a fixed 0.5: the four-pin breakout
 * a new chip is (77 x 27 px) came out a 38 x 13 sliver, and a big saved chip
 * overflowed the card. A chip from My Chips was drawn with its stored values
 * only, which carry no layout (the library predates it), so its card showed
 * the classic chip while the canvas placed a breakout.
 */
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import type { ComponentMetadata } from '../types/component-metadata';
import { isLibraryChip, libraryChipDefaults } from '../utils/savedPartDefaults';

// The registry fetches its catalogue as its module is imported. An empty one
// leaves the entries the registry adds itself, the custom chip among them.
await vi.hoisted(async () => {
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async (url: unknown, init?: unknown) =>
    String(url).endsWith('/components-metadata.json')
      ? ({ ok: true, json: async () => ({ components: [] }) } as Response)
      : realFetch(url as never, init as never)) as typeof fetch;
});

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

// jsdom lays nothing out: give the cards' preview box the size it has in the
// app (a 146 px wide card, 72 px tall).
const CARD = { w: 146, h: 72 };
const sized = (prop: 'clientWidth' | 'clientHeight', value: number) =>
  Object.defineProperty(HTMLElement.prototype, prop, {
    configurable: true,
    get(this: HTMLElement) {
      return this.classList?.contains('component-preview') ? value : 0;
    },
  });

const EEPROM = JSON.stringify({ name: '24C01 EEPROM', pins: ['A0', 'A1', 'A2', 'GND', 'VCC', 'WP', 'SCL', 'SDA'] });
const BIG = JSON.stringify({ name: 'Big', pins: Array.from({ length: 32 }, (_, i) => `P${i}`) });

const libraryChip = (id: string, chipName: string, chipJson: string): ComponentMetadata => ({
  id,
  tagName: 'velxio-custom-chip',
  name: chipName,
  category: 'logic',
  description: 'A chip from My Chips',
  thumbnail: '',
  properties: [],
  defaultValues: { chipName, chipJson },
  pinCount: 0,
  tags: [],
  custom: true,
});

type ChipEl = HTMLElement & { chipName: string; layout: string };

let root: Root;
let cards: Map<string, ChipEl>;

beforeAll(async () => {
  sized('clientWidth', CARD.w);
  sized('clientHeight', CARD.h);
  const registry = (await import('../services/ComponentRegistry')).default;
  await registry.load();
  registry.mergeComponents([
    libraryChip('my-chip-eeprom', '24C01 EEPROM', EEPROM),
    libraryChip('my-chip-big', 'Big', BIG),
  ]);
  const { ComponentPickerModal } = await import('../components/ComponentPickerModal');
  const host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
  await act(async () => {
    root.render(
      createElement(ComponentPickerModal, {
        isOpen: true,
        onClose: () => {},
        onSelectComponent: () => {},
        onSelectBoard: () => {},
      }),
    );
  });
  cards = new Map();
  for (const el of document.querySelectorAll<ChipEl>('.component-preview velxio-custom-chip')) {
    if (!cards.has(el.chipName)) cards.set(el.chipName, el);
  }
});
afterAll(() => {
  act(() => root.unmount());
  document.body.innerHTML = '';
  delete (HTMLElement.prototype as { clientWidth?: number }).clientWidth;
  delete (HTMLElement.prototype as { clientHeight?: number }).clientHeight;
});

const scaleOf = (el: HTMLElement) => Number(/scale\(([\d.]+)\)/.exec(el.style.transform)?.[1]);
const drawn = (el: HTMLElement) => {
  const s = scaleOf(el);
  return [parseFloat(el.style.width) * s, parseFloat(el.style.height) * s];
};

describe('custom chip cards in the picker', () => {
  it('draws a new chip as the breakout it is placed as, fitted to the card', () => {
    const fresh = cards.get('My Chip')!;
    expect(fresh).toBeDefined();
    expect(fresh.layout).toBe('breakout');
    expect(scaleOf(fresh)).toBeCloseTo(1.3, 5);
    const [w, h] = drawn(fresh);
    expect(w).toBeLessThanOrEqual(CARD.w - 12);
    expect(h).toBeLessThanOrEqual(CARD.h - 8);
    // No longer the 0.5 sliver: most of the card's width.
    expect(w).toBeGreaterThan(CARD.w / 2);
  });

  it('draws a chip from My Chips with the values it is placed with: a breakout', () => {
    const lib = cards.get('24C01 EEPROM')!;
    expect(lib).toBeDefined();
    expect(lib.layout).toBe('breakout');
  });

  it('shrinks a big chip until it fits the card', () => {
    const big = cards.get('Big')!;
    expect(big).toBeDefined();
    expect(scaleOf(big)).toBeLessThan(1);
    const [w, h] = drawn(big);
    expect(w).toBeLessThanOrEqual(CARD.w - 12 + 1e-9);
    expect(h).toBeLessThanOrEqual(CARD.h - 8 + 1e-9);
  });
});

describe('the values a chip from My Chips is placed with', () => {
  const fresh = { defaultValues: { chipName: 'My Chip', chipJson: '{}', layout: 'breakout' } };

  it("lays the chip's own values over a fresh chip's", () => {
    const own = { defaultValues: { chipName: '24C01 EEPROM', chipJson: EEPROM } };
    expect(libraryChipDefaults(own, fresh)).toEqual({ chipName: '24C01 EEPROM', chipJson: EEPROM, layout: 'breakout' });
  });

  it('keeps a layout the chip stores', () => {
    const own = { defaultValues: { chipName: 'C', layout: 'classic' } };
    expect(libraryChipDefaults(own, fresh).layout).toBe('classic');
  });

  it('works without the fresh chip (registry not loaded)', () => {
    expect(libraryChipDefaults({ defaultValues: { chipName: 'C' } }, undefined)).toEqual({ chipName: 'C' });
  });

  it('knows a My Chips entry from the custom chip and from other parts', () => {
    expect(isLibraryChip({ custom: true, tagName: 'velxio-custom-chip' })).toBe(true);
    expect(isLibraryChip({ tagName: 'velxio-custom-chip' })).toBe(false);
    expect(isLibraryChip({ custom: true, tagName: 'wokwi-led' })).toBe(false);
  });
});
