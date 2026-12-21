/**
 * The defaults that stand in for what a saved part does not carry.
 *
 * A part's `defaultValues` are what a part placed NOW gets. A property whose
 * own `defaultValue` differs from that says what its ABSENCE means: the part
 * was saved before the property existed. A custom chip placed now is drawn as
 * a breakout (`layout: 'breakout'`); one saved before carries no layout and is
 * drawn classic, which is what its wires were laid to. Filling a saved part's
 * gaps from `defaultValues` would draw it as a new one, so those defaults are
 * left out and the element's own default applies, as on the canvas, which
 * sets only the properties a part carries.
 */
export interface PartDefaults {
  defaultValues?: Record<string, unknown>;
  properties?: ReadonlyArray<{ name?: string; defaultValue?: unknown }>;
}

export function savedPartDefaults(meta: PartDefaults): Record<string, unknown> {
  const out: Record<string, unknown> = { ...(meta.defaultValues ?? {}) };
  for (const p of meta.properties ?? []) {
    if (p.name && p.name in out && 'defaultValue' in p && p.defaultValue !== out[p.name]) {
      delete out[p.name];
    }
  }
  return out;
}

/**
 * The values a chip from the user's My Chips library is placed with: its own
 * stored values over a fresh custom chip's, so what it does not store (its
 * layout, which the library predates) is what any chip placed now gets. The
 * picker draws the chip's card with the same values, so the card shows the
 * chip that lands on the canvas.
 */
export function libraryChipDefaults(
  chip: PartDefaults,
  freshChip: PartDefaults | undefined,
): Record<string, unknown> {
  return { ...(freshChip?.defaultValues ?? {}), ...(chip.defaultValues ?? {}) };
}

/** A My Chips entry: the custom-chip element with the library's flag. */
export function isLibraryChip(meta: { custom?: boolean; tagName?: string }): boolean {
  return Boolean(meta.custom) && meta.tagName === 'velxio-custom-chip';
}
