/**
 * Catalog parts that run a custom chip's model: chip-backed parts.
 *
 * A custom chip is a compiled C model (velxio-chip.h) that the custom-chip
 * host (parts/CustomChipPart) runs in the tab, or ships to a QEMU worker, and
 * wires to the circuit: its outputs drive the nets they are on (PinManager
 * keys and SPICE sources), the solve feeds its inputs back, and a pure
 * chip-to-chip net gets one shared key. That host used to read the model and
 * the pins from the component's own properties, so all of it served the
 * 'custom-chip' id alone. A catalog part with a fixed model (a logic IC, a
 * memory, a bus module) can run on the same host under its own id, with its
 * own element and pad names: registerChipBackedPart (parts/CustomChipPart)
 * does that, and records the part here.
 *
 * This registry is what every place that used to ask "is this a custom chip?"
 * asks instead (the chip net index, the solve's input feed, the SPICE mapper,
 * the store's sensor replay). Kept dependency-light, like chipLikePads: the
 * wire walk and the netlist builder import it, and neither may pull in the
 * chip runtime.
 */
import { registerChipLikePads } from './chipLikePads';
import type { ChipBlobSpec } from './chipBlobs';
import type { LogicOutputDrive } from '../spice/outputStage';

/** The metadata id of the user-programmed custom chip. */
export const CUSTOM_CHIP_ID = 'custom-chip';

export interface ChipBackedPartSpec {
  /**
   * The chip's compiled WASM, base64. Shipped in the bundle, not fetched: the
   * host compiles it synchronously the first time the part attaches, so the
   * chip is on its pins before the firmware's first instruction (a shiftOut()
   * in setup() would otherwise clock an instance that does not exist yet).
   */
  wasmBase64: string;
  /** Every pin the chip registers (its vx_pin_register names), as its chip.json lists them. */
  pins: readonly string[];
  /**
   * Chip pin name to the part's pad name, for the pins the part's element
   * names differently from the chip (saved projects keep the element's
   * names). A chip pin not listed is the pad of the same name.
   */
  pinRename?: Readonly<Record<string, string>>;
  /**
   * The pads the chip drives, by PAD name. They become chip-like pads (see
   * chipLikePads): the wire walk mints the chip's own synthetic pin for each,
   * so whatever is wired to one (an LED behind a resistor, a 7-segment
   * segment) follows it without touching the DOM. Outputs only: an input
   * registered here would take the key of the output wired to it, and the
   * two ends of a chain would each resolve to the other.
   */
  outputs: readonly string[];
  /**
   * The output stage of a driven pad in the circuit solve, by PAD name
   * (spice/outputStage). Unset, or undefined for a pad: a 74HC standard
   * output. A 74HC595's Q outputs are bus drivers.
   */
  outputDrive?: (pad: string) => LogicOutputDrive | undefined;
  /**
   * Attribute values the chip reads (vx_attr_read, vx_attr_string_read). The
   * component's own `properties.attrs` (the custom chip's storage) override
   * them.
   */
  attrs?: Readonly<Record<string, number | string>>;
  /** Resistors the module carries on its lines, by chip pin (ChipInstanceOptions.pulls). */
  pulls?: Readonly<Record<string, 'up' | 'down'>>;
  /**
   * Named byte storage the chip keeps from one Run to the next (vx_blob_*),
   * by blob name: an EEPROM's cells, a flash. Each one lives in a component
   * property as base64 (see chipBlobs), so what a sketch wrote is there at
   * the next Run and in the saved project. In this tab's host only: a part
   * that runs in a board's worker (hostInWorker) is given no blob there
   * (vx_blob_size answers 0).
   */
  blobs?: Readonly<Record<string, ChipBlobSpec>>;
  /**
   * Run the chip in the board's worker on a board that hosts chips there (a
   * QEMU ESP32 board, an STM32 board), as a custom chip is. Off by default:
   * a chip-backed part runs in this tab on every board. In a worker the
   * chip's outputs reach only the board's GPIOs and the pins of other chips
   * in that worker, never this tab: an LED, a 7-segment segment or the next
   * chip wired to an output pad would never move, onOutput would never be
   * called and no blob would be kept. Opt in only for a part whose outputs
   * all go to board pins or to a bus of the board (an I2C or SPI device that
   * must answer the guest within its transfer).
   */
  hostInWorker?: boolean;
  /**
   * Called in the tab when an output pad changes level, with the part's
   * element: an element that shows its outputs (an IC's state dots) follows
   * them here. The chip's nets are driven either way.
   */
  onOutput?: (element: HTMLElement, pad: string, high: boolean) => void;
}

const parts = new Map<string, ChipBackedPartSpec>();

/**
 * Record `metadataId` as chip-backed and claim its outputs as chip-like pads.
 * Registering the same id again REPLACES the entry (module registries re-run
 * on a hot reload). The part's simulation is registered by
 * registerChipBackedPart, which calls this.
 */
export function recordChipBackedPart(metadataId: string, spec: ChipBackedPartSpec): void {
  parts.set(metadataId, spec);
  registerChipLikePads(metadataId, spec.outputs, { chip: true });
}

/** The spec a chip-backed part was registered with, if `metadataId` is one. */
export function chipBackedPart(metadataId: string | undefined): ChipBackedPartSpec | undefined {
  return metadataId === undefined ? undefined : parts.get(metadataId);
}

/** True for a part a chip model runs: the custom chip, or a chip-backed part. */
export function isChipPart(metadataId: string | undefined): boolean {
  return metadataId === CUSTOM_CHIP_ID || chipBackedPart(metadataId) !== undefined;
}

/** The pad of the part that chip pin `pin` is. */
export function chipPinPad(spec: ChipBackedPartSpec, pin: string): string {
  return spec.pinRename?.[pin] ?? pin;
}

/** Every chip pin of a chip-backed part with the pad it is: [chip pin, pad]. */
export function chipBackedPinPads(spec: ChipBackedPartSpec): Array<[string, string]> {
  return spec.pins.filter(Boolean).map((pin): [string, string] => [pin, chipPinPad(spec, pin)]);
}

/**
 * True when (metadataId, pad) is a pin a chip model drives or reads: every
 * pin of a custom chip (its pads are its chip.json names), and the pads a
 * chip-backed part maps a chip pin to.
 */
export function isChipPad(metadataId: string | undefined, pad: string): boolean {
  if (metadataId === CUSTOM_CHIP_ID) return true;
  const spec = chipBackedPart(metadataId);
  if (!spec) return false;
  return spec.pins.some((pin) => pin && chipPinPad(spec, pin) === pad);
}

/** Drop every registration. Tests only: the registry is a module singleton. */
export function resetChipBackedPartsForTest(): void {
  parts.clear();
}
