/**
 * Places on an example's page (/examples/<id>, pages/ExampleDetailPage.tsx)
 * that an extension can fill.
 *
 *   media   the frame at the top of the page. It is given the example and the
 *           picture the page shows there by itself, and may keep it, put
 *           something over it (a button that runs the example in place) or
 *           show something else in its stead (a clip of it running).
 *   footer  the end of the page, under everything else: a site's footer.
 *
 * A seam like boardPages.ts and galleryFacets.ts: the open-source build fills
 * neither place, and the page shows the example's picture and ends after its
 * links. The build writes every example's page to a static file
 * (scripts/prerender-seo.mjs), so what fills a place is rendered on the server
 * too: nothing in its render may touch the browser.
 *
 * Installing re-renders an open page (an overlay's import lands after the
 * first render of a direct link).
 */
import { useSyncExternalStore, type ComponentType, type ReactNode } from 'react';
import type { ExampleProject } from '../data/examples';

export interface ExampleMediaProps {
  example: ExampleProject;
  /** What the frame shows when nothing fills it: the example's picture. */
  picture: ReactNode;
}

export interface ExamplePageSlots {
  media?: ComponentType<ExampleMediaProps>;
  footer?: ComponentType;
}

let slots: ExamplePageSlots = {};
const listeners = new Set<() => void>();

/** Fill the places (replaces what was installed before). Pass null to empty them (hot reload, tests). */
export function installExamplePageSlots(next: ExamplePageSlots | null): void {
  slots = next ?? {};
  for (const listener of listeners) listener();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

const current = (): ExamplePageSlots => slots;

/** What fills the places now; the page re-renders when it changes. */
export function useExamplePageSlots(): ExamplePageSlots {
  return useSyncExternalStore(subscribe, current, current);
}
