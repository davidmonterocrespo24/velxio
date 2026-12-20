// @vitest-environment node
/**
 * What a page with an entry of its own takes with it: the texts recorded while
 * it is rendered (i18n/usedTexts.ts).
 */
import { afterEach, describe, expect, it } from 'vitest';
import { i18n, loadLocale } from '../i18n';
import { recordTexts } from '../i18n/usedTexts';

afterEach(() => i18n.changeLanguage('en'));

describe('the texts a page was rendered with', () => {
  it('are the ones it asked for, nested as in their files, and no others', () => {
    const used = recordTexts();
    i18n.t('header.nav.examples');
    i18n.t('examples.detail.parts');
    i18n.t('no.such.text');
    expect(used()).toEqual({
      en: {
        common: {
          header: { nav: { examples: 'Examples' } },
          examples: { detail: { parts: i18n.t('examples.detail.parts') } },
        },
      },
    });
  });

  it('are under the language each was found in: one that is only in English is kept as English', async () => {
    await loadLocale('es');
    await i18n.changeLanguage('es');
    i18n.addResource('en', 'common', 'onlyInEnglish', 'Only in English');
    const used = recordTexts();
    i18n.t('header.nav.examples');
    i18n.t('onlyInEnglish');
    expect(used()).toEqual({
      es: { common: { header: { nav: { examples: 'Ejemplos' } } } },
      en: { common: { onlyInEnglish: 'Only in English' } },
    });
  });

  it('have the whole section when a whole section was asked for, as a copy', () => {
    const used = recordTexts();
    const asked = i18n.t('examples.filters.difficulty', { returnObjects: true }) as Record<string, string>;
    const kept = (used().en.common.examples as Record<string, Record<string, Record<string, string>>>).filters.difficulty;
    expect(kept).toEqual(asked);
    kept.beginner = 'changed';
    expect(i18n.t('examples.filters.difficulty.beginner')).not.toBe('changed');
  });

  it('end with the page: what is asked for later is not its own', () => {
    const used = recordTexts();
    i18n.t('header.nav.examples');
    const first = JSON.stringify(used());
    i18n.t('examples.detail.parts');
    expect(JSON.stringify(used())).toBe(first);
  });
});
