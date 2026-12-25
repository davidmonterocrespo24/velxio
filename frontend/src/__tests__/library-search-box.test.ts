// @vitest-environment jsdom
/**
 * The library box shows what was found for the words that are in it.
 *
 * It asks the server at each pause of whoever types, and an answer for the
 * words of before can come last: the box said "servo" over what "ser" had
 * found, and nothing put it right until the next key.
 */
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));

import { LibraryManagerModal } from '../components/simulator/LibraryManagerModal';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

/** How long the server takes for each word, in ms, and the words it fails for. */
let takes: Record<string, number>;
let fails: string[];
let host: HTMLElement;
let root: Root;

const wait = (ms: number) =>
  act(async () => {
    await vi.advanceTimersByTimeAsync(ms);
  });
const names = () => [...document.querySelectorAll('.lib-item-name')].map((n) => n.textContent);

async function type(text: string) {
  const box = document.querySelector('.lib-search-bar input') as HTMLInputElement;
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(box, text);
    box.dispatchEvent(new Event('input', { bubbles: true }));
  });
}

beforeEach(async () => {
  vi.useFakeTimers();
  takes = {};
  fails = [];
  vi.stubGlobal('fetch', (url: string) => {
    const words = decodeURIComponent(String(url).split('q=')[1] ?? '');
    const found = { name: `found for ${words}`, latest: { version: '1.0.0' }, releases: { '1.0.0': { version: '1.0.0' } } };
    const answer = fails.includes(words)
      ? { ok: false, json: async () => ({ detail: `no answer for ${words}` }) }
      : { ok: true, json: async () => ({ success: true, libraries: String(url).includes('/search') ? [found] : [] }) };
    return new Promise((done) => setTimeout(() => done(answer), takes[words] ?? 0));
  });
  host = document.body.appendChild(document.createElement('div'));
  root = createRoot(host);
  await act(async () => root.render(createElement(LibraryManagerModal, { isOpen: true, onClose: () => {} })));
});

afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

it('an answer for the words of before does not take the place of the one for these', async () => {
  takes = { ser: 2300, servo: 5 };
  await type('ser');
  await wait(600);
  await type('servo');
  await wait(600);
  expect(names()).toEqual(['found for servo']);
  await wait(5000);
  expect(names()).toEqual(['found for servo']);
});

it('nor does its failure', async () => {
  takes = { ser: 2300, servo: 5 };
  fails = ['ser'];
  await type('ser');
  await wait(600);
  await type('servo');
  await wait(5000);
  expect(names()).toEqual(['found for servo']);
  expect(document.body.textContent).not.toContain('no answer for ser');
});

it('the box says so when the search for these words fails', async () => {
  fails = ['servo'];
  await type('servo');
  await wait(600);
  expect(document.body.textContent).toContain('no answer for servo');
});
