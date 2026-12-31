// Per-board build options, mirroring the Arduino IDE Tools menu.
// Values get serialised inside the board entry of `boards_json` (no DB
// migration). For an ESP32 the backend translates them into sdkconfig knobs
// and a generated partitions.csv at compile time, for an STM32 into the menu
// options of its FQBN.
//
// The other boards (AVR / RP2040 / Pi3) leave these undefined — there is no
// dialog for them.

import type { BoardKind } from './board';
import { getProBoard, type ProBoardDef } from '../lib/proBoardRegistry';

export type ESP32PartitionScheme =
  | 'default'           // 1.2MB APP / 1.5MB SPIFFS (OTA)
  | 'defaults_ffat'     // 1.2MB APP / 1.5MB FATFS (OTA)
  | 'min_spiffs'        // 1.9MB APP / 190KB SPIFFS (OTA) — current Velxio default
  | 'no_ota'            // 2MB APP / 2MB SPIFFS
  | 'no_fs'             // 2MB APP x2, no filesystem
  | 'huge_app'          // 3MB APP / 1MB SPIFFS (no OTA)
  | 'min_ffat'          // 1.9MB APP / 190KB FATFS (OTA)
  | 'large_spiffs'      // 1.9MB APP / 1.4MB SPIFFS (no OTA)
  | 'rainmaker';        // 1.9MB APP x2 with rainmaker fctry (OTA)

export type ESP32CpuFreq = 240 | 160 | 80 | 40 | 20 | 10;
export type ESP32FlashMode = 'qio' | 'dio' | 'qout' | 'dout';
export type ESP32FlashSize = '4MB' | '8MB' | '16MB';
export type ESP32FlashFreq = '80' | '40';
export type ESP32PsramMode = 'disabled' | 'enabled' | 'opi';
/**
 * `off` is the menu's "None": no message of the core is in the program. `none`
 * is what projects saved while the menu did nothing and every build was Error;
 * it is read as "not chosen", here and by the server (_normalize_options).
 */
export type ESP32CoreDebugLevel = 'off' | 'none' | 'error' | 'warn' | 'info' | 'debug' | 'verbose';
export type ESP32CoreSelect = 0 | 1;

export interface ESP32BoardOptions {
  partitionScheme: ESP32PartitionScheme;
  cpuFreqMHz: ESP32CpuFreq;
  flashMode: ESP32FlashMode;
  flashSize: ESP32FlashSize;
  flashFreqMHz: ESP32FlashFreq;
  psram: ESP32PsramMode;
  coreDebugLevel: ESP32CoreDebugLevel;
  eraseFlashOnUpload: boolean;
  eventsRunOnCore: ESP32CoreSelect;
  arduinoRunsOnCore: ESP32CoreSelect;
}

/** The STM32 core's `usb` menu: what a sketch has on the chip's own USB. */
export type Stm32UsbOption = 'none' | 'CDCgen' | 'CDC' | 'HID';

/** Without a choice the build goes by what the sketch uses (backend, stm32_fqbn_with_options). */
export interface Stm32BoardOptions {
  usb?: Stm32UsbOption;
}

export type BoardOptions = ESP32BoardOptions | Stm32BoardOptions;

// One uploaded file destined for the SPIFFS partition. `contentB64` is a
// raw base64 of the file bytes (no data: prefix). Used for both UI display
// and the compile request body.
export interface SpiffsFile {
  name: string;
  contentB64: string;
  size: number;
}

// Defaults match the historical `sdkconfig.defaults` baked into Velxio
// (DIO @ 40 MHz / 4 MB, min_spiffs, no PSRAM). Picking these as the
// fallback means projects saved before this feature compile bit-for-bit
// the same way after upgrade.
export const DEFAULT_ESP32_OPTIONS: ESP32BoardOptions = {
  partitionScheme: 'min_spiffs',
  cpuFreqMHz: 240,
  flashMode: 'dio',
  flashSize: '4MB',
  flashFreqMHz: '40',
  psram: 'disabled',
  coreDebugLevel: 'error',
  eraseFlashOnUpload: false,
  eventsRunOnCore: 1,
  arduinoRunsOnCore: 1,
};

const ESP32_S3_KINDS: ReadonlySet<BoardKind> = new Set([
  'esp32-s3',
  'xiao-esp32-s3',
  'arduino-nano-esp32',
]);

