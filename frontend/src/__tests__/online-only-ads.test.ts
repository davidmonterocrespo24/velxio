/**
 * The OSS picker's cards for the parts and boards only the online editor has
 * (lib/onlineOnlyBoards). A batch of cards was generated with the suffix
 * " - available in the online editor" appended to descriptions that already
 * ended with it, so about thirty of them said it twice.
 */
import { describe, expect, it } from 'vitest';
import { ONLINE_ONLY_BOARD_ADS, ONLINE_ONLY_COMPONENT_ADS } from '../lib/onlineOnlyBoards';

const SUFFIX = ' - available in the online editor';
const occurrences = (text: string, part: string) => text.split(part).length - 1;

describe('online-only cards', () => {
  it('no card says "available in the online editor" more than once', () => {
    const repeated = [...ONLINE_ONLY_BOARD_ADS, ...ONLINE_ONLY_COMPONENT_ADS]
      .filter((card) => occurrences(card.description, 'available in the online editor') > 1)
      .map((card) => card.id);
    expect(repeated).toEqual([]);
  });

  it('a part card that carries the suffix ends with it', () => {
    const misplaced = ONLINE_ONLY_COMPONENT_ADS.filter(
      (card) => card.description.includes(SUFFIX) && !card.description.endsWith(SUFFIX),
    ).map((card) => card.id);
    expect(misplaced).toEqual([]);
  });

  it('every part card has its own id', () => {
    const ids = ONLINE_ONLY_COMPONENT_ADS.map((card) => card.id);
    expect(ids.filter((id, i) => ids.indexOf(id) !== i)).toEqual([]);
  });
});
