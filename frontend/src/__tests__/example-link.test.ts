// @vitest-environment jsdom
/**
 * The gallery's cards link to the example pages (components/examples/
 * ExampleLink.tsx). They were a click handler on a <div>: a crawler found no
 * way from the gallery to any example, and nobody could open one in a new tab.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, createElement as h, Fragment, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { MemoryRouter, useLocation } from 'react-router-dom';
import '../i18n';
import { ExampleLink } from '../components/examples/ExampleLink';
import { ExamplesGallery } from '../components/examples/ExamplesGallery';
import { exampleProjects } from '../data/examples';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root | null = null;
let host: HTMLElement | null = null;
afterEach(() => {
  if (root) act(() => root!.unmount());
  host?.remove();
  root = null;
  host = null;
});

function mount(node: ReactNode, path = '/examples'): HTMLElement {
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
  act(() => root!.render(h(MemoryRouter, { initialEntries: [path] }, node)));
  return host;
}

/** Click `el`; says whether the browser was left to follow the link. */
function click(el: Element, init: MouseEventInit = {}): boolean {
  const ev = new MouseEvent('click', { bubbles: true, cancelable: true, button: 0, ...init });
  act(() => void el.dispatchEvent(ev));
  return !ev.defaultPrevented;
}

const Where = () => h('output', null, useLocation().pathname);

describe('the gallery card', () => {
  it('links its title to the example page, and a plain click still opens the simulator once', () => {
    const onLoad = vi.fn();
    const el = mount(h(ExamplesGallery, { onLoadExample: onLoad }));
    const links = [...el.querySelectorAll<HTMLAnchorElement>('.example-title a')];
    expect(links.length).toBeGreaterThan(50);
    const ids = new Set(exampleProjects.map((e) => e.id));
    for (const a of links) {
      const m = /^\/examples\/([^/]+)\/$/.exec(a.getAttribute('href')!);
      expect(ids.has(m?.[1] ?? ''), a.getAttribute('href')!).toBe(true);
    }
    expect(click(links[0])).toBe(false);
    expect(onLoad).toHaveBeenCalledTimes(1);
    expect(`/examples/${onLoad.mock.calls[0][0].id}/`).toBe(links[0].getAttribute('href'));
  });

  it('leaves a click for a new tab to the browser', () => {
    const onLoad = vi.fn();
    const el = mount(h(ExamplesGallery, { onLoadExample: onLoad }));
    const a = el.querySelector('.example-title a')!;
    expect(click(a, { ctrlKey: true })).toBe(true);
    expect(click(a, { metaKey: true })).toBe(true);
    expect(onLoad).not.toHaveBeenCalled();
  });
});

describe('a link between example pages', () => {
  it('has one address for every language and keeps the visitor in theirs', () => {
    const el = mount(
      h(Fragment, null, h(ExampleLink, { id: 'blink-led', children: 'Blink' }), h(Where)),
      '/es/examples/rgb-led',
    );
    const a = el.querySelector('a')!;
    expect(a.getAttribute('href')).toBe('/examples/blink-led/');
    expect(click(a)).toBe(false);
    expect(el.querySelector('output')!.textContent).toBe('/es/examples/blink-led/');
  });
});
