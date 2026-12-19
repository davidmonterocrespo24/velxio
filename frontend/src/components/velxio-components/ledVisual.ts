/**
 * How a board element draws one on-board LED from what the canvas hands it
 * (OnboardLedVisual): the colour, and how strongly it is lit.
 */
import type { OnboardLedVisual } from '../../types/board';

/**
 * The CSS colour a visual lights the LED with, or null for dark. An RGB
 * value is normalised to full brightness: an addressable LED driven at the
 * core's default RGB_BRIGHTNESS (64 of 255) is plainly lit on a bench, and a
 * dot at 25% alpha on the canvas would not be.
 */
export function ledVisualColor(
  visual: OnboardLedVisual | undefined,
  own: string | undefined,
): string | null {
  if (visual === undefined || visual === false) return null;
  if (visual === true) return own ?? '#ffffff';
  if (typeof visual === 'number') return visual > 0 ? (own ?? '#ffffff') : null;
  const m = Math.max(visual.r, visual.g, visual.b);
  if (m <= 0) return null;
  const k = 255 / m;
  const c = (v: number) => Math.min(255, Math.round(v * k));
  return `rgb(${c(visual.r)}, ${c(visual.g)}, ${c(visual.b)})`;
}

/**
 * The opacity a lit LED is drawn at. An LED on PWM gives light in proportion
 * to the duty and the eye reads that as about its square root: 10 % duty is
 * plainly lit.
 */
export function ledVisualOpacity(visual: OnboardLedVisual | undefined): number {
  return typeof visual === 'number' ? Math.sqrt(Math.min(1, Math.max(0, visual))) : 1;
}
