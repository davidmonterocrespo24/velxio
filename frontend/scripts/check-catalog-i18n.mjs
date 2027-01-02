#!/usr/bin/env node
/**
 * Check coverage and structural integrity of opt-in `catalog.json` locale packs.
 *
 * Scans `src/i18n/locales/<locale>/catalog.json` against:
 *   - `public/components-metadata.json` (component IDs + descriptions)
 *   - `src/simulation/verify/circuitVerifier.ts` (verifier keys + {{placeholders}})
 *
 * Usage:
 *   node scripts/check-catalog-i18n.mjs
 *   node scripts/check-catalog-i18n.mjs --locale ru
 *   node scripts/check-catalog-i18n.mjs --strict
 */

import { readFile, readdir } from 'node:fs/promises';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const FRONTEND = resolve(fileURLToPath(import.meta.url), '../..');
const LOCALES_DIR = resolve(FRONTEND, 'src/i18n/locales');
const META_PATH = resolve(FRONTEND, 'public/components-metadata.json');
const VERIFIER_PATH = resolve(FRONTEND, 'src/simulation/verify/circuitVerifier.ts');

const args = process.argv.slice(2);
const strict = args.includes('--strict');
const localeIdx = args.indexOf('--locale');
const onlyLocale = localeIdx >= 0 ? args[localeIdx + 1] : null;

const placeholders = (text) =>
  [...new Set((String(text).match(/\{\{\s*\w+\s*\}\}/g) ?? []).map((s) => s.replace(/\s+/g, '')))].sort();

const meta = JSON.parse(await readFile(META_PATH, 'utf-8'));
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
const metaWithDesc = meta.components.filter((c) => c.description);

// Extract verifier keys and their English default placeholders from circuitVerifier.ts
const verifierSrc = await readFile(VERIFIER_PATH, 'utf-8');
const verifierDefaults = new Map();
const verifierRe = /tCatalogVerifier\(\s*'([^']+)'\s*,\s*(['"])((?:\\.|(?!\2).)*)\2/g;
for (const m of verifierSrc.matchAll(verifierRe)) {
  verifierDefaults.set(m[1], m[3]);
}

const localeDirs = (await readdir(LOCALES_DIR, { withFileTypes: true }))
  .filter((d) => d.isDirectory() && d.name !== 'en' && (!onlyLocale || d.name === onlyLocale))
  .map((d) => d.name)
  .sort();

let errors = 0;
let foundPacks = 0;

for (const locale of localeDirs) {
  const file = resolve(LOCALES_DIR, locale, 'catalog.json');
  let bundle;
  try {
    bundle = JSON.parse(await readFile(file, 'utf-8'));
  } catch (err) {
    if (err && err.code === 'ENOENT') continue;
    console.error(`[${locale}] Invalid JSON in catalog.json: ${err.message}`);
    errors += 1;
    continue;
  }

  foundPacks += 1;
  const comps = bundle.components ?? {};
  const unknownIds = Object.keys(comps).filter((id) => !validComponentIds.has(id));
  const translatedNames = meta.components.filter((c) => comps[c.id]?.name?.trim()).length;
  const translatedDescs = metaWithDesc.filter((c) => comps[c.id]?.description?.trim()).length;

  const verifier = bundle.verifier ?? {};
  const unknownVerifier = Object.keys(verifier).filter((k) => !verifierDefaults.has(k));
  const badPlaceholders = [];
  for (const [k, translated] of Object.entries(verifier)) {
    const en = verifierDefaults.get(k);
    if (!en) continue;
    const expected = placeholders(en).join(' ');
    const actual = placeholders(translated).join(' ');
    if (expected !== actual) {
      badPlaceholders.push(`${k}: expected [${expected}], got [${actual}]`);
    }
  }

  console.log(
    `[${locale}] components: ${translatedNames}/${meta.components.length} names, ` +
      `${translatedDescs}/${metaWithDesc.length} descriptions | ` +
      `verifier: ${Object.keys(verifier).length}/${verifierDefaults.size} | ` +
      `categories: ${Object.keys(bundle.categories ?? {}).length} | ` +
      `boards: ${Object.keys(bundle.boards ?? {}).length}`,
  );

  if (unknownIds.length > 0) {
    console.error(`  [${locale}] Unknown component IDs: ${unknownIds.join(', ')}`);
    errors += 1;
  }
  if (unknownVerifier.length > 0) {
    console.error(`  [${locale}] Unknown verifier keys: ${unknownVerifier.join(', ')}`);
    errors += 1;
  }
  if (badPlaceholders.length > 0) {
    console.error(`  [${locale}] Placeholder mismatches:\n    ${badPlaceholders.join('\n    ')}`);
    errors += 1;
  }
  if (strict) {
    const missingNames = meta.components.filter((c) => !comps[c.id]?.name?.trim()).map((c) => c.id);
    const missingVerifier = [...verifierDefaults.keys()].filter((k) => !verifier[k]?.trim());
    if (missingNames.length > 0) {
      console.error(`  [${locale}] Missing component names (${missingNames.length}): ${missingNames.slice(0, 10).join(', ')}`);
      errors += 1;
    }
    if (missingVerifier.length > 0) {
      console.error(`  [${locale}] Missing verifier keys (${missingVerifier.length}): ${missingVerifier.slice(0, 10).join(', ')}`);
      errors += 1;
    }
  }
}

if (foundPacks === 0) {
  if (onlyLocale) {
    console.error(`No catalog.json locale pack found for "${onlyLocale}".`);
    errors += 1;
  } else {
    console.log('No catalog.json locale packs found (all locales fall back to English).');
  }
}

if (errors > 0) {
  process.exit(1);
}
