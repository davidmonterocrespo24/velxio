/**
 * Custom Chip part — registers the 'custom-chip' metadata id with the
 * PartSimulationRegistry. On every sim start (hexEpoch change), instantiates
 * a ChipInstance per Custom Chip on the canvas and disposes it on cleanup.
 *
 * Wires are resolved using the standard `getArduinoPinHelper` provided by
 * DynamicComponent — chip pin names from chip.json get mapped to real
 * Arduino pin numbers based on the diagram's wire connections.
 *
 * The host itself (attachChipHost) serves any part a chip model runs: the
 * custom chip, whose model and pins are its own properties, and every
 * catalog part registered with registerChipBackedPart below, whose model is
 * fixed and whose pads may be named apart from the chip's pins.
 */
import { PartSimulationRegistry } from './PartSimulationRegistry';
import { ChipInstance, decodeWasmBase64, detectSimulatorKind } from '../customChips';
import { hostsChipsInWorker } from '../customChips/simulatorBridges';
import { b64ToBytes, inflateZlib, spliceFramebufferRows } from '../customChips/inflateZlib';
import type { ChipFramebufferFrame } from '../Esp32Bridge';
import { chipVirtualPin } from '../customChips/chipVirtualPin';
import { getBoardPinManager, getBoardSimulator, useSimulatorStore } from '../../store/useSimulatorStore';
import { useElectricalStore } from '../../store/useElectricalStore';
import { normalizeChipPinNames, normalizeChipPulls } from '../customChips/chipJson';
import { clearChipDrives } from '../customChips/chipPinDrives';
import { isSyntheticChipPin, syntheticChipPin } from '../customChips/syntheticPins';
import {
  chipHome,
  chipOnSeveralBoards,
  chipPinKey,
  noteChipHost,
  noteChipPads,
  rankChipHomes,
} from '../customChips/chipHome';
import { resolveChipNetMembers } from '../customChips/chipNets';
import { readChipPads } from '../customChips/chipPads';
import { requestElectricalResolve } from '../spice/electricalResolveHook';
import { runChipAttachExtensions } from '../customChips/chipAttachExtensions';
import { chipUartOwner } from '../customChips/ChipRuntime';
import { padVoltsFor, samePadVolts } from '../customChips/padVolts';
import { seedRailPads } from '../customChips/chipRailPads';
import { seatChip } from '../customChips/chipSeats';
import { readChipUartPads } from '../customChips/chipUartPads';
import { withPartPinOwnership } from '../partPinOwnership';
import { setAdcVoltage, analogRailVolts } from './partUtils';
import { attachDigitalPins, attachUartEndpoint } from '../buses';
import { busRegistry } from '../buses/registry';
import { bytesToBase64 } from '../buses/busChips';
import { setBoardPinPull, type BoardPinHost } from '../customChips/busNets';
import type { BusKind } from '../buses/pinFunctions';
import { isBusCapable, type GuestClock, type UartHandle } from '../buses/types';
import {
  CUSTOM_CHIP_ID,
  chipBackedPart,
  recordChipBackedPart,
  type ChipBackedPartSpec,
} from '../customChips/chipBackedParts';
import { blobFromProperty, blobToProperty, type ChipBlobSpec } from '../customChips/chipBlobs';
import {
  CHIP_FAULT_EVENT,
  chipRunErrorSentence,
  chipRunStarted,
  chipErrorText,
  reportChipConnectFailure,
  reportChipOutput,
  reportChipStartFailure,
  type ChipFaultDetail,
} from '../customChips/chipOutput';

/**
 * Compiled modules by their WASM, so a chip compiles once per page however
 * many times its part re-attaches. The key is the base64 the project stores;
 * a chip the user recompiles is a new key. Bounded: the entries are the few
 * chips of the open project, and a page that outgrows the bound just compiles
 * the oldest again.
 */
const compiledModules = new Map<string, WebAssembly.Module>();
const COMPILED_MODULES_MAX = 16;

export function compiledChipModule(wasmBase64: string): WebAssembly.Module | undefined {
  const m = compiledModules.get(wasmBase64);
  if (m) {
    // Most recently used last, so the bound drops the stalest.
    compiledModules.delete(wasmBase64);
    compiledModules.set(wasmBase64, m);
  }
  return m;
}

export function rememberChipModule(wasmBase64: string, module: WebAssembly.Module): void {
  compiledModules.delete(wasmBase64);
  compiledModules.set(wasmBase64, module);
  while (compiledModules.size > COMPILED_MODULES_MAX) {
    const oldest = compiledModules.keys().next().value;
    if (oldest === undefined) break;
    compiledModules.delete(oldest);
  }
}

// Physical-key (KeyboardEvent.code) -> Galaksija keyboard matrix offset, from
// the libretro Galaksija core's keyMap. The chip's set_key takes this offset;
// reading 0x2000+offset on the bus returns pressed/released.
const GALAKSIJA_KEY_OFFSET: Record<string, number> = {
  KeyA: 1,
  KeyB: 2,
  KeyC: 3,
  KeyD: 4,
  KeyE: 5,
  KeyF: 6,
  KeyG: 7,
  KeyH: 8,
  KeyI: 9,
  KeyJ: 10,
  KeyK: 11,
  KeyL: 12,
  KeyM: 13,
  KeyN: 14,
  KeyO: 15,
  KeyP: 16,
  KeyQ: 17,
  KeyR: 18,
  KeyS: 19,
  KeyT: 20,
  KeyU: 21,
  KeyV: 22,
  KeyW: 23,
  KeyX: 24,
  KeyY: 25,
  KeyZ: 26,
  ArrowUp: 27,
  ArrowDown: 28,
  ArrowLeft: 29,
  Backspace: 29,
  ArrowRight: 30,
  Space: 31,
  Digit0: 32,
  Digit1: 33,
  Digit2: 34,
  Digit3: 35,
  Digit4: 36,
  Digit5: 37,
  Digit6: 38,
  Digit7: 39,
  Digit8: 40,
  Digit9: 41,
  Semicolon: 42,
  Quote: 43,
  Comma: 44,
  Equal: 45,
  Period: 46,
  Slash: 47,
  Enter: 48,
  Tab: 49,
  Delete: 51,
  ShiftLeft: 53,
  ShiftRight: 53,
};

/**
 * The guest clock of the board a part's simulator stands for, or null when
 * it has none: the board-less stub, or a bridge that offers no binding.
 */
function readGuestClock(sim: unknown): GuestClock | null {
  if (!isBusCapable(sim)) return null;
  return sim.getBusBinding()?.clock ?? null;
}

/**
 * One chip model on one component, as the host runs it: the WASM, the chip's
 * pins and the pads they are, and what the chip reads at setup. The custom
 * chip reads all of it from its component's properties (customChipModel);
 * a chip-backed part from its registration (registerChipBackedPart).
 */
