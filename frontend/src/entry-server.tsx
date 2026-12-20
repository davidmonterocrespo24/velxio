/**
 * SSR entry point for prerendering SEO pages at build time.
 *
 * Used by scripts/prerender-seo.mjs via Vite's ssrLoadModule.
 * Renders each page component to an HTML string so the prerender script
 * can inject it into the static dist/index.html per route.
 */

import React from 'react';
import { renderToString } from 'react-dom/server';
// Initialise i18next with the bundled English resources before any page
// renders: without this every t() call in the SSR output came back as its
// KEY ("landing.hero.titleLine1"), which is what the prerendered bodies
// shipped once they were actually injected.
import { i18n, loadLocale } from './i18n';
import { recordTexts, type Texts } from './i18n/usedTexts';
import { DEFAULT_LOCALE, type Locale } from './i18n/config';
import { localizedPath } from './i18n/path';
import { useTranslation } from 'react-i18next';
import { seoTextFor } from './lib/seoText';
import { takeRenderedPageData } from './utils/useSEO';
import { MemoryRouter, Routes, Route } from 'react-router-dom';
import { SEO_ROUTES } from './seoRoutes';

// ── SEO page components ─────────────────────────────────────────────────────
import { exampleProjects } from './data/examples';
import { ExamplesStaticIndex } from './pages/ExamplesStaticIndex';
import { ExampleDetailPage } from './pages/ExampleDetailPage';
import { ImageToCodePage } from './pages/ImageToCodePage';
import { isProBoardKind } from './lib/proBoardGate';
import registry from './services/ComponentRegistry';
import { BOARD_KIND_LABELS } from './types/board';
import type { ComponentMetadata } from './types/component-metadata';
import { exampleBoardKinds } from './utils/exampleFacts';
import { exampleSeoDescription, exampleSeoTitle } from './utils/exampleSeo';
import { examplePicture } from './utils/exampleThumbUrl';
import { exampleView, type ExampleView } from './utils/exampleView';

// Map route paths to their React component. The OSS build prerenders only
// what it ships (the examples gallery); the marketing surface lives in the
// pro overlay and is merged in by loadRouteComponents() below.
/**
 * /editor is the live workspace (Monaco, WASM engines) — nothing there
 * survives renderToString, so its prerender is a static crawlable summary.
 * Being prerendered at all is what matters: nginx then serves /editor/ as
 * a real page and 301s /editor to it, instead of both forms answering 200
 * with the homepage head (Google had indexed the two as separate pages).
 */
const EditorSeoSummary: React.FC = () => {
  const { t } = useTranslation();
  return (
    <main>
      <h1>{t('editor.about.title')}</h1>
      <p>{t('editor.about.body')}</p>
    </main>
  );
};

const OSS_ROUTE_COMPONENTS: Record<string, React.FC> = {
  '/editor': EditorSeoSummary,
  // Not ExamplesPage: see ExamplesStaticIndex for why the static page is a list.
  '/examples': ExamplesStaticIndex,
  '/tools/image-to-code': ImageToCodePage,
};

let routeComponents: Record<string, React.FC> = OSS_ROUTE_COMPONENTS;

/**
 * Merge in the overlay's marketing pages (landing, about, docs, the SEO
 * simulator landings). Pro-gated dynamic import — the never-taken branch
 * keeps the OSS build from ever referencing files it does not have, the
 * same pattern main.tsx uses for mountPro. The prerender script awaits
 * this before asking for routes.
 */
export async function loadRouteComponents(): Promise<Record<string, React.FC>> {
  if (import.meta.env.VITE_PRO_BUILD) {
    const m = await import('@pro/pages/marketing');
    routeComponents = {
      ...OSS_ROUTE_COMPONENTS,
      ...m.MARKETING_ROUTE_COMPONENTS,
      // Pages the overlay mounts into a slot of their route in the browser.
      ...(await m.slotPagesForPrerender?.()),
    };
    liveTextsOf = m.liveTextsOf ?? liveTextsOf;
    // The overlay's own namespace ("pro": landing sections, pricing...),
    // else its t() calls render as keys too.
    let reg: { registerProI18n?: () => void; loadProLocale?: (locale: string) => Promise<void> } | undefined;
    try {
      reg = await import('@pro/i18n/register');
    } catch (err) {
      console.warn('  warning: pro i18n not registered for SSR:', (err as Error).message);
    }
    // An overlay that has the module and cannot register it stops the
    // prerender: under a warning its pages would be written with keys for
    // text, or in English in every language, and the build would go on.
    reg?.registerProI18n?.();
    loadOverlayLocale = reg?.loadProLocale;
    // The overlay registers its examples when the app starts, which never
    // happens here: without this their pages had no static file, and the
    // server answered for them with the home page's head.
    await m.registerExamplesForPrerender?.();
  }
  return routeComponents;
}

