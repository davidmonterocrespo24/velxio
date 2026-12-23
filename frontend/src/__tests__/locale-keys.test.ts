// @vitest-environment node
/**
 * Every language has every text.
 *
 * A text that a language lacks is shown in English and nothing says so. In
 * December 2026 the window that opens the editor, the card of each compile and
 * two entries of a wire's menu were in English for seven or eight of the nine
 * languages, 19 to 25 texts each, for months. A count is worse hidden: Russian
 * counts 1, 2 to 4 and 5 to 20 with three forms, its files had the two of
 * English, and "3 components" came out in English for want of the third.
 *
 * And a text that is there may still be the English one, pasted in: the six of
 * the light and dark switch were, in the eight languages, from September to
 * December.
 */
import { afterAll, describe, expect, it } from 'vitest';
import { i18n, loadLocale } from '../i18n';
import { DEFAULT_LOCALE, LOCALE_META, NON_DEFAULT_LOCALES, type Locale } from '../i18n/config';

const FILES = ['common.json', 'common2.json'];

/**
 * Left in English on purpose: the page that draws a circuit from a picture has
 * 51 texts and two visits a month. Nothing else belongs here.
 */
const IN_ENGLISH = /^tools\.imageToCode\./;

type Tree = { [key: string]: string | Tree };
type Texts = Map<string, string>;
const files = import.meta.glob<Tree>('../i18n/locales/*/common{,2}.json', {
  eager: true,
  import: 'default',
});

function textsOf(locale: Locale, file: string): Texts {
  const texts: Texts = new Map();
  const walk = (tree: Tree, path: string) => {
    for (const [key, said] of Object.entries(tree)) {
      if (typeof said === 'string') texts.set(path + key, said);
      else walk(said, `${path}${key}.`);
    }
  };
  walk(files[`../i18n/locales/${locale}/${file}`]!, '');
  return texts;
}

/** The forms a language counts things in, for the numbers a screen shows. */
function formsOf(locale: Locale): string[] {
  const rules = new Intl.PluralRules(LOCALE_META[locale].htmlLang);
  return [...new Set(Array.from({ length: 1000 }, (_, count) => rules.select(count)))];
}

/**
 * The languages with letters of their own: a text that is there as it is in
 * English was not translated. In the others it may well be the same word.
 */
const OWN_LETTERS: readonly Locale[] = ['ja', 'ru', 'zh-cn'];
/** But for names and marks, and two words that they took over. */
const SAME_WORD = [
  'GitHub',
  'Discord',
  'FQBN',
  'CPU',
  'Flash',
  'PSRAM',
  'Quad (QSPI)',
  'Octal (OPI)',
  'V/div:',
  'Auto',
  'Email',
];

const FORM = /_(zero|one|two|few|many|other)$/;
/** The key of a count without its form, or the key itself. */
const nameOf = (key: string, all: Texts) =>
  all.has(key.replace(FORM, '_other')) ? key.replace(FORM, '') : key;
/** The English text a key stands for: a form that English has not is its `_other`. */
const englishOf = (key: string, english: Texts) =>
  english.get(key) ?? english.get(key.replace(FORM, '_other'));
const filledIn = (said: string) => [...new Set(said.match(/\{\{\s*\w+/g) ?? [])].sort().join(' ');

describe.each(NON_DEFAULT_LOCALES)('the texts in %s', (locale) => {
  it.each(FILES)('are all of the English ones, in %s', (file) => {
    const [english, own] = [textsOf(DEFAULT_LOCALE, file), textsOf(locale, file)];
    const asked = [...english.keys()].flatMap((key) => {
      const name = nameOf(key, english);
      return name === key ? [key] : formsOf(locale).map((form) => `${name}_${form}`);
    });
    const missing = [...new Set(asked)].filter(
      (key) => !own.get(key)?.trim() && !IN_ENGLISH.test(key),
    );
    expect(missing).toEqual([]);
    // A key that English no longer has is a text nobody reads.
    const known = new Set([...english.keys()].map((key) => nameOf(key, english)));
    expect([...own.keys()].filter((key) => !known.has(nameOf(key, own)))).toEqual([]);
  });

  it.each(FILES)('fill in what the English ones do, in %s', (file) => {
    const [english, own] = [textsOf(DEFAULT_LOCALE, file), textsOf(locale, file)];
    const other = [...own].filter(
      ([key, said]) => filledIn(said) !== filledIn(englishOf(key, english)!),
    );
    expect(other).toEqual([]);
  });

  it('name the entry of the wire menu that they send to', () => {
    const own = textsOf(locale, 'common2.json');
    const entry = own.get('editor.canvas.probeWire');
    expect(entry).toBeTruthy();
    expect(own.get('editor.oscilloscope.noNetsYet')).toContain(entry);
    expect(own.get('editor.oscilloscope.noChannelsHintCircuit')).toContain(entry);
  });
});

describe.each(OWN_LETTERS)('a text in %s', (locale) => {
  it.each(FILES)('is not the English one, pasted in, in %s', (file) => {
    const english = textsOf(DEFAULT_LOCALE, file);
    const pasted = [...textsOf(locale, file)].filter(
      ([key, said]) =>
        said === englishOf(key, english) &&
        /[a-z]{3}/i.test(said.replace(/\{\{.*?\}\}/g, '')) &&
        !SAME_WORD.includes(said),
    );
    expect(pasted).toEqual([]);
  });
});

describe('a count', () => {
  afterAll(() => i18n.changeLanguage(DEFAULT_LOCALE));

  it.each(NON_DEFAULT_LOCALES)('is told in %s, whatever the number', async (locale) => {
    await loadLocale(locale);
    await i18n.changeLanguage(locale);
    const counted = [0, 1, 2, 3, 5, 11, 21, 22, 100].map((count) =>
      i18n.t('editor.compileProgress.compilingBoards', { count }),
    );
    for (const said of counted) expect(said).not.toMatch(/Compiling|\{\{/);
  });
});