export interface ChipHostModel {
  /** The part's metadata id: the log tag and the attach extensions' word for it. */
  metadataId: string;
  /** The chip's compiled WASM, base64 (also what a QEMU worker is sent). */
  wasmBase64: string;
  /**
   * The compiled module, when the part has it in hand: the instance is then
   * made synchronously, inside attachEvents. Without one the host compiles
   * once per distinct WASM (compiledChipModule) and the first attach waits.
   */
  module?: () => WebAssembly.Module | null;
  /** The chip's pin names (chip.json "pins"). */
  pins: readonly string[];
  /** Chip pin name to component pad, for the pins the part names apart. */
  pads: Readonly<Record<string, string>>;
  /** The module's resistors, by chip pin name (chip.json "pulls"). */
  pulls: Record<string, 'up' | 'down'>;
  display: { width: number; height: number } | null;
  /** Numeric attributes (vx_attr_read) and string ones (vx_attr_string_read). */
  attrs: Record<string, number>;
  strAttrs: Record<string, string>;
  /** External ROM (vx_rom_size / vx_rom_read). */
  romBytes: Uint8Array | null;
  /**
   * Browser host only: called when one of these PADS changes level, so an
   * element that shows its outputs follows them. The nets move either way.
   */
  outputs?: readonly string[];
  onOutput?: (pad: string, high: boolean) => void;
  /**
   * Browser host only: named byte storage the chip starts with (vx_blob_*),
   * and where what it writes there goes. onBlobsWritten is given the current
   * bytes of each blob the chip wrote since the last call: at most every
   * BLOB_SAVE_GAP_MS while it runs, and once more when it detaches.
   */
  blobs?: ReadonlyMap<string, Uint8Array>;
  onBlobsWritten?: (written: ReadonlyMap<string, Uint8Array>) => void;
  /**
   * A chip-backed part that asks to run in a board's worker
   * (ChipBackedPartSpec.hostInWorker). The custom chip always may; see
   * chipRunsInWorker.
   */
  hostInWorker?: boolean;
}

/**
 * Whether `model` runs in the board's worker on `simulator` rather than in
 * this tab: an ESP32-kind bridge (QEMU, or the STM32 worker behind the same
 * surface) that hosts chips there, for the custom chip or a chip-backed part
 * that opts in. Every other chip-backed part stays in this tab, where its
 * outputs drive the canvas: in a worker a pin the chip writes reaches only
 * the board's GPIOs and the other chips there, so an LED or a 7-segment on a
 * 74HC595 output stayed dark on those boards, and onOutput never ran.
 */
export function chipRunsInWorker(
  simulator: unknown,
  model: Pick<ChipHostModel, 'metadataId' | 'hostInWorker'>,
): boolean {
  const sim = simulator as { registerSensor?: unknown } | null;
  if (model.metadataId !== CUSTOM_CHIP_ID && model.hostInWorker !== true) return false;
  return (
    detectSimulatorKind(sim) === 'esp32' &&
    typeof sim?.registerSensor === 'function' &&
    hostsChipsInWorker(sim)
  );
}

// Of the boards a chip has pins on, its home is one whose time it can keep.
rankChipHomes((boardId, metadataId) => {
  if (busRegistry.hasClock(boardId)) return 'clock';
  const { hostInWorker } = chipBackedPart(metadataId) ?? {};
  return chipRunsInWorker(getBoardSimulator(boardId), { metadataId, hostInWorker }) ? 'worker' : 'none';
});

/** Shortest gap between two saves of a running chip's blobs. A sketch that
 *  writes its EEPROM in loop() would otherwise re-encode it every frame. */
const BLOB_SAVE_GAP_MS = 500;

/**
 * The blobs of a chip-backed part as its component holds them (chipBlobs), or
 * undefined for a part that declares none.
 */
function savedBlobs(
  specs: Readonly<Record<string, ChipBlobSpec>> | undefined,
  props: Record<string, unknown> | undefined,
): Map<string, Uint8Array> | undefined {
  if (!specs) return undefined;
  const out = new Map<string, Uint8Array>();
  for (const [name, spec] of Object.entries(specs)) out.set(name, blobFromProperty(props?.[spec.property], spec));
  return out;
}

/**
 * Put the blobs a chip wrote back into its component's properties. A part
 * deleted meanwhile has nowhere to keep them, and neither has one whose canvas
 * was replaced since the chip attached (`hydrationSeq`, the store's count of
 * bulk loads, as it stood at the attach): a project or an example loaded
 * while the chip still had unsaved writes may hold a component with the same
 * id (gallery projects reuse ids such as u1), and the last writes of the old
 * chip, saved at its detach or by the next tick, landed in that one.
 */
function persistBlobs(
  componentId: string,
  specs: Readonly<Record<string, ChipBlobSpec>>,
  written: ReadonlyMap<string, Uint8Array>,
  hydrationSeq: number,
): void {
  const store = useSimulatorStore.getState();
  if (store.hydrationSeq !== hydrationSeq) return;
  const component = store.components.find((c) => c.id === componentId);
  if (!component) return;
  const patch: Record<string, string> = {};
  for (const [name, bytes] of written) {
    const spec = specs[name];
    if (spec) patch[spec.property] = blobToProperty(bytes);
  }
  if (Object.keys(patch).length === 0) return;
  store.updateComponent(componentId, { properties: { ...component.properties, ...patch } });
}

/**
 * A chip's attribute values, read both ways: as numbers for vx_attr_read and
 * as text for vx_attr_string_read. Which one an attribute is, only the chip
 * says, when it registers it, so every value goes to both maps and each read
 * takes its own: "3.3V" is 3.3 to a numeric attribute and "3.3V" to a text
 * one, and 42 is "42" to a text one. Text that began with a digit used to
 * reach only the numeric map, so a text attribute read its C default
 * (velxio-prod #494). The numeric reading is parseFloat's, as it was.
 */
export function splitAttrs(raw: Record<string, unknown>): {
  attrs: Record<string, number>;
  strAttrs: Record<string, string>;
} {
  const attrs: Record<string, number> = {};
  const strAttrs: Record<string, string> = {};
  for (const [k, v] of Object.entries(raw)) {
    const n = typeof v === 'number' ? v : parseFloat(String(v));
    if (!Number.isNaN(n)) attrs[k] = n;
    if (typeof v === 'string') strAttrs[k] = v;
    else if (typeof v === 'number' && Number.isFinite(v)) strAttrs[k] = String(v);
  }
  return { attrs, strAttrs };
}