const ESP32_C3_KINDS: ReadonlySet<BoardKind> = new Set([
  'esp32-c3',
  'xiao-esp32-c3',
  'aitewinrobot-esp32c3-supermini',
]);

const ESP32_XTENSA_KINDS: ReadonlySet<BoardKind> = new Set([
  'esp32',
  'esp32-devkit-c-v4',
  'esp32-cam',
  'wemos-lolin32-lite',
]);

// Overlay boards are not in the OSS kind sets, but they declare the chip they
// carry (`esp32Family`). Without consulting the registry an overlay ESP32
// board silently lost the whole Tools menu — no partition scheme, no PSRAM,
// no flash size — on hardware where those knobs matter most.
function proEsp32Family(kind: BoardKind): ProEsp32Family | null {
  return (getProBoard(kind)?.esp32Family as ProEsp32Family | undefined) ?? null;
}

type ProEsp32Family = NonNullable<ProBoardDef['esp32Family']>;

/**
 * The Espressif chip a board kind carries, or null for a board that is not an
 * ESP32. OSS kinds by the sets above; an overlay board by its esp32Family.
 */
export function esp32ChipOf(kind: BoardKind): ProEsp32Family | null {
  const pro = proEsp32Family(kind);
  if (pro) return pro;
  if (ESP32_XTENSA_KINDS.has(kind)) return 'esp32';
  if (ESP32_S3_KINDS.has(kind)) return 'esp32-s3';
  if (ESP32_C3_KINDS.has(kind)) return 'esp32-c3';
  return null;
}

export function isEsp32Family(kind: BoardKind): boolean {
  return (
    ESP32_XTENSA_KINDS.has(kind) ||
    ESP32_S3_KINDS.has(kind) ||
    ESP32_C3_KINDS.has(kind) ||
    proEsp32Family(kind) !== null
  );
}

// PSRAM availability by family:
//   - Classic ESP32: optional, "enabled" only
//   - ESP32-S3: optional, "enabled" or "opi" (octal)
//   - ESP32-S31: in the package, octal
//   - ESP32-C3: no PSRAM support at all — section hidden in UI
export function boardSupportsPsram(kind: BoardKind): boolean {
  const pro = proEsp32Family(kind);
  if (pro) return pro !== 'esp32-c3' && pro !== 'esp32-c6';
  return ESP32_XTENSA_KINDS.has(kind) || ESP32_S3_KINDS.has(kind);
}

export function boardSupportsOpiPsram(kind: BoardKind): boolean {
  const chip = esp32ChipOf(kind);
  return chip === 'esp32-s3' || chip === 'esp32-s31';
}

/**
 * The fastest clock the chip runs at, in MHz. The RISC-V C3 and C6 stop at
 * 160; the Arduino IDE's CPU Frequency menu for them starts there, and the
 * server builds them at 160 whatever it is sent (_normalize_options).
 */
export function maxCpuFreqMHz(kind: BoardKind): ESP32CpuFreq {
  const chip = esp32ChipOf(kind);
  return chip === 'esp32-c3' || chip === 'esp32-c6' ? 160 : 240;
}

/**
 * The CPU frequencies to offer for this board: the chip's own, no faster. None
 * for an ESP32-S31, which the Arduino core runs at 320 MHz and shows no such
 * menu for.
 */
export function cpuFreqOptionsFor(kind: BoardKind): { value: ESP32CpuFreq; label: string }[] {
  if (esp32ChipOf(kind) === 'esp32-s31') return [];
  const max = maxCpuFreqMHz(kind);
  return CPU_FREQ_OPTIONS.filter((o) => o.value <= max);
}

/**
 * Whether the chip has two cores, so "Events Run On" and "Arduino Runs On"
 * mean something. The classic ESP32, the S3 and the P4 do; the C3, C6 and C5
 * have one core and the Arduino IDE shows them no such menu. The S31 has two,
 * and no such menu either.
 */
export function boardHasCoreSelection(kind: BoardKind): boolean {
  const chip = esp32ChipOf(kind);
  return chip === 'esp32' || chip === 'esp32-s3' || chip === 'esp32-p4';
}

