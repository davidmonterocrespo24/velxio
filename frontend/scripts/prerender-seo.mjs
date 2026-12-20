#!/usr/bin/env node
/**
 * prerender-seo.mjs — Generates route-specific HTML for SEO-important pages.
 *
 * How it works:
 * 1. Starts a Vite dev server in SSR mode (no HTTP server, just the transform pipeline)
 * 2. Loads src/entry-server.tsx through Vite — handles TSX, CSS, SVG, path aliases
 * 3. For each route with seoMeta in seoRoutes.ts:
 *    a. Renders the React component to HTML via renderToString
 *    b. Replaces <title>, <meta>, OG/Twitter tags, canonical URL from seoMeta
 *    c. Adds the page's structured data and its hreflang set
 *    d. Injects the rendered HTML into #root-seo
 *    e. Does it once per language: dist/{route}/index.html is the English
 *       page, dist/{locale}/{route}/index.html the others
 * 4. Writes an English page per example: dist/examples/{id}/index.html
 *
 * nginx's try_files ($uri/) serves these automatically.
 *
 * Run after `vite build`: node scripts/prerender-seo.mjs
 */

import { readFileSync, writeFileSync, mkdirSync, existsSync, rmSync } from 'fs';
import { dirname, join, resolve } from 'path';
import { fileURLToPath, pathToFileURL } from 'url';
import { createServer } from 'vite';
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
} from './seo-html.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));
const distDir = join(__dirname, '..', 'dist');

// Check that dist exists (vite build must have run first)
if (!existsSync(join(distDir, 'index.html'))) {
  console.error('dist/index.html not found. Run `vite build` first.');
  process.exit(1);
}

// Which files each chunk of the app needs (build.manifest in vite.config.ts).
// For this script only: no build ships it.
const manifestDir = join(distDir, '.vite');
const manifestFile = join(manifestDir, 'manifest.json');
const manifest = existsSync(manifestFile) ? JSON.parse(readFileSync(manifestFile, 'utf-8')) : {};
rmSync(manifestDir, { recursive: true, force: true });

// The desktop app opens this build from disk: nobody crawls it, and a static
// copy of every page would only make its installer bigger.
if (process.env.VITE_DESKTOP) {
  console.log('Desktop build: no prerendered pages.');
  process.exit(0);
}

const baseHtml = readFileSync(join(distDir, 'index.html'), 'utf-8');
const DOMAIN = 'https://velxio.dev';

// ── Mock browser globals for SSR ────────────────────────────────────────────
// Zustand's persist middleware and some components access these at import time.
if (typeof globalThis.localStorage === 'undefined') {
  globalThis.localStorage = {
    getItem: () => null,
    setItem: () => {},
    removeItem: () => {},
    clear: () => {},
    length: 0,
    key: () => null,
  };
}
if (typeof globalThis.window === 'undefined') {
  globalThis.window = globalThis;
}
if (typeof globalThis.navigator === 'undefined') {
  globalThis.navigator = { userAgent: 'prerender-seo' };
}
if (typeof globalThis.matchMedia === 'undefined') {
  globalThis.matchMedia = () => ({ matches: false, addListener: () => {}, removeListener: () => {} });
}

// ── The overlay's hooks ─────────────────────────────────────────────────────
// Plain Node modules an overlay may ship next to its sources (the same seam as
// generate-sitemap.mjs). `prerender.mjs`: partAndBoardNames(), the parts and
// boards it adds; exampleShareImage(id), the picture of a shared link.
// pageEntries(build), the pages that come with an entry of their own (below).
// `sitemap.mjs`: sitemapExampleIds(ids), which examples a sitemap lists.
async function overlayModule(name) {
  if (!process.env.VITE_PRO_BUILD || !process.env.PRO_OVERLAY_PATH) return {};
  const file = resolve(process.env.PRO_OVERLAY_PATH, name);
  return existsSync(file) ? import(pathToFileURL(file).href) : {};
}
const overlay = { ...(await overlayModule('prerender.mjs')), ...(await overlayModule('sitemap.mjs')) };

// ── Start Vite in SSR mode ──────────────────────────────────────────────────
console.log('Starting Vite SSR transform pipeline...');

const vite = await createServer({
  server: { middlewareMode: true },
  appType: 'custom',
  logLevel: 'warn',
});

let generated = 0;