/** What a note of the buses calls a chip: the name its author gave it and its id on the canvas. */
function chipLabel(componentId: string): string {
  const component = useSimulatorStore.getState().components.find((c) => c.id === componentId);
  const name = (component?.properties as Record<string, unknown> | undefined)?.chipName;
  return typeof name === 'string' && name.trim() ? `${name.trim()} (${componentId})` : componentId;
}

/**
 * The custom chip's model, read from its component's properties, or null
 * when there is nothing to run (no component, no compiled WASM yet, a
 * chip.json that does not parse).
 */
function customChipModel(componentId: string): ChipHostModel | null {
  const component = useSimulatorStore.getState().components.find((c) => c.id === componentId);
  if (!component) {
    console.warn(`[custom-chip] component ${componentId} not found in store`);
    return null;
  }

  const props = component.properties as Record<string, unknown>;
  const wasmBase64 = String(props.wasmBase64 ?? '');
  const chipJsonStr = String(props.chipJson ?? '{}');
  if (!wasmBase64) {
    console.info(`[custom-chip] ${componentId} has no compiled WASM yet — skipping.`);
    return null;
  }

  let pins: string[] = [];
  let display: { width: number; height: number } | null = null;
  let pulls: Record<string, 'up' | 'down'> = {};
  try {
    // An empty chipJson (agent-placed chip before programming) is not an
    // error — treat it like a pinless chip rather than throwing on ''.
    const obj = chipJsonStr.trim() ? JSON.parse(chipJsonStr) : {};
    pins = normalizeChipPinNames(obj.pins);
    // The module's own resistors on its lines (a TM1637 board's 10k
    // pull-ups): weak drivers of the board pins those pads reach.
    pulls = normalizeChipPulls(obj.pulls);
    if (
      obj.display &&
      typeof obj.display.width === 'number' &&
      typeof obj.display.height === 'number'
    ) {
      display = { width: obj.display.width, height: obj.display.height };
    }
  } catch (e) {
    console.warn(`[custom-chip] ${componentId} chip.json parse error:`, e);
    return null;
  }
  if (pins.length === 0) {
    console.warn(`[custom-chip] ${componentId} declares no pins — chip will be inert.`);
  }

  // Pull saved attribute values from the component's properties.
  let attrs: ReturnType<typeof splitAttrs> = { attrs: {}, strAttrs: {} };
  try {
    attrs = splitAttrs((props.attrs ?? {}) as Record<string, unknown>);
  } catch {
    /* ignore */
  }

  // Pull external ROM bytes (base64-encoded) if the chip's program lives
  // in a project file like .s / .hex / .bin compiled to romBytes by the
  // backend. CPU-emulator chips use this via vx_rom_size / vx_rom_read.
  let romBytes: Uint8Array | null = null;
  const romB64 = String(props.romBytes ?? '');
  if (romB64) {
    try {
      const bin = atob(romB64);
      const bytes = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
      romBytes = bytes;
    } catch (e) {
      console.warn(`[custom-chip] ${componentId} romBytes is not valid base64:`, e);
    }
  }

  return {
    metadataId: CUSTOM_CHIP_ID,
    wasmBase64,
    // A plain chip's pin names are its pad names.
    pins,
    pads: {},
    pulls,
    display,
    attrs: attrs.attrs,
    strAttrs: attrs.strAttrs,
    romBytes,
  };
}

/**
 * Marks a custom chip that did not start (chipOutput's CHIP_FAULT_EVENT, from
 * this tab or from the ESP32 worker): a red outline, and the sentence on
 * hover. It goes when the chip starts again, or when the part detaches.
 */
export function markChipFaults(element: Element, componentId: string): () => void {
  const el = element as HTMLElement;
  if (
    typeof window === 'undefined' ||
    typeof window.addEventListener !== 'function' ||
    !el?.style ||
    typeof el.setAttribute !== 'function'
  ) {
    return () => {};
  }
  const title = el.getAttribute('title');
  let marked = false;
  const unmark = () => {
    if (!marked) return;
    marked = false;
    delete el.dataset.chipFault;
    if (title === null) el.removeAttribute('title');
    else el.setAttribute('title', title);
    el.style.outline = '';
    el.style.outlineOffset = '';
  };
  const onFault = (e: Event) => {
    const detail = (e as CustomEvent<ChipFaultDetail>).detail;
    if (!detail || detail.componentId !== componentId) return;
    if (detail.message === null) {
      unmark();
      return;
    }
    marked = true;
    el.dataset.chipFault = detail.message;
    el.setAttribute('title', detail.message);
    el.style.outline = '2px solid #e53935';
    el.style.outlineOffset = '2px';
  };
  window.addEventListener(CHIP_FAULT_EVENT, onFault);
  return () => {
    window.removeEventListener(CHIP_FAULT_EVENT, onFault);
    unmark();
  };
}

PartSimulationRegistry.register(CUSTOM_CHIP_ID, {
  attachEvents: (element, simulator, getArduinoPin, componentId) => {
    const model = customChipModel(componentId);
    if (!model) return () => {};
    const unmark = markChipFaults(element, componentId);
    const detach = attachChipHost(simulator, getArduinoPin, componentId, model);
    return () => {
      detach();
      unmark();
    };
  },
});

/**
 * Register a catalog part that runs a chip model: `metadataId` gets this
 * host, with the model and the pin names of `spec`, and every place that
 * treats a custom chip as a chip treats this part as one too (the wire
 * walk's chip-like outputs, the chip net index, the solve's input feed, the
 * SPICE sources of its outputs; see customChips/chipBackedParts). The WASM
 * is compiled once, synchronously, at the part's first attach. It runs in
 * this tab on every board, unless `spec.hostInWorker` sends it to the worker
 * of a board that hosts chips there (chipRunsInWorker).
 *
 * Generic on purpose: an extension (a private build's catalog) registers its
 * own chip-backed parts the same way.
 */
