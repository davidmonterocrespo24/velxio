/**
 * electricalResolveHook — lets non-SPICE code request an electrical re-solve
 * without importing the service singleton (which would create a dependency
 * cycle: customChips -> spice service -> store -> components -> customChips).
 *
 * `start.ts` registers the service's `tick()` here on mount; a custom chip
 * calls `requestElectricalResolve()` when it toggles an output pin so the
 * netlist is rebuilt with the chip's new pin voltages and the LEDs / analog
 * parts on its net update. The service coalesces overlapping ticks, so this is
 * safe to call frequently.
 */

let hook: (() => void) | null = null;

export function setElectricalResolveHook(fn: (() => void) | null): void {
  hook = fn;
}

export function requestElectricalResolve(): void {
  if (!hook) return;
  try {
    hook();
  } catch {
    /* a failed solve must never break the chip's execution loop */
  }
}

let settled: (() => Promise<void>) | null = null;

/** `start.ts` registers the service's `whenPublished()` here, as it does its `tick()`. */
export function setCircuitSettledHook(fn: (() => Promise<void>) | null): void {
  settled = fn;
}

/**
 * Resolves once every solve that has been asked for by now is published, and
 * the pads it feeds have their levels: when a press that has just changed the
 * circuit is on its way to the board. At once without a service.
 */
export function circuitSettled(): Promise<void> {
  return settled ? settled() : Promise.resolve();
}

type PartListener = (componentId: string) => void;

const partListeners = new Set<PartListener>();

/**
 * A part puts something else into the circuit, by nothing that the canvas
 * shows: a program has written the register of a DAC. The circuit is solved
 * again, and who has cut a piece out of it (readBack) hears whose it is.
 */
export function partCircuitChanged(componentId: string): void {
  requestElectricalResolve();
  for (const listener of partListeners) listener(componentId);
}

export function onPartCircuitChange(listener: PartListener): () => void {
  partListeners.add(listener);
  return () => void partListeners.delete(listener);
}
