/**
 * A page's title and description in the language of its address.
 *
 * `/es/arduino-simulator/` is a page of its own, in Spanish, and its <head> was
 * in English: the route table (seoRoutes.ts) has one text per path. An overlay
 * that has the others installs where to find them; useSEO (the live page) and
 * the prerender (the static one) ask here. Without one, the English text is
 * every language's.
 *
 * The overlay arrives after the app's own pages are on screen, and a language's
 * texts after that: a page that asked too early kept the English title for good
 * (/es/tools/image-to-code/ went back to English once the app had loaded). So
 * installing a source says so to the pages that asked, and the source says so
 * again with seoTextChanged() each time more of its texts are in.
 */
import { useSyncExternalStore } from 'react';
import type { Locale } from '../i18n/config';

export interface SeoText {
  title: string;
  description: string;
}

type SeoTextSource = (path: string, locale: Locale) => SeoText | null | undefined;

let source: SeoTextSource = () => null;
let version = 0;
const listeners = new Set<() => void>();

/** The source has texts it did not have: the pages on screen ask again. */
export function seoTextChanged(): void {
  version += 1;
  for (const listener of listeners) listener();
}

export function installSeoText(from: SeoTextSource): void {
  source = from;
  seoTextChanged();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

const getVersion = (): number => version;

/** Re-renders its page when the source, or what the source holds, has changed. */
export function useSeoTextVersion(): number {
  return useSyncExternalStore(subscribe, getVersion, getVersion);
}

/** The text for `path` (no language prefix) in `locale`, or null when nobody has one. */
export function seoTextFor(path: string, locale: Locale): SeoText | null {
  const text = source(path, locale);
  return text?.title && text.description ? { title: text.title, description: text.description } : null;
}
