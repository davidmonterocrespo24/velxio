/**
 * Chip blobs a part keeps in its component properties.
 *
 * A chip model reads and writes named byte storage through vx_blob_size /
 * vx_blob_read / vx_blob_write (ChipRuntime, velxio-chip.h). The microSD card
 * gets its card image there. A chip-backed part with memory of its own (an
 * EEPROM's cells, a flash) declares its blobs in its registration
 * (ChipBackedPartSpec.blobs): each lives in one component property as base64,
 * the host hands it to the chip when the part attaches, and puts back what the
 * chip wrote while it runs and when it detaches. So the bytes a sketch wrote
 * in one Run are there in the next, and in the saved project.
 *
 * Pure and dependency-light: the registry (chipBackedParts) imports the type.
 */

export interface ChipBlobSpec {
  /**
   * Its size in bytes. The chip sees a blob of exactly this length, as a
   * memory has a fixed size: a saved value that is shorter is padded with
   * `fill`, a longer one is cut.
   */
  bytes: number;
  /** The component property that holds it, as base64. */
  property: string;
  /** What a byte nobody wrote holds (an erased EEPROM reads 0xFF). Default 0. */
  fill?: number;
}

/**
 * The bytes a blob starts a Run with: the property's base64, padded or cut to
 * the blob's size. A missing, empty or unreadable property gives a blank blob
 * (every byte `fill`).
 */
export function blobFromProperty(raw: unknown, spec: ChipBlobSpec): Uint8Array {
  const size = Number.isFinite(spec.bytes) ? Math.max(0, Math.floor(spec.bytes)) : 0;
  const out = new Uint8Array(size).fill((spec.fill ?? 0) & 0xff);
  if (typeof raw !== 'string' || raw === '') return out;
  let bin: string;
  try {
    bin = atob(raw);
  } catch {
    console.warn(`[chip] property ${spec.property} is not base64; the blob starts blank`);
    return out;
  }
  const n = Math.min(size, bin.length);
  for (let i = 0; i < n; i++) out[i] = bin.charCodeAt(i);
  return out;
}

/** A blob as its property stores it: base64. */
export function blobToProperty(bytes: Uint8Array): string {
  let bin = '';
  // Chunked: String.fromCharCode takes its bytes as arguments, and a 32 KiB
  // EEPROM in one call is near the argument limit of some engines.
  const CHUNK = 0x2000;
  for (let i = 0; i < bytes.length; i += CHUNK) {
    bin += String.fromCharCode(...bytes.subarray(i, i + CHUNK));
  }
  return btoa(bin);
}
