/**
 * Places on an example's page (/examples/<id>,
 * components/examples/ExampleDetail.tsx) that an extension can fill.
 *
 *   media   the frame at the top of the page. It is given the example and the
 *           picture the page shows there by itself, and may keep it, put
 *           something over it (a button that runs the example in place) or
 *           show something else in its stead (a clip of it running).
 *   about   under the description: more about the example (a video of it).
 *   footer  the end of the page, under everything else: a site's footer.
 *
 * A place is given what the page shows (utils/exampleView.ts) and not the
 * example's project. What else it needs to know comes from `describe`, which
 * has the project: plain data, in the view's `extension`.
 *
 * A seam like boardPages.ts and galleryFacets.ts: the open-source build fills
 * no place, and the page shows the example's picture and ends after its
 * links. The build writes every example's page to a static file
 * (scripts/prerender-seo.mjs), so what fills a place is rendered on the server
 * too: nothing in its render may touch the browser.
 *
 * Installing re-renders an open page (an overlay's import lands after the
 * first render of a direct link).
 */
import { useSyncExternalStore, type ComponentType, type ReactNode } from 'react';
import type { ExampleProject } from '../data/examples';
import type { ExampleView } from '../utils/exampleView';

export interface ExamplePlaceProps {
  example: ExampleView;
}

export interface ExampleMediaProps extends ExamplePlaceProps {
  /** What the frame shows when nothing fills it: the example's picture. */
  picture: ReactNode;
}

export interface ExamplePageSlots {
  describe?: (example: ExampleProject) => unknown;
  media?: ComponentType<ExampleMediaProps>;
  about?: ComponentType<ExamplePlaceProps>;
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

/** What the extension says of an example, for its places. Its fault is not the page's: then it says nothing. */
export function exampleExtension(example: ExampleProject): unknown {
  try {
    return slots.describe?.(example);
  } catch (err) {
    console.error('[examples] an extension of the example page failed:', err);
    return undefined;
  }
}