try {
  // Load entry-server.tsx through Vite's transform pipeline
  const { getPrerenderedRoutes, render, getPrerenderedExampleRoutes, renderExample,
          loadNames, loadRouteComponents, seoTextOf, setRenderLocale } =
    await vite.ssrLoadModule('/src/entry-server.tsx');

  // The names the example pages use: this repo's catalogue, then the parts
  // and boards an overlay adds to it.
  loadNames(JSON.parse(readFileSync(join(distDir, 'components-metadata.json'), 'utf-8')).components);
  const overlayNames = overlay.partAndBoardNames?.();
  if (overlayNames) loadNames(overlayNames.components, overlayNames.boardLabels);

  // Pull in the overlay's marketing pages (pro builds) before asking for
  // the route list — without this the prerender would silently cover only
  // the OSS surface.
  await loadRouteComponents();

  const routes = getPrerenderedRoutes();
  const exampleRoutes = getPrerenderedExampleRoutes();

  // hreflang for the localized (marketing/static) pages: every locale
  // variant of the route plus x-default on the locale-less English URL.
  // The SPA serves the same page translated under /<locale>/..., so each
  // variant is a real page (see useSEO.ts, which emits the same set on the
  // client, and the prod app shell, which emits it for the /<locale>/
  // variants nginx has no static file for).
  const { LOCALES, LOCALE_META, DEFAULT_LOCALE } = await vite.ssrLoadModule('/src/i18n/config.ts');
  const { localizedPath } = await vite.ssrLoadModule('/src/i18n/path.ts');
  const hreflangTags = (routePath) => {
    const variant = (l) => withSlash(`${DOMAIN}${localizedPath(routePath, l)}`);
    return [
      ...LOCALES.map((l) => `<link rel="alternate" hreflang="${LOCALE_META[l].htmlLang}" href="${variant(l)}" />`),
      `<link rel="alternate" hreflang="x-default" href="${variant(DEFAULT_LOCALE)}" />`,
    ].join('\n  ');
  };
  const withHreflang = (html, routePath) => addToHead(html, hreflangTags(routePath));

  // Route metadata for the prod app shell (title/description per SEO route),
  // so /<locale>/<route> paths that fall through to it get the route's own
  // head instead of the homepage's.
  // Starter examples ("New <board> project" pages) for the prod app shell.
  const starters = await vite.ssrLoadModule('/src/data/starters.ts');
  writeFileSync(
    join(distDir, 'starters.json'),
    JSON.stringify(
      starters.STARTER_EXAMPLES.map((st) => ({
        id: st.id, board: st.board,
        title: starters.starterTitle(st.board),
        description: starters.starterDescription(st.board),
      })),
    ),
    'utf-8',
  );

  const { SEO_ROUTES } = await vite.ssrLoadModule('/src/seoRoutes.ts');
  writeFileSync(
    join(distDir, 'seo-routes.json'),
    JSON.stringify(
      SEO_ROUTES.filter((r) => r.seoMeta && !r.noindex).map((r) => ({
        path: r.path, title: r.seoMeta.title, description: r.seoMeta.description,
      })),
    ),
    'utf-8',
  );

  // A page the app draws is a hidden copy of its text until the whole app has
  // been loaded and draws it: nobody sees anything before. An overlay can give
  // its own pages an entry of their own instead: what the build wrote is on
  // show from the first paint, and a small program makes it live in place.
  // pageEntries() gets this build's tools and folders and the app's manifest,
  // builds those entries into dist/, and answers for one page at a time, given
  // its texts and what an example's page was drawn from: what ownEntryPage()
  // (seo-html.mjs) writes, or null for a page the app draws.
  const pageEntry =
    (await overlay.pageEntries?.({ vite, frontendDir: join(__dirname, '..'), distDir, manifest })) ??
    (() => null);
  let withOwnEntry = 0;
  // A page with no component has its title and its description for a body.
  const putBody = (html, body, page, { title, description }, entryOf = pageEntry) => {
    const own = body ? entryOf(page) : null;
    if (own) withOwnEntry++;
    return own
      ? ownEntryPage(html, body, own)
      : replaceRootSeo(
          html,
          body || `<h1>${escapeHtml(title.split(' | ')[0])}</h1><p>${escapeHtml(description)}</p>`,
        );
  };

  // A page whose canonical is another one (/v2 -> /) has no versions: no
  // alternates, and no static file but its own.
  const ownCanonical = (route) => withSlash(route.seoMeta.url) === withSlash(`${DOMAIN}${route.path}`);
  const writtenIn = (route, locale) => locale === DEFAULT_LOCALE || (ownCanonical(route) && !route.noindex);
  const pages = new Set([
    ...routes.flatMap((r) => LOCALES.filter((l) => writtenIn(r, l)).map((l) => localizedPath(r.path, l))),
    ...exampleRoutes.map((r) => r.path),
  ]);
  const writePage = (path, html) => {
    const dir = join(distDir, path);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'index.html'), linkToPages(html, (to) => pages.has(to)), 'utf-8');
  };

  // The template with no page in it, for a server that fills in a head and a
  // body per request: index.html becomes the home page below.
  writeFileSync(join(distDir, 'app-shell.html'), replaceRootSeo(baseHtml, ''), 'utf-8');

  console.log(
    `Prerendering ${routes.length} SEO pages in ${LOCALES.length} languages + ${exampleRoutes.length} example pages...\n`,
  );

  // One page per language: /es/arduino-simulator/ is the Spanish one. The
  // server used to answer for them with the English home page's body. English
  // last, so the examples below are rendered in it.
  for (const locale of [...LOCALES.filter((l) => l !== DEFAULT_LOCALE), DEFAULT_LOCALE]) {
    await setRenderLocale(locale);
    let count = 0;
    for (const route of routes) {
      if (!writtenIn(route, locale)) continue;

      const text = seoTextOf(route.path, locale);
      const { html: body, data, texts } = render(route.path, locale);
      const meta = LOCALE_META[locale];
      let html = setPageHead(baseHtml, {
        title: text.title,
        description: text.description,
        url: ownCanonical(route) ? `${DOMAIN}${localizedPath(route.path, locale)}` : route.seoMeta.url,
        noindex: route.noindex,
        lang: meta.htmlLang,
        ogLocale: meta.ogLocale,
      });
      if (ownCanonical(route)) html = withHreflang(html, route.path);
      if (data.length > 0) html = addToHead(html, jsonLdTag(data));
      html = putBody(html, body, { path: route.path, locale, texts }, text);

      writePage(localizedPath(route.path, locale), html);
      count++;
      if (!body) console.log(`  (meta only) ${localizedPath(route.path, locale)}`);
    }
    generated += count;
    console.log(`  ${locale}: ${count} pages`);
  }

  // ── Prerender example detail pages ──────────────────────────────────────────
  console.log('\nPrerendering example pages...\n');
  let examplesGenerated = 0;

  for (const exRoute of exampleRoutes) {
    const exampleId = exRoute.path.split('/').pop();
    const { html: body, data, texts, view } = renderExample(exampleId);
    const thumb = `/examples-thumbs/${exampleId}.webp`;
    const hasThumb = existsSync(join(distDir, thumb));
    // Its own circuit in a shared link, when there is a picture of it.
    const image = hasThumb
      ? (overlay.exampleShareImage?.(exampleId) ?? { url: exRoute.image, type: 'image/webp' })
      : undefined;
    // Nobody has taken its picture yet: the app draws its circuit there
    // (pages/ExampleDetailPage.tsx), so until then the page is the app's.
    const byTheApp = !hasThumb && view?.picture.startsWith(thumb);
    let html = setPageHead(baseHtml, { ...exRoute, image });
    if (data.length > 0) html = addToHead(html, jsonLdTag(data));
    const page = { path: exRoute.path, locale: DEFAULT_LOCALE, texts, view };
    html = putBody(html, body, page, exRoute, byTheApp ? () => null : pageEntry);

    writePage(exRoute.path, html);

    examplesGenerated++;
    const ssrStatus = body ? 'ok' : '(meta only)';
    if (examplesGenerated <= 5 || examplesGenerated % 20 === 0) {
      console.log(`  ${ssrStatus} /examples/${exampleId}`);
    }
  }
  if (exampleRoutes.length > 5) {
    console.log(`  ... (${examplesGenerated} total)`);
  }
  generated += examplesGenerated;
  if (withOwnEntry > 0) console.log(`  ${withOwnEntry} of all these pages live on an entry of their own`);

  // The examples an overlay's gallery hides keep their page and are not listed.
  const sitemapPath = join(distDir, 'sitemap.xml');
  if (existsSync(sitemapPath)) {
    const all = exampleRoutes.map((r) => r.path.split('/').pop());
    const ids = overlay.sitemapExampleIds?.(all) ?? all;
    const { xml, added } = addExamplesToSitemap(readFileSync(sitemapPath, 'utf-8'), ids);
    writeFileSync(sitemapPath, xml, 'utf-8');
    console.log(`  sitemap.xml: ${added} more example pages listed (${ids.length} in all)`);
  }

  // Also ensure root index.html has a canonical tag
  let rootHtml = readFileSync(join(distDir, 'index.html'), 'utf-8');
  const rootCanonical = `<link rel="canonical" href="${DOMAIN}/" />`;
  if (!rootHtml.includes('<link rel="canonical"')) {
    rootHtml = rootHtml.replace('</head>', `  ${rootCanonical}\n  </head>`);
    writeFileSync(join(distDir, 'index.html'), rootHtml, 'utf-8');
  }

} finally {
  await vite.close();
}

console.log(`\nPrerendered ${generated} SEO pages with SSR content`);
