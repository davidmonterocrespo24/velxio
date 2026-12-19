/**
 * Single source of truth for all public, indexable routes and their SEO metadata.
 * Used by:
 *  1. scripts/generate-sitemap.mjs  → builds sitemap.xml at build time
 *  2. scripts/prerender-seo.mjs     → generates prerendered HTML per route
 *  3. Page components (via getSeoMeta) → useSEO() hook
 *
 * Routes with `noindex: true` are excluded from the sitemap.
 * Routes with `seoMeta` get prerendered HTML at build time.
 */

// The routes an overlay adds (velxio.dev's landing pages), or describes better
// than this file does: its entry for a path replaces the one here. An empty
// list in OSS builds (src/__pro_stub__), the same seam data/examples.ts uses
// for proExamples. scripts/generate-sitemap.mjs parses both files by text, so
// keep PRO_SEO_ROUTES and OSS_SEO_ROUTES literal arrays.
import { PRO_SEO_ROUTES } from '@pro/seoRoutes';

const DOMAIN = 'https://velxio.dev';

export interface SeoMeta {
  title: string;
  description: string;
  url: string;
}

export interface SeoRoute {
  path: string;
  /** 0.0 – 1.0 (default 0.5) */
  priority?: number;
  changefreq?: 'daily' | 'weekly' | 'monthly' | 'yearly';
  /** If true, excluded from sitemap */
  noindex?: boolean;
  /** SEO metadata — if present, this route gets a prerendered HTML page at build time. */
  seoMeta?: SeoMeta;
}

/** Look up the SEO metadata for a given path. */
export function getSeoMeta(path: string): SeoMeta | undefined {
  return SEO_ROUTES.find((r) => r.path === path)?.seoMeta;
}

const OSS_SEO_ROUTES: SeoRoute[] = [
  // The home of this build is the editor ("/" goes there); an overlay may put
  // a page of its own at "/".
  { path: '/', priority: 1.0, changefreq: 'weekly' },
  {
    path: '/editor',
    priority: 0.9,
    changefreq: 'weekly',
    // With seoMeta the route is prerendered, so nginx serves /editor/ as a
    // real page and 301s /editor to it. Without it both forms answered 200
    // with the homepage head, and Google indexed /editor AND /editor/ as
    // two pages with different impressions.
    seoMeta: {
      title: 'Online Editor for Arduino, ESP32 and Raspberry Pi Pico | Velxio',
      description:
        'Write, compile and simulate Arduino, ESP32 and Raspberry Pi Pico code in your browser, wired to a live circuit with SPICE analog parts. Open source.',
      url: `${DOMAIN}/editor`,
    },
  },
  {
    path: '/examples',
    priority: 0.8,
    changefreq: 'weekly',
    seoMeta: {
      title: 'Arduino and ESP32 Examples You Can Run | Velxio',
      description:
        'Arduino, ESP32, Raspberry Pi Pico and analog circuit examples with their wiring and code. Open one and press Run: it works in the browser.',
      url: `${DOMAIN}/examples`,
    },
  },
  {
    path: '/tools/image-to-code',
    priority: 0.7,
    changefreq: 'monthly',
    seoMeta: {
      title: 'Image to C Array Converter for OLED Displays (SSD1306) | Velxio',
      description:
        'Free image2cpp-style converter: drop a picture and get a monochrome C byte array for SSD1306 and other 1-bit OLEDs, previewed live on a simulated 128x64 panel.',
      url: `${DOMAIN}/tools/image-to-code`,
    },
  },
];

const OVERLAID = new Set(PRO_SEO_ROUTES.map((r) => r.path));

export const SEO_ROUTES: SeoRoute[] = [...OSS_SEO_ROUTES.filter((r) => !OVERLAID.has(r.path)), ...PRO_SEO_ROUTES];
