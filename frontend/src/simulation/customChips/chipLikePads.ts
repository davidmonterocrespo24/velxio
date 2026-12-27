/**
 * Pads of ordinary parts that behave like a custom-chip output pin.
 *
 * A Grove relay or motor-driver brick switches its load from screw terminals,
 * and nothing inside the brick joins those terminals to the signal pin: the
 * coil is not connected to the contacts, exactly as a MOSFET's gate is not
 * connected to its channel. So a load wired to a terminal walks the net
 * looking for a board pin, finds none, and resolves to nothing — the part can
 * never drive it, however faithfully the brick's own simulation runs.
 *
 * Custom chips already solved this problem: an output pin with no board GPIO
 * on its net gets a stable synthetic pin NUMBER (see ./syntheticPins), so the
 * chip's driver and every component on that net share one PinManager key. This
 * module is the seam that lets any part opt a NAMED PAD into the same
 * treatment — the wire walk mints `syntheticChipPin(componentId, padName)` for
 * it just as it would for a chip pin, and the part's own simulation mirrors
 * its output state onto that key.
 *
 * Registration is by metadata id, so it covers every instance of the part on
 * the canvas. Kept dependency-light for the same reason as syntheticPins: both
 * the trace (simulation/PinTrace) and the pro-side drive resolver import it,
 * and neither may pull in React or the store.
 */

/** metadataId -> the pad names of that part which are chip-like. */
const chipLikePads = new Map<string, Set<string>>();
/** The parts whose chip-like pads the model of a chip drives. */
const drivenByChip = new Set<string>();

/**
 * Declare `pads` as the chip-like pads of `metadataId`. Registering the same
 * id again REPLACES its set, so a def that loses a pad stops claiming it —
 * module registries re-run on a hot reload, and a merge would leave the pad
 * behind forever.
 *
 * `chip`: the model of a chip drives them (ChipRuntime), and records what they
 * put out (./chipPinDrives). The others are contacts and drivers that the
 * part's own mapper draws in the circuit.
 */
export function registerChipLikePads(
  metadataId: string,
  pads: readonly string[],
  { chip = false } = {},
): void {
  chipLikePads.set(metadataId, new Set(pads));
  if (chip) drivenByChip.add(metadataId);
  else drivenByChip.delete(metadataId);
}

/** True if this part's pad was registered as chip-like. */
export function isChipLikePad(metadataId: string | undefined, pinName: string): boolean {
  if (metadataId === undefined) return false;
  return chipLikePads.get(metadataId)?.has(pinName) ?? false;
}

/** True if the model of a chip drives this pad. */
export function isChipOutputPad(metadataId: string | undefined, pinName: string): boolean {
  return drivenByChip.has(metadataId ?? '') && isChipLikePad(metadataId, pinName);
}

/** True if this part has any chip-like pad: it drives loads off its own pads. */
export function hasChipLikePads(metadataId: string | undefined): boolean {
  if (metadataId === undefined) return false;
  return (chipLikePads.get(metadataId)?.size ?? 0) > 0;
}

/** Drop every registration. Tests only — the registry is a module singleton. */
export function resetChipLikePadsForTest(): void {
  chipLikePads.clear();
  drivenByChip.clear();
}
