// @vitest-environment jsdom
/**
 * The <head> of a page: its title and description are in the language of its
 * address when an overlay has them (lib/seoText.ts), in English when nobody
 * does, and the structured data a page came prerendered with is replaced by
 * what the live page shows.
 */
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import '../i18n';
import { installSeoText, seoTextChanged } from '../lib/seoText';
import { useSEO, type SEOMeta } from '../utils/useSEO';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const EDITOR: SEOMeta = { title: 'Editor', description: 'The editor', url: 'https://velxio.dev/editor' };
const EDITOR_ES = { title: 'Editor en español', description: 'El editor' };

let root: Root | null = null;

function Page(props: SEOMeta) {
  useSEO(props);
  return null;
}

function open(address: string, seo: SEOMeta) {
  window.history.replaceState(null, '', address);
  root ??= createRoot(document.createElement('div'));
  act(() => root!.render(createElement(Page, seo)));
}

const content = (name: string) =>
  document.querySelector(`meta[name="${name}"], meta[property="${name}"]`)?.getAttribute('content');
const pageData = () => [...document.querySelectorAll('script[type="application/ld+json"]')].map((s) => JSON.parse(s.textContent!));

beforeEach(() => {
  document.head.innerHTML = `<title>Velxio</title><meta name="description" content="site">
    <meta property="og:title" content="site"><meta property="og:description" content="site">`;
  installSeoText((path, locale) => (path === '/editor' && locale === 'es' ? EDITOR_ES : null));
});

afterEach(() => {
  act(() => root?.unmount());
  root = null;
  installSeoText(() => null);
});

describe('the title and the description', () => {
  it('are in the language of the address', () => {
    open('/es/editor/', EDITOR);
    expect(document.title).toBe(EDITOR_ES.title);
    expect(content('description')).toBe(EDITOR_ES.description);
    expect(content('og:title')).toBe(EDITOR_ES.title);
    expect(content('og:description')).toBe(EDITOR_ES.description);
  });

  it('are the English ones with no language in the address, and in a language nobody wrote', () => {
    for (const address of ['/editor/', '/de/editor/']) {
      open(address, EDITOR);
      expect(document.title).toBe(EDITOR.title);
      expect(content('description')).toBe(EDITOR.description);
    }
  });

  it('follow a source that is installed, and the texts it gets, after the page is on screen', () => {
    // A page of the app is up before an overlay is: nobody has its Spanish title yet.
    installSeoText(() => null);
    open('/es/editor/', EDITOR);
    expect(document.title).toBe(EDITOR.title);

    // The overlay installs its source; the Spanish texts are still on their way.
    const texts: Record<string, typeof EDITOR_ES | undefined> = {};
    act(() => installSeoText((path, locale) => texts[`${locale}${path}`]));
    expect(document.title).toBe(EDITOR.title);

    texts['es/editor'] = EDITOR_ES;
    act(() => seoTextChanged());
    expect(document.title).toBe(EDITOR_ES.title);
    expect(content('description')).toBe(EDITOR_ES.description);
    expect(content('og:title')).toBe(EDITOR_ES.title);
  });

  it('are the ones given for a page that exists in one language: an example, a project', () => {
    installSeoText(() => ({ title: 'not this one', description: 'nor this' }));
    open('/es/examples/blink/', { title: 'Blink', description: 'An LED', url: 'https://velxio.dev/examples/blink' });
    expect(document.title).toBe('Blink');
  });
});

describe('the structured data', () => {
  it('replaces the copy of the prerendered page, follows the page and leaves with it', () => {
    document.head.insertAdjacentHTML('beforeend', '<script type="application/ld+json" data-seo-page="1">{"from":"prerender"}</script>');
    open('/editor/', { ...EDITOR, jsonLd: { from: 'page' } });
    expect(pageData()).toEqual([[{ from: 'page' }]]);

    open('/editor/', { ...EDITOR, jsonLd: { from: 'page, translated' } });
    expect(pageData()).toEqual([[{ from: 'page, translated' }]]);

    open('/editor/', EDITOR);
    expect(pageData()).toEqual([]);
  });
});