export function getDefaultOptionsForKind(kind: BoardKind): ESP32BoardOptions {
  if (!isEsp32Family(kind)) return { ...DEFAULT_ESP32_OPTIONS };
  const defaults = { ...DEFAULT_ESP32_OPTIONS, ...boardBornOptions(kind) };
  // No 240 MHz on a C3 or C6: the default must be a value their list holds.
  if (defaults.cpuFreqMHz > maxCpuFreqMHz(kind)) defaults.cpuFreqMHz = maxCpuFreqMHz(kind);
  // C3 has no PSRAM controller — clear the field so a stale 'enabled'
  // value from an upgraded project doesn't reach the backend.
  if (ESP32_C3_KINDS.has(kind) || !boardSupportsPsram(kind)) defaults.psram = 'disabled';
  if (defaults.psram === 'opi' && !boardSupportsOpiPsram(kind)) defaults.psram = 'enabled';
  return defaults;
}

/** What the module physically ships with, as declared by an overlay board
 *  (`ProBoardDef.defaultBoardOptions`). Empty for every OSS board. */
function boardBornOptions(kind: BoardKind): Partial<ESP32BoardOptions> {
  return getProBoard(kind)?.defaultBoardOptions ?? {};
}

/**
 * Options to compile with when the project saved none of its own.
 *
 * Returns null for every board whose module declares nothing, so their
 * requests keep sending `board_options: null` and build bit-for-bit as before.
 * When a board DOES declare something, only the declared keys are sent: the
 * backend backfills the rest from ITS defaults, which are deliberately not the
 * same as the modal's (`huge_app` there, `min_spiffs` here). Sending a
 * "complete" set would quietly repartition every board that gained a single
 * declared knob.
 */
export function implicitBoardOptions(kind: BoardKind): Partial<ESP32BoardOptions> | null {
  const born = boardBornOptions(kind);
  if (Object.keys(born).length === 0) return null;
  const opts: Partial<ESP32BoardOptions> = { ...born };
  if (opts.psram && !boardSupportsPsram(kind)) opts.psram = 'disabled';
  if (opts.psram === 'opi' && !boardSupportsOpiPsram(kind)) opts.psram = 'enabled';
  // A saved 'none' never had an effect: the build was Error, and is.
  if (opts.coreDebugLevel === 'none') opts.coreDebugLevel = 'error';
  return opts;
}

/**
 * What the server builds with for a key the request leaves out: its own
 * defaults (backend espidf_compiler._DEFAULT_OPTIONS). They differ from the
 * modal's DEFAULT_ESP32_OPTIONS in one key: the partition scheme is Huge APP
 * there, Minimal SPIFFS here. A board that saved no options builds with
 * Huge APP, whatever the modal used to show.
 */
export const BUILD_DEFAULT_ESP32_OPTIONS: ESP32BoardOptions = {
  ...DEFAULT_ESP32_OPTIONS,
  partitionScheme: 'huge_app',
};

/**
 * The options a build of this board really uses, put together the way the
 * compile path and the server do it:
 *
 *  1. the board's saved options or, when it saved none, the ones its module
 *     declares (implicitBoardOptions); never both (services/compilation.ts);
 *  2. over the server's defaults (BUILD_DEFAULT_ESP32_OPTIONS);
 *  3. then the server's per-chip rules (_normalize_options): no PSRAM on the
 *     C3, C6 and C5, PSRAM on by default on the P4, the CPU at most 160 MHz
 *     on the C3 and C6, octal PSRAM only on the S3 and the S31.
 *
 * What the flash dialog shows and the Board Options modal opens with, so
 * neither says something the build will not do.
 */
export function effectiveBoardOptions(
  kind: BoardKind,
  saved: Partial<ESP32BoardOptions> | null | undefined,
): ESP32BoardOptions {
  const declared = saved ?? implicitBoardOptions(kind) ?? {};
  const opts: ESP32BoardOptions = { ...BUILD_DEFAULT_ESP32_OPTIONS, ...declared };
  const chip = esp32ChipOf(kind);
  if (chip === 'esp32-c3' || chip === 'esp32-c6' || chip === 'esp32-c5') opts.psram = 'disabled';
  if (chip === 'esp32-p4' && !('psram' in declared)) opts.psram = 'enabled';
  if (opts.cpuFreqMHz > maxCpuFreqMHz(kind)) opts.cpuFreqMHz = maxCpuFreqMHz(kind);
  if (opts.psram === 'opi' && !boardSupportsOpiPsram(kind)) opts.psram = 'enabled';
  // A saved 'none' never had an effect: the build was Error, and is.
  if (opts.coreDebugLevel === 'none') opts.coreDebugLevel = 'error';
  return opts;
}

