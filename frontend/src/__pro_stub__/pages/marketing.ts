/**
 * OSS stub for the overlay's marketing pages (see entry-server.tsx).
 * The real module lives in the pro overlay and is aliased in by
 * VITE_PRO_BUILD; here there is nothing to prerender beyond the OSS map.
 */
import type React from 'react';

export const MARKETING_ROUTE_COMPONENTS: Record<string, React.FC> = {};

/** An overlay may register its gallery examples here, so the prerender gives them pages too. */
export const registerExamplesForPrerender: (() => Promise<void>) | undefined = undefined;
