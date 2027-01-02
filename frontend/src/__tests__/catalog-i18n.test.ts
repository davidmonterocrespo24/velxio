// @vitest-environment node
/**
 * Opt-in catalog & circuit verifier localization (i18n/catalog.ts).
 *
 * Verifies that:
 *   1. English defaults work with zero catalog bundle loaded.
 *   2. Registering a locale's `catalog` namespace translates categories,
 *      component names/descriptions, board blurbs, console labels, picker
 *      counts, and verifier messages.
 *   3. Any committed `src/i18n/locales/<locale>/catalog.json` files have
 *      valid component IDs and matching `{{placeholder}}` variables.
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { i18n } from '../i18n';
import {
  CATALOG_NS,
  tCatalogBoardDescription,
  tCatalogCategory,
  tCatalogComponentDescription,
  tCatalogComponentName,
  tCatalogConsole,
  tCatalogItemCount,
  tCatalogVerifier,
  type CatalogBundle,
} from '../i18n/catalog';
import { DEFAULT_LOCALE } from '../i18n/config';
import { CIRCUIT_CHECK_TARGET } from '../utils/compilationLogger';
import { ComponentRegistry } from '../services/ComponentRegistry';

const catalogFiles = import.meta.glob<CatalogBundle>('../i18n/locales/*/catalog.json', {
  eager: true,
  import: 'default',
});

const placeholders = (text: string) =>
  [...new Set((text.match(/\{\{\s*\w+\s*\}\}/g) ?? []).map((s) => s.replace(/\s+/g, '')))].sort();

describe('catalog localization helpers', () => {
  afterEach(async () => {
    if (i18n.hasResourceBundle('es', CATALOG_NS)) {
      i18n.removeResourceBundle('es', CATALOG_NS);
    }
    await i18n.changeLanguage(DEFAULT_LOCALE);
  });

  it('falls back to English defaults when no catalog bundle is loaded', () => {
    expect(tCatalogCategory('sensors', 'Sensors')).toBe('Sensors');
    expect(tCatalogComponentName('led', 'LED')).toBe('LED');
    expect(tCatalogComponentDescription('led', 'Light-emitting diode')).toBe('Light-emitting diode');
    expect(tCatalogComponentDescription('led', undefined)).toBeUndefined();
    expect(tCatalogBoardDescription('arduino-uno', '8-bit AVR')).toBe('8-bit AVR');
    expect(tCatalogItemCount(1)).toBe('1 item');
    expect(tCatalogItemCount(5)).toBe('5 items');
    expect(CIRCUIT_CHECK_TARGET.label).toBe('Circuit check');
    expect(
      tCatalogVerifier('ledOverCurrent', 'LED {{id}} is carrying {{current}}', {
        id: 'led1',
        current: '45 mA',
      }),
    ).toBe('LED led1 is carrying 45 mA');
  });

  it('uses registered catalog translations when switching locale', async () => {
    i18n.addResourceBundle(
      'es',
      CATALOG_NS,
      {
        categories: { sensors: 'Sensores' },
        boards: { 'arduino-uno': 'AVR de 8 bits' },
        components: {
          led: { name: 'Diodo LED', description: 'Diodo emisor de luz' },
        },
        picker: {
          itemCount_one: '{{count}} elemento',
          itemCount_other: '{{count}} elementos',
        },
        console: {
          circuitCheck: 'Comprobación del circuito',
          compiling: 'Compilando para {{board}}...',
        },
        verifier: {
          ledOverCurrent: 'El LED {{id}} conduce {{current}}',
        },
      } satisfies CatalogBundle,
      true,
      true,
    );
    await i18n.changeLanguage('es');

    expect(ComponentRegistry.getCategoryDisplayName('sensors')).toBe('Sensores');
    expect(ComponentRegistry.getCategoryDisplayName('motors')).toBe('Motors');
    expect(tCatalogComponentName('led', 'LED')).toBe('Diodo LED');
    expect(tCatalogComponentDescription('led', 'Light-emitting diode')).toBe('Diodo emisor de luz');
    expect(tCatalogComponentDescription('led', undefined)).toBe('Diodo emisor de luz');
    expect(tCatalogComponentDescription('resistor', undefined)).toBeUndefined();
    expect(tCatalogBoardDescription('arduino-uno', '8-bit AVR')).toBe('AVR de 8 bits');
    expect(tCatalogItemCount(1)).toBe('1 elemento');
    expect(tCatalogItemCount(3)).toBe('3 elementos');
    expect(CIRCUIT_CHECK_TARGET.label).toBe('Comprobación del circuito');
    expect(tCatalogConsole('compiling', 'Compiling for {{board}}...', { board: 'Uno' })).toBe(
      'Compilando para Uno...',
    );
    expect(
      tCatalogVerifier('ledOverCurrent', 'LED {{id}} is carrying {{current}}', {
        id: 'led1',
        current: '45 mA',
      }),
    ).toBe('El LED led1 conduce 45 mA');
  });
});

const committedLocales = Object.entries(catalogFiles);

if (committedLocales.length > 0) {
  const metaPath = resolve(__dirname, '../../public/components-metadata.json');
  const meta = JSON.parse(readFileSync(metaPath, 'utf-8')) as {
    components: Array<{ id: string }>;
  };
  const validComponentIds = new Set([
    ...meta.components.map((c) => c.id),
    'raspberry-pi-zero',
    'raspberry-pi-1',
    'raspberry-pi-2',
    'raspberry-pi-3',
    'raspberry-pi-4',
    'raspberry-pi-5',
    'instr-voltmeter',
    'instr-ammeter',
    'custom-chip',
  ]);

  const verifierSrc = readFileSync(
    resolve(__dirname, '../simulation/verify/circuitVerifier.ts'),
    'utf-8',
  );
  const verifierDefaults = new Map<string, string>();
  const re = /tCatalogVerifier\(\s*'([^']+)'\s*,\s*(['"])((?:\\.|(?!\2).)*)\2/g;
  for (const m of verifierSrc.matchAll(re)) {
    verifierDefaults.set(m[1], m[3]);
  }

  describe.each(committedLocales)('committed catalog bundle %s', (_path, bundle) => {
    it('contains only known component IDs', () => {
      const unknown = Object.keys(bundle.components ?? {}).filter(
        (id) => !validComponentIds.has(id),
      );
      expect(unknown).toEqual([]);
    });

    it('uses valid verifier keys with matching placeholders', () => {
      const verifier = bundle.verifier ?? {};
      const unknown = Object.keys(verifier).filter((k) => !verifierDefaults.has(k));
      expect(unknown).toEqual([]);

      const mismatches: string[] = [];
      for (const [key, translated] of Object.entries(verifier)) {
        const expected = placeholders(verifierDefaults.get(key) ?? '').join(' ');
        const actual = placeholders(translated).join(' ');
        if (expected !== actual) {
          mismatches.push(`${key}: expected [${expected}], got [${actual}]`);
        }
      }
      expect(mismatches).toEqual([]);
    });
  });
}