export function registerChipBackedPart(metadataId: string, spec: ChipBackedPartSpec): void {
  recordChipBackedPart(metadataId, spec);
  // undefined: not tried yet; null: it cannot be compiled here, and the
  // host takes its async path (which reports why).
  let module: WebAssembly.Module | null | undefined;
  const compiled = (): WebAssembly.Module | null => {
    if (module === undefined) {
      try {
        module = new WebAssembly.Module(decodeWasmBase64(spec.wasmBase64) as BufferSource);
      } catch (e) {
        // The host says what this costs, naming the part (attachChipHost).
        console.warn(`[${metadataId}] the browser refused to compile the chip model synchronously:`, e);
        module = null;
      }
    }
    return module;
  };
  PartSimulationRegistry.register(metadataId, {
    attachEvents: (element, simulator, getArduinoPin, componentId) => {
      // The part's own attribute storage is the custom chip's: properties.attrs,
      // over the values the registration gives.
      const component = useSimulatorStore.getState().components.find((c) => c.id === componentId);
      const saved = (component?.properties as Record<string, unknown> | undefined)?.attrs;
      const { attrs, strAttrs } = splitAttrs({
        ...(spec.attrs ?? {}),
        ...(saved && typeof saved === 'object' ? (saved as Record<string, unknown>) : {}),
      });
      const onOutput = spec.onOutput;
      const blobSpecs = spec.blobs;
      // The canvas this chip belongs to: its writes go back only to it.
      const hydrationSeq = useSimulatorStore.getState().hydrationSeq;
      return attachChipHost(simulator, getArduinoPin, componentId, {
        metadataId,
        wasmBase64: spec.wasmBase64,
        module: compiled,
        pins: spec.pins,
        pads: spec.pinRename ?? {},
        pulls: { ...(spec.pulls ?? {}) },
        display: null,
        attrs,
        strAttrs,
        romBytes: null,
        outputs: spec.outputs,
        onOutput: onOutput ? (pad, high) => onOutput(element, pad, high) : undefined,
        blobs: savedBlobs(blobSpecs, component?.properties as Record<string, unknown> | undefined),
        onBlobsWritten: blobSpecs
          ? (written) => persistBlobs(componentId, blobSpecs, written, hydrationSeq)
          : undefined,
        hostInWorker: spec.hostInWorker === true,
      });
    },
  });
}

/** The slice of a PinManager the output mirror needs. */
interface PinWatchHost {
  onPinChange?: (pin: number, cb: (pin: number, state: boolean) => void) => () => void;
  getPinState?: (pin: number) => boolean | null;
}

/**
 * Report each of `model.outputs` to `onOutput` as the key its chip pin
 * resolved to moves, starting with the level it is at now. Returns the
 * unsubscribe.
 */
function watchOutputPads(
  pinManager: PinWatchHost | undefined,
  model: ChipHostModel,
  wires: ReadonlyMap<string, number>,
  onOutput: (pad: string, high: boolean) => void,
): () => void {
  if (!pinManager?.onPinChange) return () => {};
  const outputs = new Set(model.outputs ?? []);
  const unsubs: Array<() => void> = [];
  for (const name of model.pins) {
    const pad = model.pads[name] ?? name;
    const key = wires.get(name);
    if (!name || !outputs.has(pad) || key == null) continue;
    const report = (high: boolean) => {
      try {
        onOutput(pad, high);
      } catch {
        /* an element that cannot show it must not stop the chip */
      }
    };
    report(pinManager.getPinState?.(key) === true);
    unsubs.push(pinManager.onPinChange(key, (_pin, high) => report(high)));
  }
  return () => {
    for (const u of unsubs) u();
  };
}

/**
 * Run `model` as the chip of `componentId`. On a canvas with one board that is
 * on `simulator`, its pins resolved by `getArduinoPin`; with several, on the
 * board the circuit and the chip's own code say (customChips/chipHome), which
 * a chip that is still to be compiled waits for. Returns the detach.
 */
export function attachChipHost(
  simulator: unknown,
  getArduinoPin: (componentPinName: string) => number | null,
  componentId: string,
  model: ChipHostModel,
): () => void {
  const canvas = useSimulatorStore.getState();
  if (canvas.boards.length < 2) return hostChip(simulator, getArduinoPin, componentId, model);

  let detach = (): void => {};
  let gone = false;
  const host = (module: WebAssembly.Module | null): void => {
    if (gone) return;
    const pads = module && readChipPads(module, model);
    if (pads) noteChipPads(componentId, pads);
    const home = chipHome(useSimulatorStore.getState(), componentId);
    const sim = home === null ? null : (getBoardSimulator(home) ?? null);
    noteChipHost(componentId, sim === null ? null : home);
    detach = hostChip(
      sim === null ? simulator : withPartPinOwnership(sim, home, componentId, model.metadataId),
      (pad) => chipPinKey(useSimulatorStore.getState(), componentId, pad, home),
      componentId,
      model,
    );
  };
  const compiled = model.module?.() ?? compiledChipModule(model.wasmBase64) ?? null;
  if (compiled || !chipOnSeveralBoards(canvas, componentId)) host(compiled);
  else {
    // The one that is hosted says what is wrong with code that does not compile.
    WebAssembly.compile(decodeWasmBase64(model.wasmBase64) as BufferSource).then(
      (module) => {
        rememberChipModule(model.wasmBase64, module);
        host(module);
      },
      () => host(null),
    );
  }
  return () => {
    gone = true;
    noteChipHost(componentId, null);
    detach();
  };
}

/**
 * The chip on one simulator: in the board's worker when chipRunsInWorker says
 * so, else in this tab.
 */
