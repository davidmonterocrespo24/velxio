/**
 * symbolNames.ts: how the letters of a schematic symbol are painted, for the
 * parts drawn with a pale body: diodes, op-amps, flip-flops, regulators,
 * relays and optocouplers.
 *
 * They were all one dark grey (#333333), which is right inside the body. A pin
 * name beside it stands on the canvas, and on the dark one that grey is 1.4 to
 * 1: nobody could read which pin was which (2026-12-22). So a name is one of
 * two things, and none may lie across the body's edge, where it would have to
 * be both.
 */

/**
 * On the canvas: its own colour for the letters of a symbol, which the theme
 * changes by itself (TransistorElements.ts says how).
 *
 * The outline has the colour of the canvas, so nothing of it shows there. It is
 * for a part seated on a breadboard, which is pale in both themes: the letters
 * of the dark theme would vanish on it.
 */
export const ON_CANVAS =
  'fill="var(--color-symbol-label)" stroke="var(--color-canvas-bg)" stroke-width="1.6" stroke-linejoin="round" paint-order="stroke"';

/** Inside the body, which is pale in both themes. */
export const ON_BODY = 'fill="#333333"';
