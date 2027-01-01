/**
 * Part ids that were renamed. A saved project keeps the id it was saved
 * with, so the old name still has to find the part: its catalogue entry and
 * its behaviour.
 *
 * `pro-ground` was the ground symbol while it lived in the online editor
 * only; it is `gnd` now, Wokwi's name for it.
 */
const RENAMED: Record<string, string> = {
  'pro-ground': 'gnd',
};

/** The id a part goes by today. */
export function currentPartId(id: string): string {
  return RENAMED[id] ?? id;
}