function hostChip(
  simulator: unknown,
  getArduinoPin: (componentPinName: string) => number | null,
  componentId: string,
  model: ChipHostModel,
): () => void {
  const sim = simulator as any;
  const tag = model.metadataId;
  // The chip starts again: what it said before leaves the Output panel.
  chipRunStarted(componentId);
  const { wasmBase64, pins, pulls, display, romBytes } = model;
  const attrsObj = model.attrs;
  const strAttrsObj = model.strAttrs;
  /** The component pad a chip pin is (the same name on a custom chip). */
  const padOf = (pin: string): string => model.pads[pin] ?? pin;

  // ── ESP32 path ──────────────────────────────────────────────────────────
  // The chip's WASM runs in the backend QEMU worker process so I2C events
  // are answered synchronously. See docs/wiki/custom-chips-esp32-backend-runtime.md.
  //
  // IMPORTANT: only take this path for actual ESP32 simulators. We cannot
  // gate on `typeof sim.registerSensor === 'function'` because AVR and
  // RP2040 simulators also expose `registerSensor` for I2C sensor proxies —
  // taking that branch on AVR routes the chip to the (non-existent) ESP32
  // backend and the client-side ChipInstance never runs.
  //
  // The same shim also fronts an overlay's in-browser ESP32 engine, which
  // has no worker either: it answers hostsChipsInWorker() false and the
  // chip takes the browser path below, like any other browser board.
  //
  // A chip-backed part takes this path only when its spec opts in
  // (chipRunsInWorker): its outputs are meant for the canvas.
  if (chipRunsInWorker(sim, model)) {
    // Resolve each chip pin name → ESP32 GPIO via the diagram's wires. The
    // backend runtime uses this to call qemu_picsimlab_set_pin when the chip
    // does vx_pin_write, and to read live GPIO state for vx_pin_read.
    const pinMap: Record<string, number> = {};
    for (const name of pins) {
      if (!name) continue;
      const gpio = getArduinoPin(padOf(name));
      // Synthetic pin numbers (100000+) are a browser-side PinManager key for
      // a chip pin with no board GPIO on its net. They are not GPIOs, and the
      // worker would hand one straight to qemu_picsimlab_set_pin. Such a pin
      // belongs to `nets` below, or to nothing at all.
      if (gpio !== null && gpio >= 0 && !isSyntheticChipPin(gpio)) pinMap[name] = gpio;
    }

    // Chip-to-chip nets. A pin wired only to another chip's pin has no GPIO
    // and so is absent from pinMap; the worker's ChipNetBus carries it
    // instead, and `remote` marks a net whose other end is a chip on a
    // different board (a second QEMU worker) for the interconnect to bridge.
    // The index names the pads; the worker knows the chip's pin names.
    const chipPinsOfPad = new Map<string, string[]>();
    for (const name of pins) {
      if (!name) continue;
      const pad = padOf(name);
      chipPinsOfPad.set(pad, [...(chipPinsOfPad.get(pad) ?? []), name]);
    }
    const nets = resolveChipNetMembers(useSimulatorStore.getState(), componentId).flatMap((m) =>
      (chipPinsOfPad.get(m.pin) ?? [m.pin]).map((pin) => ({ ...m, pin })),
    );

    // The worker keys sensor records by pin and a chip has none: each chip
    // gets its own synthetic slot (see chipVirtualPin), so live attribute
    // updates and a detach reach this chip and not the last one registered.
    const virtualPin = chipVirtualPin(componentId);
    // The solved voltage on each of the chip's pads, for its
    // vx_pin_read_analog in the worker: the same numbers the browser runtime
    // reads off the electrical store (padVolts.ts), sent with the chip and
    // again whenever the solve moves one of them, keyed by the chip's pin
    // names (a plain chip's pin names are its pad names).
    const padPins: Array<[string, string]> = pins.map((name) => [name, padOf(name)]);
    let lastPadVolts: Record<string, number | null> | null = padVoltsFor(componentId, padPins);
    const unsubscribePadVolts = useElectricalStore.subscribe((st, prev) => {
      if (st.nodeVoltages === prev.nodeVoltages && st.pinNetMap === prev.pinNetMap) return;
      const volts = padVoltsFor(componentId, padPins);
      if (samePadVolts(lastPadVolts, volts)) return;
      lastPadVolts = volts;
      try {
        sim.updateSensor?.(virtualPin, { pad_volts: volts });
      } catch {
        /* worker gone */
      }
    });
    try {
      // 'custom-chip' is the worker's type for any chip model, whatever part
      // the canvas shows it as: the record carries the WASM itself.
      sim.registerSensor(CUSTOM_CHIP_ID, virtualPin, {
        wasm_b64: wasmBase64,
        attrs: attrsObj,
        // The text values, for the attributes the chip registers as strings:
        // without them a chip in the worker read every one at its C default.
        str_attrs: strAttrsObj,
        pin_map: pinMap,
        pad_volts: lastPadVolts,
        nets,
        // The worker allocates the framebuffer vx_framebuffer_init hands the
        // chip, and needs the id to send the rows back to THIS element. It
        // is also the chip's identity in the bus map the shim sends
        // (uart_bus_table.owner_of), see the UART registration below.
        component_id: componentId,
        display: display ?? undefined,
        // The chip's external ROM (vx_rom_size / vx_rom_read), as the bytes
        // this tab decoded, in canonical base64: the worker decodes strictly,
        // and the saved property may be text only the browser's forgiving
        // decoder takes (whitespace, no padding). Absent with no ROM.
        ...(romBytes && romBytes.length > 0 ? { rom_b64: bytesToBase64(romBytes) } : {}),
      });
      console.info(
        `[${tag}:${componentId}] sent to backend ESP32 worker (chip runs synchronously inside QEMU process). pinMap=${JSON.stringify(pinMap)} nets=${JSON.stringify(nets)}`,
      );
    } catch (e) {
      console.error(`[${tag}:${componentId}] failed to register on ESP32 backend:`, e);
      reportChipStartFailure(componentId, chipErrorText(e));
    }

    // The module's resistors (chip.json "pulls"). The chip runs in the
    // worker, so no ChipInstance here puts them on the board pins, and the
    // tab's net would never know them: they go on the net here, as the
    // browser runtime does (_applyModulePulls), which resolves the level
    // channel for the parts watching the pin AND is what the shim's pulls
    // lane sends the worker, whose pad model puts them on the guest's pad
    // (backend pad_model.py). No sink: the guest's register is the
    // worker's to move, not this tab's.
    const pullHost = (sim as { pinManager?: BoardPinHost }).pinManager;
    const placedPulls: Array<[number, string]> = [];
    if (pullHost) {
      for (const [name, pull] of Object.entries(pulls)) {
        const gpio = pinMap[name];
        if (gpio == null) continue;
        const id = `${componentId}::${name}~pull`;
        setBoardPinPull(pullHost, gpio, id, pull, () => {});
        placedPulls.push([gpio, id]);
      }
    }

    // Which of the guest's UARTs the chip is on is the circuit's business,
    // and the circuit is in this tab (board-buses F6). The chip's RX and TX
    // pads go on the bus fabric under the chip's own id, the identity its
    // record carries to the worker, and the UART half of the bus map the
    // shim sends names the controller on each pad's wire (RemoteUartLane,
    // busRegistry.uartMap); the worker's table reads that per byte, after
    // the live GPIO matrix (uart_bus_table.py). The pads are the ones the
    // chip's own vx_uart_attach names, and the chip runs in the worker, so
    // they are read off an inert copy of the WASM here (readChipUartPads).
    // The endpoint itself answers nothing: the worker's copy of the chip
    // does, beside the guest, and this tab only says where it is wired.
    //
    // What stood here classified the wired GPIOs against a static pin table
    // and sent the worker a {gpio: uart} map it took as the chip's own
    // word: the classic ESP32's table for every variant, so a module on an
    // S3's UART1 pins was placed on UART2 (esp32-variant-uart-table-wrong),
    // and a chip wired to nothing landed on Serial1 instead of on no wire.
    let uartHandles: UartHandle[] = [];
    let uartGone = false;
    void readChipUartPads(decodeWasmBase64(wasmBase64), {
      attrs: attrsObj,
      strAttrs: strAttrsObj,
      romBytes,
    }).then((uarts) => {
      if (uartGone) return;
      uartHandles = uarts.map((u, handle) =>
        attachUartEndpoint(
          {
            owner: chipUartOwner(componentId, handle),
            componentId,
            // The chip names its own pins; the fabric walks the pads.
            pins: {
              ...(u.rxPad ? { rx: padOf(u.rxPad) } : {}),
              ...(u.txPad ? { tx: padOf(u.txPad) } : {}),
            },
            baud: u.baud,
          },
          { receive: () => {} },
        ),
      );
    });
    // A display chip's pixels come back from the worker as `chip_framebuffer`
    // rows (see Esp32Bridge.onChipFramebuffer). Kept in a full RGBA image here
    // so a partial frame (the rows a driver's window touched) lands on top of
    // what was already drawn, and painted at most once per animation frame —
    // the worker flushes at ~20 fps, but nothing obliges the browser to
    // repaint faster than it displays.
    let offFramebuffer: () => void = () => {};
    const bridge = (
      sim as { getBridge?: () => { onChipFramebuffer?: unknown } }
    ).getBridge?.() as
      | { onChipFramebuffer: ((id: string, frame: ChipFramebufferFrame) => void) | null }
      | undefined;
    const chipEl = document.getElementById(componentId) as
      | (HTMLElement & { paintFramebuffer?: (rgba: Uint8Array, w: number, h: number) => void })
      | null;
    if (bridge && display && typeof chipEl?.paintFramebuffer === 'function') {
      const image = new Uint8Array(display.width * display.height * 4);
      let dirty = false;
      let paintHandle: number | null = null;
      let queue: Promise<void> = Promise.resolve();
      let gone = false;
      const paint = () => {
        paintHandle = null;
        if (gone || !dirty) return;
        dirty = false;
        try {
          chipEl.paintFramebuffer!(image, display.width, display.height);
        } catch {
          /* swallow */
        }
      };
      const prev = bridge.onChipFramebuffer;
      bridge.onChipFramebuffer = (id, frame) => {
        prev?.(id, frame);
        if (id !== componentId || gone) return;
        // Frames are applied in arrival order: inflate is async, and two
        // in flight at once could land the older rows on top of the newer.
        queue = queue
          .then(async () => {
            if (gone) return;
            if (frame.width !== display.width || frame.height !== display.height) return;
            const rows = await inflateZlib(b64ToBytes(frame.rowsZlibB64));
            spliceFramebufferRows(image, frame.width, frame.y0, frame.y1, rows);
            dirty = true;
            if (paintHandle === null) paintHandle = requestAnimationFrame(paint);
          })
          .catch((e) => {
            console.warn(`[${tag}:${componentId}] framebuffer frame dropped:`, e);
          });
      };
      offFramebuffer = () => {
        gone = true;
        if (paintHandle !== null) cancelAnimationFrame(paintHandle);
        bridge.onChipFramebuffer = prev;
      };
    }
    // Overlay extensions (e.g. pro live sensor controls) hook the chip
    // lifecycle here; pure OSS registers none.
    const cleanupExtensions = runChipAttachExtensions({
      kind: 'esp32',
      componentId,
      metadataId: tag,
      simulator: sim,
      virtualPin,
    });
    // Cleanup: tell the worker the chip is gone. While the guest runs this
    // is a live detach (a chip deleted from the canvas leaves the bus and
    // every dispatch list); on Stop the bridge drops the record from the
    // list it would replay at the next Run, and the part re-registers when
    // it attaches again. The same cleanup as the ePaper part.
    return () => {
      unsubscribePadVolts();
      offFramebuffer();
      cleanupExtensions();
      if (pullHost) for (const [gpio, id] of placedPulls) setBoardPinPull(pullHost, gpio, id, null, () => {});
      // Off the wires, so the map the shim sends next no longer names it.
      uartGone = true;
      for (const h of uartHandles) h.dispose();
      uartHandles = [];
      try {
        sim.unregisterSensor?.(virtualPin);
      } catch {
        /* bridge gone */
      }
    };
  }
  // ── End ESP32 path ──────────────────────────────────────────────────────

  // Resolve every chip pin name to its wired Arduino pin, or else to the
  // chip's own synthetic pin. The trace answers "a rail" (no key) for a pad
  // whose node reaches a supply through a resistor and no board pin: an
  // input with a pull-down, or a relay contact with a pull-down feeding a
  // shift register. The pin then had no key at all, so the chip read 0
  // forever while connectChipInputsToSolve published the solved level on
  // exactly this synthetic pin, and an output there drove nothing (user
  // report 2026-10-23: a 74HC165 reading relay contacts never saw them).
  // The synthetic pin is what the solve reads and writes for the pad. The
  // wire walk and the solve name it by the PAD (the part's pin name, the
  // chip's own on a custom chip); `wires` is keyed by the chip's pin name.
  const wires = new Map<string, number>();
  // The trace's null is "no wire reaches the pad" (a rail is -1): the pin
  // gets its synthetic key all the same, and vx_pin_wired answers 0 for it.
  const unwired = new Set<string>();
  for (const name of pins) {
    if (!name) continue;
    const pad = padOf(name);
    const arduinoPin = getArduinoPin(pad);
    if (arduinoPin === null) unwired.add(name);
    wires.set(
      name,
      arduinoPin !== null && arduinoPin >= 0 ? arduinoPin : syntheticChipPin(componentId, pad),
    );
  }
  // A pad wired straight to a board's 5 V, 3.3 V or GND is at that rail from
  // power-on. Its synthetic pin is set here, before the chip starts, so the
  // chip's setup reads the rail. Otherwise it would read the 0 that a wiped
  // synthetic pin holds until the run's first solve, which lands after the
  // firmware's setup() has already talked to the chip (chipRailPads).
  seedRailPads(
    sim.pinManager,
    componentId,
    pins.filter(Boolean).map((name): [string, string] => [name, padOf(name)]),
    wires,
  );
  // A chip may have pins on several boards. It keeps them all on the board
  // whose simulator this is, and one that is wired to another board has the
  // chip's own key here: its line on the bus fabric brings what that board does
  // to it and takes what the chip does, from before chip_setup reads a level.
  const boardId =
    useSimulatorStore.getState().boards.find((b) => getBoardPinManager(b.id) === sim.pinManager)?.id ?? null;
  const unseat = seatChip(componentId, { boardId, pinManager: sim.pinManager });
  const lines =
    boardId === null
      ? null
      : attachDigitalPins({
          componentId,
          label: chipLabel(componentId),
          // As the chip has it now: a pad it has not registered goes neither way.
          drives: (pad) => instance?.padModes().find((m) => m.pad === pad)?.output,
          boardId,
          pins: [...wires].map(([name, key]) => ({ pad: padOf(name), key })),
        });
  const farPins = new Set(
    [...wires].filter(([, key]) => isSyntheticChipPin(key) && busRegistry.onLine(boardId ?? '', key)).map(([name]) => name),
  );
  // The pads the chip names apart from its pins: the fabric resolves a bus
  // pin by the pad, and padVolts / vx_pin_wired read the pad's net.
  const busPads = Object.keys(model.pads).length > 0 ? { ...model.pads } : null;

  // Convert the attribute maps into Maps for the JS runtime.
  const attrs = new Map<string, number>(Object.entries(attrsObj));
  const strAttrs = new Map<string, string>(Object.entries(strAttrsObj));

  // Nothing to install on the simulator for any bus: the chip joins the
  // board's SPI, I2C and UART wires from its own vx_spi_attach,
  // vx_i2c_attach and vx_uart_attach, with the pins of its config, on
  // every engine kind alike (the in-browser ESP32 engines included). A chip
  // that never calls them stays off those buses.

  // Async create — wrap so we can dispose even if create is still in-flight
  // when the user stops the simulation.
  let instance: ChipInstance | null = null;
  let rafHandle = 0;
  let disposed = false;
  let keyboardCleanup: (() => void) | undefined;
  let extensionCleanup: (() => void) | undefined;
  let outputCleanup: (() => void) | undefined;

  // What the chip wrote into its blobs goes back to the part (onBlobsWritten):
  // the spans it touched are collected every frame, and handed over at most
  // every BLOB_SAVE_GAP_MS, and at once when the part detaches.
  const pendingBlobs = new Set<string>();
  let lastBlobSaveMs = -Infinity;
  const saveBlobs = (now: boolean) => {
    const inst = instance;
    if (!inst || !model.onBlobsWritten) return;
    for (const name of inst.takeBlobDirty().keys()) pendingBlobs.add(name);
    if (pendingBlobs.size === 0) return;
    const nowMs = performance.now();
    if (!now && nowMs - lastBlobSaveMs < BLOB_SAVE_GAP_MS) return;
    lastBlobSaveMs = nowMs;
    const written = new Map<string, Uint8Array>();
    for (const name of pendingBlobs) {
      const bytes = inst.blobBytes(name);
      if (bytes) written.set(name, Uint8Array.from(bytes));
    }
    pendingBlobs.clear();
    try {
      model.onBlobsWritten(written);
    } catch (e) {
      console.warn(`[${tag}:${componentId}] could not keep the chip's storage:`, e);
    }
  };

  // The chip keeps the board's time: the guest clock of the engine binding,
  // the one the fabric's software UART already runs on. A simulator with
  // no binding (the board-less stub) has no guest clock, and then the tick
  // below is the chip's only clock.
  let guestClock: GuestClock | null = null;
  try {
    guestClock = readGuestClock(sim);
  } catch {
    /* a bridge that cannot bind yet: no clock */
  }

  // Whether chip_setup ran: an error after it is this host's, not the chip's.
  let started = false;
  // Whether this console has had one of the chip's errors (see onError).
  let warned = false;
  (async () => {
    try {
      // Compiling is the slow, async half of a chip's creation, and it is
      // done once per distinct WASM: a part re-attaches on every Run
      // (hexEpoch) and every wire edit, and with the module in hand the
      // instance is made synchronously, so the chip is back on its buses
      // before the firmware's first instruction. Created with an await it
      // was off the bus while setup() called begin(), and a driver that
      // halts on a failed begin() (the Adafruit examples do) stayed dead.
      const chipOptions = {
        componentId,
        pinManager: sim.pinManager,
        clock: guestClock,
        // No I2C bus is handed over: the chip enters the bus its own SDA/SCL
        // are wired to when it calls vx_i2c_attach, on whichever controller
        // that is (Wire1, the XIAO RP2040's I2C1) or on none.
        wires,
        unwired,
        busPads,
        pulls,
        farPins,
        onBusPads: (named: readonly string[], bus: BusKind | null) => lines?.withhold(named, bus !== null),
        attrs,
        strAttrs,
        display,
        romBytes,
        blobs: model.blobs ? new Map(model.blobs) : null,
        log: (s: string) => {
          console.log(`[chip:${componentId}] ${s.replace(/\n$/, '')}`);
          // vx_log's lines carry the runtime's "[chip] " mark, for this
          // console; in the panel the chip's group names the chip, and the
          // worker's vx_log lines have no mark.
          reportChipOutput(componentId, 'log', s.replace(/^\[chip\] /, ''));
        },
        // The console has each error once too, when the panel writes it (for
        // a part whose lines the panel does not show, the first one): a
        // callback that traps on every fire of a fast timer would flood it.
        onError: (where: string, e: unknown) => {
          const said = reportChipOutput(componentId, 'error', chipRunErrorSentence(where, chipErrorText(e)));
          if (said || !warned) console.warn(`[${tag}:${componentId}] the chip failed in ${where}:`, e);
          warned = true;
        },
      };
      // A part that holds its module (registerChipBackedPart) is created at
      // once the first time too: its chip is on the pins before the
      // firmware's first instruction, a shiftOut() in setup() included.
      const compiled = model.module?.() ?? compiledChipModule(wasmBase64);
      if (!compiled && model.module) {
        // A part meant to be on its pins before the firmware's first
        // instruction is not: what the guest does on them until the async
        // compile below lands is lost. Said as an error, naming the part, so
        // a display that stays blank after a shiftOut() in setup() has a
        // cause on the console. The next Run finds the module compiled.
        console.error(
          `[${tag}:${componentId}] the chip model could not be compiled synchronously, so this part ` +
            'starts only after an asynchronous compile: pin activity before then (a shiftOut() in ' +
            'setup()) is lost. Run again once it has loaded.',
        );
      }
      const inst = compiled
        ? ChipInstance.createSync({ wasm: compiled, ...chipOptions })
        : await ChipInstance.create({ wasm: decodeWasmBase64(wasmBase64), ...chipOptions });
      if (!compiled && inst.module) rememberChipModule(wasmBase64, inst.module);
      if (disposed) {
        inst.dispose();
        return;
      }
      instance = inst;

      // Register the board-injection hooks BEFORE start(): chip_setup
      // fires the initial OUTPUT_HIGH/LOW levels (and may write pins /
      // the DAC synchronously), and those must reach the board too.
      inst.onDacWrite((pinName, voltage) => {
        const boardPin = wires.get(pinName);
        if (boardPin == null || isSyntheticChipPin(boardPin)) return;
        const rail = analogRailVolts(sim);
        setAdcVoltage(sim, boardPin, Math.max(0, Math.min(voltage, rail)));
      });
      inst.onDigitalWrite((pinName, value) => {
        const boardPin = wires.get(pinName);
        if (boardPin == null || isSyntheticChipPin(boardPin)) return;
        try {
          (sim as { setPinState?: (pin: number, state: boolean) => void }).setPinState?.(
            boardPin,
            value,
          );
        } catch {
          /* board not ready yet */
        }
      });

      if (lines) lines.settle(() => inst.start());
      else inst.start();
      started = true;

      // Overlay extensions (e.g. pro live sensor controls) hook the chip
      // lifecycle here; pure OSS registers none.
      extensionCleanup = runChipAttachExtensions({
        kind: 'browser',
        componentId,
        metadataId: tag,
        simulator: sim,
        instance: inst,
        wires,
      });

      // An element that shows its outputs follows the keys its output pads
      // drive, from the level setup left them at.
      if (model.onOutput && model.outputs?.length) {
        outputCleanup = watchOutputPads(sim.pinManager, model, wires, model.onOutput);
      }

      // Bridge framebuffer → chip's web component canvas (when chip has display).
      // The runtime reports every vx_buffer_write; a driver painting a 480x320
      // window pixel by pixel makes hundreds of thousands of them per screen,
      // and repainting the canvas on each one froze the tab (issue #338). So
      // the callback only notes that the buffer moved, and the rAF tick below
      // paints it at most once per frame.
      const el = document.getElementById(componentId) as HTMLElement | null;
      let framebufferDirty: { rgba: Uint8Array; width: number; height: number } | null = null;
      if (el && typeof (el as any).paintFramebuffer === 'function' && inst.hasFramebuffer) {
        inst.onFramebufferUpdate((rgba, width, height) => {
          framebufferDirty = { rgba, width, height };
        });
      }
      const paintFramebufferIfDirty = () => {
        const fb = framebufferDirty;
        if (!fb || !el) return;
        framebufferDirty = null;
        try {
          (el as any).paintFramebuffer(fb.rgba, fb.width, fb.height);
        } catch {
          /* swallow */
        }
      };

      // Bridge the browser keyboard → a chip's memory-mapped keyboard (a chip
      // exporting set_key, e.g. galaksija-keyboard). Maps physical keys
      // (e.code) to the chip's matrix offsets. Ignores keystrokes while an
      // editable element (the code editor, an input) is focused so typing code
      // is never hijacked; the user types into the computer by clicking the
      // canvas first. Held keys send one press (the chip's firmware handles
      // auto-repeat).
      if (inst.hasKeyboard && typeof window !== 'undefined') {
        const editable = () => {
          const a = document.activeElement as HTMLElement | null;
          return (
            !!a &&
            (a.tagName === 'INPUT' ||
              a.tagName === 'TEXTAREA' ||
              a.isContentEditable ||
              a.closest('.monaco-editor') != null)
          );
        };
        const onDown = (e: KeyboardEvent) => {
          if (e.repeat || editable()) return;
          const o = GALAKSIJA_KEY_OFFSET[e.code];
          if (o !== undefined) {
            instance?.setKey(o, true);
            e.preventDefault();
          }
        };
        const onUp = (e: KeyboardEvent) => {
          if (editable()) return;
          const o = GALAKSIJA_KEY_OFFSET[e.code];
          if (o !== undefined) instance?.setKey(o, false);
        };
        window.addEventListener('keydown', onDown);
        window.addEventListener('keyup', onUp);
        keyboardCleanup = () => {
          window.removeEventListener('keydown', onDown);
          window.removeEventListener('keyup', onUp);
        };
      }

      // Drive the chip's timer-based execution every frame. Chips that
      // register a periodic `vx_timer_create` (e.g. a CPU-emulator chip
      // stepping its core, or a sensor publishing samples) need a
      // host-side tick to fire those callbacks — without this loop the
      // WASM is loaded but never executes anything past chip_setup().
      //
      // On a board the chip's timers are on the guest clock and fire at
      // their guest instant from the engine's own event queue; the tick is
      // the net under them (a rebuilt CPU drops its events). With no guest
      // clock the tick IS the clock: the time this canvas has been running,
      // advanced by the frame's length while it runs and standing still
      // while it is stopped. It used to feed performance.now(), the page's
      // age, and compare timers started at 0 against it: the first tick
      // replayed every period of that age at once (finding
      // browser-chip-clock-always-zero).
      let hostNanos = 0n;
      let lastFrameMs: number | null = null;
      const tick = () => {
        if (disposed || !instance) return;
        // Whatever the chip drew since the last frame reaches the canvas now,
        // running or stopped — a stopped chip still shows its last picture.
        paintFramebufferIfDirty();
        saveBlobs(false);
        // Freeze the chip while the simulation is stopped — but keep the rAF
        // alive so Run resumes instantly.
        //   - Board-less: driven by the editor Run/Stop via the electrical
        //     "paused" flag.
        //   - With board(s): the chip must ALSO stop when the user hits Stop,
        //     which sets board.running=false. Gating only on board presence
        //     (the old `!boardless`) left the chip ticking forever after Stop.
        const simState = useSimulatorStore.getState();
        const boardless = simState.boards.length === 0;
        const runnable = boardless
          ? !useElectricalStore.getState().paused
          : simState.boards.some((b) => b.running);
        if (runnable) {
          const nowMs = performance.now();
          // A frame after a pause (the tab in the background) is not that
          // long of running time: the same 50 ms cap the AVR frame loop uses.
          if (lastFrameMs !== null) {
            hostNanos += BigInt(Math.floor(Math.min(nowMs - lastFrameMs, 50) * 1_000_000));
          }
          lastFrameMs = nowMs;
          try {
            // Cap per-frame compute at 6 ms so a slow multi-chip bus (a Z80
            // running real-time over the settle kernel) degrades to a slower
            // boot instead of freezing the tab. Fast single-chip examples
            // finish their due fires well under the budget, so they are
            // unaffected and still run at real time.
            instance.tickTimers(guestClock ? undefined : hostNanos, 6);
          } catch (e) {
            // The chip's own traps are its callbacks' (onError): what gets
            // here is this host's, for the console.
            console.error(`[${tag}:${componentId}] tickTimers threw:`, e);
          }
        } else {
          lastFrameMs = null;
        }
        rafHandle = requestAnimationFrame(tick);
      };
      rafHandle = requestAnimationFrame(tick);
    } catch (e) {
      if (started) {
        // chip_setup ran: what failed is this host's own wiring of the chip.
        console.error(`[${tag}] ${componentId} started, but could not be connected:`, e);
        reportChipConnectFailure(componentId, chipErrorText(e));
      } else {
        console.error(`[${tag}] ${componentId} failed to load:`, e);
        reportChipStartFailure(componentId, chipErrorText(e));
      }
    }
  })();

  return () => {
    disposed = true;
    if (extensionCleanup) extensionCleanup();
    if (outputCleanup) outputCleanup();
    if (rafHandle) cancelAnimationFrame(rafHandle);
    rafHandle = 0;
    if (keyboardCleanup) keyboardCleanup();
    // The last writes of this Run, before the instance (and its blobs) go.
    saveBlobs(true);
    if (instance) instance.dispose();
    instance = null;
    lines?.dispose();
    unseat();
    // Drop this chip's SPICE voltage sources so a stopped chip stops
    // driving its nets, and re-solve so the LEDs fall dark.
    clearChipDrives(componentId);
    requestElectricalResolve();
  };
}
