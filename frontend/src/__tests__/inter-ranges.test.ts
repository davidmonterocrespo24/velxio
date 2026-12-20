// @vitest-environment node
/**
 * Inter comes in three files, and a page downloads the ones that have a
 * character it prints (unicode-range, src/tokens/typography.css): the interface
 * is meant to need the small ones alone. This reads the files themselves.
 */
import { describe, expect, it } from 'vitest';
import { readdirSync, readFileSync } from 'node:fs';
import { brotliDecompressSync } from 'node:zlib';

const SRC = new URL('../', import.meta.url);
const CSS = readFileSync(new URL('tokens/typography.css', SRC), 'utf-8');

/** The characters of a .woff2, from its cmap table (W3C WOFF2 4.2, OpenType cmap formats 4 and 12). */
function charactersOf(file: string): Set<number> {
  const woff = readFileSync(new URL(`../public/fonts/${file}`, SRC));
  const KNOWN_TAGS = 'cmap head hhea hmtx maxp name OS/2 post cvt  fpgm glyf loca prep CFF  VORG EBDT EBLC gasp hdmx kern LTSH PCLT VDMX vhea vmtx BASE GDEF GPOS GSUB EBSC JSTF MATH CBDT CBLC COLR CPAL SVG  sbix acnt avar bdat bloc bsln cvar fdsc feat fmtx fvar gvar hsty just lcar mort morx opbd prop trak Zapf Silf Glat Gloc Feat Sill';
  let at = 48;
  const base128 = () => {
    let n = 0;
    for (;;) {
      const b = woff[at++];
      n = n * 128 + (b & 0x7f);
      if (!(b & 0x80)) return n;
    }
  };
  let offset = 0;
  let cmapAt = -1;
  for (let i = 0; i < woff.readUInt16BE(12); i++) {
    const flags = woff[at++];
    let tag = KNOWN_TAGS.slice((flags & 63) * 5, (flags & 63) * 5 + 4);
    if ((flags & 63) === 63) {
      tag = woff.toString('latin1', at, at + 4);
      at += 4;
    }
    const size = base128();
    const version = flags >> 6;
    const transformed = tag === 'glyf' || tag === 'loca' ? version !== 3 : version !== 0;
    const stored = transformed ? base128() : size;
    if (tag === 'cmap') cmapAt = offset;
    offset += stored;
  }
  const tables = brotliDecompressSync(woff.subarray(at, at + woff.readUInt32BE(20)));
  const cmap = tables.subarray(cmapAt);

  const found = new Set<number>();
  for (let i = 0; i < cmap.readUInt16BE(2); i++) {
    const t = cmap.readUInt32BE(4 + i * 8 + 4);
    const format = cmap.readUInt16BE(t);
    if (format === 12) {
      for (let g = 0; g < cmap.readUInt32BE(t + 12); g++) {
        const [from, to] = [cmap.readUInt32BE(t + 16 + g * 12), cmap.readUInt32BE(t + 20 + g * 12)];
        for (let c = from; c <= to; c++) found.add(c);
      }
    } else if (format === 4) {
      const segments = cmap.readUInt16BE(t + 6) / 2;
      for (let g = 0; g < segments; g++) {
        const to = cmap.readUInt16BE(t + 14 + g * 2);
        const from = cmap.readUInt16BE(t + 16 + segments * 2 + g * 2);
        for (let c = from; c <= to && c !== 0xffff; c++) found.add(c);
      }
    }
  }
  return found;
}

/** file -> what its unicode-range lists. */
const RANGES = new Map(
  [...CSS.matchAll(/@font-face\s*{([^}]*)}/g)].flatMap(([, face]): Array<[string, Set<number>]> => {
    const file = /url\('\/fonts\/(Inter[\w.]*\.woff2)'\)/.exec(face)?.[1];
    const range = /unicode-range:([^;]+);/.exec(face)?.[1];
    if (!file || !range) return [];
    const listed = new Set<number>();
    for (const part of range.split(',')) {
      const [from, to = from] = part.trim().replace(/^U\+/i, '').split('-').map((x) => parseInt(x, 16));
      for (let c = from; c <= to; c++) listed.add(c);
    }
    return [[file, listed]];
  }),
);
const SMALL = ['Inter.latin.var.woff2', 'Inter.cyrillic.var.woff2'];

const name = (c: number): string => `${String.fromCodePoint(c)} U+${c.toString(16).toUpperCase()}`;

describe('the files of Inter', () => {
  it('are three, each with its range', () => {
    expect([...RANGES.keys()].sort()).toEqual([...SMALL, 'Inter.var.woff2'].sort());
  });

  it.each(SMALL)('%s has every character the whole font has in its range, and no other', (file) => {
    const whole = charactersOf('Inter.var.woff2');
    expect(whole.size, 'the whole font was read').toBeGreaterThan(2000);
    const meant = [...RANGES.get(file)!].filter((c) => whole.has(c)).sort((a, b) => a - b);
    const has = [...charactersOf(file)].sort((a, b) => a - b);
    expect(has.map(name)).toEqual(meant.map(name));
  });

  it('are asked for by one page without doubt: no character is in two ranges', () => {
    const seen = new Map<number, string>();
    const twice: string[] = [];
    // The whole font's range may repeat what it leaves to a small file: the last face that has it wins.
    for (const file of SMALL) {
      for (const c of RANGES.get(file)!) {
        if (seen.has(c)) twice.push(name(c));
        seen.set(c, file);
      }
    }
    expect(twice).toEqual([]);
  });
});

describe('what the interface prints', () => {
  const whole = charactersOf('Inter.var.woff2');
  const small = (c: number): boolean => SMALL.some((file) => RANGES.get(file)!.has(c));

  const dir = new URL('i18n/locales/', SRC);
  it.each(readdirSync(dir))('%s: needs the small files alone, for every character Inter has', (locale) => {
    const texts = ['common', 'common2'].map((file) => readFileSync(new URL(`${locale}/${file}.json`, dir), 'utf-8'));
    const printed = new Set<number>();
    for (const value of texts.flatMap((text) => [...text.matchAll(/:\s*("(?:[^"\\]|\\.)*")/g)].map((m) => JSON.parse(m[1]) as string))) {
      for (const ch of value) printed.add(ch.codePointAt(0)!);
    }
    expect(printed.size).toBeGreaterThan(40);
    expect([...printed].filter((c) => whole.has(c) && !small(c)).map(name)).toEqual([]);
  });
});
