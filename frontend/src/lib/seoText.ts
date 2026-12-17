/**
 * A page's title and description in the language of its address.
 *
 * `/es/arduino-simulator/` is a page of its own, in Spanish, and its <head> was
 * in English: the route table (seoRoutes.ts) has one text per path. An overlay
 * that has the others installs where to find them; useSEO (the live page) and
 * the prerender (the static one) ask here. Without one, the English text is
 * every language's.
 */
import type { Locale } from '../i18n/config';

export interface SeoText {
  title: string;
  description: string;
}

type SeoTextSource = (path: string, locale: Locale) => SeoText | null | undefined;

let source: SeoTextSource = () => null;

export function installSeoText(from: SeoTextSource): void {
  source = from;
}

/** The text for `path` (no language prefix) in `locale`, or null when nobody has one. */
export function seoTextFor(path: string, locale: Locale): SeoText | null {
  const text = source(path, locale);
  return text?.title && text.description ? { title: text.title, description: text.description } : null;
}