/**
 * Options someone proposes for a board (the agent, from the module the user
 * named), kept to what this board's build can really take: unknown keys and
 * values are dropped, and each value is what effectiveBoardOptions makes of
 * it (PSRAM dropped where the build turns it off, a C5 included; octal
 * becomes quad off the S3; the CPU at most 160 MHz on a C3 or C6). A
 * proposal therefore never says something the build will not do. Only the
 * build settings a module dictates are accepted; the debug level, the cores
 * and the erase flag stay the user's.
 */
export function sanitizeSuggestedOptions(
  kind: BoardKind,
  raw: unknown,
): Partial<ESP32BoardOptions> {
  if (!raw || typeof raw !== 'object' || !isEsp32Family(kind)) return {};
  const src = raw as Record<string, unknown>;
  const out: Partial<ESP32BoardOptions> = {};
  const pick = <K extends keyof ESP32BoardOptions>(key: K, allowed: readonly ESP32BoardOptions[K][]) => {
    const v = src[key];
    const hit = allowed.find((a) => String(a) === String(v));
    if (hit !== undefined) out[key] = hit;
  };
  pick('flashSize', FLASH_SIZE_OPTIONS.map((o) => o.value));
  pick('flashMode', FLASH_MODE_OPTIONS.map((o) => o.value));
  pick('flashFreqMHz', FLASH_FREQ_OPTIONS.map((o) => o.value));
  pick('cpuFreqMHz', CPU_FREQ_OPTIONS.map((o) => o.value));
  pick('partitionScheme', Object.keys(PARTITION_SCHEME_LABELS) as ESP32PartitionScheme[]);
  pick('psram', ['disabled', 'enabled', 'opi'] as ESP32PsramMode[]);
  if (out.psram && !boardSupportsPsram(kind)) delete out.psram;
  // What the build makes of the proposal, key by key.
  const built = effectiveBoardOptions(kind, out as ESP32BoardOptions);
  if (out.psram !== undefined && built.psram !== out.psram) {
    if (built.psram === 'disabled') delete out.psram;
    else out.psram = built.psram;
  }
  if (out.cpuFreqMHz !== undefined && built.cpuFreqMHz !== out.cpuFreqMHz) {
    out.cpuFreqMHz = built.cpuFreqMHz;
  }
  return out;
}

/**
 * What each scheme really lays out, read from the partition tables the
 * server builds (backend espidf_compiler._PARTITION_CSVS), for summaries
 * (the flash dialog): the space for one program, whether there is a second
 * one for OTA updates, and the file system. The dropdown labels above are
 * the Arduino IDE's names and round differently (Huge APP's file system is
 * 896 KB, not 1 MB).
 */
export interface PartitionLayout {
  appBytes: number;
  ota: boolean;
  fsBytes: number;
  fsType: 'SPIFFS' | 'FATFS' | null;
}

export const PARTITION_SCHEME_LAYOUT: Record<ESP32PartitionScheme, PartitionLayout> = {
  default: { appBytes: 0x140000, ota: true, fsBytes: 0x150000, fsType: 'SPIFFS' },
  defaults_ffat: { appBytes: 0x140000, ota: true, fsBytes: 0x150000, fsType: 'FATFS' },
  min_spiffs: { appBytes: 0x1e0000, ota: true, fsBytes: 0x20000, fsType: 'SPIFFS' },
  min_ffat: { appBytes: 0x1e0000, ota: true, fsBytes: 0x20000, fsType: 'FATFS' },
  no_ota: { appBytes: 0x200000, ota: false, fsBytes: 0x1e0000, fsType: 'SPIFFS' },
  no_fs: { appBytes: 0x1f0000, ota: true, fsBytes: 0, fsType: null },
  huge_app: { appBytes: 0x300000, ota: false, fsBytes: 0xe0000, fsType: 'SPIFFS' },
  large_spiffs: { appBytes: 0x1e0000, ota: false, fsBytes: 0x200000, fsType: 'SPIFFS' },
  rainmaker: { appBytes: 0x1e0000, ota: true, fsBytes: 0, fsType: null },
};