let loadOverlayLocale: ((locale: string) => Promise<void>) | undefined;

/**
 * Texts a page with an entry of its own shows once it is live and not before
 * ("namespace:key"), by the page's path: what the overlay puts in its header,
 * the other label of a button. They go with the page like the ones it was
 * rendered with.
 */
let liveTextsOf: (path: string) => readonly string[] = () => [];

/** Render in `locale` from here on. Its texts are the ones the app loads for it. */
export async function setRenderLocale(locale: Locale): Promise<void> {
  await loadLocale(locale);
  await loadOverlayLocale?.(locale);
  await i18n.changeLanguage(locale);
}

/**
 * The names the example pages use. The app has them by the time it renders (it
 * fetches the part catalogue, and an overlay registers its own parts and
 * boards); here the prerender passes them. A name already known stays.
 */
export function loadNames(components: ComponentMetadata[], boardLabels: Record<string, string> = {}): void {
  registry.mergeComponents(components.filter((c) => !registry.getById(c.id)));
  for (const [kind, label] of Object.entries(boardLabels)) {
    (BOARD_KIND_LABELS as Record<string, string>)[kind] ??= label;
  }
}

/**
 * Returns all routes that have both seoMeta and a renderable component.
 */
export function getPrerenderedRoutes() {
  return SEO_ROUTES.filter((r) => r.seoMeta && routeComponents[r.path]);
}

/** A route's title and description in `locale`; in English when nobody has translated them. */
export function seoTextOf(path: string, locale: Locale = DEFAULT_LOCALE) {
  const english = SEO_ROUTES.find((r) => r.path === path)?.seoMeta;
  return (locale === DEFAULT_LOCALE ? null : seoTextFor(path, locale)) ?? english;
}

/** A page as it was rendered: its HTML, the structured data it gave useSEO and the texts it used (i18n/usedTexts.ts). */
interface RenderedPage {
  html: string;
  data: object[];
  texts: Texts;
}

const NOTHING: RenderedPage = { html: '', data: [], texts: {} };

/** `locale` is the address the page has, for the links in it. */
function renderPage(path: string, locale: Locale, page: React.ReactElement): RenderedPage {
  takeRenderedPageData();
  const usedTexts = recordTexts();
  try {
    const html = renderToString(
      <MemoryRouter initialEntries={[localizedPath(path, locale)]}>{page}</MemoryRouter>,
    );
    for (const key of liveTextsOf(path)) i18n.t(key);
    return { html, data: takeRenderedPageData(), texts: usedTexts() };
  } catch (err) {
    usedTexts();
    console.warn(`  warning: SSR render failed for ${path} (${locale}):`, (err as Error).message);
    return NOTHING;
  }
}

/** Render a route's page component, in the language setRenderLocale() left. */
export function render(path: string, locale: Locale = DEFAULT_LOCALE): RenderedPage {
  const Component = routeComponents[path];
  return Component ? renderPage(path, locale, <Component />) : NOTHING;
}

/**
 * Returns all example routes to prerender, one per example project.
 */
export function getPrerenderedExampleRoutes() {
  return exampleProjects.map((e) => ({
    path: `/examples/${e.id}`,
    title: exampleSeoTitle(e),
    description: exampleSeoDescription(e, !exampleBoardKinds(e).some(isProBoardKind)),
    url: `https://velxio.dev/examples/${e.id}`,
    image: examplePicture(e),
  }));
}

/** Render an example's page, with what it was drawn from (utils/exampleView.ts). */
export function renderExample(exampleId: string): RenderedPage & { view?: ExampleView } {
  const example = exampleProjects.find((e) => e.id === exampleId);
  if (!example) return NOTHING;
  // Mounted under its real route so useParams() sees exampleId; rendered
  // bare it had no params and every example page SSR'd as "not found".
  const page = renderPage(
    `/examples/${exampleId}`,
    DEFAULT_LOCALE,
    <Routes>
      <Route path="/examples/:exampleId" element={<ExampleDetailPage />} />
    </Routes>,
  );
  return { ...page, view: exampleView(example) };
}
