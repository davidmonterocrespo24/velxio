/**
 * Two stacked panels sharing a handle (the serial monitor above the scope,
 * velxio/velxio-prod#276): dragging the handle up by `up` pixels gives that
 * much height to the lower panel and takes it from the upper one, kept within
 * both panels' limits so the pair never changes size.
 */
export function tradeHeight(
  start: { upper: number; lower: number },
  up: number,
  min: number,
  max: number,
): { upper: number; lower: number } {
  const lo = Math.max(min - start.lower, start.upper - max);
  const hi = Math.min(max - start.lower, start.upper - min);
  const moved = Math.max(lo, Math.min(hi, up));
  return { upper: start.upper - moved, lower: start.lower + moved };
}
