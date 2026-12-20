// @vitest-environment node
/**
 * The string work of the prerender (scripts/seo-html.mjs): a page's head and
 * body put into the built index.html, and the example pages added to the
 * sitemap. Run on this repo's real template, since what it edits is there.
 */
import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { JSDOM } from 'jsdom';
import {
  addExamplesToSitemap,
  addToHead,
  escapeHtml,
  jsonLdTag,
  linkToPages,
  ownEntryPage,
  replaceRootSeo,
  setPageHead,
  withSlash,
} from '../../scripts/seo-html.mjs';

const TEMPLATE = readFileSync(new URL('../../index.html', import.meta.url), 'utf-8');

const page = {
  title: 'ESP32: 1.3" OLED & "$1" demo | Velxio',
  description: 'Shows <b>"Hello"</b> on a 1.3" display. Costs $& and $1.',
  url: 'https://velxio.dev/examples/esp32-oled',
};
const docOf = (html: string) => new JSDOM(html).window.document;
const meta = (doc: Document, name: string) =>
  doc.querySelector(`meta[name="${name}"], meta[property="${name}"]`)?.getAttribute('content');

describe('setPageHead', () => {
  it('writes the title and description as given, quotes, tags and "$" included', () => {
    const doc = docOf(setPageHead(TEMPLATE, page));
    expect(doc.title).toBe(page.title);
    for (const name of ['description', 'og:description', 'twitter:description']) {
      expect(meta(doc, name), name).toBe(page.description);
    }
    for (const name of ['og:title', 'twitter:title']) expect(meta(doc, name), name).toBe(page.title);
  });

  it('gives the page its own canonical, with the slash the server redirects to', () => {
    const doc = docOf(setPageHead(TEMPLATE, page));
    const links = [...doc.querySelectorAll('link[rel="canonical"]')].map((l) => l.getAttribute('href'));
    expect(links).toEqual(['https://velxio.dev/examples/esp32-oled/']);
    expect(meta(doc, 'og:url')).toBe('https://velxio.dev/examples/esp32-oled/');
    // ...and replaces one that is already there.
    const again = docOf(setPageHead(setPageHead(TEMPLATE, page), { ...page, url: 'https://velxio.dev/editor/' }));
    expect([...again.querySelectorAll('link[rel="canonical"]')].map((l) => l.getAttribute('href'))).toEqual([
      'https://velxio.dev/editor/',
    ]);
  });

  it('puts the page picture with its own size and type, or none', () => {
    const sized = docOf(
      setPageHead(TEMPLATE, { ...page, image: { url: '/api/og/x.png', width: 1200, height: 720, type: 'image/png' } }),
    );
    expect(meta(sized, 'og:image')).toBe('https://velxio.dev/api/og/x.png');
    expect(meta(sized, 'twitter:image')).toBe('https://velxio.dev/api/og/x.png');
    expect(meta(sized, 'og:image:height')).toBe('720');
    const bare = docOf(setPageHead(TEMPLATE, { ...page, image: { url: '/t/x.webp', type: 'image/webp' } }));
    expect(meta(bare, 'og:image')).toBe('https://velxio.dev/t/x.webp');
    expect(meta(bare, 'og:image:type')).toBe('image/webp');
    expect(meta(bare, 'og:image:width')).toBeUndefined();
    // No picture of its own: the template's, untouched.
    expect(meta(docOf(setPageHead(TEMPLATE, page)), 'og:image')).toBe(meta(docOf(TEMPLATE), 'og:image'));
  });

  it('keeps a page out of the index only when asked', () => {
    expect(meta(docOf(setPageHead(TEMPLATE, page)), 'robots')).toMatch(/^index, follow/);
    expect(meta(docOf(setPageHead(TEMPLATE, { ...page, noindex: true })), 'robots')).toBe('noindex, follow');
  });

  it('says the language of a page that is not in English', () => {
    expect(docOf(setPageHead(TEMPLATE, page)).documentElement.lang).toBe('en');
    expect(docOf(setPageHead(TEMPLATE, { ...page, lang: 'pt-BR' })).documentElement.lang).toBe('pt-BR');
  });
});