/** "3 MB", "1.88 MB", "896 KB": sizes for people, two decimals at most. */
export function formatFlashBytes(bytes: number): string {
  if (bytes >= 0x100000) {
    return `${Number((bytes / 0x100000).toFixed(2))} MB`;
  }
  return `${Math.round(bytes / 1024)} KB`;
}

// Human-readable label for a partition scheme. Used in the modal dropdown
// so users see "min_spiffs - 1.9MB APP / 190KB SPIFFS (OTA)" instead of
// the bare key.
export const PARTITION_SCHEME_LABELS: Record<ESP32PartitionScheme, string> = {
  default: 'Default 4MB with spiffs (1.2MB APP / 1.5MB SPIFFS)',
  defaults_ffat: 'Default 4MB with ffat (1.2MB APP / 1.5MB FATFS)',
  min_spiffs: 'Minimal SPIFFS (1.9MB APP with OTA / 190KB SPIFFS)',
  min_ffat: 'Minimal FATFS (1.9MB APP with OTA / 190KB FATFS)',
  no_ota: 'No OTA (2MB APP / 2MB SPIFFS)',
  no_fs: 'No FS 4MB (2MB APP x2)',
  huge_app: 'Huge APP (3MB No OTA / 1MB SPIFFS)',
  large_spiffs: 'Large SPIFFS (1.9MB APP / 1.4MB SPIFFS)',
  rainmaker: 'RainMaker 4MB',
};

// SPIFFS (or FATFS) capacity in bytes for each scheme. Used in the upload
// panel to show "Total: X / Y KB" and to block oversize uploads.
// Returns 0 for schemes with no filesystem partition.
export const PARTITION_SCHEME_FS_SIZE: Record<ESP32PartitionScheme, number> = {
  default: 0x16f000,        // 1.5 MB
  defaults_ffat: 0x16f000,
  min_spiffs: 0x2f000,      // 190 KB
  min_ffat: 0x2f000,
  no_ota: 0x200000,         // 2 MB
  no_fs: 0,
  huge_app: 0x100000,       // 1 MB
  large_spiffs: 0x166000,   // ~1.4 MB
  rainmaker: 0x6000,        // ~24 KB nvs/fctry only
};

// Display-only metadata for the CPU-frequency selector.
export const CPU_FREQ_OPTIONS: { value: ESP32CpuFreq; label: string }[] = [
  { value: 240, label: '240MHz (WiFi/BT)' },
  { value: 160, label: '160MHz' },
  { value: 80, label: '80MHz' },
  { value: 40, label: '40MHz' },
  { value: 20, label: '20MHz' },
  { value: 10, label: '10MHz' },
];

export const FLASH_MODE_OPTIONS: { value: ESP32FlashMode; label: string }[] = [
  { value: 'qio', label: 'QIO' },
  { value: 'dio', label: 'DIO' },
  { value: 'qout', label: 'QOUT' },
  { value: 'dout', label: 'DOUT' },
];

export const FLASH_SIZE_OPTIONS: { value: ESP32FlashSize; label: string; experimental?: boolean }[] = [
  { value: '4MB', label: '4MB (32Mb)' },
  { value: '8MB', label: '8MB (64Mb)', experimental: true },
  { value: '16MB', label: '16MB (128Mb)', experimental: true },
];

export const FLASH_FREQ_OPTIONS: { value: ESP32FlashFreq; label: string }[] = [
  { value: '80', label: '80MHz' },
  { value: '40', label: '40MHz' },
];

export const DEBUG_LEVEL_OPTIONS: { value: ESP32CoreDebugLevel; label: string }[] = [
  { value: 'off', label: 'None' },
  { value: 'error', label: 'Error' },
  { value: 'warn', label: 'Warn' },
  { value: 'info', label: 'Info' },
  { value: 'debug', label: 'Debug' },
  { value: 'verbose', label: 'Verbose' },
];

export const CORE_SELECT_OPTIONS: { value: ESP32CoreSelect; label: string }[] = [
  { value: 0, label: 'Core 0' },
  { value: 1, label: 'Core 1' },
];
