/**
 * The moment an output of a chip changes, for whoever answers a program's next
 * instruction with it (readBack). What the output is by then is on record in
 * chipPinDrives.
 */
type Listener = (chipId: string, pin: string) => void;

const listeners = new Set<Listener>();

export function onChipDrive(listener: Listener): () => void {
  listeners.add(listener);
  return () => void listeners.delete(listener);
}

export function chipDriveChanged(chipId: string, pin: string): void {
  for (const listener of listeners) listener(chipId, pin);
}
