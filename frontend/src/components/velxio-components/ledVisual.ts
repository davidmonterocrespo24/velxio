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

/**
 * Light the dot that lies on an LED's body (`size` px across), or put it out.
 *
 * A white-hot core inside the LED's colour and a halo around the body: at the
 * zoom people work at (0.5 to 1) the body alone is a few px and reads as
 * "slightly different grey", the halo is what says lit. The halo never shrinks
 * below an 8 px body's, so a 0603 (the SuperMini's, the XIAO's) glows as wide
 * as the DevKit V1's.
 */
export function lightLedDot(
  el: HTMLElement,
  visual: OnboardLedVisual | undefined,
  size: number,
  own: string | undefined,
): void {
  const color = ledVisualColor(visual, own);
  if (!color) {
    el.style.opacity = '0';
    return;
  }
  const glow = Math.max(8, size);
  el.style.background = `radial-gradient(circle, #ffffff 0%, ${color} 45%, ${color} 100%)`;
  el.style.boxShadow = `0 0 ${glow}px ${Math.round(glow / 2)}px ${color}`;
  el.style.opacity = String(ledVisualOpacity(visual));
}
