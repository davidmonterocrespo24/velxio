# Localization Guide

Velxio uses `react-i18next` with two namespaces under `frontend/src/i18n/locales/<locale>/`:

1. **`common` (`common.json` + `common2.json`)** — core UI chrome (menus, dialogs, settings, landing pages). Every key in `en/` is required in all supported locales and enforced by `frontend/src/__tests__/locale-keys.test.ts`.
2. **`catalog` (`catalog.json`, opt-in)** — simulator and catalog content that is generated or lives in TypeScript:
   - `categories`: component palette categories (`boards`, `sensors`, `displays`, `input`, `output`, `motors`, `communication`, `connectivity`, `passive`, `logic`, `analog`, `electromech`, `other`)
   - `boards`: board blurbs in the Component Picker, Board Picker, and New Project dialog
   - `components`: component `{ "name": "...", "description": "..." }` keyed by `id` from `frontend/public/components-metadata.json`
   - `picker`: pluralized item counter (`itemCount_one`, `itemCount_few`, `itemCount_many`, `itemCount_other`)
   - `console`: output panel group & status lines (`circuitCheck`, `compiling`, `compileSuccess`, `startingCompilation`, `micropythonLoading`, `micropythonLoaded`, `micropythonLoadedShort`)
   - `verifier`: pre-flight circuit verification diagnostics from `frontend/src/simulation/verify/circuitVerifier.ts`

## How it works

- `loadLocale(locale)` in `frontend/src/i18n/index.ts` lazy-loads `catalog.json` alongside `common.json` and `common2.json`.
- If a locale does not have a `catalog.json` (or omits any key), every helper in `frontend/src/i18n/catalog.ts` falls back transparently to English.
- `ComponentRegistry.search()` indexes both the localized name/description and the original English name/ID, so users can search in their own language or by part number (e.g. `HC-SR04`, `DHT22`).

## Adding or updating a `catalog.json` translation

1. Create `frontend/src/i18n/locales/<locale>/catalog.json` (where `<locale>` is one of the codes in `frontend/src/i18n/config.ts`, e.g. `es`, `de`, `fr`, `ru`).
2. Keep all `{{placeholder}}` tokens in `console` and `verifier` strings intact.
3. Validate your translation and check coverage:

```bash
cd frontend
npm run check:catalog-i18n -- --locale <locale>
npx vitest run src/__tests__/catalog-i18n.test.ts src/__tests__/locale-keys.test.ts
```

Use `--strict` (`npm run check:catalog-i18n -- --locale <locale> --strict`) to verify 100% component name and circuit verifier coverage.