describe('the body and the rest', () => {
  it('replaces the whole fallback body of the template, text with "$" included', () => {
    const doc = docOf(replaceRootSeo(TEMPLATE, '<h1>Own page</h1><p>$& $1 $$</p>'));
    const bodies = doc.querySelectorAll('#root-seo');
    expect(bodies.length).toBe(1);
    expect(bodies[0].textContent).toBe('Own page$& $1 $$');
    expect(doc.querySelector('#root')).not.toBeNull();
  });

  it('adds a block at the end of the head', () => {
    const doc = docOf(addToHead(TEMPLATE, '<link rel="alternate" hreflang="es" href="https://velxio.dev/es/" />'));
    expect(doc.head.querySelector('link[hreflang="es"]')).not.toBeNull();
  });

  it('writes structured data no text in it can close', () => {
    const tag = jsonLdTag({ name: '</script><script>alert(1)</script>' });
    const doc = docOf(`<body>${tag}</body>`);
    const scripts = [...doc.querySelectorAll('script')];
    expect(scripts.length).toBe(1);
    expect(JSON.parse(scripts[0].textContent!).name).toBe('</script><script>alert(1)</script>');
  });

  it('escapes text and slashes addresses once', () => {
    expect(escapeHtml('a < b & "c"')).toBe('a &lt; b &amp; &quot;c&quot;');
    expect(withSlash('https://velxio.dev/editor')).toBe('https://velxio.dev/editor/');
    expect(withSlash('https://velxio.dev/')).toBe('https://velxio.dev/');
  });

  it('adds to the sitemap the example pages it does not list, and only those', () => {
    const xml =
      '<urlset>\n  <url>\n    <loc>https://velxio.dev/examples/blink-led/</loc>\n  </url>\n\n</urlset>\n';
    const out = addExamplesToSitemap(xml, ['blink-led', 'xiao-dice', 'mega-blink']);
    expect(out.added).toBe(2);
    expect([...out.xml.matchAll(/<loc>([^<]+)<\/loc>/g)].map((m) => m[1])).toEqual([
      'https://velxio.dev/examples/blink-led/',
      'https://velxio.dev/examples/xiao-dice/',
      'https://velxio.dev/examples/mega-blink/',
    ]);
    expect(out.xml.match(/<\/urlset>/g)?.length).toBe(1);
    expect(addExamplesToSitemap(out.xml, ['blink-led', 'xiao-dice', 'mega-blink'])).toEqual({ xml: out.xml, added: 0 });
  });
});

describe('a page that comes with an entry of its own', () => {
  // The template as the build leaves it: its own loads, in the head.
  const BUILT = TEMPLATE.replace(/\s*<script type="module"[^>]*><\/script>/g, '').replace(
    '</head>',
    `  <script type="module" crossorigin src="/assets/index-a1.js"></script>
    <link rel="modulepreload" crossorigin href="/assets/react-b2.js">
    <link rel="stylesheet" crossorigin href="/assets/index-c3.css">
  </head>`,
  );
  const own = {
    head: '<script type="module" crossorigin src="/assets/site-d4.js"></script>',
    foot: '<script type="application/json" id="velxio-page">{"texts":"$1"}</script>',
  };

  it('is on show where the app would be, and loads its own entry and nothing of the app', () => {
    const doc = docOf(ownEntryPage(BUILT, '<main><h1>A page for $5</h1></main>', own));
    expect(doc.querySelector('#root > main > h1')!.textContent).toBe('A page for $5');
    expect(doc.getElementById('root-seo')).toBeNull();
    expect([...doc.querySelectorAll('script[type="module"]')].map((s) => s.getAttribute('src'))).toEqual(['/assets/site-d4.js']);
    expect(doc.querySelectorAll('link[rel="modulepreload"], link[rel="stylesheet"], link[rel="preload"][as="font"]').length).toBe(0);
    expect(doc.getElementById('velxio-page')!.textContent).toBe('{"texts":"$1"}');
    // What in the template waits on such a page looks for this (the analytics tag).
    expect(doc.documentElement.hasAttribute('data-own-entry')).toBe(true);
    expect(doc.documentElement.lang).toBe('en');
  });

  it('stops the build when there is no place for it: the page would be empty for everybody', () => {
    expect(() => ownEntryPage(BUILT.replace('<div id="root"></div>', ''), '<main></main>', own)).toThrow(/no empty #root/);
  });
});

describe('links between the pages of the build', () => {
  const pages = new Set(['/', '/pricing', '/es/pricing', '/examples/blink-led']);
  const link = (tag: string) => linkToPages(tag, (path: string) => pages.has(path));

  it('go straight to the address the server has the page at', () => {
    expect(link('<a class="x" href="/pricing">')).toBe('<a class="x" href="/pricing/">');
    expect(link('<a href="/es/pricing?from=home">')).toBe('<a href="/es/pricing/?from=home">');
    expect(link('<a href="/examples/blink-led#code">')).toBe('<a href="/examples/blink-led/#code">');
  });

  it('stay as they are when they do already, or lead somewhere else', () => {
    for (const tag of [
      '<a href="/pricing/">',
      '<a href="/">',
      '<a href="/login">',
      '<a href="/docs/pricing">',
      '<a href="https://velxio.dev/pricing">',
      '<link rel="canonical" href="/pricing">',
      '<img src="/pricing">',
    ]) {
      expect(link(tag), tag).toBe(tag);
    }
  });
});
