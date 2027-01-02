/**
 * Opt-in localization layer for the component catalog, board descriptions,
 * output console messages, and circuit verifier diagnostics.
 *
 * Each locale can provide `src/i18n/locales/<locale>/catalog.json` (lazy-loaded
 * alongside `common.json` by `loadLocale()`). Every helper falls back to the
 * English metadata or default string when a locale has no catalog file or omits
 * a key, so adding or partially translating a language never breaks the UI or
 * existing tests.
 */
import { i18n } from './index';
import type { ComponentCategory } from '../types/component-metadata';

export const CATALOG_NS = 'catalog' as const;

export interface CatalogBundle {
  categories?: Partial<Record<ComponentCategory, string>>;
  boards?: Record<string, string>;
  components?: Record<string, { name?: string; description?: string }>;
  picker?: {
    itemCount_zero?: string;
    itemCount_one?: string;
    itemCount_two?: string;
    itemCount_few?: string;
    itemCount_many?: string;
    itemCount_other?: string;
  };
  console?: Record<string, string>;
  verifier?: Record<string, string>;
}

/** Category display name (e.g. "sensors" -> "Sensors" / localized equivalent). */
export function tCatalogCategory(category: ComponentCategory, fallback: string): string {
  return i18n.t(`categories.${category}`, { ns: CATALOG_NS, defaultValue: fallback });
}

/** Component display name from catalog.components.<id>.name, falling back to metadata.name. */
export function tCatalogComponentName(id: string, fallback: string): string {
  return i18n.t(`components.${id}.name`, { ns: CATALOG_NS, defaultValue: fallback });
}

/** Component description from catalog.components.<id>.description, falling back to metadata.description. */
export function tCatalogComponentDescription(id: string, fallback?: string): string | undefined {
  const key = `components.${id}.description`;
  if (i18n.exists(key, { ns: CATALOG_NS })) {
    return i18n.t(key, { ns: CATALOG_NS });
  }
  return fallback;
}

/** Board blurb/description from catalog.boards.<kind>, falling back to English blurb. */
export function tCatalogBoardDescription(kind: string, fallback: string): string {
  return i18n.t(`boards.${kind}`, { ns: CATALOG_NS, defaultValue: fallback });
}

/** Localized item count for the component picker footer. */
export function tCatalogItemCount(count: number): string {
  return i18n.t('picker.itemCount', {
    ns: CATALOG_NS,
    count,
    defaultValue: count === 1 ? '{{count}} item' : '{{count}} items',
  });
}

/** Output console label/status line. */
export function tCatalogConsole(
  key: string,
  fallback: string,
  vars?: Record<string, unknown>,
): string {
  return i18n.t(`console.${key}`, { ns: CATALOG_NS, defaultValue: fallback, ...vars });
}

/** Circuit verifier diagnostic message. */
export function tCatalogVerifier(
  key: string,
  fallback: string,
  vars?: Record<string, unknown>,
): string {
  return i18n.t(`verifier.${key}`, { ns: CATALOG_NS, defaultValue: fallback, ...vars });
}
