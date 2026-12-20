// @vitest-environment node
/** The address of the same page in another language (i18n/path.ts). */
import { describe, expect, it } from 'vitest';
import { switchLocale } from '../i18n/path';

describe('the same page in another language', () => {
  it('keeps the last slash, which is how the server has its pages', () => {
    expect(switchLocale('/pricing/', 'es')).toBe('/es/pricing/');
    expect(switchLocale('/es/pricing/', 'en')).toBe('/pricing/');
    expect(switchLocale('/es/pricing/', 'pt-br')).toBe('/pt-br/pricing/');
    expect(switchLocale('/', 'ja')).toBe('/ja/');
    expect(switchLocale('/ja/', 'en')).toBe('/');
  });

  it('adds none to an address that had none', () => {
    expect(switchLocale('/editor', 'es')).toBe('/es/editor');
    expect(switchLocale('/es/project/abc', 'en')).toBe('/project/abc');
  });
});
