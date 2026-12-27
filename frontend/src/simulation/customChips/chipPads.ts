/**
 * What a chip does with its pads, read off its code before it is hosted: which
 * of them its chip_setup puts on an SPI or an I2C bus, and which are outputs.
 * A chip with pins on several boards lives on the one it answers the soonest
 * (chipHome), and that is known only once chip_setup has run. So it runs here
 * first, on a copy that touches nothing, as for the UART pads of a chip that
 * runs in a worker (chipUartPads).
 */
import { PinManager } from '../PinManager';
import { ChipInstance } from './ChipRuntime';
import type { ChipPads } from './chipHome';

export interface ChipPadsOptions {
  /** The canvas pad of each chip pin that is named apart. */
  pads?: Readonly<Record<string, string>>;
  /** A chip may pick its pads from these. */
  attrs?: Record<string, number>;
  strAttrs?: Record<string, string>;
  romBytes?: Uint8Array | null;
}

/** Null for a chip whose setup fails: the one that is hosted says why. */
export function readChipPads(wasm: WebAssembly.Module, opts: ChipPadsOptions = {}): ChipPads | null {
  const bus = new Set<string>();
  let inst: ChipInstance | null = null;
  try {
    inst = ChipInstance.createSync({
      wasm,
      pinManager: new PinManager(),
      busPads: opts.pads ?? null,
      attrs: new Map(Object.entries(opts.attrs ?? {})),
      strAttrs: new Map(Object.entries(opts.strAttrs ?? {})),
      romBytes: opts.romBytes ?? null,
      log: () => {},
      onBusPads: (pads, kind) => {
        if (kind !== 'uart') for (const p of pads) bus.add(p);
      },
    });
    inst.start();
    const inputs = new Set<string>();
    const outputs = new Set<string>();
    for (const { pad, output } of inst.padModes()) if (!bus.has(pad)) (output ? outputs : inputs).add(pad);
    return { bus, inputs, outputs };
  } catch {
    return null;
  } finally {
    inst?.dispose();
  }
}
