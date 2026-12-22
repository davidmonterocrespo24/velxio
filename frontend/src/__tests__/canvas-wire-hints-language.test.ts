// @vitest-environment jsdom
/**
 * What the canvas says while a wire is in the hand, in the language of the
 * page: the banner at the bottom and the list of pins a tap opens. Both were
 * written in the code in English, though the texts existed in the nine
 * languages (2026-12-22).
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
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

const { i18n, loadLocale } = await import('../i18n');
const { SimulatorCanvas } = await import('../components/simulator/SimulatorCanvas');
const { useSimulatorStore } = await import('../store/useSimulatorStore');
const registry = (await import('../services/ComponentRegistry')).default;
await registry.loadPromise;

const store = () => useSimulatorStore.getState();
let host: HTMLDivElement;
let root: Root;

/** One finger, down and up again. jsdom has no TouchEvent to build. */
async function tap(target: Element) {
  document.elementFromPoint = () => target;
  const finger = { clientX: 310, clientY: 90, target };
  await act(async () => {
    for (const type of ['touchstart', 'touchend']) {
      const event = new Event(type, { bubbles: true, cancelable: true });
      target.dispatchEvent(
        Object.assign(event, {
          touches: type === 'touchstart' ? [finger] : [],
          changedTouches: [finger],
        }),
      );
    }
  });
}

/** The line under the name of the part, over its list of pins. */
const listSays = () => document.querySelector('[role="dialog"] span + span')?.textContent;

beforeEach(async () => {
  for (const id of store().boards.map((b) => b.id)) store().removeBoard(id);
  store().setComponents([
    { id: 'led1', metadataId: 'led', x: 300, y: 80, properties: {} },
  ] as never);
  store().setWires([]);
  store().cancelWireCreation();
  store().addBoard('arduino-uno', 700, 400);
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
  await act(async () => root.render(createElement(SimulatorCanvas)));
});

afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  store().cancelWireCreation();
  await i18n.changeLanguage('en');
});

describe('a wire in the hand', () => {
  it.each([
    ['en', 'Tap a pin to connect', 'Cancel', 'Tap a pin to connect:', 'Tap a pin to wire:'],
    [
      'de',
      'Tippen Sie auf einen Pin, um zu verbinden',
      'Abbrechen',
      'Tippen Sie auf einen Pin, um zu verbinden:',
      'Tippen Sie auf einen Pin, um zu verdrahten:',
    ],
    // French leaves a space before the colon, which goes with it.
    [
      'fr',
      'Appuyez sur une broche pour connecter',
      'Annuler',
      'Appuyez sur une broche pour connecter :',
      'Appuyez sur une broche pour câbler :',
    ],
    ['zh-cn', '点击引脚以连接', '取消', '点击引脚以连接:', '点击引脚以连线:'],
  ] as const)('says what to do in %s', async (locale, banner, cancel, toConnect, toWire) => {
    await act(async () => {
      await loadLocale(locale);
      await i18n.changeLanguage(locale);
    });
    await tap(host.querySelector('[data-board-overlay]')!);
    expect(listSays()).toBe(toWire);
    await act(async () => {
      store().startWireCreation({ componentId: 'led1', pinName: 'A', x: 0, y: 0 }, '#00aa00');
    });
    expect(listSays()).toBe(toConnect);
    expect(host.querySelector('.wire-mode-banner span')!.textContent).toBe(banner);
    expect(host.querySelector('.wire-mode-banner button')!.textContent).toBe(cancel);
  });
});
