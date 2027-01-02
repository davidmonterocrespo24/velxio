/**
 * Online-only boards — the public "shop window".
 *
 * These boards are implemented by the hosted editor (velxio.dev), where they
 * are free to use unless their card says otherwise; their emulation engines and board wiring are not part of
 * the OSS tree. The OSS build knows only this list — name, art, a badge —
 * and renders advertisement cards in the picker that link to the online
 * editor.
 *
 * A build where a board actually exists (the hosted build registers the real
 * BoardKind) must NOT show its ad. Callers filter with `id in
 * BOARD_KIND_LABELS`: when the real kind is registered the ad disappears
 * automatically, so this list needs no per-build switches.
 */

export interface OnlineOnlyBoardAd {
  /** Stable id — matches the BoardKind the hosted build registers. */
  id: string;
  label: string;
  description: string;
  /** Inline SVG for the card thumbnail (rendered via innerHTML). */
  thumbnailSvg: string;
}

/** Where the ad cards send the user. */
export const ONLINE_EDITOR_URL = 'https://velxio.dev';

/**
 * Ad suppression — the hosted overlay's escape hatch.
 *
 * The "ad disappears when the real thing registers" contract breaks down in
 * the hosted build itself: an item the overlay knows about but chose NOT to
 * register (launch embargo) must not fall back to an ad card that says
 * "available in the online editor" — the user is already IN the online
 * editor. The overlay calls this once at mount with every id it manages;
 * items it registers replace their ad anyway, items it embargoes simply
 * vanish. Pure OSS builds never call it, so ads behave exactly as before.
 */
const suppressedAdIds = new Set<string>();

export function suppressOnlineOnlyAds(ids: string[]): void {
  for (const id of ids) suppressedAdIds.add(id);
}

export function isOnlineOnlyAdSuppressed(id: string): boolean {
  return suppressedAdIds.has(id);
}

export const ONLINE_ONLY_BOARD_ADS: OnlineOnlyBoardAd[] = [
  {
    id: 'esp32-s3-eye',
    label: 'ESP32-S3-EYE',
    description:
      'Espressif AI vision kit: ESP32-S3, OV2640 camera, 1.3" 240x240 LCD, I2S mic, accelerometer — in-browser emulation',
    thumbnailSvg:
      '<svg width="72" height="72" viewBox="0 0 72 72" xmlns="http://www.w3.org/2000/svg">' +
      '<rect x="16" y="2" width="40" height="68" rx="4" fill="#26262c" stroke="#050506"/>' +
      '<circle cx="36" cy="14" r="7" fill="#1a1a1f" stroke="#3f4048"/>' +
      '<circle cx="36" cy="14" r="4.5" fill="#06070a"/>' +
      '<circle cx="34.5" cy="12.5" r="1.2" fill="#7f97b8"/>' +
      '<rect x="19" y="9" width="7" height="6" rx="1.5" fill="#2b2b31" stroke="#4a4b52" stroke-width="0.6"/>' +
      '<rect x="46" y="9" width="7" height="6" rx="1.5" fill="#2b2b31" stroke="#4a4b52" stroke-width="0.6"/>' +
      '<rect x="16" y="24" width="40" height="5" fill="#b8791d"/>' +
      '<rect x="19" y="32" width="34" height="30" rx="1.5" fill="#0c0e13" stroke="#3a3f4a" stroke-width="0.8"/>' +
      '<rect x="22" y="35" width="28" height="24" fill="#0c4a5e"/>' +
      '<circle cx="50" cy="20" r="2" fill="#38c172"/>' +
      '</svg>',
  },
  {
    id: 'esp32-c3-lcdkit',
    label: 'ESP32-C3-LCDkit',
    description:
      'Espressif knob kit: round GC9A01 display on a rotary encoder, WS2812, IR, PDM speaker — in-browser emulation',
    thumbnailSvg:
      '<svg width="72" height="72" viewBox="0 0 72 72" xmlns="http://www.w3.org/2000/svg">' +
      '<rect x="6" y="6" width="60" height="60" rx="5" fill="#131316"/>' +
      '<rect x="26" y="8" width="20" height="12" rx="1" fill="#b8bec6"/>' +
      '<text x="36" y="17" text-anchor="middle" font-size="5" font-family="monospace" fill="#2d3138">C3</text>' +
      '<circle cx="36" cy="42" r="19" fill="#1a1a1e" stroke="#3a3b40"/>' +
      '<circle cx="36" cy="42" r="15" fill="#0c4a5e"/>' +
      '<circle cx="36" cy="42" r="15" fill="none" stroke="#22a0c8" stroke-dasharray="2 3"/>' +
      '<circle cx="62" cy="30" r="3" fill="#38c172"/>' +
      '</svg>',
  },
  {
    id: 'esp32-c6',
    label: 'ESP32-C6-DevKitC-1',
    description: 'RISC-V single-core, WiFi 6 + BLE + 802.15.4 — in-browser emulation',
    thumbnailSvg:
      '<svg width="72" height="72" viewBox="0 0 72 72" xmlns="http://www.w3.org/2000/svg">' +
      '<rect x="14" y="4" width="44" height="64" rx="4" fill="#1a1a1a"/>' +
      '<rect x="22" y="8" width="28" height="20" rx="2" fill="#b8bec6"/>' +
      '<rect x="26" y="12" width="20" height="12" fill="#2d3138"/>' +
      '<text x="36" y="21" text-anchor="middle" font-size="5" font-family="monospace" fill="#e8e8e8">C6</text>' +
      '<rect x="30" y="60" width="12" height="6" rx="1" fill="#8a8f96"/>' +
      '<g fill="#d4af37">' +
      '<rect x="15" y="32" width="3" height="3"/><rect x="15" y="38" width="3" height="3"/>' +
      '<rect x="15" y="44" width="3" height="3"/><rect x="15" y="50" width="3" height="3"/>' +
      '<rect x="54" y="32" width="3" height="3"/><rect x="54" y="38" width="3" height="3"/>' +
      '<rect x="54" y="44" width="3" height="3"/><rect x="54" y="50" width="3" height="3"/>' +
      '</g></svg>',
  },
  {
    id: 'esp-vocat',
    label: 'ESP-VoCat',
    description:
      'Espressif AI voice devkit: ESP32-S3, ST77916 1.8" touch LCD, dual mic + speaker, IMU — in-browser emulation',
    thumbnailSvg:
      '<svg width="72" height="72" viewBox="0 0 72 72" xmlns="http://www.w3.org/2000/svg">' +
      '<path d="M14 30 L20 6 Q22 3 25 5 L38 12 Z" fill="#1e1e24" stroke="#050506" stroke-width="0.8" stroke-linejoin="round"/>' +
      '<path d="M58 30 L52 6 Q50 3 47 5 L34 12 Z" fill="#1e1e24" stroke="#050506" stroke-width="0.8" stroke-linejoin="round"/>' +
      '<circle cx="36" cy="40" r="28" fill="#26262c" stroke="#050506"/>' +
      '<circle cx="36" cy="40" r="25" fill="none" stroke="#53545c" stroke-width="1.4" opacity="0.75"/>' +
      '<circle cx="36" cy="40" r="21" fill="#0c4a5e" stroke="#101015" stroke-width="1.6"/>' +
      '<circle cx="30" cy="36" r="2.6" fill="#e8f4f8"/><circle cx="42" cy="36" r="2.6" fill="#e8f4f8"/>' +
      '<path d="M31 45 Q36 49 41 45" stroke="#e8f4f8" stroke-width="1.5" fill="none" stroke-linecap="round"/>' +
      '<circle cx="20" cy="14" r="1.5" fill="#08080a"/><circle cx="52" cy="14" r="1.5" fill="#08080a"/>' +
      '<circle cx="36" cy="13" r="1.8" fill="#38c172"/>' +
      '</svg>',
  },
  {
    id: 'esp32-p4',
    label: 'ESP32-P4-Function-EV',
    description:
      'Espressif flagship RISC-V: dual-core 400MHz, MIPI-DSI display, MIPI-CSI camera, WiFi via ESP32-C6 — in-browser emulation',
    thumbnailSvg:
      '<svg width="72" height="72" viewBox="0 0 72 72" xmlns="http://www.w3.org/2000/svg">' +
      '<rect x="6" y="10" width="60" height="52" rx="4" fill="#17181c" stroke="#3a3d42"/>' +
      '<rect x="26" y="24" width="20" height="20" rx="2" fill="#101418"/>' +
      '<text x="36" y="37" text-anchor="middle" font-size="7" font-family="monospace" fill="#e8e8e8">P4</text>' +
      '<rect x="52" y="16" width="10" height="10" rx="1" fill="#b8bec6"/>' +
      '<text x="57" y="23" text-anchor="middle" font-size="4.5" font-family="monospace" fill="#2d3138">C6</text>' +
      '<rect x="10" y="14" width="12" height="4" rx="1" fill="#d8b44a"/>' +
      '<rect x="10" y="54" width="12" height="4" rx="1" fill="#d8b44a"/>' +
      '<rect x="30" y="56" width="22" height="4" rx="1" fill="#26282c"/>' +
      '<rect x="60" y="34" width="6" height="14" rx="1" fill="#8a8f96"/>' +
      '</svg>',
  },
  {
    id: 'esp32-p4-preview',
    label: 'ESP32-P4 Preview',
    description:
      'Bare ESP32-P4 DevKit: dual-core RISC-V 400MHz, 32MB PSRAM, every GPIO broken out for your own circuits — in-browser emulation',
    thumbnailSvg:
      '<svg width="72" height="72" viewBox="0 0 72 72" xmlns="http://www.w3.org/2000/svg">' +
      '<rect x="20" y="4" width="32" height="64" rx="3" fill="#17181c" stroke="#3a3d42"/>' +
      '<rect x="27" y="9" width="18" height="16" rx="1.5" fill="#b8bec6"/>' +
      '<text x="36" y="19" text-anchor="middle" font-size="6" font-family="monospace" fill="#2d3138">P4</text>' +
      '<g fill="#d8b44a">' +
      '<rect x="22" y="9" width="3.5" height="3" rx="0.8"/><rect x="22" y="16" width="3.5" height="3" rx="0.8"/>' +
      '<rect x="22" y="23" width="3.5" height="3" rx="0.8"/><rect x="22" y="30" width="3.5" height="3" rx="0.8"/>' +
      '<rect x="22" y="37" width="3.5" height="3" rx="0.8"/><rect x="22" y="44" width="3.5" height="3" rx="0.8"/>' +
      '<rect x="22" y="51" width="3.5" height="3" rx="0.8"/><rect x="22" y="58" width="3.5" height="3" rx="0.8"/>' +
      '<rect x="46.5" y="9" width="3.5" height="3" rx="0.8"/><rect x="46.5" y="16" width="3.5" height="3" rx="0.8"/>' +
      '<rect x="46.5" y="23" width="3.5" height="3" rx="0.8"/><rect x="46.5" y="30" width="3.5" height="3" rx="0.8"/>' +
      '<rect x="46.5" y="37" width="3.5" height="3" rx="0.8"/><rect x="46.5" y="44" width="3.5" height="3" rx="0.8"/>' +
      '<rect x="46.5" y="51" width="3.5" height="3" rx="0.8"/><rect x="46.5" y="58" width="3.5" height="3" rx="0.8"/>' +
      '</g>' +
      '<rect x="30" y="60" width="12" height="6" rx="1" fill="#8a8f96"/>' +
      '<circle cx="36" cy="31" r="1.8" fill="#ff3b30"/>' +
      '</svg>',
  },
  {
    id: 'esp-sensairshuttle',
    label: 'ESP-SensAirShuttle',
    description:
      'Espressif ESP32-C5 sensing devkit: BME690 gas sensor + BMM350 magnetometer shuttles, 1.9" touch LCD, WiFi 6 dual-band — in-browser emulation',
    thumbnailSvg:
      '<svg width="72" height="72" viewBox="0 0 72 72" xmlns="http://www.w3.org/2000/svg">' +
      '<rect x="8" y="12" width="56" height="48" rx="4" fill="#131316"/>' +
      '<rect x="12" y="18" width="26" height="34" rx="2" fill="#1a1a1e" stroke="#3a3b40"/>' +
      '<rect x="14" y="20" width="22" height="30" fill="#0c4a5e"/>' +
      '<rect x="44" y="16" width="16" height="18" rx="2" fill="#186329"/>' +
      '<circle cx="52" cy="22" r="2.6" fill="#101418"/>' +
      '<rect x="47" y="27" width="10" height="4" rx="1" fill="#b8bec6"/>' +
      '<rect x="44" y="38" width="16" height="18" rx="2" fill="#186329"/>' +
      '<rect x="47" y="42" width="6" height="6" rx="1" fill="#101418"/>' +
      '<text x="53" y="53" text-anchor="middle" font-size="4.5" font-family="monospace" fill="#c8ccd2">C5</text>' +
      '<g fill="#d8b44a"><rect x="9" y="20" width="2.4" height="2.4"/><rect x="9" y="26" width="2.4" height="2.4"/>' +
      '<rect x="9" y="32" width="2.4" height="2.4"/><rect x="9" y="38" width="2.4" height="2.4"/>' +
      '<rect x="9" y="44" width="2.4" height="2.4"/></g>' +
      '</svg>',
  },
  {
    id: 'esp32-s31-coreboard-1',
    label: 'ESP32-S31-Function-CoreBoard-1',
    description:
      'Espressif dev board for the ESP32-S31: dual-core RISC-V at 320 MHz, WiFi 6, 16 MB flash, 16 MB PSRAM, RGB LED — in-browser emulation',
    thumbnailSvg:
      '<svg width="72" height="72" viewBox="0 0 72 72" xmlns="http://www.w3.org/2000/svg">' +
      '<rect x="6" y="14" width="60" height="46" rx="3" fill="#17181c" stroke="#3a3d42"/>' +
      '<g fill="#d8b44a">' +
      '<rect x="14" y="17" width="2.4" height="2.4"/><rect x="19" y="17" width="2.4" height="2.4"/>' +
      '<rect x="24" y="17" width="2.4" height="2.4"/><rect x="29" y="17" width="2.4" height="2.4"/>' +
      '<rect x="34" y="17" width="2.4" height="2.4"/><rect x="39" y="17" width="2.4" height="2.4"/>' +
      '<rect x="44" y="17" width="2.4" height="2.4"/><rect x="49" y="17" width="2.4" height="2.4"/>' +
      '<rect x="54" y="17" width="2.4" height="2.4"/></g>' +
      '<rect x="12" y="28" width="22" height="20" rx="1.5" fill="#d9dde2"/>' +
      '<text x="23" y="40" text-anchor="middle" font-size="5.5" font-family="monospace" fill="#2d3138">S31</text>' +
      '<circle cx="44" cy="30" r="2.6" fill="#38c172"/>' +
      '<rect x="50" y="26" width="12" height="12" rx="1" fill="#b8bec6"/>' +
      '<rect x="16" y="54" width="10" height="5" rx="1" fill="#8a8f96"/>' +
      '<rect x="30" y="54" width="10" height="5" rx="1" fill="#8a8f96"/>' +
      '</svg>',
  },
  {
    id: 'esp-mosaico',
    label: 'ESP-Mosaico V1.2',
    description:
      'Espressif smart interaction kit: ESP32-S31, 480 x 480 AMOLED touch display, mic + speaker, IMU, battery, plug-in modules — in-browser emulation (paid, with trial sessions)',
    thumbnailSvg:
      '<svg width="72" height="72" viewBox="0 0 72 72" xmlns="http://www.w3.org/2000/svg">' +
      '<rect x="12" y="8" width="48" height="56" rx="6" fill="#eceef0" stroke="#b9bec5"/>' +
      '<rect x="17" y="15" width="38" height="38" rx="5" fill="#0b0b0d"/>' +
      '<g>' +
      '<rect x="21" y="19" width="9" height="9" fill="#e74c3c"/><rect x="31.5" y="19" width="9" height="9" fill="#f1c40f"/>' +
      '<rect x="42" y="19" width="9" height="9" fill="#2ecc71"/><rect x="21" y="29.5" width="9" height="9" fill="#3498db"/>' +
      '<rect x="31.5" y="29.5" width="9" height="9" fill="#9b59b6"/><rect x="42" y="29.5" width="9" height="9" fill="#e67e22"/>' +
      '<rect x="21" y="40" width="9" height="9" fill="#1abc9c"/><rect x="31.5" y="40" width="9" height="9" fill="#ecf0f1"/>' +
      '<rect x="42" y="40" width="9" height="9" fill="#e74c3c"/></g>' +
      '<rect x="30" y="57" width="12" height="3.5" rx="1.5" fill="#8a8f96"/>' +
      '<rect x="42" y="5" width="8" height="4" rx="1.5" fill="#f2711c"/>' +
      '</svg>',
  },
  {
    id: 'm5stack-core',
    label: 'M5Stack Core Basic',
    description: 'ESP32 all-in-one: 2" LCD, 3 buttons, speaker, microSD',
    thumbnailSvg:
      '<svg width="72" height="72" viewBox="0 0 72 72" xmlns="http://www.w3.org/2000/svg">' +
      '<rect x="8" y="8" width="56" height="56" rx="8" fill="#3a3d42"/>' +
      '<rect x="14" y="14" width="44" height="32" rx="2" fill="#101418"/>' +
      '<rect x="17" y="17" width="38" height="26" fill="#1c6ea4"/>' +
      '<circle cx="24" cy="55" r="4" fill="#26282c"/><circle cx="36" cy="55" r="4" fill="#26282c"/>' +
      '<circle cx="48" cy="55" r="4" fill="#26282c"/></svg>',
  },
  {
    id: 'cardputer-adv',
    label: 'M5 Cardputer ADV',
    description: 'ESP32-S3 card computer: ST7789 LCD + 56-key keyboard',
    thumbnailSvg:
      '<svg width="72" height="72" viewBox="0 0 72 72" xmlns="http://www.w3.org/2000/svg">' +
      '<rect x="6" y="14" width="60" height="44" rx="5" fill="#e8e4dc"/>' +
      '<rect x="10" y="18" width="52" height="18" rx="2" fill="#101418"/>' +
      '<rect x="12" y="20" width="48" height="14" fill="#20242c"/>' +
      '<g fill="#c9c4ba">' +
      Array.from({ length: 3 }, (_, r) =>
        Array.from(
          { length: 12 },
          (_, c) =>
            `<rect x="${11 + c * 4.2}" y="${40 + r * 5.5}" width="3.4" height="4.4" rx="0.8"/>`,
        ).join(''),
      ).join('') +
      '</g></svg>',
  },
  {
    id: 'pimoroni-pico-plus-2w',
    label: 'Pimoroni Pico Plus 2W',
    description: 'RP2350B dual-core RISC-V/ARM + WiFi, 16MB flash + 8MB PSRAM',
    thumbnailSvg:
      '<svg width="72" height="72" viewBox="0 0 72 72" xmlns="http://www.w3.org/2000/svg">' +
      '<rect x="22" y="4" width="28" height="64" rx="3" fill="#186329"/>' +
      '<rect x="28" y="10" width="16" height="12" rx="1" fill="#b8bec6"/>' +
      '<rect x="28" y="30" width="16" height="14" rx="2" fill="#101418"/>' +
      '<g fill="#d4af37">' +
      Array.from(
        { length: 8 },
        (_, i) => `<rect x="23" y="${8 + i * 7}" width="3" height="3"/>`,
      ).join('') +
      Array.from(
        { length: 8 },
        (_, i) => `<rect x="46" y="${8 + i * 7}" width="3" height="3"/>`,
      ).join('') +
      '</g></svg>',
  },
  {
    id: 'galactic-unicorn',
    label: 'Pimoroni Galactic Unicorn',
    description: 'RP2350 53×11 RGB LED matrix panel',
    thumbnailSvg:
      '<svg width="72" height="72" viewBox="0 0 72 72" xmlns="http://www.w3.org/2000/svg">' +
      '<rect x="4" y="22" width="64" height="28" rx="4" fill="#17181c"/>' +
      '<g>' +
      Array.from({ length: 5 }, (_, r) =>
        Array.from(
          { length: 14 },
          (_, c) =>
            `<circle cx="${9 + c * 4.2}" cy="${28 + r * 4.2}" r="1.4" fill="hsl(${(r * 14 + c) * 9},70%,55%)"/>`,
        ).join(''),
      ).join('') +
      '</g></svg>',
  },
  {
    id: 'stellar-unicorn',
    label: 'Pimoroni Stellar Unicorn',
    description: 'Pico 2 W aboard, 16x16 RGB LED matrix',
    thumbnailSvg:
      '<svg width="72" height="72" viewBox="0 0 72 72" xmlns="http://www.w3.org/2000/svg">' +
      '<rect x="8" y="8" width="56" height="56" rx="5" fill="#17181c"/>' +
      '<g>' +
      Array.from({ length: 8 }, (_, r) =>
        Array.from(
          { length: 8 },
          (_, c) =>
            `<rect x="${13 + c * 5.9}" y="${13 + r * 5.9}" width="4.2" height="4.2" rx="1" fill="hsl(${(r * 8 + c) * 5.6},72%,56%)"/>`,
        ).join(''),
      ).join('') +
      '</g></svg>',
  },
  {
    id: 'badger-2350',
    label: 'Pimoroni Badger 2350',
    description: 'RP2350 wearable badge with 2.7" e-ink display',
    thumbnailSvg:
      '<svg width="72" height="72" viewBox="0 0 72 72" xmlns="http://www.w3.org/2000/svg">' +
      '<rect x="6" y="16" width="60" height="40" rx="4" fill="#17181c"/>' +
      '<rect x="12" y="21" width="48" height="30" fill="#f2f0ea"/>' +
      '<text x="36" y="38" text-anchor="middle" font-size="8" font-family="monospace" fill="#17181c">BADGER</text>' +
      '<circle cx="36" cy="12" r="2.5" fill="none" stroke="#3a3d42" stroke-width="2"/></svg>',
  },
  {
    id: 'xiao-esp32s3-sense',
    label: 'XIAO ESP32S3 Sense',
    description: 'Thumb-size ESP32-S3 with camera + mic (Seeed Studio) - in-browser emulation',
    thumbnailSvg:
      '<svg width="72" height="72" viewBox="0 0 72 72" xmlns="http://www.w3.org/2000/svg"><rect x="18" y="8" width="36" height="56" rx="7" fill="#17181c" stroke="#d9822b" stroke-width="1.6"/><rect x="28" y="5" width="16" height="8" rx="2" fill="#b9bec7"/><rect x="27" y="26" width="18" height="14" rx="2" fill="#b9bec7"/><g fill="#d8b23a"><circle cx="20" cy="20" r="2"/><circle cx="20" cy="28" r="2"/><circle cx="20" cy="36" r="2"/><circle cx="20" cy="44" r="2"/><circle cx="20" cy="52" r="2"/><circle cx="52" cy="20" r="2"/><circle cx="52" cy="28" r="2"/><circle cx="52" cy="36" r="2"/><circle cx="52" cy="44" r="2"/><circle cx="52" cy="52" r="2"/></g><text x="36" y="59" text-anchor="middle" font-size="6" font-family="monospace" fill="#e8e8ec">S3</text></svg>',
  },
  {
    id: 'xiao-esp32c6',
    label: 'XIAO ESP32C6',
    description: 'Thumb-size ESP32-C6: WiFi 6, BLE, 802.15.4 (Seeed Studio) - in-browser emulation',
    thumbnailSvg:
      '<svg width="72" height="72" viewBox="0 0 72 72" xmlns="http://www.w3.org/2000/svg"><rect x="18" y="8" width="36" height="56" rx="7" fill="#17181c" stroke="#3f9d6b" stroke-width="1.6"/><rect x="28" y="5" width="16" height="8" rx="2" fill="#b9bec7"/><rect x="27" y="26" width="18" height="14" rx="2" fill="#b9bec7"/><g fill="#d8b23a"><circle cx="20" cy="20" r="2"/><circle cx="20" cy="28" r="2"/><circle cx="20" cy="36" r="2"/><circle cx="20" cy="44" r="2"/><circle cx="20" cy="52" r="2"/><circle cx="52" cy="20" r="2"/><circle cx="52" cy="28" r="2"/><circle cx="52" cy="36" r="2"/><circle cx="52" cy="44" r="2"/><circle cx="52" cy="52" r="2"/></g><text x="36" y="59" text-anchor="middle" font-size="6" font-family="monospace" fill="#e8e8ec">C6</text></svg>',
  },
  {
    id: 'xiao-rp2040',
    label: 'XIAO RP2040',
    description: 'Thumb-size RP2040 (Seeed Studio) - in-browser emulation',
    thumbnailSvg:
      '<svg width="72" height="72" viewBox="0 0 72 72" xmlns="http://www.w3.org/2000/svg"><rect x="18" y="8" width="36" height="56" rx="7" fill="#17181c" stroke="#4a7dbd" stroke-width="1.6"/><rect x="28" y="5" width="16" height="8" rx="2" fill="#b9bec7"/><rect x="27" y="26" width="18" height="14" rx="2" fill="#b9bec7"/><g fill="#d8b23a"><circle cx="20" cy="20" r="2"/><circle cx="20" cy="28" r="2"/><circle cx="20" cy="36" r="2"/><circle cx="20" cy="44" r="2"/><circle cx="20" cy="52" r="2"/><circle cx="52" cy="20" r="2"/><circle cx="52" cy="28" r="2"/><circle cx="52" cy="36" r="2"/><circle cx="52" cy="44" r="2"/><circle cx="52" cy="52" r="2"/></g><text x="36" y="59" text-anchor="middle" font-size="6" font-family="monospace" fill="#e8e8ec">RP</text></svg>',
  },
  {
    id: 'unihiker-m10',
    label: 'UNIHIKER M10',
    description:
      'DFRobot IoT SBC: RK3308 Linux + 2.8" touchscreen (micro:bit edge) - available in the online editor',
    thumbnailSvg:
      '<svg width="72" height="72" viewBox="0 0 72 72" xmlns="http://www.w3.org/2000/svg">' +
      '<rect x="12" y="6" width="48" height="52" rx="5" fill="#12467f" stroke="#0d3767"/>' +
      '<rect x="18" y="12" width="36" height="30" rx="2" fill="#0d1b2e"/>' +
      '<text x="36" y="30" text-anchor="middle" font-size="6" font-family="monospace" fill="#4fc3f7">UNIHIKER</text>' +
      '<rect x="12" y="58" width="48" height="8" fill="#c9a227"/></svg>',
  },
];

/** Advertisement entry for a hosted-editor-only COMPONENT (picker part).
 *  Same contract as the board ads above: the OSS build renders a card that
 *  links to the online editor, and any build where the real component exists
 *  in the ComponentRegistry (the hosted overlay merges it in) must hide the
 *  ad — callers filter with `registry.getById(ad.id)`, so the ad disappears
 *  automatically and this list needs no per-build switches. */
export interface OnlineOnlyComponentAd {
  /** Stable id — matches the component metadata id the hosted build merges. */
  id: string;
  label: string;
  description: string;
  /** Picker category the ad card appears under (besides "all"). */
  category: string;
  /** Inline SVG for the card thumbnail (rendered via innerHTML). */
  thumbnailSvg: string;
}

export const ONLINE_ONLY_COMPONENT_ADS: OnlineOnlyComponentAd[] = [
  {
    id: 'pro-scd41',
    label: 'SCD41 CO2 Sensor',
    description:
      'Sensirion photoacoustic CO2 (400-5000 ppm) with temperature and humidity over I2C, live sliders while it runs - available in the online editor',
    category: 'sensors',
    thumbnailSvg:
      "<svg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 60 60'><rect x='12' y='12' width='36' height='36' rx='4' fill='#12463a' stroke='#0b3129' stroke-width='1'/><rect x='18' y='20' width='24' height='16' rx='2' fill='#b9c2bd'/><text x='30' y='45' font-family='monospace' font-size='7' fill='#eaf3ea' text-anchor='middle'>SCD41</text></svg>",
  },
  {
    id: 'pro-bme688',
    label: 'BME688 Gas Sensor',
    description:
      'Bosch temperature, humidity, pressure and a heated gas plate, driven the way the Bosch API drives it - available in the online editor',
    category: 'sensors',
    thumbnailSvg:
      "<svg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 60 60'><rect x='14' y='14' width='32' height='32' rx='3' fill='#5c3a12' stroke='#3f280c' stroke-width='1'/><rect x='23' y='22' width='14' height='14' rx='2' fill='#cfd3d9'/><text x='30' y='44' font-family='monospace' font-size='6' fill='#f2ece0' text-anchor='middle'>BME688</text></svg>",
  },
  {
    id: 'bmp180',
    label: "BMP180 Pressure Sensor",
    description:
      "Bosch BMP180 barometric pressure and temperature sensor over I2C, read by Adafruit_BMP085 and the MicroPython bmp180 module - available in the online editor",
    category: 'sensors',
    thumbnailSvg:
      "<svg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 60 60'><rect x='12' y='10' width='36' height='42' rx='4' fill='#1f4f9c' stroke='#173b76' stroke-width='1.2'/><circle cx='18' cy='16' r='2.2' fill='#c9a23a'/><circle cx='24' cy='16' r='2.2' fill='#c9a23a'/><circle cx='30' cy='16' r='2.2' fill='#c9a23a'/><circle cx='36' cy='16' r='2.2' fill='#c9a23a'/><circle cx='42' cy='16' r='2.2' fill='#c9a23a'/><rect x='23' y='25' width='14' height='14' rx='2' fill='#c7cad1' stroke='#8a8f97' stroke-width='1'/><circle cx='33' cy='29' r='1.3' fill='#3a3d44'/><text x='30' y='48' font-family='monospace' font-size='6' font-weight='700' fill='#e6eefc' text-anchor='middle'>BMP180</text></svg>",
  },
  {
    id: 'pro-bme280',
    label: 'BME280 Sensor',
    description:
      'Bosch temperature, humidity and pressure over I2C, with live sliders for all three readings - available in the online editor',
    category: 'sensors',
    thumbnailSvg:
      "<svg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 60 60'><rect x='15' y='15' width='30' height='30' rx='3' fill='#1a1a1a' stroke='#555' stroke-width='1'/><text x='30' y='34' font-family='monospace' font-size='8' fill='#4fc3f7' text-anchor='middle'>BME280</text></svg>",
  },
  {
    id: 'pro-encoder-wheel',
    label: 'RGB Encoder Wheel',
    description:
      "Pimoroni's rotary wheel: 24 RGB LEDs, five switches, an IO expander and an IS31FL3731 modelled at register level - available in the online editor",
    category: 'input',
    thumbnailSvg:
      "<svg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 60 60'><circle cx='30' cy='30' r='26' fill='#1d2a33' stroke='#0f171d' stroke-width='1'/><circle cx='30' cy='30' r='19' fill='none' stroke='#26343e' stroke-width='6'/><circle cx='30' cy='11' r='2.6' fill='#ff5c5c'/><circle cx='43' cy='17' r='2.6' fill='#ffd35c'/><circle cx='49' cy='30' r='2.6' fill='#5cff8f'/><circle cx='43' cy='43' r='2.6' fill='#5cd8ff'/><circle cx='30' cy='49' r='2.6' fill='#7d5cff'/><circle cx='17' cy='43' r='2.6' fill='#ff5cf0'/><circle cx='11' cy='30' r='2.6' fill='#ff8f5c'/><circle cx='17' cy='17' r='2.6' fill='#b6ff5c'/><circle cx='30' cy='30' r='9' fill='#16212a' stroke='#0d141a' stroke-width='1'/></svg>",
  },
  {
    id: 'pro-ds18b20',
    label: 'DS18B20 Temperature Sensor',
    description:
      '1-Wire digital thermometer, -55 to +125 C. The BUS is modelled too, so several share one pin and DallasTemperature discovers every one - available in the online editor',
    category: 'sensors',
    thumbnailSvg:
      "<svg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 60 60'><path d='M14 12 L14 22' stroke='#b9c0c6' stroke-width='2.4' stroke-linecap='round'/><path d='M30 12 L30 22' stroke='#b9c0c6' stroke-width='2.4' stroke-linecap='round'/><path d='M46 12 L46 22' stroke='#b9c0c6' stroke-width='2.4' stroke-linecap='round'/><circle cx='14' cy='12' r='3.4' fill='#c9a23a'/><circle cx='30' cy='12' r='3.4' fill='#c9a23a'/><circle cx='46' cy='12' r='3.4' fill='#c9a23a'/><path d='M12 50 L12 32 A18 18 0 0 1 48 32 L48 50 Z' fill='#1c1c1e' stroke='#0a0a0b' stroke-width='1.2'/><path d='M12 50 L12 34 A16 16 0 0 1 28 25 L28 50 Z' fill='#242427'/><text x='30' y='44' font-family='monospace' font-size='8' font-weight='600' fill='#e6e6e6' text-anchor='middle'>18B20</text></svg>",
  },
  {
    id: 'pro-max6675',
    label: 'MAX6675 K-Type Thermocouple',
    description:
      'K-type thermocouple up to 1024 C over SPI, the range an NTC cannot reach - available in the online editor',
    category: 'sensors',
    thumbnailSvg:
      "<svg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 60 60'><rect x='7' y='6' width='46' height='34' rx='3' fill='#8f2b22' stroke='#5e1a14' stroke-width='1'/><rect x='21' y='14' width='18' height='11' rx='1.5' fill='#17171a'/><rect x='14' y='30' width='32' height='11' rx='1.5' fill='#1f7a34' stroke='#12481f' stroke-width='1'/><circle cx='22' cy='35.5' r='3' fill='#cfd6da'/><circle cx='38' cy='35.5' r='3' fill='#cfd6da'/><path d='M22 41 C22 50 26 51 30 52' fill='none' stroke='#e3c22b' stroke-width='2.2'/><path d='M38 41 C38 50 34 51 30 52' fill='none' stroke='#c0392b' stroke-width='2.2'/><rect x='28' y='51' width='20' height='5' rx='2.5' fill='#b9c0c6'/></svg>",
  },
  {
    id: 'pro-max31856',
    label: 'MAX31856 Universal Thermocouple',
    description:
      'Every thermocouple type, B included: 1000-1800 C over SPI, cold-junction compensated - available in the online editor',
    category: 'sensors',
    thumbnailSvg:
      "<svg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 60 60'><rect x='5' y='6' width='50' height='34' rx='3' fill='#2b2140' stroke='#170f26' stroke-width='1'/><rect x='19' y='14' width='22' height='10' rx='1.5' fill='#17171a'/><text x='30' y='34' font-family='monospace' font-size='6' font-weight='600' fill='#a79cc4' text-anchor='middle'>BEJKNRST</text><rect x='16' y='40' width='28' height='10' rx='1.5' fill='#1f7a34' stroke='#12481f' stroke-width='1'/><circle cx='23' cy='45' r='2.7' fill='#cfd6da'/><circle cx='37' cy='45' r='2.7' fill='#cfd6da'/><path d='M23 50 C23 55 27 56 30 56' fill='none' stroke='#8d939b' stroke-width='2'/><path d='M37 50 C37 55 33 56 30 56' fill='none' stroke='#5a6068' stroke-width='2'/></svg>",
  },
  {
    id: 'pro-max31865',
    label: 'MAX31865 PT100 RTD',
    description:
      'The other lab standard: PT100 RTD over SPI, 2/3/4-wire - available in the online editor',
    category: 'sensors',
    thumbnailSvg:
      "<svg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 60 60'><rect x='5' y='5' width='50' height='34' rx='3' fill='#123833' stroke='#08201d' stroke-width='1'/><rect x='17' y='13' width='20' height='10' rx='1.5' fill='#17171a'/><rect x='40' y='15' width='9' height='5' rx='1' fill='#1c1c1e'/><rect x='12' y='39' width='36' height='10' rx='1.5' fill='#1f7a34' stroke='#12481f' stroke-width='1'/><circle cx='19' cy='44' r='2.4' fill='#cfd6da'/><circle cx='27' cy='44' r='2.4' fill='#cfd6da'/><circle cx='34' cy='44' r='2.4' fill='#cfd6da'/><circle cx='41' cy='44' r='2.4' fill='#cfd6da'/><path d='M19 49 C19 54 25 55 30 55' fill='none' stroke='#c0392b' stroke-width='1.8'/><path d='M41 49 C41 54 35 55 30 55' fill='none' stroke='#e8e8e8' stroke-width='1.8'/></svg>",
  },
  {
    id: 'pro-mcp3008',
    label: 'MCP3008 8-Channel ADC (SPI)',
    description:
      'Eight 10-bit analog inputs over SPI, the analog input a Raspberry Pi does not have - available in the online editor',
    category: 'analog',
    thumbnailSvg:
      "<svg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 60 60'><rect x='9' y='12' width='2.4' height='7' fill='#b9c0c6'/><rect x='9' y='41' width='2.4' height='7' fill='#b9c0c6'/><rect x='15' y='12' width='2.4' height='7' fill='#b9c0c6'/><rect x='15' y='41' width='2.4' height='7' fill='#b9c0c6'/><rect x='21' y='12' width='2.4' height='7' fill='#b9c0c6'/><rect x='21' y='41' width='2.4' height='7' fill='#b9c0c6'/><rect x='27' y='12' width='2.4' height='7' fill='#b9c0c6'/><rect x='27' y='41' width='2.4' height='7' fill='#b9c0c6'/><rect x='33' y='12' width='2.4' height='7' fill='#b9c0c6'/><rect x='33' y='41' width='2.4' height='7' fill='#b9c0c6'/><rect x='39' y='12' width='2.4' height='7' fill='#b9c0c6'/><rect x='39' y='41' width='2.4' height='7' fill='#b9c0c6'/><rect x='45' y='12' width='2.4' height='7' fill='#b9c0c6'/><rect x='45' y='41' width='2.4' height='7' fill='#b9c0c6'/><rect x='51' y='12' width='2.4' height='7' fill='#b9c0c6'/><rect x='51' y='41' width='2.4' height='7' fill='#b9c0c6'/><rect x='6' y='18' width='48' height='24' rx='2' fill='#1b1b1e' stroke='#08080a' stroke-width='1'/><path d='M6 26 A4 4 0 0 1 6 34' fill='#2c2c30'/><text x='31' y='33' font-family='monospace' font-size='8' font-weight='600' fill='#e6e6e6' text-anchor='middle'>3008</text></svg>",
  },
  {
    id: 'pro-mcp4725',
    label: 'MCP4725 12-bit DAC (I2C)',
    description:
      'One 12-bit analog output over I2C, a real voltage in the circuit solve for meters, loads and op-amps - available in the online editor',
    category: 'analog',
    thumbnailSvg:
      "<svg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 60 60'><rect x='4' y='10' width='52' height='40' rx='3' fill='#1d4e89' stroke='#12345e' stroke-width='1'/><circle cx='10' cy='17' r='2.8' fill='#c9a23a'/><circle cx='18' cy='17' r='2.8' fill='#c9a23a'/><circle cx='26' cy='17' r='2.8' fill='#c9a23a'/><circle cx='34' cy='17' r='2.8' fill='#c9a23a'/><circle cx='42' cy='17' r='2.8' fill='#c9a23a'/><circle cx='50' cy='17' r='2.8' fill='#c9a23a'/><rect x='23' y='25' width='14' height='8' rx='1' fill='#17171a'/><rect x='14' y='26' width='5' height='3' rx='0.6' fill='#c8a978'/><rect x='41' y='26' width='5' height='3' rx='0.6' fill='#1f1f1f'/><text x='30' y='45' font-family='monospace' font-size='8' font-weight='600' fill='#eef3fa' text-anchor='middle'>4725</text></svg>",
  },
  {
    id: 'pro-pcm5102a',
    label: 'PCM5102A I2S Stereo DAC',
    description:
      "Stereo I2S DAC with line out: an ESP32-S3 sketch's audio plays on your computer's speakers - available in the online editor",
    category: 'output',
    thumbnailSvg:
      "<svg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 60 60'><rect x='4' y='14' width='52' height='34' rx='3' fill='#4b2370' stroke='#2c1244' stroke-width='1'/><rect x='8' y='9' width='3' height='7' fill='#d6c27a'/><rect x='14' y='9' width='3' height='7' fill='#d6c27a'/><rect x='20' y='9' width='3' height='7' fill='#d6c27a'/><rect x='26' y='9' width='3' height='7' fill='#d6c27a'/><rect x='32' y='9' width='3' height='7' fill='#d6c27a'/><rect x='38' y='9' width='3' height='7' fill='#d6c27a'/><rect x='12' y='24' width='18' height='12' rx='1' fill='#17171a'/><rect x='38' y='24' width='16' height='16' rx='2' fill='#1e1e22'/><circle cx='46' cy='32' r='4.5' fill='#0b0b0d' stroke='#5a5a62' stroke-width='0.8'/><rect x='12' y='40' width='14' height='2.4' rx='1' fill='#3ddc84'/><rect x='12' y='43.5' width='10' height='2.4' rx='1' fill='#3ddc84'/></svg>",
  },
  {
    id: 'pro-pi-camera',
    label: 'Raspberry Pi Camera Module (CSI)',
    description:
      'The Pi camera on its ribbon, with picamera2 and OpenCV in the browser - available in the online editor',
    category: 'sensors',
    thumbnailSvg:
      "<svg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 60 60'><rect x='8' y='12' width='44' height='34' rx='4' fill='#11131a' stroke='#05060a' stroke-width='1.5'/><circle cx='30' cy='28' r='11' fill='#0a0c11' stroke='#222834' stroke-width='2'/><circle cx='26' cy='24' r='4' fill='#3a4250'/><rect x='16' y='46' width='20' height='6' rx='1' fill='#c9a23a'/><rect x='18' y='46' width='2' height='6' fill='#8a6d20'/><rect x='22' y='46' width='2' height='6' fill='#8a6d20'/><rect x='26' y='46' width='2' height='6' fill='#8a6d20'/><rect x='30' y='46' width='2' height='6' fill='#8a6d20'/></svg>",
  },
  {
    id: 'pro-ili9341-touch',
    label: '2.8" TFT + Touch (ILI9341 + XPT2046)',
    description:
      'A 320x240 ILI9341 panel with an XPT2046 resistive touch screen on the same SPI bus - available in the online editor',
    category: 'displays',
    thumbnailSvg:
      "<svg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 60 60'><rect x='6' y='4' width='48' height='52' rx='3' fill='#16233a' stroke='#0b1424' stroke-width='1'/><rect x='10' y='11' width='40' height='38' rx='1.5' fill='#05070c' stroke='#243349' stroke-width='1'/><rect x='12' y='13' width='36' height='34' fill='#102030'/><circle cx='34' cy='32' r='5.5' fill='none' stroke='#5cd8ff' stroke-width='1.6'/><circle cx='34' cy='32' r='2' fill='#5cd8ff'/><rect x='16' y='17' width='16' height='3' rx='1.5' fill='#2e7dd1'/><rect x='16' y='23' width='11' height='3' rx='1.5' fill='#394a5e'/></svg>",
  },
  {
    id: 'pro-ili9488',
    label: '3.5" TFT 480x320 + Touch (ILI9488 + XPT2046)',
    description:
      'A 480x320 ILI9488 panel in 18-bit colour with an XPT2046 resistive touch screen on the same SPI bus - available in the online editor',
    category: 'displays',
    thumbnailSvg:
      "<svg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 60 60'><rect x='8' y='2' width='44' height='56' rx='3' fill='#16233a' stroke='#0b1424' stroke-width='1'/><rect x='12' y='9' width='36' height='44' rx='1.5' fill='#05070c' stroke='#243349' stroke-width='1'/><rect x='14' y='11' width='32' height='40' fill='#0c1a2a'/><rect x='16' y='14' width='4' height='10' fill='#ff3b30'/><rect x='21' y='14' width='4' height='10' fill='#ffc800'/><rect x='26' y='14' width='4' height='10' fill='#00dc50'/><rect x='31' y='14' width='4' height='10' fill='#00c8ff'/><rect x='36' y='14' width='4' height='10' fill='#2850ff'/><rect x='41' y='14' width='3' height='10' fill='#e600c8'/><rect x='16' y='30' width='24' height='4' rx='2' fill='#dfe6f0'/><rect x='16' y='38' width='16' height='3' rx='1.5' fill='#394a5e'/></svg>",
  },
  {
    id: 'pro-dc-motor',
    label: 'DC Motor / Fan',
    description:
      'A brushed motor that is part of the circuit: it draws its start-up current from the supply, turns as fast as the voltage across it lets it and coasts down, and its winding kicks when it is switched off - available in the online editor',
    category: 'motors',
    thumbnailSvg:
      "<svg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 60 60'><rect x='16' y='10' width='28' height='16' rx='4' fill='#9aa4ac' stroke='#6b757c' stroke-width='1'/><rect x='20' y='26' width='20' height='4' rx='1.5' fill='#78828a'/><rect x='28' y='30' width='4' height='6' rx='1.5' fill='#7f8a92'/><g transform='translate(30 42)'><path d='M0 0 C6 -5 13 -6 18 -2 C14 4 7 6 0 3 Z' fill='#cdd6dd' stroke='#8d979f' stroke-width='0.8'/><path d='M0 0 C6 -5 13 -6 18 -2 C14 4 7 6 0 3 Z' fill='#cdd6dd' stroke='#8d979f' stroke-width='0.8' transform='rotate(120)'/><path d='M0 0 C6 -5 13 -6 18 -2 C14 4 7 6 0 3 Z' fill='#cdd6dd' stroke='#8d979f' stroke-width='0.8' transform='rotate(240)'/></g><circle cx='30' cy='42' r='4' fill='#5d666c'/></svg>",
  },
  {
    id: 'pro-gear-motor-encoder',
    label: 'Gear Motor with Encoder',
    description:
      'A gear motor whose Hall encoder really counts: A and B land on the board clock, so a PID can hold a speed - available in the online editor',
    category: 'motors',
    thumbnailSvg:
      "<svg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 60 60'><rect x='10' y='8' width='40' height='7' rx='1.5' fill='#1d6b3a'/><rect x='15' y='15' width='30' height='10' rx='2' fill='#9aa4ac' stroke='#6b757c' stroke-width='1'/><rect x='12' y='25' width='36' height='8' rx='1.5' fill='#c9a23a' stroke='#8a6d20' stroke-width='1'/><circle cx='30' cy='44' r='10' fill='#2b3135' stroke='#15191c' stroke-width='1.5'/><rect x='29' y='35' width='2' height='18' fill='#6d7780'/><rect x='21' y='43' width='18' height='2' fill='#6d7780'/><circle cx='30' cy='37.5' r='1.6' fill='#e6c229'/></svg>",
  },
  {
    id: 'pro-heater',
    label: 'Heater Block',
    description:
      'A heater with real thermal mass: it warms what is around it and cools to ambient when you cut the power - available in the online editor',
    category: 'output',
    thumbnailSvg:
      "<svg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 60 60'><rect x='10' y='18' width='40' height='26' rx='3' fill='#8d959b' stroke='#5f676c' stroke-width='1'/><rect x='10' y='18' width='40' height='26' rx='3' fill='#e2521a' opacity='0.75'/><rect x='15' y='27' width='15' height='6' rx='3' fill='#5d666c'/><circle cx='42' cy='30' r='3.4' fill='#4a5257'/><path d='M22 18 L22 8' stroke='#c0392b' stroke-width='2.4'/><path d='M38 18 L38 8' stroke='#2c3e50' stroke-width='2.4'/><circle cx='22' cy='8' r='2.6' fill='#c9a23a'/><circle cx='38' cy='8' r='2.6' fill='#c9a23a'/></svg>",
  },
  {
    id: 'pro-ssr',
    label: 'Solid State Relay (SSR-25DA)',
    description:
      'Zero-cross solid-state relay: a logic pin switches the load, the way a real oven or reflow controller drives one - available in the online editor',
    category: 'electromech',
    thumbnailSvg:
      "<svg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 60 60'><rect x='6' y='16' width='48' height='22' rx='2' fill='#242629' stroke='#101214' stroke-width='1'/><rect x='6' y='33' width='48' height='5' rx='1.5' fill='#171a1c'/><g fill='#8d959b'><rect x='9' y='38' width='3' height='8' rx='1'/><rect x='17' y='38' width='3' height='8' rx='1'/><rect x='25' y='38' width='3' height='8' rx='1'/><rect x='33' y='38' width='3' height='8' rx='1'/><rect x='41' y='38' width='3' height='8' rx='1'/><rect x='48' y='38' width='3' height='8' rx='1'/></g><circle cx='30' cy='26' r='3' fill='#ff5b4a'/><g fill='#cfd6da'><circle cx='13' cy='21' r='3'/><circle cx='22' cy='21' r='3'/><circle cx='38' cy='21' r='3'/><circle cx='47' cy='21' r='3'/></g></svg>",
  },
  {
    id: 'dfr-mq7-co',
    label: 'Gravity: Analog CO Sensor (MQ7)',
    description:
      'Analog carbon-monoxide sensor on an ADC pin, with a slider for the ppm in the air - available in the online editor',
    category: 'input',
    thumbnailSvg:
      '<svg width="64" height="64" viewBox="0 0 64 64" xmlns="http://www.w3.org/2000/svg"><rect x="14" y="4" width="36" height="52" rx="5" fill="#141414"/><circle cx="22" cy="12" r="5" fill="#d99c43"/><circle cx="22" cy="12" r="2.1" fill="#fff"/><circle cx="42" cy="12" r="5" fill="#d99c43"/><circle cx="42" cy="12" r="2.1" fill="#fff"/><circle cx="22" cy="48" r="5" fill="#d99c43"/><circle cx="22" cy="48" r="2.1" fill="#fff"/><circle cx="42" cy="48" r="5" fill="#d99c43"/><circle cx="42" cy="48" r="2.1" fill="#fff"/><circle cx="32" cy="30" r="14" fill="#f0885a"/><circle cx="32" cy="30" r="9" fill="#e7e7e7"/><rect x="24" y="55" width="16" height="6" rx="1" fill="#fef6d4"/></svg>',
  },
  {
    id: 'dfr-ecg-ad8232',
    label: 'Gravity: Heart Rate Monitor (ECG, AD8232)',
    description:
      'AD8232 ECG front-end whose analog output is a real PQRST waveform, at the BPM you dial in - available in the online editor',
    category: 'input',
    thumbnailSvg:
      '<svg width="64" height="64" viewBox="0 0 64 64" xmlns="http://www.w3.org/2000/svg"><rect x="4" y="16" width="56" height="32" rx="5" fill="#141414"/><circle cx="14" cy="24" r="5" fill="#d99c43"/><circle cx="14" cy="24" r="2.1" fill="#fff"/><circle cx="14" cy="40" r="5" fill="#d99c43"/><circle cx="14" cy="40" r="2.1" fill="#fff"/><rect x="2" y="28" width="18" height="8" rx="1.5" fill="#0a0a0a" stroke="#3a3a3a"/><polyline points="26,38 30,38 33,28 36,46 39,34 42,38 48,38" fill="none" stroke="#4ade80" stroke-width="2"/><rect x="52" y="24" width="7" height="16" rx="1.5" fill="#fef6d4"/></svg>',
  },
  {
    id: 'dfr-soil-moisture',
    label: 'Gravity: Capacitive Soil Moisture (IP65)',
    description:
      'Capacitive soil probe: drier soil, higher voltage, and a slider to water the pot - available in the online editor',
    category: 'input',
    thumbnailSvg:
      '<svg width="64" height="64" viewBox="0 0 64 64" xmlns="http://www.w3.org/2000/svg"><rect x="4" y="26" width="7" height="12" rx="1.5" fill="#fef6d4"/><path d="M11 32 H16" stroke="#2b2f36" stroke-width="3"/><rect x="15" y="20" width="16" height="24" rx="4" fill="#43474e" stroke="#5b616b"/><path d="M19 26 l4 4 4 -4M19 34 l4 4 4 -4" fill="none" stroke="#9aa1ab" stroke-width="2" stroke-linecap="round"/><rect x="30" y="24" width="24" height="16" rx="2" fill="#f4f5f7" stroke="#b9bec6"/><path d="M53 24 L61 32 L53 40 Z" fill="#2b2f36"/></svg>',
  },
  {
    id: 'dfr-ph-industrial',
    label: 'Gravity: Industrial Analog pH Sensor',
    description:
      'Industrial pH probe and transmitter, on the curve the DFRobot_PH library expects - available in the online editor',
    category: 'input',
    thumbnailSvg:
      '<svg width="64" height="64" viewBox="0 0 64 64" xmlns="http://www.w3.org/2000/svg"><rect x="2" y="28" width="14" height="8" rx="2" fill="#2a2e33" stroke="#4a5057"/><rect x="16" y="26" width="6" height="12" rx="1.5" fill="#a7adb5"/><rect x="22" y="10" width="40" height="44" rx="5" fill="#141414"/><circle cx="30" cy="18" r="5" fill="#d99c43"/><circle cx="30" cy="18" r="2.1" fill="#fff"/><circle cx="54" cy="18" r="5" fill="#d99c43"/><circle cx="54" cy="18" r="2.1" fill="#fff"/><circle cx="30" cy="46" r="5" fill="#d99c43"/><circle cx="30" cy="46" r="2.1" fill="#fff"/><circle cx="54" cy="46" r="5" fill="#d99c43"/><circle cx="54" cy="46" r="2.1" fill="#fff"/><path d="M42 24 c4 6 6 8 6 11 a6 6 0 0 1 -12 0 c0 -3 2 -5 6 -11 z" fill="none" stroke="#fff" stroke-width="1.6"/></svg>',
  },
  {
    id: 'dfr-line-tracker',
    label: 'Gravity: Digital Line Tracking Sensor',
    description:
      'Infrared line tracker (SEN0017): LOW over the black tape, HIGH on the white floor - available in the online editor',
    category: 'input',
    thumbnailSvg:
      '<svg width="64" height="64" viewBox="0 0 64 64" xmlns="http://www.w3.org/2000/svg"><path d="M22 56 V11 A7 7 0 0 1 29 4 H35 A7 7 0 0 1 42 11 V56 Z" fill="#141414" stroke="#2e2e2e"/><circle cx="29" cy="10" r="1.6" fill="#c3c8ce"/><circle cx="35" cy="10" r="1.6" fill="#c3c8ce"/><circle cx="29" cy="17" r="1.6" fill="#c3c8ce"/><circle cx="35" cy="17" r="1.6" fill="#c3c8ce"/><circle cx="26" cy="27" r="3" fill="#ff3b30" opacity="0.45"/><rect x="24.6" y="26" width="2.8" height="2" fill="#ff3b30"/><circle cx="32" cy="36" r="5.6" fill="#d99c43"/><circle cx="32" cy="36" r="2.4" fill="#fff"/><rect x="24" y="44" width="5" height="5.6" rx="0.6" fill="#fff"/><text x="26.5" y="48.6" font-family="Arial" font-weight="700" font-size="5" text-anchor="middle" fill="#111">D</text><rect x="24.5" y="51" width="15" height="7" rx="1" fill="#fef6d4" stroke="#cfc39a" stroke-width="0.5"/></svg>',
  },
  {
    id: 'dfr-urm09-trig',
    label: 'Gravity: URM09 Ultrasonic Sensor (Trig)',
    description:
      'Ultrasonic ranger (SEN0388), 2-500 cm on one trigger/echo pin - available in the online editor',
    category: 'input',
    thumbnailSvg:
      '<svg width="64" height="64" viewBox="0 0 64 64" xmlns="http://www.w3.org/2000/svg"><rect x="27" y="40" width="10" height="7" rx="1" fill="#fef6d4" stroke="#cfc39a" stroke-width="0.5"/><rect x="2" y="15" width="60" height="29" rx="3" fill="#141414" stroke="#2e2e2e"/><circle cx="5.6" cy="18.6" r="2.2" fill="#d99c43"/><circle cx="58.4" cy="18.6" r="2.2" fill="#d99c43"/><circle cx="5.6" cy="40.4" r="2.2" fill="#d99c43"/><circle cx="58.4" cy="40.4" r="2.2" fill="#d99c43"/><circle cx="18" cy="30" r="11" fill="#1c1d20"/><circle cx="18" cy="30" r="8.6" fill="#55585e"/><circle cx="18" cy="30" r="8.6" fill="none" stroke="#0e0e10" stroke-width="1.4"/><circle cx="18" cy="30" r="5.6" fill="none" stroke="#0e0e10" stroke-width="1.4"/><circle cx="18" cy="30" r="2" fill="#cfd4d9"/><circle cx="46" cy="30" r="11" fill="#1c1d20"/><circle cx="46" cy="30" r="8.6" fill="#55585e"/><circle cx="46" cy="30" r="8.6" fill="none" stroke="#0e0e10" stroke-width="1.4"/><circle cx="46" cy="30" r="5.6" fill="none" stroke="#0e0e10" stroke-width="1.4"/><circle cx="46" cy="30" r="2" fill="#cfd4d9"/></svg>',
  },
  {
    id: 'dfr-urm37',
    label: 'URM37 V5.0 Ultrasonic Sensor',
    description:
      'Ultrasonic ranger (SEN0001), PWM mode: a LOW echo pulse of 50 us per cm, 2-500 cm - available in the online editor',
    category: 'input',
    thumbnailSvg:
      '<svg width="64" height="64" viewBox="0 0 64 64" xmlns="http://www.w3.org/2000/svg"><rect x="2" y="20" width="60" height="26" rx="3" fill="#141414" stroke="#2e2e2e"/><rect x="18.8" y="13" width="1.2" height="9" fill="#d9b247"/><rect x="22.1" y="13" width="1.2" height="9" fill="#d9b247"/><rect x="25.4" y="13" width="1.2" height="9" fill="#d9b247"/><rect x="28.7" y="13" width="1.2" height="9" fill="#d9b247"/><rect x="32" y="13" width="1.2" height="9" fill="#d9b247"/><rect x="35.3" y="13" width="1.2" height="9" fill="#d9b247"/><rect x="38.599999999999994" y="13" width="1.2" height="9" fill="#d9b247"/><rect x="41.9" y="13" width="1.2" height="9" fill="#d9b247"/><rect x="45.2" y="13" width="1.2" height="9" fill="#d9b247"/><circle cx="14" cy="34" r="9.5" fill="#1c1d20"/><circle cx="14" cy="34" r="7.4" fill="#55585e"/><circle cx="14" cy="34" r="7.4" fill="none" stroke="#0e0e10" stroke-width="1.3"/><circle cx="14" cy="34" r="4.6" fill="none" stroke="#0e0e10" stroke-width="1.3"/><circle cx="50" cy="34" r="9.5" fill="#1c1d20"/><circle cx="50" cy="34" r="7.4" fill="#55585e"/><circle cx="50" cy="34" r="7.4" fill="none" stroke="#0e0e10" stroke-width="1.3"/><circle cx="50" cy="34" r="4.6" fill="none" stroke="#0e0e10" stroke-width="1.3"/><circle cx="14" cy="34" r="1.6" fill="#cfd4d9"/><circle cx="50" cy="34" r="1.6" fill="#cfd4d9"/></svg>',
  },
  {
    id: 'dfr-c4001-mmwave',
    label: 'Gravity: C4001 24GHz mmWave Radar',
    description:
      '24GHz FMCW radar for presence and motion over I2C: walk a target in and out of its cone - available in the online editor',
    category: 'input',
    thumbnailSvg:
      '<svg width="64" height="64" viewBox="0 0 64 64" xmlns="http://www.w3.org/2000/svg"><rect x="14" y="4" width="36" height="52" rx="5" fill="#141414"/><rect x="20" y="7" width="15" height="46" rx="1.5" fill="#fce9a4"/><rect x="23" y="13" width="9" height="8" rx="1" fill="#e8c063"/><rect x="23" y="34" width="9" height="8" rx="1" fill="#e8c063"/><circle cx="42" cy="14" r="5" fill="#d99c43"/><circle cx="42" cy="14" r="2.1" fill="#fff"/><circle cx="42" cy="42" r="5" fill="#d99c43"/><circle cx="42" cy="42" r="2.1" fill="#fff"/><rect x="30" y="24" width="10" height="10" rx="1.5" fill="#2f3237"/><rect x="24" y="55" width="18" height="6" rx="1" fill="#fef6d4"/></svg>',
  },
  {
    id: 'dfr-huskylens',
    label: 'HuskyLens AI Vision Sensor',
    description:
      'The plug-and-play K210 AI camera, modelled whole: live screen, the algorithm menu, and faces and tags it learns - available in the online editor',
    category: 'input',
    thumbnailSvg:
      '<svg width="64" height="64" viewBox="0 0 64 64" xmlns="http://www.w3.org/2000/svg"><rect x="10" y="8" width="44" height="48" rx="5" fill="#101216"/><rect x="16" y="14" width="32" height="24" rx="2" fill="#05070c"/><rect x="24" y="20" width="14" height="12" fill="none" stroke="#ffd23f" stroke-width="1.5"/><circle cx="46" cy="48" r="4" fill="#05070c" stroke="#3a3f49"/></svg>',
  },
  {
    id: 'dfr-df2301q-voice',
    label: 'Gravity: DF2301Q Voice Recognition',
    description:
      'Offline speech recognition that reports command IDs over I2C - speak to it from the canvas - available in the online editor',
    category: 'input',
    thumbnailSvg:
      '<svg width="64" height="64" viewBox="0 0 64 64" xmlns="http://www.w3.org/2000/svg"><rect x="6" y="14" width="52" height="36" rx="4" fill="#0f7a4d"/><circle cx="20" cy="32" r="8" fill="#101216"/><circle cx="20" cy="32" r="3" fill="#05070c"/><rect x="34" y="22" width="20" height="6" rx="3" fill="#1d2635"/><rect x="34" y="32" width="20" height="6" rx="3" fill="#1d2635"/></svg>',
  },
  {
    id: 'm5stack-chain-8x8',
    label: 'M5Stack Chain RGB Matrix (8\u00d78)',
    description: '64 RGB LEDs, daisy-chainable \u2014 in-browser emulation',
    category: 'output',
    thumbnailSvg:
      '<svg width="64" height="64" viewBox="0 0 64 64" xmlns="http://www.w3.org/2000/svg"><defs><filter id="glow" x="-50%" y="-50%" width="200%" height="200%"><feGaussianBlur stdDeviation="0.7"/></filter></defs><polygon points="5.0,20.0 32.0,32.0 32.0,50.0 5.0,38.0" fill="#1d1f23"/><polygon points="32.0,32.0 59.0,20.0 59.0,38.0 32.0,50.0" fill="#2a2d33"/><line x1="10.9" y1="25.6" x2="10.9" y2="38.6" stroke="#111316" stroke-width="1.4" stroke-linecap="round" opacity="0.7"/><line x1="18.0" y1="28.8" x2="18.0" y2="41.8" stroke="#111316" stroke-width="1.4" stroke-linecap="round" opacity="0.7"/><line x1="25.0" y1="31.9" x2="25.0" y2="44.9" stroke="#111316" stroke-width="1.4" stroke-linecap="round" opacity="0.7"/><rect x="42.5" y="38.0" width="6" height="4" rx="1" fill="#111316" opacity="0.75"/><polygon points="32.0,8.0 59.0,20.0 32.0,32.0 5.0,20.0" fill="#3a3d42"/><polygon points="32.0,9.4 55.8,20.0 32.0,30.6 8.2,20.0" fill="#e9ecf1"/><g filter="url(#glow)"><polygon points="32.0,9.8 34.1,10.8 32.0,11.7 29.9,10.8" fill="#f94545" opacity="0.92"/><polygon points="35.0,11.1 37.1,12.1 35.0,13.0 32.8,12.1" fill="#f9cc45" opacity="0.92"/><polygon points="37.9,12.4 40.1,13.4 37.9,14.4 35.8,13.4" fill="#9ff945" opacity="0.92"/><polygon points="40.9,13.8 43.0,14.7 40.9,15.7 38.8,14.7" fill="#45f972" opacity="0.92"/><polygon points="43.9,15.1 46.0,16.0 43.9,17.0 41.7,16.0" fill="#45f9f9" opacity="0.92"/><polygon points="46.9,16.4 49.0,17.4 46.9,18.3 44.7,17.4" fill="#4572f9" opacity="0.92"/><polygon points="49.8,17.7 52.0,18.7 49.8,19.6 47.7,18.7" fill="#9f45f9" opacity="0.92"/><polygon points="52.8,19.0 54.9,20.0 52.8,21.0 50.7,20.0" fill="#f945cc" opacity="0.92"/><polygon points="29.0,11.1 31.2,12.1 29.0,13.0 26.9,12.1" fill="#f95645" opacity="0.92"/><polygon points="32.0,12.4 34.1,13.4 32.0,14.4 29.9,13.4" fill="#f9dd45" opacity="0.92"/><polygon points="35.0,13.8 37.1,14.7 35.0,15.7 32.8,14.7" fill="#8ff945" opacity="0.92"/><polygon points="37.9,15.1 40.1,16.0 37.9,17.0 35.8,16.0" fill="#45f983" opacity="0.92"/><polygon points="40.9,16.4 43.0,17.4 40.9,18.3 38.8,17.4" fill="#45e9f9" opacity="0.92"/><polygon points="43.9,17.7 46.0,18.7 43.9,19.6 41.7,18.7" fill="#4562f9" opacity="0.92"/><polygon points="46.9,19.0 49.0,20.0 46.9,21.0 44.7,20.0" fill="#b045f9" opacity="0.92"/><polygon points="49.8,20.4 52.0,21.3 49.8,22.3 47.7,21.3" fill="#f945bc" opacity="0.92"/><polygon points="26.1,12.4 28.2,13.4 26.1,14.4 23.9,13.4" fill="#f96745" opacity="0.92"/><polygon points="29.0,13.8 31.2,14.7 29.0,15.7 26.9,14.7" fill="#f9ee45" opacity="0.92"/><polygon points="32.0,15.1 34.1,16.0 32.0,17.0 29.9,16.0" fill="#7ef945" opacity="0.92"/><polygon points="35.0,16.4 37.1,17.4 35.0,18.3 32.8,17.4" fill="#45f994" opacity="0.92"/><polygon points="37.9,17.7 40.1,18.7 37.9,19.6 35.8,18.7" fill="#45d8f9" opacity="0.92"/><polygon points="40.9,19.0 43.0,20.0 40.9,21.0 38.8,20.0" fill="#4551f9" opacity="0.92"/><polygon points="43.9,20.4 46.0,21.3 43.9,22.3 41.7,21.3" fill="#c145f9" opacity="0.92"/><polygon points="46.9,21.7 49.0,22.6 46.9,23.6 44.7,22.6" fill="#f945ab" opacity="0.92"/><polygon points="23.1,13.8 25.2,14.7 23.1,15.7 21.0,14.7" fill="#f97845" opacity="0.92"/><polygon points="26.1,15.1 28.2,16.0 26.1,17.0 23.9,16.0" fill="#f4f945" opacity="0.92"/><polygon points="29.0,16.4 31.2,17.4 29.0,18.3 26.9,17.4" fill="#6df945" opacity="0.92"/><polygon points="32.0,17.7 34.1,18.7 32.0,19.6 29.9,18.7" fill="#45f9a5" opacity="0.92"/><polygon points="35.0,19.0 37.1,20.0 35.0,21.0 32.8,20.0" fill="#45c7f9" opacity="0.92"/><polygon points="37.9,20.4 40.1,21.3 37.9,22.3 35.8,21.3" fill="#4b45f9" opacity="0.92"/><polygon points="40.9,21.7 43.0,22.6 40.9,23.6 38.8,22.6" fill="#d245f9" opacity="0.92"/><polygon points="43.9,23.0 46.0,24.0 43.9,24.9 41.7,24.0" fill="#f9459a" opacity="0.92"/><polygon points="20.1,15.1 22.3,16.0 20.1,17.0 18.0,16.0" fill="#f98945" opacity="0.92"/><polygon points="23.1,16.4 25.2,17.4 23.1,18.3 21.0,17.4" fill="#e3f945" opacity="0.92"/><polygon points="26.1,17.7 28.2,18.7 26.1,19.6 23.9,18.7" fill="#5cf945" opacity="0.92"/><polygon points="29.0,19.0 31.2,20.0 29.0,21.0 26.9,20.0" fill="#45f9b6" opacity="0.92"/><polygon points="32.0,20.4 34.1,21.3 32.0,22.3 29.9,21.3" fill="#45b6f9" opacity="0.92"/><polygon points="35.0,21.7 37.1,22.6 35.0,23.6 32.8,22.6" fill="#5c45f9" opacity="0.92"/><polygon points="37.9,23.0 40.1,24.0 37.9,24.9 35.8,24.0" fill="#e345f9" opacity="0.92"/><polygon points="40.9,24.3 43.0,25.3 40.9,26.2 38.8,25.3" fill="#f94589" opacity="0.92"/><polygon points="17.2,16.4 19.3,17.4 17.1,18.3 15.0,17.4" fill="#f99a45" opacity="0.92"/><polygon points="20.1,17.7 22.3,18.7 20.1,19.6 18.0,18.7" fill="#d2f945" opacity="0.92"/><polygon points="23.1,19.0 25.2,20.0 23.1,21.0 21.0,20.0" fill="#4bf945" opacity="0.92"/><polygon points="26.1,20.4 28.2,21.3 26.1,22.3 23.9,21.3" fill="#45f9c7" opacity="0.92"/><polygon points="29.0,21.7 31.2,22.6 29.0,23.6 26.9,22.6" fill="#45a5f9" opacity="0.92"/><polygon points="32.0,23.0 34.1,24.0 32.0,24.9 29.9,24.0" fill="#6d45f9" opacity="0.92"/><polygon points="35.0,24.3 37.1,25.3 35.0,26.2 32.8,25.3" fill="#f445f9" opacity="0.92"/><polygon points="37.9,25.6 40.1,26.6 37.9,27.6 35.8,26.6" fill="#f94578" opacity="0.92"/><polygon points="14.2,17.7 16.3,18.7 14.2,19.6 12.0,18.7" fill="#f9ab45" opacity="0.92"/><polygon points="17.1,19.0 19.3,20.0 17.1,21.0 15.0,20.0" fill="#c1f945" opacity="0.92"/><polygon points="20.1,20.4 22.3,21.3 20.1,22.3 18.0,21.3" fill="#45f951" opacity="0.92"/><polygon points="23.1,21.7 25.2,22.6 23.1,23.6 21.0,22.6" fill="#45f9d8" opacity="0.92"/><polygon points="26.1,23.0 28.2,24.0 26.1,24.9 23.9,24.0" fill="#4594f9" opacity="0.92"/><polygon points="29.0,24.3 31.2,25.3 29.0,26.2 26.9,25.3" fill="#7e45f9" opacity="0.92"/><polygon points="32.0,25.6 34.1,26.6 32.0,27.6 29.9,26.6" fill="#f945ee" opacity="0.92"/><polygon points="35.0,27.0 37.1,27.9 35.0,28.9 32.8,27.9" fill="#f94567" opacity="0.92"/><polygon points="11.2,19.0 13.3,20.0 11.2,21.0 9.1,20.0" fill="#f9bc45" opacity="0.92"/><polygon points="14.2,20.4 16.3,21.3 14.2,22.3 12.0,21.3" fill="#b0f945" opacity="0.92"/><polygon points="17.2,21.7 19.3,22.6 17.1,23.6 15.0,22.6" fill="#45f962" opacity="0.92"/><polygon points="20.1,23.0 22.3,24.0 20.1,24.9 18.0,24.0" fill="#45f9e9" opacity="0.92"/><polygon points="23.1,24.3 25.2,25.3 23.1,26.2 21.0,25.3" fill="#4583f9" opacity="0.92"/><polygon points="26.1,25.6 28.2,26.6 26.1,27.6 23.9,26.6" fill="#8f45f9" opacity="0.92"/><polygon points="29.0,27.0 31.2,27.9 29.0,28.9 26.9,27.9" fill="#f945dd" opacity="0.92"/><polygon points="32.0,28.3 34.1,29.2 32.0,30.2 29.9,29.2" fill="#f94556" opacity="0.92"/></g></svg>',
  },
  {
    id: 'm5stack-chain-mono-8x8',
    label: 'M5Stack Chain Mono Matrix (8\u00d78, White)',
    description: '64 white LEDs, daisy-chainable \u2014 in-browser emulation',
    category: 'output',
    thumbnailSvg:
      '<svg width="64" height="64" viewBox="0 0 64 64" xmlns="http://www.w3.org/2000/svg"><defs><filter id="glow" x="-50%" y="-50%" width="200%" height="200%"><feGaussianBlur stdDeviation="0.7"/></filter></defs><polygon points="5.0,20.0 32.0,32.0 32.0,50.0 5.0,38.0" fill="#a6aab2"/><polygon points="32.0,32.0 59.0,20.0 59.0,38.0 32.0,50.0" fill="#c1c5cd"/><line x1="10.9" y1="25.6" x2="10.9" y2="38.6" stroke="#8b8f97" stroke-width="1.4" stroke-linecap="round" opacity="0.7"/><line x1="18.0" y1="28.8" x2="18.0" y2="41.8" stroke="#8b8f97" stroke-width="1.4" stroke-linecap="round" opacity="0.7"/><line x1="25.0" y1="31.9" x2="25.0" y2="44.9" stroke="#8b8f97" stroke-width="1.4" stroke-linecap="round" opacity="0.7"/><rect x="42.5" y="38.0" width="6" height="4" rx="1" fill="#8b8f97" opacity="0.75"/><polygon points="32.0,8.0 59.0,20.0 32.0,32.0 5.0,20.0" fill="#cfd2d8"/><polygon points="32.0,9.4 55.8,20.0 32.0,30.6 8.2,20.0" fill="#f5f6f9"/><g filter="url(#glow)"><polygon points="32.0,9.8 34.1,10.8 32.0,11.7 29.9,10.8" fill="#cccfd6" opacity="0.9"/><polygon points="35.0,11.1 37.1,12.1 35.0,13.0 32.8,12.1" fill="#cccfd6" opacity="0.9"/><polygon points="37.9,12.4 40.1,13.4 37.9,14.4 35.8,13.4" fill="#cccfd6" opacity="0.9"/><polygon points="40.9,13.8 43.0,14.7 40.9,15.7 38.8,14.7" fill="#cccfd6" opacity="0.9"/><polygon points="43.9,15.1 46.0,16.0 43.9,17.0 41.7,16.0" fill="#cccfd6" opacity="0.9"/><polygon points="46.9,16.4 49.0,17.4 46.9,18.3 44.7,17.4" fill="#cccfd6" opacity="0.9"/><polygon points="49.8,17.7 52.0,18.7 49.8,19.6 47.7,18.7" fill="#cccfd6" opacity="0.9"/><polygon points="52.8,19.0 54.9,20.0 52.8,21.0 50.7,20.0" fill="#cccfd6" opacity="0.9"/><polygon points="29.0,11.1 31.2,12.1 29.0,13.0 26.9,12.1" fill="#cccfd6" opacity="0.9"/><polygon points="32.0,12.4 34.1,13.4 32.0,14.4 29.9,13.4" fill="#cccfd6" opacity="0.9"/><polygon points="35.0,13.8 37.1,14.7 35.0,15.7 32.8,14.7" fill="#aecdff" opacity="1.0"/><polygon points="37.9,15.1 40.1,16.0 37.9,17.0 35.8,16.0" fill="#cccfd6" opacity="0.9"/><polygon points="40.9,16.4 43.0,17.4 40.9,18.3 38.8,17.4" fill="#cccfd6" opacity="0.9"/><polygon points="43.9,17.7 46.0,18.7 43.9,19.6 41.7,18.7" fill="#aecdff" opacity="1.0"/><polygon points="46.9,19.0 49.0,20.0 46.9,21.0 44.7,20.0" fill="#cccfd6" opacity="0.9"/><polygon points="49.8,20.4 52.0,21.3 49.8,22.3 47.7,21.3" fill="#cccfd6" opacity="0.9"/><polygon points="26.1,12.4 28.2,13.4 26.1,14.4 23.9,13.4" fill="#cccfd6" opacity="0.9"/><polygon points="29.0,13.8 31.2,14.7 29.0,15.7 26.9,14.7" fill="#cccfd6" opacity="0.9"/><polygon points="32.0,15.1 34.1,16.0 32.0,17.0 29.9,16.0" fill="#aecdff" opacity="1.0"/><polygon points="35.0,16.4 37.1,17.4 35.0,18.3 32.8,17.4" fill="#cccfd6" opacity="0.9"/><polygon points="37.9,17.7 40.1,18.7 37.9,19.6 35.8,18.7" fill="#cccfd6" opacity="0.9"/><polygon points="40.9,19.0 43.0,20.0 40.9,21.0 38.8,20.0" fill="#aecdff" opacity="1.0"/><polygon points="43.9,20.4 46.0,21.3 43.9,22.3 41.7,21.3" fill="#cccfd6" opacity="0.9"/><polygon points="46.9,21.7 49.0,22.6 46.9,23.6 44.7,22.6" fill="#cccfd6" opacity="0.9"/><polygon points="23.1,13.8 25.2,14.7 23.1,15.7 21.0,14.7" fill="#cccfd6" opacity="0.9"/><polygon points="26.1,15.1 28.2,16.0 26.1,17.0 23.9,16.0" fill="#cccfd6" opacity="0.9"/><polygon points="29.0,16.4 31.2,17.4 29.0,18.3 26.9,17.4" fill="#cccfd6" opacity="0.9"/><polygon points="32.0,17.7 34.1,18.7 32.0,19.6 29.9,18.7" fill="#cccfd6" opacity="0.9"/><polygon points="35.0,19.0 37.1,20.0 35.0,21.0 32.8,20.0" fill="#cccfd6" opacity="0.9"/><polygon points="37.9,20.4 40.1,21.3 37.9,22.3 35.8,21.3" fill="#cccfd6" opacity="0.9"/><polygon points="40.9,21.7 43.0,22.6 40.9,23.6 38.8,22.6" fill="#cccfd6" opacity="0.9"/><polygon points="43.9,23.0 46.0,24.0 43.9,24.9 41.7,24.0" fill="#cccfd6" opacity="0.9"/><polygon points="20.1,15.1 22.3,16.0 20.1,17.0 18.0,16.0" fill="#cccfd6" opacity="0.9"/><polygon points="23.1,16.4 25.2,17.4 23.1,18.3 21.0,17.4" fill="#aecdff" opacity="1.0"/><polygon points="26.1,17.7 28.2,18.7 26.1,19.6 23.9,18.7" fill="#cccfd6" opacity="0.9"/><polygon points="29.0,19.0 31.2,20.0 29.0,21.0 26.9,20.0" fill="#cccfd6" opacity="0.9"/><polygon points="32.0,20.4 34.1,21.3 32.0,22.3 29.9,21.3" fill="#cccfd6" opacity="0.9"/><polygon points="35.0,21.7 37.1,22.6 35.0,23.6 32.8,22.6" fill="#cccfd6" opacity="0.9"/><polygon points="37.9,23.0 40.1,24.0 37.9,24.9 35.8,24.0" fill="#aecdff" opacity="1.0"/><polygon points="40.9,24.3 43.0,25.3 40.9,26.2 38.8,25.3" fill="#cccfd6" opacity="0.9"/><polygon points="17.2,16.4 19.3,17.4 17.1,18.3 15.0,17.4" fill="#cccfd6" opacity="0.9"/><polygon points="20.1,17.7 22.3,18.7 20.1,19.6 18.0,18.7" fill="#cccfd6" opacity="0.9"/><polygon points="23.1,19.0 25.2,20.0 23.1,21.0 21.0,20.0" fill="#aecdff" opacity="1.0"/><polygon points="26.1,20.4 28.2,21.3 26.1,22.3 23.9,21.3" fill="#aecdff" opacity="1.0"/><polygon points="29.0,21.7 31.2,22.6 29.0,23.6 26.9,22.6" fill="#aecdff" opacity="1.0"/><polygon points="32.0,23.0 34.1,24.0 32.0,24.9 29.9,24.0" fill="#aecdff" opacity="1.0"/><polygon points="35.0,24.3 37.1,25.3 35.0,26.2 32.8,25.3" fill="#cccfd6" opacity="0.9"/><polygon points="37.9,25.6 40.1,26.6 37.9,27.6 35.8,26.6" fill="#cccfd6" opacity="0.9"/><polygon points="14.2,17.7 16.3,18.7 14.2,19.6 12.0,18.7" fill="#cccfd6" opacity="0.9"/><polygon points="17.1,19.0 19.3,20.0 17.1,21.0 15.0,20.0" fill="#cccfd6" opacity="0.9"/><polygon points="20.1,20.4 22.3,21.3 20.1,22.3 18.0,21.3" fill="#cccfd6" opacity="0.9"/><polygon points="23.1,21.7 25.2,22.6 23.1,23.6 21.0,22.6" fill="#cccfd6" opacity="0.9"/><polygon points="26.1,23.0 28.2,24.0 26.1,24.9 23.9,24.0" fill="#cccfd6" opacity="0.9"/><polygon points="29.0,24.3 31.2,25.3 29.0,26.2 26.9,25.3" fill="#cccfd6" opacity="0.9"/><polygon points="32.0,25.6 34.1,26.6 32.0,27.6 29.9,26.6" fill="#cccfd6" opacity="0.9"/><polygon points="35.0,27.0 37.1,27.9 35.0,28.9 32.8,27.9" fill="#cccfd6" opacity="0.9"/><polygon points="11.2,19.0 13.3,20.0 11.2,21.0 9.1,20.0" fill="#cccfd6" opacity="0.9"/><polygon points="14.2,20.4 16.3,21.3 14.2,22.3 12.0,21.3" fill="#cccfd6" opacity="0.9"/><polygon points="17.2,21.7 19.3,22.6 17.1,23.6 15.0,22.6" fill="#cccfd6" opacity="0.9"/><polygon points="20.1,23.0 22.3,24.0 20.1,24.9 18.0,24.0" fill="#cccfd6" opacity="0.9"/><polygon points="23.1,24.3 25.2,25.3 23.1,26.2 21.0,25.3" fill="#cccfd6" opacity="0.9"/><polygon points="26.1,25.6 28.2,26.6 26.1,27.6 23.9,26.6" fill="#cccfd6" opacity="0.9"/><polygon points="29.0,27.0 31.2,27.9 29.0,28.9 26.9,27.9" fill="#cccfd6" opacity="0.9"/><polygon points="32.0,28.3 34.1,29.2 32.0,30.2 29.9,29.2" fill="#cccfd6" opacity="0.9"/></g></svg>',
  },
  {
    id: 'seeed-round-display',
    label: 'Round Display for XIAO (1.28", GC9A01)',
    description: 'Round GC9A01 240x240 touch LCD + RTC - available in the online editor',
    category: 'displays',
    thumbnailSvg:
      '<svg width="64" height="64" viewBox="0 0 64 64" xmlns="http://www.w3.org/2000/svg"><circle cx="32" cy="32" r="28" fill="#101114" stroke="#2c2e34" stroke-width="2"/><circle cx="32" cy="32" r="22" fill="#0b2d4f"/><circle cx="26" cy="26" r="5" fill="#2f76c4"/></svg>',
  },
  {
    id: 'grove-gesture-pag7660',
    label: 'Grove Smart IR Gesture (PAG7661QN)',
    description:
      'IR camera gesture sensor on a XIAO carrier: seat a XIAO on its socket and read rotate/tap/grab/pinch/swipe over I2C - available in the online editor',
    category: 'input',
    thumbnailSvg:
      '<svg width="64" height="64" viewBox="0 0 64 64" xmlns="http://www.w3.org/2000/svg"><rect x="16" y="3" width="32" height="58" rx="5" fill="#1263a8" stroke="#0a3a66"/><circle cx="24" cy="13" r="4" fill="#3a2226"/><circle cx="40" cy="13" r="4" fill="#3a2226"/><rect x="21" y="20" width="22" height="20" rx="3" fill="#23262c" stroke="#454b56"/><circle cx="32" cy="30" r="7.5" fill="#33373f"/><circle cx="32" cy="30" r="5" fill="#0d0f13"/><circle cx="32" cy="30" r="3.4" fill="#17202f"/><circle cx="30.4" cy="28.4" r="1.3" fill="#9dbbe4"/><rect x="19" y="44" width="6" height="15" rx="1.5" fill="#15171c"/><rect x="39" y="44" width="6" height="15" rx="1.5" fill="#15171c"/><rect x="6" y="46" width="9" height="14" rx="2" fill="#eeeee9"/></svg>',
  },
  {
    id: 'respeaker-lite',
    label: 'ReSpeaker Lite (XMOS XU316)',
    description:
      'Dual-mic array with a XIAO socket: live mic in, audio out, beamforming/AEC/NS model - online editor',
    category: 'sensors',
    thumbnailSvg:
      '<svg width="64" height="64" viewBox="0 0 64 64" xmlns="http://www.w3.org/2000/svg"><rect x="22" y="2" width="20" height="60" rx="3" fill="#16181d" stroke="#31353d" stroke-width="1"/><rect x="25" y="5" width="14" height="16" rx="2" fill="none" stroke="#3a3f4a" stroke-width="0.8" stroke-dasharray="2 1.5"/><g fill="#c8a02e"><rect x="24" y="7" width="2.6" height="2.2" rx="0.5"/><rect x="24" y="11" width="2.6" height="2.2" rx="0.5"/><rect x="24" y="15" width="2.6" height="2.2" rx="0.5"/><rect x="37.4" y="7" width="2.6" height="2.2" rx="0.5"/><rect x="37.4" y="11" width="2.6" height="2.2" rx="0.5"/><rect x="37.4" y="15" width="2.6" height="2.2" rx="0.5"/></g><path d="M32 24 L26 38 A9 9 0 0 0 38 38 Z" fill="#22c55e" fill-opacity="0.55" stroke="#7ff0b0" stroke-width="0.7"/><circle cx="25" cy="25" r="1.4" fill="#0c0d10" stroke="#4a4f59" stroke-width="0.7"/><circle cx="39" cy="25" r="1.4" fill="#0c0d10" stroke="#4a4f59" stroke-width="0.7"/><rect x="27" y="40" width="4.4" height="3.6" rx="0.8" fill="#c9c3b4"/><rect x="33" y="40" width="4.4" height="3.6" rx="0.8" fill="#c9c3b4"/><rect x="23.5" y="48" width="5" height="8" rx="1" fill="#d8963a"/><rect x="30" y="49" width="5" height="6.6" rx="0.8" fill="#e8e4d8"/><rect x="36.5" y="52" width="7" height="5" rx="2.2" fill="#aab0b8"/></svg>',
  },
  {
    id: 'pro-28byj48',
    label: "28BYJ-48 Stepper Motor (5 V, geared)",
    description:
      "The 5 V geared kit stepper with its five wires, 2048 steps per turn behind a ULN2003 - available in the online editor",
    category: 'motors',
    thumbnailSvg:
      "<svg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 60 60'><rect x='3' y='14' width='54' height='8' rx='4' fill='#c3cad0' stroke='#7d868d' stroke-width='0.8'/><circle cx='9' cy='18' r='1.6' fill='#ffffff'/><circle cx='51' cy='18' r='1.6' fill='#ffffff'/><circle cx='30' cy='28' r='18' fill='#b7bec4' stroke='#6f787f' stroke-width='1'/><circle cx='30' cy='18' r='5' fill='#d5dade' stroke='#7d868d' stroke-width='0.8'/><rect x='29.2' y='8' width='1.6' height='9' rx='0.8' fill='#e85d3a'/><circle cx='30' cy='18' r='2.6' fill='#d4a84a'/><text x='30' y='34' font-family='monospace' font-size='5.5' font-weight='700' fill='#3d464d' text-anchor='middle'>28BYJ-48</text><rect x='23' y='41' width='14' height='7' rx='1' fill='#2f6fb5'/><path d='M25 48 L25 57' stroke='#2a6fdb' stroke-width='1.6'/><path d='M27.5 48 L27.5 57' stroke='#ff8fc8' stroke-width='1.6'/><path d='M30 48 L30 57' stroke='#f2cf2b' stroke-width='1.6'/><path d='M32.5 48 L32.5 57' stroke='#ff8a1f' stroke-width='1.6'/><path d='M35 48 L35 57' stroke='#d83a2e' stroke-width='1.6'/></svg>",
  },
  {
    id: 'pro-74hc4067',
    label: "74HC4067 16-Channel Analog Multiplexer",
    description:
      "Sixteen analog channels on one ADC pin: the selected channel is a real two-way path in the circuit - available in the online editor",
    category: 'analog',
    thumbnailSvg:
      "<svg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 60 60'><rect x='3' y='16' width='54' height='28' rx='2' fill='#c62828' stroke='#8e1b1b' stroke-width='1'/><circle cx='6.0' cy='40' r='1.2' fill='#e3c66b'/><circle cx='9.2' cy='40' r='1.2' fill='#e3c66b'/><circle cx='12.4' cy='40' r='1.2' fill='#e3c66b'/><circle cx='15.6' cy='40' r='1.2' fill='#e3c66b'/><circle cx='18.8' cy='40' r='1.2' fill='#e3c66b'/><circle cx='22.0' cy='40' r='1.2' fill='#e3c66b'/><circle cx='25.2' cy='40' r='1.2' fill='#e3c66b'/><circle cx='28.4' cy='40' r='1.2' fill='#e3c66b'/><circle cx='31.6' cy='40' r='1.2' fill='#e3c66b'/><circle cx='34.8' cy='40' r='1.2' fill='#e3c66b'/><circle cx='38.0' cy='40' r='1.2' fill='#e3c66b'/><circle cx='41.2' cy='40' r='1.2' fill='#e3c66b'/><circle cx='44.4' cy='40' r='1.2' fill='#e3c66b'/><circle cx='47.6' cy='40' r='1.2' fill='#e3c66b'/><circle cx='50.8' cy='40' r='1.2' fill='#e3c66b'/><circle cx='54.0' cy='40' r='1.2' fill='#e3c66b'/><circle cx='18.8' cy='20' r='1.2' fill='#e3c66b'/><circle cx='22.0' cy='20' r='1.2' fill='#e3c66b'/><circle cx='25.2' cy='20' r='1.2' fill='#e3c66b'/><circle cx='28.4' cy='20' r='1.2' fill='#e3c66b'/><circle cx='31.6' cy='20' r='1.2' fill='#e3c66b'/><circle cx='34.8' cy='20' r='1.2' fill='#e3c66b'/><circle cx='38.0' cy='20' r='1.2' fill='#e3c66b'/><circle cx='41.2' cy='20' r='1.2' fill='#e3c66b'/><rect x='20' y='25' width='20' height='9' rx='1' fill='#1d1d20'/><text x='30' y='31.6' font-family='monospace' font-size='5' font-weight='600' fill='#eef3fa' text-anchor='middle'>4067</text></svg>",
  },
  {
    id: 'pro-bh1750',
    label: "BH1750 Light Sensor (GY-302)",
    description:
      "BH1750 (GY-302) lux sensor over I2C with its full instruction set and the ADDR pin - available in the online editor",
    category: 'sensors',
    thumbnailSvg:
      "<svg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 60 60'><rect x='8' y='6' width='44' height='48' rx='3' fill='#1f5fa8' stroke='#123d6e' stroke-width='1'/><rect x='22' y='14' width='16' height='10' rx='1' fill='#2a2a2e'/><rect x='25' y='16' width='10' height='6' rx='0.8' fill='#f4e9a8'/><text x='30' y='36' font-family='monospace' font-size='6.5' font-weight='600' fill='#eef3fa' text-anchor='middle'>GY-302</text><circle cx='14' cy='47' r='2.4' fill='#c9a23a'/><circle cx='22' cy='47' r='2.4' fill='#c9a23a'/><circle cx='30' cy='47' r='2.4' fill='#c9a23a'/><circle cx='38' cy='47' r='2.4' fill='#c9a23a'/><circle cx='46' cy='47' r='2.4' fill='#c9a23a'/></svg>",
  },
  {
    id: 'pro-bts7960',
    label: "BTS7960 43A H-Bridge (IBT-2)",
    description:
      "The 43 A BTS7960 (IBT-2) H-bridge for big DC motors, RPWM forward and LPWM reverse - available in the online editor",
    category: 'motors',
    thumbnailSvg:
      "<svg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 60 60'><rect x='3' y='8' width='54' height='44' rx='3' fill='#a5302a' stroke='#6d1d19' stroke-width='1'/><rect x='10' y='12' width='40' height='26' rx='1.5' fill='#b8c0c6'/><rect x='12.0' y='14' width='2.2' height='22' fill='#8e989f'/><rect x='16.5' y='14' width='2.2' height='22' fill='#8e989f'/><rect x='21.0' y='14' width='2.2' height='22' fill='#8e989f'/><rect x='25.5' y='14' width='2.2' height='22' fill='#8e989f'/><rect x='30.0' y='14' width='2.2' height='22' fill='#8e989f'/><rect x='34.5' y='14' width='2.2' height='22' fill='#8e989f'/><rect x='39.0' y='14' width='2.2' height='22' fill='#8e989f'/><rect x='43.5' y='14' width='2.2' height='22' fill='#8e989f'/><rect x='6' y='41' width='24' height='7' rx='1' fill='#2f6fd1'/><circle cx='9' cy='44.5' r='1.6' fill='#cfd6da'/><circle cx='15' cy='44.5' r='1.6' fill='#cfd6da'/><circle cx='21' cy='44.5' r='1.6' fill='#cfd6da'/><circle cx='27' cy='44.5' r='1.6' fill='#cfd6da'/><circle cx='36' cy='44' r='1.8' fill='#c9a23a'/><circle cx='40' cy='44' r='1.8' fill='#c9a23a'/><circle cx='44' cy='44' r='1.8' fill='#c9a23a'/><circle cx='48' cy='44' r='1.8' fill='#c9a23a'/><circle cx='52' cy='44' r='1.8' fill='#c9a23a'/><text x='30' y='51' font-family='monospace' font-size='4.6' font-weight='600' fill='#ffffff' text-anchor='middle'>BTS7960</text></svg>",
  },
  {
    id: 'pro-bus-bar',
    label: "Bus Bar (6 screws)",
    description:
      "A six-screw bus bar where every screw is one node, for a ground star point, a power distribution bar or a test point - available in the online editor",
    category: 'passive',
    thumbnailSvg:
      "<svg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 60 60'><rect x='2' y='20' width='56' height='22' rx='3' fill='#2b2d31' stroke='#15171a' stroke-width='1'/><rect x='5' y='24' width='50' height='11' rx='1.5' fill='#c9a23a' stroke='#8a6d20' stroke-width='0.8'/><circle cx='9.5' cy='29.5' r='3.3' fill='#d9dde2' stroke='#6b6f78' stroke-width='0.6'/><line x1='7.3' y1='30.2' x2='11.7' y2='28.8' stroke='#565c64' stroke-width='1' stroke-linecap='round'/><circle cx='17.7' cy='29.5' r='3.3' fill='#d9dde2' stroke='#6b6f78' stroke-width='0.6'/><line x1='15.5' y1='30.2' x2='19.9' y2='28.8' stroke='#565c64' stroke-width='1' stroke-linecap='round'/><circle cx='25.9' cy='29.5' r='3.3' fill='#d9dde2' stroke='#6b6f78' stroke-width='0.6'/><line x1='23.7' y1='30.2' x2='28.1' y2='28.8' stroke='#565c64' stroke-width='1' stroke-linecap='round'/><circle cx='34.1' cy='29.5' r='3.3' fill='#d9dde2' stroke='#6b6f78' stroke-width='0.6'/><line x1='31.9' y1='30.2' x2='36.3' y2='28.8' stroke='#565c64' stroke-width='1' stroke-linecap='round'/><circle cx='42.3' cy='29.5' r='3.3' fill='#d9dde2' stroke='#6b6f78' stroke-width='0.6'/><line x1='40.1' y1='30.2' x2='44.5' y2='28.8' stroke='#565c64' stroke-width='1' stroke-linecap='round'/><circle cx='50.5' cy='29.5' r='3.3' fill='#d9dde2' stroke='#6b6f78' stroke-width='0.6'/><line x1='48.3' y1='30.2' x2='52.7' y2='28.8' stroke='#565c64' stroke-width='1' stroke-linecap='round'/><path d='M9.5 12 L9.5 26 M30 12 L30 26 M50.5 12 L50.5 26' stroke='#b8922e' stroke-width='2'/></svg>",
  },
  {
    id: 'pro-cd4051',
    label: "CD4051B 8-Channel Analog Multiplexer (DIP-16)",
    description:
      "Eight analog channels on one ADC pin in a DIP-16, with the selected channel a real two-way path in the circuit - available in the online editor",
    category: 'analog',
    thumbnailSvg:
      "<svg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 60 60'><rect x='9.5' y='12' width='2.4' height='7' fill='#b9c0c6'/><rect x='9.5' y='41' width='2.4' height='7' fill='#b9c0c6'/><rect x='15.5' y='12' width='2.4' height='7' fill='#b9c0c6'/><rect x='15.5' y='41' width='2.4' height='7' fill='#b9c0c6'/><rect x='21.5' y='12' width='2.4' height='7' fill='#b9c0c6'/><rect x='21.5' y='41' width='2.4' height='7' fill='#b9c0c6'/><rect x='27.5' y='12' width='2.4' height='7' fill='#b9c0c6'/><rect x='27.5' y='41' width='2.4' height='7' fill='#b9c0c6'/><rect x='33.5' y='12' width='2.4' height='7' fill='#b9c0c6'/><rect x='33.5' y='41' width='2.4' height='7' fill='#b9c0c6'/><rect x='39.5' y='12' width='2.4' height='7' fill='#b9c0c6'/><rect x='39.5' y='41' width='2.4' height='7' fill='#b9c0c6'/><rect x='45.5' y='12' width='2.4' height='7' fill='#b9c0c6'/><rect x='45.5' y='41' width='2.4' height='7' fill='#b9c0c6'/><rect x='51.5' y='12' width='2.4' height='7' fill='#b9c0c6'/><rect x='51.5' y='41' width='2.4' height='7' fill='#b9c0c6'/><rect x='5' y='18' width='50' height='24' rx='2' fill='#1b1b1e' stroke='#08080a' stroke-width='1'/><path d='M5 26 A4 4 0 0 1 5 34' fill='#2c2c30' stroke='#08080a' stroke-width='1'/><text x='31' y='33' font-family='monospace' font-size='8' font-weight='600' fill='#e8e8e8' text-anchor='middle'>4051</text></svg>",
  },
  {
    id: 'pro-drv8833',
    label: "DRV8833 Dual H-Bridge Motor Driver",
    description:
      "A DRV8833 dual H-bridge on 3.3 V or 5 V logic, with coast, brake and sleep as on the real chip - available in the online editor",
    category: 'motors',
    thumbnailSvg:
      "<svg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 60 60'><rect x='10' y='10' width='40' height='40' rx='2' fill='#4b2a7a' stroke='#2e1a4d' stroke-width='1'/><circle cx='14' cy='15.0' r='1.7' fill='#c9a23a'/><circle cx='46' cy='15.0' r='1.7' fill='#c9a23a'/><circle cx='14' cy='20.5' r='1.7' fill='#c9a23a'/><circle cx='46' cy='20.5' r='1.7' fill='#c9a23a'/><circle cx='14' cy='26.0' r='1.7' fill='#c9a23a'/><circle cx='46' cy='26.0' r='1.7' fill='#c9a23a'/><circle cx='14' cy='31.5' r='1.7' fill='#c9a23a'/><circle cx='46' cy='31.5' r='1.7' fill='#c9a23a'/><circle cx='14' cy='37.0' r='1.7' fill='#c9a23a'/><circle cx='46' cy='37.0' r='1.7' fill='#c9a23a'/><circle cx='14' cy='42.5' r='1.7' fill='#c9a23a'/><circle cx='46' cy='42.5' r='1.7' fill='#c9a23a'/><rect x='24' y='19' width='12' height='12' rx='1' fill='#17171a'/><text x='30' y='45' font-family='monospace' font-size='4.6' font-weight='600' fill='#ffffff' text-anchor='middle'>DRV8833</text></svg>",
  },
  {
    id: 'pro-fuse',
    label: "Fuse (5 x 20 mm glass)",
    description:
      "A glass cartridge fuse with a current rating that warns in the circuit check when the load draws more - available in the online editor",
    category: 'passive',
    thumbnailSvg:
      "<svg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 60 60'><path d='M2 30 H12 M48 30 H58' stroke='#b0b4b8' stroke-width='2'/><rect x='16' y='22' width='28' height='16' rx='2.5' fill='#e3f2fd' stroke='#90a4ae' stroke-width='1'/><path d='M17 30 C24 23 28 37 30 30 S38 23 43 30' fill='none' stroke='#9e9e9e' stroke-width='1.2'/><rect x='9' y='20' width='9' height='20' rx='1.5' fill='#cfd8dc' stroke='#90a4ae' stroke-width='0.8'/><rect x='42' y='20' width='9' height='20' rx='1.5' fill='#cfd8dc' stroke='#90a4ae' stroke-width='0.8'/><text x='46.5' y='32' font-family='sans-serif' font-size='5' font-weight='700' fill='#37474f' text-anchor='middle'>1A</text></svg>",
  },
  {
    id: 'pro-ina219',
    label: "INA219 Current and Power Sensor (I2C)",
    description:
      "INA219 current sensor whose 0.1 ohm shunt is part of the circuit, so it measures what the circuit really draws - available in the online editor",
    category: 'sensors',
    thumbnailSvg:
      "<svg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 60 60'><rect x='4' y='10' width='52' height='40' rx='3' fill='#4a2c8a' stroke='#2e1b5a' stroke-width='1'/><circle cx='11' cy='17' r='2.4' fill='#c9a23a'/><circle cx='18' cy='17' r='2.4' fill='#c9a23a'/><circle cx='25' cy='17' r='2.4' fill='#c9a23a'/><circle cx='32' cy='17' r='2.4' fill='#c9a23a'/><circle cx='39' cy='17' r='2.4' fill='#c9a23a'/><circle cx='46' cy='17' r='2.4' fill='#c9a23a'/><rect x='34' y='25' width='14' height='7' rx='0.8' fill='#2a2a2e'/><text x='41' y='30.5' font-family='monospace' font-size='3.6' font-weight='600' fill='#d8d8d8' text-anchor='middle'>R100</text><rect x='12' y='25' width='12' height='8' rx='0.8' fill='#17171a'/><text x='30' y='45' font-family='monospace' font-size='7' font-weight='600' fill='#eef3fa' text-anchor='middle'>INA219</text></svg>",
  },
  {
    id: 'pro-ina226',
    label: "INA226 Current and Power Sensor (I2C)",
    description:
      "INA226 16-bit current and power monitor with alert, measuring the real circuit through its shunt - available in the online editor",
    category: 'sensors',
    thumbnailSvg:
      "<svg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 60 60'><rect x='4' y='10' width='52' height='40' rx='3' fill='#4a2c8a' stroke='#2e1b5a' stroke-width='1'/><circle cx='9' cy='17' r='2.4' fill='#c9a23a'/><circle cx='15' cy='17' r='2.4' fill='#c9a23a'/><circle cx='21' cy='17' r='2.4' fill='#c9a23a'/><circle cx='27' cy='17' r='2.4' fill='#c9a23a'/><circle cx='33' cy='17' r='2.4' fill='#c9a23a'/><circle cx='39' cy='17' r='2.4' fill='#c9a23a'/><circle cx='45' cy='17' r='2.4' fill='#c9a23a'/><circle cx='51' cy='17' r='2.4' fill='#c9a23a'/><rect x='34' y='25' width='14' height='7' rx='0.8' fill='#2a2a2e'/><text x='41' y='30.5' font-family='monospace' font-size='3.6' font-weight='600' fill='#d8d8d8' text-anchor='middle'>R100</text><rect x='12' y='25' width='12' height='8' rx='0.8' fill='#17171a'/><text x='30' y='45' font-family='monospace' font-size='7' font-weight='600' fill='#eef3fa' text-anchor='middle'>INA226</text></svg>",
  },
  {
    id: 'pro-l298n',
    label: "L298N Dual H-Bridge Motor Driver Module",
    description:
      "The red L298N dual H-bridge module in the circuit solve, with the 2 V its outputs lose and its 5V regulator output, for two DC motors or a stepper - available in the online editor",
    category: 'motors',
    thumbnailSvg:
      "<svg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 60 60'><rect x='4' y='6' width='52' height='48' rx='3' fill='#b8322a' stroke='#7c1f1a' stroke-width='1'/><rect x='6' y='9' width='12' height='7' rx='1' fill='#2f6fd1'/><circle cx='9' cy='12.5' r='1.6' fill='#cfd6da'/><circle cx='15' cy='12.5' r='1.6' fill='#cfd6da'/><rect x='42' y='9' width='12' height='7' rx='1' fill='#2f6fd1'/><circle cx='45' cy='12.5' r='1.6' fill='#cfd6da'/><circle cx='51' cy='12.5' r='1.6' fill='#cfd6da'/><rect x='20' y='9' width='20' height='22' rx='1' fill='#22262a'/><rect x='22' y='11' width='2' height='18' fill='#3d434a'/><rect x='26' y='11' width='2' height='18' fill='#3d434a'/><rect x='30' y='11' width='2' height='18' fill='#3d434a'/><rect x='34' y='11' width='2' height='18' fill='#3d434a'/><rect x='21' y='36' width='18' height='7' rx='1' fill='#2f6fd1'/><circle cx='24' cy='39.5' r='1.6' fill='#cfd6da'/><circle cx='30' cy='39.5' r='1.6' fill='#cfd6da'/><circle cx='36' cy='39.5' r='1.6' fill='#cfd6da'/><circle cx='12' cy='47' r='1.8' fill='#c9a23a'/><circle cx='18' cy='47' r='1.8' fill='#c9a23a'/><circle cx='24' cy='47' r='1.8' fill='#c9a23a'/><circle cx='30' cy='47' r='1.8' fill='#c9a23a'/><circle cx='36' cy='47' r='1.8' fill='#c9a23a'/><circle cx='42' cy='47' r='1.8' fill='#c9a23a'/><text x='30' y='55' font-family='monospace' font-size='5.5' font-weight='600' fill='#ffffff' text-anchor='middle'>L298N</text></svg>",
  },
  {
    id: 'pro-l9110s',
    label: "L9110S 2-Channel Motor Driver",
    description:
      "The small L9110S two-channel driver for toy and TT gear motors, two inputs per motor for direction and speed - available in the online editor",
    category: 'motors',
    thumbnailSvg:
      "<svg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 60 60'><rect x='6' y='10' width='48' height='40' rx='3' fill='#2e7d4f' stroke='#1b4d30' stroke-width='1'/><rect x='10' y='13' width='12' height='7' rx='1' fill='#2f6fd1'/><circle cx='13' cy='16.5' r='1.6' fill='#cfd6da'/><circle cx='19' cy='16.5' r='1.6' fill='#cfd6da'/><rect x='38' y='13' width='12' height='7' rx='1' fill='#2f6fd1'/><circle cx='41' cy='16.5' r='1.6' fill='#cfd6da'/><circle cx='47' cy='16.5' r='1.6' fill='#cfd6da'/><rect x='14' y='25' width='9' height='8' rx='1' fill='#17171a'/><rect x='37' y='25' width='9' height='8' rx='1' fill='#17171a'/><circle cx='15' cy='40' r='1.8' fill='#c9a23a'/><circle cx='21' cy='40' r='1.8' fill='#c9a23a'/><circle cx='27' cy='40' r='1.8' fill='#c9a23a'/><circle cx='33' cy='40' r='1.8' fill='#c9a23a'/><circle cx='39' cy='40' r='1.8' fill='#c9a23a'/><circle cx='45' cy='40' r='1.8' fill='#c9a23a'/><text x='30' y='48' font-family='monospace' font-size='5' font-weight='600' fill='#ffffff' text-anchor='middle'>L9110S</text></svg>",
  },
  {
    id: 'pro-level-shifter',
    label: "Logic Level Shifter (BSS138, 4-channel)",
    description:
      "A 4-channel BSS138 bidirectional logic level shifter that carries an I2C bus or any GPIO between a 3.3 V and a 5 V side - available in the online editor",
    category: 'logic',
    thumbnailSvg:
      "<svg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 60 60'><rect x='4' y='8' width='52' height='44' rx='3' fill='#c62828' stroke='#7f1515' stroke-width='1'/><circle cx='10' cy='14' r='2.7' fill='#c9a23a'/><circle cx='10' cy='46' r='2.7' fill='#c9a23a'/><circle cx='18' cy='14' r='2.7' fill='#c9a23a'/><circle cx='18' cy='46' r='2.7' fill='#c9a23a'/><circle cx='26' cy='14' r='2.7' fill='#c9a23a'/><circle cx='26' cy='46' r='2.7' fill='#c9a23a'/><circle cx='34' cy='14' r='2.7' fill='#c9a23a'/><circle cx='34' cy='46' r='2.7' fill='#c9a23a'/><circle cx='42' cy='14' r='2.7' fill='#c9a23a'/><circle cx='42' cy='46' r='2.7' fill='#c9a23a'/><circle cx='50' cy='14' r='2.7' fill='#c9a23a'/><circle cx='50' cy='46' r='2.7' fill='#c9a23a'/><rect x='7.4' y='26' width='5.2' height='4.2' rx='0.4' fill='#17171a'/><rect x='15.4' y='26' width='5.2' height='4.2' rx='0.4' fill='#17171a'/><rect x='39.4' y='26' width='5.2' height='4.2' rx='0.4' fill='#17171a'/><rect x='47.4' y='26' width='5.2' height='4.2' rx='0.4' fill='#17171a'/><text x='30' y='25' font-family='monospace' font-size='6' font-weight='700' fill='#fbe9e7' text-anchor='middle'>HV</text><text x='30' y='40' font-family='monospace' font-size='6' font-weight='700' fill='#fbe9e7' text-anchor='middle'>LV</text><path d='M30 27 L30 33 M27.5 29.5 L30 27 L32.5 29.5 M27.5 30.5 L30 33 L32.5 30.5' stroke='#fbe9e7' stroke-width='0.9' fill='none'/></svg>",
  },
  {
    id: 'pro-max30102',
    label: "MAX30102 Pulse Oximeter and Heart-Rate Sensor",
    description:
      "MAX30102 pulse oximeter: heart rate and SpO2 from a real pulse wave over I2C, ready for SparkFun MAX3010x - available in the online editor",
    category: 'sensors',
    thumbnailSvg:
      "<svg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 60 60'><rect x='5' y='6' width='50' height='48' rx='3' fill='#5a2a86' stroke='#3a1a5a' stroke-width='1'/><rect x='20' y='14' width='20' height='13' rx='1.2' fill='#1a1a1e'/><rect x='22' y='16' width='6' height='9' rx='0.8' fill='#ff3b3b'/><rect x='31' y='16' width='6' height='9' rx='0.8' fill='#28323a'/><text x='30' y='38' font-family='monospace' font-size='7' font-weight='600' fill='#eef3fa' text-anchor='middle'>30102</text><circle cx='11' cy='48' r='2.4' fill='#c9a23a'/><circle cx='17' cy='48' r='2.4' fill='#c9a23a'/><circle cx='23' cy='48' r='2.4' fill='#c9a23a'/><circle cx='29' cy='48' r='2.4' fill='#c9a23a'/><circle cx='35' cy='48' r='2.4' fill='#c9a23a'/><circle cx='41' cy='48' r='2.4' fill='#c9a23a'/><circle cx='47' cy='48' r='2.4' fill='#c9a23a'/></svg>",
  },
  {
    id: 'pro-max7219',
    label: "MAX7219 8x8 LED Matrix (FC-16, 4 in 1)",
    description:
      "MAX7219 8x8 LED matrices chained on one board, the 4-in-1 FC-16 module by default, driven by LedControl and MD_Parola - available in the online editor",
    category: 'displays',
    thumbnailSvg:
      "<svg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 60 60'><rect x='3' y='12' width='54' height='36' rx='2.5' fill='#1d4e89' stroke='#12345e' stroke-width='1'/><rect x='7' y='16' width='43' height='22' rx='1' fill='#000'/><circle cx='9.0' cy='18.0' r='0.95' fill='#3a1210'/><circle cx='11.6' cy='18.0' r='0.95' fill='#3a1210'/><circle cx='14.2' cy='18.0' r='0.95' fill='#3a1210'/><circle cx='16.8' cy='18.0' r='0.95' fill='#3a1210'/><circle cx='19.4' cy='18.0' r='0.95' fill='#3a1210'/><circle cx='22.0' cy='18.0' r='0.95' fill='#3a1210'/><circle cx='24.6' cy='18.0' r='0.95' fill='#3a1210'/><circle cx='27.2' cy='18.0' r='0.95' fill='#3a1210'/><circle cx='9.0' cy='20.6' r='0.95' fill='#3a1210'/><circle cx='11.6' cy='20.6' r='0.95' fill='#ff3a28'/><circle cx='14.2' cy='20.6' r='0.95' fill='#ff3a28'/><circle cx='16.8' cy='20.6' r='0.95' fill='#3a1210'/><circle cx='19.4' cy='20.6' r='0.95' fill='#3a1210'/><circle cx='22.0' cy='20.6' r='0.95' fill='#ff3a28'/><circle cx='24.6' cy='20.6' r='0.95' fill='#ff3a28'/><circle cx='27.2' cy='20.6' r='0.95' fill='#3a1210'/><circle cx='9.0' cy='23.2' r='0.95' fill='#3a1210'/><circle cx='11.6' cy='23.2' r='0.95' fill='#ff3a28'/><circle cx='14.2' cy='23.2' r='0.95' fill='#3a1210'/><circle cx='16.8' cy='23.2' r='0.95' fill='#3a1210'/><circle cx='19.4' cy='23.2' r='0.95' fill='#3a1210'/><circle cx='22.0' cy='23.2' r='0.95' fill='#3a1210'/><circle cx='24.6' cy='23.2' r='0.95' fill='#ff3a28'/><circle cx='27.2' cy='23.2' r='0.95' fill='#3a1210'/><circle cx='9.0' cy='25.8' r='0.95' fill='#3a1210'/><circle cx='11.6' cy='25.8' r='0.95' fill='#3a1210'/><circle cx='14.2' cy='25.8' r='0.95' fill='#3a1210'/><circle cx='16.8' cy='25.8' r='0.95' fill='#3a1210'/><circle cx='19.4' cy='25.8' r='0.95' fill='#3a1210'/><circle cx='22.0' cy='25.8' r='0.95' fill='#3a1210'/><circle cx='24.6' cy='25.8' r='0.95' fill='#3a1210'/><circle cx='27.2' cy='25.8' r='0.95' fill='#3a1210'/><circle cx='9.0' cy='28.4' r='0.95' fill='#3a1210'/><circle cx='11.6' cy='28.4' r='0.95' fill='#3a1210'/><circle cx='14.2' cy='28.4' r='0.95' fill='#3a1210'/><circle cx='16.8' cy='28.4' r='0.95' fill='#ff3a28'/><circle cx='19.4' cy='28.4' r='0.95' fill='#ff3a28'/><circle cx='22.0' cy='28.4' r='0.95' fill='#3a1210'/><circle cx='24.6' cy='28.4' r='0.95' fill='#3a1210'/><circle cx='27.2' cy='28.4' r='0.95' fill='#3a1210'/><circle cx='9.0' cy='31.0' r='0.95' fill='#3a1210'/><circle cx='11.6' cy='31.0' r='0.95' fill='#3a1210'/><circle cx='14.2' cy='31.0' r='0.95' fill='#ff3a28'/><circle cx='16.8' cy='31.0' r='0.95' fill='#3a1210'/><circle cx='19.4' cy='31.0' r='0.95' fill='#3a1210'/><circle cx='22.0' cy='31.0' r='0.95' fill='#ff3a28'/><circle cx='24.6' cy='31.0' r='0.95' fill='#3a1210'/><circle cx='27.2' cy='31.0' r='0.95' fill='#3a1210'/><circle cx='9.0' cy='33.6' r='0.95' fill='#3a1210'/><circle cx='11.6' cy='33.6' r='0.95' fill='#3a1210'/><circle cx='14.2' cy='33.6' r='0.95' fill='#3a1210'/><circle cx='16.8' cy='33.6' r='0.95' fill='#ff3a28'/><circle cx='19.4' cy='33.6' r='0.95' fill='#ff3a28'/><circle cx='22.0' cy='33.6' r='0.95' fill='#3a1210'/><circle cx='24.6' cy='33.6' r='0.95' fill='#3a1210'/><circle cx='27.2' cy='33.6' r='0.95' fill='#3a1210'/><circle cx='9.0' cy='36.2' r='0.95' fill='#3a1210'/><circle cx='11.6' cy='36.2' r='0.95' fill='#3a1210'/><circle cx='14.2' cy='36.2' r='0.95' fill='#3a1210'/><circle cx='16.8' cy='36.2' r='0.95' fill='#3a1210'/><circle cx='19.4' cy='36.2' r='0.95' fill='#3a1210'/><circle cx='22.0' cy='36.2' r='0.95' fill='#3a1210'/><circle cx='24.6' cy='36.2' r='0.95' fill='#3a1210'/><circle cx='27.2' cy='36.2' r='0.95' fill='#3a1210'/><circle cx='31.0' cy='18.0' r='0.95' fill='#3a1210'/><circle cx='33.6' cy='18.0' r='0.95' fill='#3a1210'/><circle cx='36.2' cy='18.0' r='0.95' fill='#3a1210'/><circle cx='38.8' cy='18.0' r='0.95' fill='#3a1210'/><circle cx='41.4' cy='18.0' r='0.95' fill='#3a1210'/><circle cx='44.0' cy='18.0' r='0.95' fill='#3a1210'/><circle cx='46.6' cy='18.0' r='0.95' fill='#3a1210'/><circle cx='49.2' cy='18.0' r='0.95' fill='#3a1210'/><circle cx='31.0' cy='20.6' r='0.95' fill='#3a1210'/><circle cx='33.6' cy='20.6' r='0.95' fill='#ff3a28'/><circle cx='36.2' cy='20.6' r='0.95' fill='#ff3a28'/><circle cx='38.8' cy='20.6' r='0.95' fill='#3a1210'/><circle cx='41.4' cy='20.6' r='0.95' fill='#3a1210'/><circle cx='44.0' cy='20.6' r='0.95' fill='#ff3a28'/><circle cx='46.6' cy='20.6' r='0.95' fill='#ff3a28'/><circle cx='49.2' cy='20.6' r='0.95' fill='#3a1210'/><circle cx='31.0' cy='23.2' r='0.95' fill='#3a1210'/><circle cx='33.6' cy='23.2' r='0.95' fill='#ff3a28'/><circle cx='36.2' cy='23.2' r='0.95' fill='#3a1210'/><circle cx='38.8' cy='23.2' r='0.95' fill='#3a1210'/><circle cx='41.4' cy='23.2' r='0.95' fill='#3a1210'/><circle cx='44.0' cy='23.2' r='0.95' fill='#3a1210'/><circle cx='46.6' cy='23.2' r='0.95' fill='#ff3a28'/><circle cx='49.2' cy='23.2' r='0.95' fill='#3a1210'/><circle cx='31.0' cy='25.8' r='0.95' fill='#3a1210'/><circle cx='33.6' cy='25.8' r='0.95' fill='#3a1210'/><circle cx='36.2' cy='25.8' r='0.95' fill='#3a1210'/><circle cx='38.8' cy='25.8' r='0.95' fill='#3a1210'/><circle cx='41.4' cy='25.8' r='0.95' fill='#3a1210'/><circle cx='44.0' cy='25.8' r='0.95' fill='#3a1210'/><circle cx='46.6' cy='25.8' r='0.95' fill='#3a1210'/><circle cx='49.2' cy='25.8' r='0.95' fill='#3a1210'/><circle cx='31.0' cy='28.4' r='0.95' fill='#3a1210'/><circle cx='33.6' cy='28.4' r='0.95' fill='#3a1210'/><circle cx='36.2' cy='28.4' r='0.95' fill='#3a1210'/><circle cx='38.8' cy='28.4' r='0.95' fill='#ff3a28'/><circle cx='41.4' cy='28.4' r='0.95' fill='#ff3a28'/><circle cx='44.0' cy='28.4' r='0.95' fill='#3a1210'/><circle cx='46.6' cy='28.4' r='0.95' fill='#3a1210'/><circle cx='49.2' cy='28.4' r='0.95' fill='#3a1210'/><circle cx='31.0' cy='31.0' r='0.95' fill='#3a1210'/><circle cx='33.6' cy='31.0' r='0.95' fill='#3a1210'/><circle cx='36.2' cy='31.0' r='0.95' fill='#ff3a28'/><circle cx='38.8' cy='31.0' r='0.95' fill='#3a1210'/><circle cx='41.4' cy='31.0' r='0.95' fill='#3a1210'/><circle cx='44.0' cy='31.0' r='0.95' fill='#ff3a28'/><circle cx='46.6' cy='31.0' r='0.95' fill='#3a1210'/><circle cx='49.2' cy='31.0' r='0.95' fill='#3a1210'/><circle cx='31.0' cy='33.6' r='0.95' fill='#3a1210'/><circle cx='33.6' cy='33.6' r='0.95' fill='#3a1210'/><circle cx='36.2' cy='33.6' r='0.95' fill='#3a1210'/><circle cx='38.8' cy='33.6' r='0.95' fill='#ff3a28'/><circle cx='41.4' cy='33.6' r='0.95' fill='#ff3a28'/><circle cx='44.0' cy='33.6' r='0.95' fill='#3a1210'/><circle cx='46.6' cy='33.6' r='0.95' fill='#3a1210'/><circle cx='49.2' cy='33.6' r='0.95' fill='#3a1210'/><circle cx='31.0' cy='36.2' r='0.95' fill='#3a1210'/><circle cx='33.6' cy='36.2' r='0.95' fill='#3a1210'/><circle cx='36.2' cy='36.2' r='0.95' fill='#3a1210'/><circle cx='38.8' cy='36.2' r='0.95' fill='#3a1210'/><circle cx='41.4' cy='36.2' r='0.95' fill='#3a1210'/><circle cx='44.0' cy='36.2' r='0.95' fill='#3a1210'/><circle cx='46.6' cy='36.2' r='0.95' fill='#3a1210'/><circle cx='49.2' cy='36.2' r='0.95' fill='#3a1210'/><circle cx='53' cy='19' r='1.3' fill='#c9a23a'/><circle cx='53' cy='24' r='1.3' fill='#c9a23a'/><circle cx='53' cy='29' r='1.3' fill='#c9a23a'/><circle cx='53' cy='34' r='1.3' fill='#c9a23a'/><circle cx='53' cy='39' r='1.3' fill='#c9a23a'/><text x='8' y='45' font-family='monospace' font-size='5' font-weight='600' fill='#dfe9f7'>FC-16</text></svg>",
  },
  {
    id: 'pro-max98357a',
    label: "MAX98357A I2S Class-D Mono Amplifier",
    description:
      "An I2S class-D amplifier that plays the ESP32's audio stream, with SD channel select and GAIN pins that work as on the bench - available in the online editor",
    category: 'output',
    thumbnailSvg:
      "<svg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 60 60'><rect x='8' y='10' width='44' height='42' rx='3' fill='#1f3a8a' stroke='#13265c' stroke-width='1'/><rect x='18' y='6' width='24' height='12' rx='1.5' fill='#1f7a3a'/><circle cx='24' cy='12' r='3' fill='#cfd3d6'/><circle cx='36' cy='12' r='3' fill='#cfd3d6'/><rect x='24' y='25' width='12' height='10' rx='1' fill='#26262a'/><circle cx='12' cy='46' r='1.8' fill='#e3c66b'/><circle cx='18' cy='46' r='1.8' fill='#e3c66b'/><circle cx='24' cy='46' r='1.8' fill='#e3c66b'/><circle cx='30' cy='46' r='1.8' fill='#e3c66b'/><circle cx='36' cy='46' r='1.8' fill='#e3c66b'/><circle cx='42' cy='46' r='1.8' fill='#e3c66b'/><circle cx='48' cy='46' r='1.8' fill='#e3c66b'/><rect x='12' y='38' width='14' height='2.4' rx='1' fill='#3ddc84'/></svg>",
  },
  {
    id: 'pro-mcp23017',
    label: "MCP23017 16-bit I/O Expander (I2C)",
    description:
      "MCP23017 sixteen-pin I2C expander that drives LEDs and reads buttons on its own pins - available in the online editor",
    category: 'logic',
    thumbnailSvg:
      "<svg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 60 60'><rect x='4' y='6' width='52' height='48' rx='3' fill='#1f5fa8' stroke='#123d6e' stroke-width='1'/><circle cx='14' cy='11' r='2.4' fill='#c9a23a'/><circle cx='20' cy='11' r='2.4' fill='#c9a23a'/><circle cx='26' cy='11' r='2.4' fill='#c9a23a'/><circle cx='32' cy='11' r='2.4' fill='#c9a23a'/><circle cx='38' cy='11' r='2.4' fill='#c9a23a'/><circle cx='44' cy='11' r='2.4' fill='#c9a23a'/><circle cx='50' cy='11' r='2.4' fill='#c9a23a'/><circle cx='14' cy='49' r='2.4' fill='#c9a23a'/><circle cx='20' cy='49' r='2.4' fill='#c9a23a'/><circle cx='26' cy='49' r='2.4' fill='#c9a23a'/><circle cx='32' cy='49' r='2.4' fill='#c9a23a'/><circle cx='38' cy='49' r='2.4' fill='#c9a23a'/><circle cx='44' cy='49' r='2.4' fill='#c9a23a'/><circle cx='50' cy='49' r='2.4' fill='#c9a23a'/><rect x='14' y='21' width='38' height='18' rx='1.5' fill='#1b1b1e'/><text x='33' y='33' font-family='monospace' font-size='7' font-weight='600' fill='#d6d6d6' text-anchor='middle'>23017</text><circle cx='8' cy='20' r='2.4' fill='#c9a23a'/><circle cx='8' cy='28' r='2.4' fill='#c9a23a'/><circle cx='8' cy='36' r='2.4' fill='#c9a23a'/></svg>",
  },
  {
    id: 'pro-ph-4502c',
    label: "PH-4502C pH Sensor Module",
    description:
      "The PH-4502C pH module with pH, temperature and limit sliders, its Po and To outputs real voltages in the circuit - available in the online editor",
    category: 'sensors',
    thumbnailSvg:
      "<svg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 60 60'><rect x='3' y='12' width='54' height='38' rx='2' fill='#0d47a1' stroke='#082f6b' stroke-width='1'/><circle cx='14' cy='31' r='8' fill='#c8ccd0' stroke='#7d8287' stroke-width='0.8'/><circle cx='14' cy='31' r='4.5' fill='#e8eaed'/><circle cx='14' cy='31' r='1.3' fill='#d4af37'/><rect x='26' y='15' width='9' height='9' rx='1' fill='#1f5fbf'/><circle cx='30.5' cy='19.5' r='3' fill='#e9edf2'/><rect x='26' y='38' width='9' height='9' rx='1' fill='#1f5fbf'/><circle cx='30.5' cy='42.5' r='3' fill='#e9edf2'/><circle cx='52' cy='20.0' r='1.2' fill='#e3c66b'/><circle cx='52' cy='23.6' r='1.2' fill='#e3c66b'/><circle cx='52' cy='27.2' r='1.2' fill='#e3c66b'/><circle cx='52' cy='30.8' r='1.2' fill='#e3c66b'/><circle cx='52' cy='34.4' r='1.2' fill='#e3c66b'/><circle cx='52' cy='38.0' r='1.2' fill='#e3c66b'/><text x='42' y='33' font-family='sans-serif' font-size='5' font-weight='700' fill='#ffffff' text-anchor='middle'>pH</text></svg>",
  },
  {
    id: 'pro-rc522',
    label: "RC522 RFID Reader (MFRC522)",
    description:
      "RC522 RFID reader that reads the UID of the card you put on it with the MFRC522 library - available in the online editor",
    category: 'communication',
    thumbnailSvg:
      "<svg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 60 60'><rect x='8' y='3' width='44' height='54' rx='2' fill='#1f5fa8' stroke='#123d6e' stroke-width='1'/><rect x='13' y='8' width='34' height='24' rx='4' fill='none' stroke='#d8c48a' stroke-width='1.6'/><rect x='17' y='12' width='26' height='16' rx='2.5' fill='none' stroke='#d8c48a' stroke-width='1.1'/><rect x='22' y='35' width='16' height='9' rx='0.8' fill='#17171a'/><text x='30' y='41' font-family='monospace' font-size='3.6' font-weight='600' fill='#9aa0a8' text-anchor='middle'>RC522</text><circle cx='13' cy='52' r='2.4' fill='#c9a23a'/><circle cx='18' cy='52' r='2.4' fill='#c9a23a'/><circle cx='23' cy='52' r='2.4' fill='#c9a23a'/><circle cx='28' cy='52' r='2.4' fill='#c9a23a'/><circle cx='33' cy='52' r='2.4' fill='#c9a23a'/><circle cx='38' cy='52' r='2.4' fill='#c9a23a'/><circle cx='43' cy='52' r='2.4' fill='#c9a23a'/><circle cx='48' cy='52' r='2.4' fill='#c9a23a'/></svg>",
  },
  {
    id: 'pro-servo-360',
    label: "Continuous Rotation Servo (360)",
    description:
      "A continuous rotation servo whose pulse sets a speed, so a robot on two of them drives in the World - available in the online editor",
    category: 'motors',
    thumbnailSvg:
      "<svg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 60 60'><rect x='8' y='20' width='44' height='22' rx='3' fill='#3d6fd6' stroke='#2a4e9a' stroke-width='1'/><rect x='3' y='27' width='5' height='8' rx='1' fill='#2a4e9a'/><rect x='52' y='27' width='5' height='8' rx='1' fill='#2a4e9a'/><circle cx='22' cy='31' r='8' fill='#e9edf0' stroke='#9aa4ac' stroke-width='0.8'/><circle cx='22' cy='31' r='2.2' fill='#9aa4ac'/><path d='M 22 17 A 14 14 0 1 1 9.5 24.5' stroke='#ffb020' stroke-width='1.8' fill='none'/><polygon points='7,21 8.5,28 13,24' fill='#ffb020'/><text x='42' y='34' font-family='monospace' font-size='7' font-weight='700' fill='#ffffff' text-anchor='middle'>360</text></svg>",
  },
  {
    id: 'pro-sim800l',
    label: "SIM800L GSM Module (SMS)",
    description:
      "SIM800L GSM module that answers AT commands and sends SMS to its own panel - available in the online editor",
    category: 'communication',
    thumbnailSvg:
      "<svg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 60 60'><rect x='6' y='10' width='48' height='40' rx='2' fill='#b4232c' stroke='#7a161c' stroke-width='1'/><rect x='12' y='16' width='22' height='20' rx='1.2' fill='#c9ccd1'/><text x='23' y='28' font-family='monospace' font-size='3.6' font-weight='600' fill='#30343a' text-anchor='middle'>SIM800L</text><rect x='37' y='17' width='13' height='16' rx='1.2' fill='#2a2a2e'/><path d='M8 10 q-2 -2 0 -4 q2 -2 4 0 q2 -2 4 0 q2 -2 4 0' stroke='#d8c48a' stroke-width='1.2' fill='none'/><circle cx='14' cy='44' r='2.4' fill='#c9a23a'/><circle cx='22' cy='44' r='2.4' fill='#c9a23a'/><circle cx='30' cy='44' r='2.4' fill='#c9a23a'/><circle cx='38' cy='44' r='2.4' fill='#c9a23a'/><circle cx='46' cy='44' r='2.4' fill='#c9a23a'/></svg>",
  },
  {
    id: 'pro-speaker',
    label: "Speaker (passive, 8 ohm)",
    description:
      "A passive 4 or 8 ohm speaker that plays tone() and moves with the amplifier or DAC it is wired to - available in the online editor",
    category: 'output',
    thumbnailSvg:
      "<svg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 60 60'><circle cx='30' cy='27' r='22' fill='#2b2b2f' stroke='#141416' stroke-width='1.2'/><circle cx='30' cy='27' r='17' fill='#3b3b40' stroke='#55555c' stroke-width='1.4'/><circle cx='30' cy='27' r='6' fill='#46464c' stroke='#5c5c63' stroke-width='0.8'/><path d='M22 58 V48' stroke='#c0392b' stroke-width='2'/><path d='M38 58 V48' stroke='#222222' stroke-width='2'/><path d='M54 19 Q58 27 54 35' fill='none' stroke='#3ddc84' stroke-width='1.6' stroke-linecap='round'/></svg>",
  },
  {
    id: 'pro-st7735',
    label: "ST7735 TFT 1.8\" 128x160 (SPI)",
    description:
      "The 1.8 inch 128x160 ST7735 colour TFT on SPI, with the 1.44 inch and 0.96 inch modules as variants, in every rotation of Adafruit_ST7735 and TFT_eSPI - available in the online editor",
    category: 'displays',
    thumbnailSvg:
      "<svg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 60 60'><rect x='11' y='2' width='38' height='56' rx='3' fill='#b0151d' stroke='#7a0e14' stroke-width='1'/><circle cx='15.2' cy='6' r='1.5' fill='#c9a23a'/><circle cx='19.4' cy='6' r='1.5' fill='#c9a23a'/><circle cx='23.6' cy='6' r='1.5' fill='#c9a23a'/><circle cx='27.8' cy='6' r='1.5' fill='#c9a23a'/><circle cx='32' cy='6' r='1.5' fill='#c9a23a'/><circle cx='36.2' cy='6' r='1.5' fill='#c9a23a'/><circle cx='40.4' cy='6' r='1.5' fill='#c9a23a'/><circle cx='44.6' cy='6' r='1.5' fill='#c9a23a'/><rect x='14' y='11' width='32' height='40' rx='1' fill='#0b0b0e' stroke='#2a2a30' stroke-width='0.8'/><rect x='16' y='13' width='28' height='36' fill='#0e1d30'/><rect x='17' y='15' width='4' height='9' fill='#ff3b30'/><rect x='22' y='15' width='4' height='9' fill='#ffc800'/><rect x='27' y='15' width='4' height='9' fill='#00dc50'/><rect x='32' y='15' width='4' height='9' fill='#00c8ff'/><rect x='37' y='15' width='5' height='9' fill='#2850ff'/><rect x='17' y='29' width='20' height='3.5' rx='1.5' fill='#f2e6d8'/><rect x='17' y='36' width='13' height='3' rx='1.5' fill='#5a6b80'/></svg>",
  },
  {
    id: 'pro-st7789',
    label: "ST7789 IPS TFT 240x240 / 240x320 (SPI)",
    description:
      "The small ST7789 IPS colour TFTs on SPI, 1.3 inch 240x240 to 2.0 inch 240x320, driven by TFT_eSPI, Adafruit_ST7789 and Arduino_GFX - available in the online editor",
    category: 'displays',
    thumbnailSvg:
      "<svg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 60 60'><rect x='6' y='4' width='48' height='52' rx='3' fill='#1d4e89' stroke='#12345e' stroke-width='1'/><circle cx='12.5' cy='8' r='1.5' fill='#c9a23a'/><circle cx='17.5' cy='8' r='1.5' fill='#c9a23a'/><circle cx='22.5' cy='8' r='1.5' fill='#c9a23a'/><circle cx='27.5' cy='8' r='1.5' fill='#c9a23a'/><circle cx='32.5' cy='8' r='1.5' fill='#c9a23a'/><circle cx='37.5' cy='8' r='1.5' fill='#c9a23a'/><circle cx='42.5' cy='8' r='1.5' fill='#c9a23a'/><circle cx='47.5' cy='8' r='1.5' fill='#c9a23a'/><rect x='10' y='13' width='40' height='40' rx='1.5' fill='#0b0b0e' stroke='#2a2a30' stroke-width='0.8'/><rect x='12' y='15' width='36' height='36' fill='#101c2c'/><circle cx='30' cy='33' r='12' fill='#ff7a1a'/><circle cx='30' cy='33' r='7' fill='#ffd84a'/><rect x='14' y='17' width='14' height='3' rx='1.5' fill='#f2e6d8'/></svg>",
  },
  {
    id: 'pro-tb6612fng',
    label: "TB6612FNG Dual Motor Driver",
    description:
      "A TB6612FNG dual motor driver whose speed, direction and standby pins drive real DC motors in the circuit - available in the online editor",
    category: 'motors',
    thumbnailSvg:
      "<svg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 60 60'><rect x='12' y='8' width='36' height='44' rx='2' fill='#c0392b' stroke='#82251c' stroke-width='1'/><circle cx='16' cy='12.0' r='1.7' fill='#c9a23a'/><circle cx='44' cy='12.0' r='1.7' fill='#c9a23a'/><circle cx='16' cy='17.5' r='1.7' fill='#c9a23a'/><circle cx='44' cy='17.5' r='1.7' fill='#c9a23a'/><circle cx='16' cy='23.0' r='1.7' fill='#c9a23a'/><circle cx='44' cy='23.0' r='1.7' fill='#c9a23a'/><circle cx='16' cy='28.5' r='1.7' fill='#c9a23a'/><circle cx='44' cy='28.5' r='1.7' fill='#c9a23a'/><circle cx='16' cy='34.0' r='1.7' fill='#c9a23a'/><circle cx='44' cy='34.0' r='1.7' fill='#c9a23a'/><circle cx='16' cy='39.5' r='1.7' fill='#c9a23a'/><circle cx='44' cy='39.5' r='1.7' fill='#c9a23a'/><circle cx='16' cy='45.0' r='1.7' fill='#c9a23a'/><circle cx='44' cy='45.0' r='1.7' fill='#c9a23a'/><rect x='24' y='20' width='12' height='14' rx='1' fill='#17171a'/><text x='30' y='47' font-family='monospace' font-size='5' font-weight='600' fill='#ffffff' text-anchor='middle'>TB6612</text></svg>",
  },
  {
    id: 'pro-terminal-block-2',
    label: "Screw Terminal Block (2-pin)",
    description:
      "A 2-position PCB screw terminal where each screw and the pin under it are one node, for bringing supplies and motor leads into a circuit - available in the online editor",
    category: 'passive',
    thumbnailSvg:
      "<svg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 60 60'><rect x='8' y='16' width='44' height='26' rx='2' fill='#1f6fc0' stroke='#134a85' stroke-width='1'/><rect x='12.84' y='17.5' width='12.32' height='5' rx='0.6' fill='#0d1a2c'/><circle cx='19.00' cy='31' r='7.00' fill='#c9ccd2' stroke='#6b6f78' stroke-width='0.8'/><line x1='14.10' y1='32.75' x2='23.90' y2='29.25' stroke='#565c64' stroke-width='1.4' stroke-linecap='round'/><rect x='18.20' y='42' width='1.6' height='8' fill='#b9c0c6'/><rect x='34.84' y='17.5' width='12.32' height='5' rx='0.6' fill='#0d1a2c'/><circle cx='41.00' cy='31' r='7.00' fill='#c9ccd2' stroke='#6b6f78' stroke-width='0.8'/><line x1='36.10' y1='32.75' x2='45.90' y2='29.25' stroke='#565c64' stroke-width='1.4' stroke-linecap='round'/><rect x='40.20' y='42' width='1.6' height='8' fill='#b9c0c6'/></svg>",
  },
  {
    id: 'pro-terminal-block-3',
    label: "Screw Terminal Block (3-pin)",
    description:
      "A 3-position PCB screw terminal where each screw and the pin under it are one node, for bringing supplies and motor leads into a circuit - available in the online editor",
    category: 'passive',
    thumbnailSvg:
      "<svg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 60 60'><rect x='8' y='16' width='44' height='26' rx='2' fill='#1f6fc0' stroke='#134a85' stroke-width='1'/><rect x='11.23' y='17.5' width='8.21' height='5' rx='0.6' fill='#0d1a2c'/><circle cx='15.33' cy='31' r='4.69' fill='#c9ccd2' stroke='#6b6f78' stroke-width='0.8'/><line x1='12.05' y1='32.17' x2='18.62' y2='29.83' stroke='#565c64' stroke-width='1.4' stroke-linecap='round'/><rect x='14.53' y='42' width='1.6' height='8' fill='#b9c0c6'/><rect x='25.89' y='17.5' width='8.21' height='5' rx='0.6' fill='#0d1a2c'/><circle cx='30.00' cy='31' r='4.69' fill='#c9ccd2' stroke='#6b6f78' stroke-width='0.8'/><line x1='26.71' y1='32.17' x2='33.29' y2='29.83' stroke='#565c64' stroke-width='1.4' stroke-linecap='round'/><rect x='29.20' y='42' width='1.6' height='8' fill='#b9c0c6'/><rect x='40.56' y='17.5' width='8.21' height='5' rx='0.6' fill='#0d1a2c'/><circle cx='44.67' cy='31' r='4.69' fill='#c9ccd2' stroke='#6b6f78' stroke-width='0.8'/><line x1='41.38' y1='32.17' x2='47.95' y2='29.83' stroke='#565c64' stroke-width='1.4' stroke-linecap='round'/><rect x='43.87' y='42' width='1.6' height='8' fill='#b9c0c6'/></svg>",
  },
  {
    id: 'pro-terminal-block-4',
    label: "Screw Terminal Block (4-pin)",
    description:
      "A 4-position PCB screw terminal where each screw and the pin under it are one node, for bringing supplies and motor leads into a circuit - available in the online editor",
    category: 'passive',
    thumbnailSvg:
      "<svg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 60 60'><rect x='8' y='16' width='44' height='26' rx='2' fill='#1f6fc0' stroke='#134a85' stroke-width='1'/><rect x='10.42' y='17.5' width='6.16' height='5' rx='0.6' fill='#0d1a2c'/><circle cx='13.50' cy='31' r='3.52' fill='#c9ccd2' stroke='#6b6f78' stroke-width='0.8'/><line x1='11.04' y1='31.88' x2='15.96' y2='30.12' stroke='#565c64' stroke-width='1.4' stroke-linecap='round'/><rect x='12.70' y='42' width='1.6' height='8' fill='#b9c0c6'/><rect x='21.42' y='17.5' width='6.16' height='5' rx='0.6' fill='#0d1a2c'/><circle cx='24.50' cy='31' r='3.52' fill='#c9ccd2' stroke='#6b6f78' stroke-width='0.8'/><line x1='22.04' y1='31.88' x2='26.96' y2='30.12' stroke='#565c64' stroke-width='1.4' stroke-linecap='round'/><rect x='23.70' y='42' width='1.6' height='8' fill='#b9c0c6'/><rect x='32.42' y='17.5' width='6.16' height='5' rx='0.6' fill='#0d1a2c'/><circle cx='35.50' cy='31' r='3.52' fill='#c9ccd2' stroke='#6b6f78' stroke-width='0.8'/><line x1='33.04' y1='31.88' x2='37.96' y2='30.12' stroke='#565c64' stroke-width='1.4' stroke-linecap='round'/><rect x='34.70' y='42' width='1.6' height='8' fill='#b9c0c6'/><rect x='43.42' y='17.5' width='6.16' height='5' rx='0.6' fill='#0d1a2c'/><circle cx='46.50' cy='31' r='3.52' fill='#c9ccd2' stroke='#6b6f78' stroke-width='0.8'/><line x1='44.04' y1='31.88' x2='48.96' y2='30.12' stroke='#565c64' stroke-width='1.4' stroke-linecap='round'/><rect x='45.70' y='42' width='1.6' height='8' fill='#b9c0c6'/></svg>",
  },
  {
    id: 'pro-tm1637-display',
    label: "TM1637 4-Digit 7-Segment Display",
    description:
      "TM1637 four-digit seven-segment module with colon, decoded bit by bit - available in the online editor",
    category: 'displays',
    thumbnailSvg:
      "<svg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 60 60'><rect x='2' y='14' width='56' height='32' rx='2' fill='#1f5fa8' stroke='#123d6e' stroke-width='1'/><rect x='5' y='17' width='44' height='26' rx='1.5' fill='#16181c'/><text x='27' y='35' font-family='monospace' font-size='12' font-weight='600' fill='#ff4040' text-anchor='middle'>12:34</text><circle cx='54' cy='20' r='2.4' fill='#c9a23a'/><circle cx='54' cy='27' r='2.4' fill='#c9a23a'/><circle cx='54' cy='34' r='2.4' fill='#c9a23a'/><circle cx='54' cy='41' r='2.4' fill='#c9a23a'/></svg>",
  },
  {
    id: 'pro-uln2003',
    label: "ULN2003A Darlington Array (7 ch)",
    description:
      "Seven Darlington sink switches for steppers, relays and LED strings, with the real saturation drop and clamp diodes in the circuit solve - available in the online editor",
    category: 'electromech',
    thumbnailSvg:
      "<svg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 60 60'><rect x='8.2' y='13' width='1.6' height='7' fill='#b9c0c6'/><rect x='8.2' y='40' width='1.6' height='7' fill='#b9c0c6'/><rect x='14.2' y='13' width='1.6' height='7' fill='#b9c0c6'/><rect x='14.2' y='40' width='1.6' height='7' fill='#b9c0c6'/><rect x='20.2' y='13' width='1.6' height='7' fill='#b9c0c6'/><rect x='20.2' y='40' width='1.6' height='7' fill='#b9c0c6'/><rect x='26.2' y='13' width='1.6' height='7' fill='#b9c0c6'/><rect x='26.2' y='40' width='1.6' height='7' fill='#b9c0c6'/><rect x='32.2' y='13' width='1.6' height='7' fill='#b9c0c6'/><rect x='32.2' y='40' width='1.6' height='7' fill='#b9c0c6'/><rect x='38.2' y='13' width='1.6' height='7' fill='#b9c0c6'/><rect x='38.2' y='40' width='1.6' height='7' fill='#b9c0c6'/><rect x='44.2' y='13' width='1.6' height='7' fill='#b9c0c6'/><rect x='44.2' y='40' width='1.6' height='7' fill='#b9c0c6'/><rect x='50.2' y='13' width='1.6' height='7' fill='#b9c0c6'/><rect x='50.2' y='40' width='1.6' height='7' fill='#b9c0c6'/><rect x='5' y='20' width='50' height='20' rx='2' fill='#1b1b1e' stroke='#4a4a52' stroke-width='1'/><path d='M5 27 A3 3 0 0 1 5 33' fill='#0d0d10' stroke='#4a4a52' stroke-width='0.8'/><circle cx='15.0' cy='24.5' r='1.2' fill='#3ddc84'/><circle cx='21.0' cy='24.5' r='1.2' fill='#3ddc84'/><circle cx='27.0' cy='24.5' r='1.2' fill='#3ddc84'/><circle cx='33.0' cy='24.5' r='1.2' fill='#3ddc84'/><text x='30' y='35.5' font-family='monospace' font-size='7.2' font-weight='700' fill='#eef3fa' text-anchor='middle'>ULN2003</text></svg>",
  },
  {
    id: 'pro-uln2803',
    label: "ULN2803A Darlington Array (8 ch)",
    description:
      "Eight Darlington sink switches for relays, solenoids and LED strings, with the real saturation drop and clamp diodes in the circuit solve - available in the online editor",
    category: 'electromech',
    thumbnailSvg:
      "<svg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 60 60'><rect x='8.2' y='13' width='1.6' height='7' fill='#b9c0c6'/><rect x='8.2' y='40' width='1.6' height='7' fill='#b9c0c6'/><rect x='13.4' y='13' width='1.6' height='7' fill='#b9c0c6'/><rect x='13.4' y='40' width='1.6' height='7' fill='#b9c0c6'/><rect x='18.7' y='13' width='1.6' height='7' fill='#b9c0c6'/><rect x='18.7' y='40' width='1.6' height='7' fill='#b9c0c6'/><rect x='23.9' y='13' width='1.6' height='7' fill='#b9c0c6'/><rect x='23.9' y='40' width='1.6' height='7' fill='#b9c0c6'/><rect x='29.2' y='13' width='1.6' height='7' fill='#b9c0c6'/><rect x='29.2' y='40' width='1.6' height='7' fill='#b9c0c6'/><rect x='34.5' y='13' width='1.6' height='7' fill='#b9c0c6'/><rect x='34.5' y='40' width='1.6' height='7' fill='#b9c0c6'/><rect x='39.7' y='13' width='1.6' height='7' fill='#b9c0c6'/><rect x='39.7' y='40' width='1.6' height='7' fill='#b9c0c6'/><rect x='45.0' y='13' width='1.6' height='7' fill='#b9c0c6'/><rect x='45.0' y='40' width='1.6' height='7' fill='#b9c0c6'/><rect x='50.2' y='13' width='1.6' height='7' fill='#b9c0c6'/><rect x='50.2' y='40' width='1.6' height='7' fill='#b9c0c6'/><rect x='5' y='20' width='50' height='20' rx='2' fill='#1b1b1e' stroke='#4a4a52' stroke-width='1'/><path d='M5 27 A3 3 0 0 1 5 33' fill='#0d0d10' stroke='#4a4a52' stroke-width='0.8'/><circle cx='14.2' cy='24.5' r='1.2' fill='#3ddc84'/><circle cx='19.5' cy='24.5' r='1.2' fill='#3ddc84'/><circle cx='24.8' cy='24.5' r='1.2' fill='#3ddc84'/><circle cx='30.0' cy='24.5' r='1.2' fill='#3ddc84'/><text x='30' y='35.5' font-family='monospace' font-size='7.2' font-weight='700' fill='#eef3fa' text-anchor='middle'>ULN2803</text></svg>",
  },
  {
    id: 'pro-wheel-encoder',
    label: "Wheel Encoder (FC-03 Slot Speed Sensor)",
    description:
      "An FC-03 slot speed sensor that counts the slots of a disc on any DC motor, edges on the board clock for attachInterrupt - available in the online editor",
    category: 'sensors',
    thumbnailSvg:
      "<svg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 60 60'><rect x='4' y='14' width='52' height='32' rx='3' fill='#1d4e89' stroke='#12345e' stroke-width='1'/><circle cx='9' cy='19' r='1.8' fill='#c9a23a'/><circle cx='9' cy='26' r='1.8' fill='#c9a23a'/><circle cx='9' cy='33' r='1.8' fill='#c9a23a'/><circle cx='9' cy='40' r='1.8' fill='#c9a23a'/><rect x='18' y='30' width='8' height='6' rx='0.6' fill='#17171a'/><circle cx='22' cy='21' r='1.5' fill='#ff4b3a'/><circle cx='42' cy='30' r='13' fill='#2b2f33' stroke='#111' stroke-width='0.6'/><rect x='41.2' y='18' width='1.6' height='4' fill='#1d4e89' transform='rotate(0 42 30)'/><rect x='41.2' y='18' width='1.6' height='4' fill='#1d4e89' transform='rotate(30 42 30)'/><rect x='41.2' y='18' width='1.6' height='4' fill='#1d4e89' transform='rotate(60 42 30)'/><rect x='41.2' y='18' width='1.6' height='4' fill='#1d4e89' transform='rotate(90 42 30)'/><rect x='41.2' y='18' width='1.6' height='4' fill='#1d4e89' transform='rotate(120 42 30)'/><rect x='41.2' y='18' width='1.6' height='4' fill='#1d4e89' transform='rotate(150 42 30)'/><rect x='41.2' y='18' width='1.6' height='4' fill='#1d4e89' transform='rotate(180 42 30)'/><rect x='41.2' y='18' width='1.6' height='4' fill='#1d4e89' transform='rotate(210 42 30)'/><rect x='41.2' y='18' width='1.6' height='4' fill='#1d4e89' transform='rotate(240 42 30)'/><rect x='41.2' y='18' width='1.6' height='4' fill='#1d4e89' transform='rotate(270 42 30)'/><rect x='41.2' y='18' width='1.6' height='4' fill='#1d4e89' transform='rotate(300 42 30)'/><rect x='41.2' y='18' width='1.6' height='4' fill='#1d4e89' transform='rotate(330 42 30)'/><circle cx='42' cy='30' r='2.4' fill='#cfd6da'/><rect x='38' y='9' width='8' height='12' rx='1' fill='#141618'/></svg>",
  },
  {
    id: 'pro-yf-s201',
    label: "YF-S201 Water Flow Sensor",
    description:
      "YF-S201 water flow sensor: 7.5 pulses per second per litre per minute for an interrupt to count - available in the online editor",
    category: 'sensors',
    thumbnailSvg:
      "<svg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 60 60'><rect x='4' y='22' width='52' height='14' rx='2' fill='#1d1d20'/><rect x='2' y='20' width='7' height='18' rx='1.5' fill='#c9a23a'/><rect x='51' y='20' width='7' height='18' rx='1.5' fill='#c9a23a'/><circle cx='30' cy='29' r='10' fill='#202024' stroke='#000' stroke-width='0.8'/><text x='30' y='31' font-family='monospace' font-size='4.6' font-weight='600' fill='#e6e6e6' text-anchor='middle'>S201</text><path d='M26 39 L24 54' stroke='#d22' stroke-width='1.6'/><path d='M30 39 L30 54' stroke='#111' stroke-width='1.6'/><path d='M34 39 L36 54' stroke='#e6c51a' stroke-width='1.6'/></svg>",
  },
  {
    id: 'pro-yf-s402c',
    label: "YF-S402C Water Flow Sensor",
    description:
      "YF-S402C small-pipe flow sensor: 23 pulses per second per litre per minute - available in the online editor",
    category: 'sensors',
    thumbnailSvg:
      "<svg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 60 60'><rect x='4' y='25' width='52' height='9' rx='2' fill='#2a2a2e'/><rect x='2' y='23' width='7' height='13' rx='1.5' fill='#c9a23a'/><rect x='51' y='23' width='7' height='13' rx='1.5' fill='#c9a23a'/><circle cx='30' cy='29' r='9' fill='#202024' stroke='#000' stroke-width='0.8'/><text x='30' y='31' font-family='monospace' font-size='4' font-weight='600' fill='#e6e6e6' text-anchor='middle'>S402C</text><path d='M26 38 L24 54' stroke='#d22' stroke-width='1.6'/><path d='M30 38 L30 54' stroke='#111' stroke-width='1.6'/><path d='M34 38 L36 54' stroke='#e6c51a' stroke-width='1.6'/></svg>",
  },
  {
    id: 'pro-24c01',
    label: "24C01 I2C EEPROM (128 bytes)",
    description:
      "24C01 (AT24C01): 1 Kbit (128 bytes) serial EEPROM on I2C at 0x50 (A0-A2 select 0x50-0x57) - available in the online editor",
    category: 'other',
    thumbnailSvg:
      "<svg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 60 60'><rect x='9.0' y='12' width='2.4' height='7' fill='#b9c0c6'/><rect x='9.0' y='41' width='2.4' height='7' fill='#b9c0c6'/><rect x='23.0' y='12' width='2.4' height='7' fill='#b9c0c6'/><rect x='23.0' y='41' width='2.4' height='7' fill='#b9c0c6'/><rect x='37.0' y='12' width='2.4' height='7' fill='#b9c0c6'/><rect x='37.0' y='41' width='2.4' height='7' fill='#b9c0c6'/><rect x='51.0' y='12' width='2.4' height='7' fill='#b9c0c6'/><rect x='51.0' y='41' width='2.4' height='7' fill='#b9c0c6'/><rect x='6' y='18' width='48' height='24' rx='2' fill='#1b1b1e' stroke='#08080a' stroke-width='1'/><path d='M6 26 A4 4 0 0 1 6 34' fill='#2c2c30'/><text x='31' y='33' font-family='monospace' font-size='7' font-weight='600' fill='#e6e6e6' text-anchor='middle'>24C01</text></svg>",
  },
  {
    id: 'pro-24lc256',
    label: "24LC256 I2C EEPROM (32 KB)",
    description:
      "Microchip 24LC256: 32 KB serial EEPROM on I2C at 0x50 (A0-A2 select 0x50-0x57) - available in the online editor",
    category: 'other',
    thumbnailSvg:
      "<svg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 60 60'><rect x='9.0' y='12' width='2.4' height='7' fill='#b9c0c6'/><rect x='9.0' y='41' width='2.4' height='7' fill='#b9c0c6'/><rect x='23.0' y='12' width='2.4' height='7' fill='#b9c0c6'/><rect x='23.0' y='41' width='2.4' height='7' fill='#b9c0c6'/><rect x='37.0' y='12' width='2.4' height='7' fill='#b9c0c6'/><rect x='37.0' y='41' width='2.4' height='7' fill='#b9c0c6'/><rect x='51.0' y='12' width='2.4' height='7' fill='#b9c0c6'/><rect x='51.0' y='41' width='2.4' height='7' fill='#b9c0c6'/><rect x='6' y='18' width='48' height='24' rx='2' fill='#1b1b1e' stroke='#08080a' stroke-width='1'/><path d='M6 26 A4 4 0 0 1 6 34' fill='#2c2c30'/><text x='31' y='33' font-family='monospace' font-size='6' font-weight='600' fill='#e6e6e6' text-anchor='middle'>24LC256</text></svg>",
  },
  {
    id: 'pro-6n137',
    label: "6N137 High-Speed Optocoupler",
    description:
      "6N137 high-speed optocoupler with a logic output: VO goes LOW while the input LED (ANODE HIGH, CATHODE LOW through its resistor) is on and VE is HIGH or open - available in the online editor",
    category: 'analog',
    thumbnailSvg:
      "<svg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 60 60'><rect x='9.0' y='12' width='2.4' height='7' fill='#b9c0c6'/><rect x='9.0' y='41' width='2.4' height='7' fill='#b9c0c6'/><rect x='23.0' y='12' width='2.4' height='7' fill='#b9c0c6'/><rect x='23.0' y='41' width='2.4' height='7' fill='#b9c0c6'/><rect x='37.0' y='12' width='2.4' height='7' fill='#b9c0c6'/><rect x='37.0' y='41' width='2.4' height='7' fill='#b9c0c6'/><rect x='51.0' y='12' width='2.4' height='7' fill='#b9c0c6'/><rect x='51.0' y='41' width='2.4' height='7' fill='#b9c0c6'/><rect x='6' y='18' width='48' height='24' rx='2' fill='#1b1b1e' stroke='#08080a' stroke-width='1'/><path d='M6 26 A4 4 0 0 1 6 34' fill='#2c2c30'/><text x='31' y='33' font-family='monospace' font-size='7' font-weight='600' fill='#e6e6e6' text-anchor='middle'>6N137</text></svg>",
  },
  {
    id: 'pro-74hc138',
    label: "74HC138 3-to-8 Decoder",
    description:
      "74HC138 3-to-8 line decoder with active-LOW outputs: address A0-A2 pulls one of Y0-Y7 LOW while E1 and E2 are LOW and E3 HIGH; otherwise all eight are HIGH - available in the online editor",
    category: 'logic',
    thumbnailSvg:
      "<svg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 60 60'><rect x='9.0' y='12' width='2.4' height='7' fill='#b9c0c6'/><rect x='9.0' y='41' width='2.4' height='7' fill='#b9c0c6'/><rect x='15.0' y='12' width='2.4' height='7' fill='#b9c0c6'/><rect x='15.0' y='41' width='2.4' height='7' fill='#b9c0c6'/><rect x='21.0' y='12' width='2.4' height='7' fill='#b9c0c6'/><rect x='21.0' y='41' width='2.4' height='7' fill='#b9c0c6'/><rect x='27.0' y='12' width='2.4' height='7' fill='#b9c0c6'/><rect x='27.0' y='41' width='2.4' height='7' fill='#b9c0c6'/><rect x='33.0' y='12' width='2.4' height='7' fill='#b9c0c6'/><rect x='33.0' y='41' width='2.4' height='7' fill='#b9c0c6'/><rect x='39.0' y='12' width='2.4' height='7' fill='#b9c0c6'/><rect x='39.0' y='41' width='2.4' height='7' fill='#b9c0c6'/><rect x='45.0' y='12' width='2.4' height='7' fill='#b9c0c6'/><rect x='45.0' y='41' width='2.4' height='7' fill='#b9c0c6'/><rect x='51.0' y='12' width='2.4' height='7' fill='#b9c0c6'/><rect x='51.0' y='41' width='2.4' height='7' fill='#b9c0c6'/><rect x='6' y='18' width='48' height='24' rx='2' fill='#1b1b1e' stroke='#08080a' stroke-width='1'/><path d='M6 26 A4 4 0 0 1 6 34' fill='#2c2c30'/><text x='31' y='33' font-family='monospace' font-size='8' font-weight='600' fill='#e6e6e6' text-anchor='middle'>138</text></svg>",
  },
  {
    id: 'pro-74hc165',
    label: "74HC165 Shift Register (parallel in, serial out)",
    description:
      "74HC165 8-bit parallel-in, serial-out shift register: read eight buttons or switches on three pins - available in the online editor",
    category: 'logic',
    thumbnailSvg:
      "<svg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 60 60'><rect x='9.0' y='12' width='2.4' height='7' fill='#b9c0c6'/><rect x='9.0' y='41' width='2.4' height='7' fill='#b9c0c6'/><rect x='15.0' y='12' width='2.4' height='7' fill='#b9c0c6'/><rect x='15.0' y='41' width='2.4' height='7' fill='#b9c0c6'/><rect x='21.0' y='12' width='2.4' height='7' fill='#b9c0c6'/><rect x='21.0' y='41' width='2.4' height='7' fill='#b9c0c6'/><rect x='27.0' y='12' width='2.4' height='7' fill='#b9c0c6'/><rect x='27.0' y='41' width='2.4' height='7' fill='#b9c0c6'/><rect x='33.0' y='12' width='2.4' height='7' fill='#b9c0c6'/><rect x='33.0' y='41' width='2.4' height='7' fill='#b9c0c6'/><rect x='39.0' y='12' width='2.4' height='7' fill='#b9c0c6'/><rect x='39.0' y='41' width='2.4' height='7' fill='#b9c0c6'/><rect x='45.0' y='12' width='2.4' height='7' fill='#b9c0c6'/><rect x='45.0' y='41' width='2.4' height='7' fill='#b9c0c6'/><rect x='51.0' y='12' width='2.4' height='7' fill='#b9c0c6'/><rect x='51.0' y='41' width='2.4' height='7' fill='#b9c0c6'/><rect x='6' y='18' width='48' height='24' rx='2' fill='#1b1b1e' stroke='#08080a' stroke-width='1'/><path d='M6 26 A4 4 0 0 1 6 34' fill='#2c2c30'/><text x='31' y='33' font-family='monospace' font-size='8' font-weight='600' fill='#e6e6e6' text-anchor='middle'>165</text></svg>",
  },
  {
    id: 'pro-74hct125',
    label: "74HCT125 Quad Buffer (3-state)",
    description:
      "74HCT125 four buffers with three-state outputs: nY follows nA while nOE is LOW and is released (high impedance) while nOE is HIGH - available in the online editor",
    category: 'logic',
    thumbnailSvg:
      "<svg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 60 60'><rect x='9.0' y='12' width='2.4' height='7' fill='#b9c0c6'/><rect x='9.0' y='41' width='2.4' height='7' fill='#b9c0c6'/><rect x='16.0' y='12' width='2.4' height='7' fill='#b9c0c6'/><rect x='16.0' y='41' width='2.4' height='7' fill='#b9c0c6'/><rect x='23.0' y='12' width='2.4' height='7' fill='#b9c0c6'/><rect x='23.0' y='41' width='2.4' height='7' fill='#b9c0c6'/><rect x='30.0' y='12' width='2.4' height='7' fill='#b9c0c6'/><rect x='30.0' y='41' width='2.4' height='7' fill='#b9c0c6'/><rect x='37.0' y='12' width='2.4' height='7' fill='#b9c0c6'/><rect x='37.0' y='41' width='2.4' height='7' fill='#b9c0c6'/><rect x='44.0' y='12' width='2.4' height='7' fill='#b9c0c6'/><rect x='44.0' y='41' width='2.4' height='7' fill='#b9c0c6'/><rect x='51.0' y='12' width='2.4' height='7' fill='#b9c0c6'/><rect x='51.0' y='41' width='2.4' height='7' fill='#b9c0c6'/><rect x='6' y='18' width='48' height='24' rx='2' fill='#1b1b1e' stroke='#08080a' stroke-width='1'/><path d='M6 26 A4 4 0 0 1 6 34' fill='#2c2c30'/><text x='31' y='33' font-family='monospace' font-size='7' font-weight='600' fill='#e6e6e6' text-anchor='middle'>HCT125</text></svg>",
  },
  {
    id: 'pro-74ls47',
    label: "74LS47 BCD to 7-Segment Decoder (common anode)",
    description:
      "74LS47 BCD-to-7-segment decoder and driver for common-anode displays: open-collector outputs a-g, active LOW, sink the lit segments - available in the online editor",
    category: 'logic',
    thumbnailSvg:
      "<svg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 60 60'><rect x='9.0' y='12' width='2.4' height='7' fill='#b9c0c6'/><rect x='9.0' y='41' width='2.4' height='7' fill='#b9c0c6'/><rect x='15.0' y='12' width='2.4' height='7' fill='#b9c0c6'/><rect x='15.0' y='41' width='2.4' height='7' fill='#b9c0c6'/><rect x='21.0' y='12' width='2.4' height='7' fill='#b9c0c6'/><rect x='21.0' y='41' width='2.4' height='7' fill='#b9c0c6'/><rect x='27.0' y='12' width='2.4' height='7' fill='#b9c0c6'/><rect x='27.0' y='41' width='2.4' height='7' fill='#b9c0c6'/><rect x='33.0' y='12' width='2.4' height='7' fill='#b9c0c6'/><rect x='33.0' y='41' width='2.4' height='7' fill='#b9c0c6'/><rect x='39.0' y='12' width='2.4' height='7' fill='#b9c0c6'/><rect x='39.0' y='41' width='2.4' height='7' fill='#b9c0c6'/><rect x='45.0' y='12' width='2.4' height='7' fill='#b9c0c6'/><rect x='45.0' y='41' width='2.4' height='7' fill='#b9c0c6'/><rect x='51.0' y='12' width='2.4' height='7' fill='#b9c0c6'/><rect x='51.0' y='41' width='2.4' height='7' fill='#b9c0c6'/><rect x='6' y='18' width='48' height='24' rx='2' fill='#1b1b1e' stroke='#08080a' stroke-width='1'/><path d='M6 26 A4 4 0 0 1 6 34' fill='#2c2c30'/><text x='31' y='33' font-family='monospace' font-size='7' font-weight='600' fill='#e6e6e6' text-anchor='middle'>74LS47</text></svg>",
  },
  {
    id: 'pro-battery-12v',
    label: "12V Battery (SLA)",
    description:
      "A 12 V sealed lead-acid battery for alarm, solar and robot-base projects - available in the online editor",
    category: 'analog',
    thumbnailSvg:
      "<svg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 60 60'><rect x='16' y='8' width='9' height='8' fill='#c0392b'/><rect x='35' y='8' width='9' height='8' fill='#8d959b'/><rect x='3' y='14' width='54' height='42' rx='3' fill='#202326'/><rect x='8' y='24' width='44' height='12' rx='2' fill='#e3b505'/><text x='30' y='33' font-family='monospace' font-size='8' font-weight='700' fill='#1a1d21' text-anchor='middle'>SLA</text><text x='30' y='50' font-family='monospace' font-size='8' font-weight='700' fill='#ffe08a' text-anchor='middle'>12V</text></svg>",
  },
  {
    id: 'pro-battery-18650',
    label: "18650 Li-ion Cell 3.7V",
    description:
      "One 18650 Li-ion cell in its holder, 3.7 V behind its internal resistance - available in the online editor",
    category: 'analog',
    thumbnailSvg:
      "<svg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 60 60'><path d='M21 4 L21 16' stroke='#d63a2f' stroke-width='2.4'/><path d='M39 4 L39 16' stroke='#20262c' stroke-width='2.4'/><circle cx='21' cy='4' r='2.4' fill='#c9a23a'/><circle cx='39' cy='4' r='2.4' fill='#c9a23a'/><rect x='4' y='15' width='52' height='40' rx='3' fill='#1d1f22'/><rect x='9' y='22' width='40' height='18' rx='5' fill='#2f8f5b'/><rect x='49' y='27' width='4' height='8' rx='1' fill='#b9c0c6'/><text x='29' y='34' font-family='monospace' font-size='7' font-weight='700' fill='#f4f7fb' text-anchor='middle'>18650</text><text x='30' y='51' font-family='monospace' font-size='8' font-weight='700' fill='#ffe08a' text-anchor='middle'>3.7V</text></svg>",
  },
  {
    id: 'pro-battery-2s',
    label: "2S Li-ion Pack 7.4V",
    description:
      "Two Li-ion cells in series, the 7.4 V pack of robot cars and motor drivers - available in the online editor",
    category: 'analog',
    thumbnailSvg:
      "<svg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 60 60'><path d='M21 4 L21 16' stroke='#d63a2f' stroke-width='2.4'/><path d='M39 4 L39 16' stroke='#20262c' stroke-width='2.4'/><circle cx='21' cy='4' r='2.4' fill='#c9a23a'/><circle cx='39' cy='4' r='2.4' fill='#c9a23a'/><rect x='4' y='15' width='52' height='40' rx='3' fill='#1d1f22'/><rect x='8' y='19' width='42' height='10' rx='4' fill='#2f6fb8'/><rect x='10' y='32' width='42' height='10' rx='4' fill='#2f6fb8'/><text x='30' y='52' font-family='monospace' font-size='8' font-weight='700' fill='#ffe08a' text-anchor='middle'>7.4V</text></svg>",
  },
  {
    id: 'pro-battery-3s',
    label: "3S Li-ion Pack 11.1V",
    description:
      "Three Li-ion cells in series, the 11.1 V pack for 12 V motors and LED strips - available in the online editor",
    category: 'analog',
    thumbnailSvg:
      "<svg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 60 60'><path d='M21 4 L21 16' stroke='#d63a2f' stroke-width='2.4'/><path d='M39 4 L39 16' stroke='#20262c' stroke-width='2.4'/><circle cx='21' cy='4' r='2.4' fill='#c9a23a'/><circle cx='39' cy='4' r='2.4' fill='#c9a23a'/><rect x='4' y='15' width='52' height='40' rx='5' fill='#1e5aa8' stroke='#123a6e'/><rect x='9' y='24' width='42' height='12' rx='2' fill='#f2f4f7'/><text x='30' y='33' font-family='monospace' font-size='8' font-weight='700' fill='#1a1d21' text-anchor='middle'>3S</text><text x='30' y='50' font-family='monospace' font-size='8' font-weight='700' fill='#ffe08a' text-anchor='middle'>11.1V</text></svg>",
  },
  {
    id: 'pro-battery-lipo-3v7',
    label: "LiPo Battery 1S 3.7V",
    description:
      "The 1S LiPo pouch cell of ESP32 and XIAO projects, 3.7 V behind its internal resistance - available in the online editor",
    category: 'analog',
    thumbnailSvg:
      "<svg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 60 60'><path d='M21 4 L21 16' stroke='#d63a2f' stroke-width='2.4'/><path d='M39 4 L39 16' stroke='#20262c' stroke-width='2.4'/><circle cx='21' cy='4' r='2.4' fill='#c9a23a'/><circle cx='39' cy='4' r='2.4' fill='#c9a23a'/><rect x='6' y='15' width='48' height='40' rx='3' fill='#c9ccd1' stroke='#8f949b'/><rect x='11' y='23' width='38' height='26' rx='2' fill='#1f6fb2'/><text x='30' y='34' font-family='monospace' font-size='8' font-weight='700' fill='#f4f7fb' text-anchor='middle'>LiPo</text><text x='30' y='44' font-family='monospace' font-size='8' font-weight='700' fill='#ffe08a' text-anchor='middle'>3.7V</text></svg>",
  },
  {
    id: 'pro-battery',
    label: "Battery Pack (set voltage)",
    description:
      "A battery with the voltage you set, sagging under load by its internal resistance, and known to the circuit check - available in the online editor",
    category: 'analog',
    thumbnailSvg:
      "<svg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 60 60'><path d='M21 4 L21 16' stroke='#d63a2f' stroke-width='2.4'/><path d='M39 4 L39 16' stroke='#20262c' stroke-width='2.4'/><circle cx='21' cy='4' r='2.4' fill='#c9a23a'/><circle cx='39' cy='4' r='2.4' fill='#c9a23a'/><rect x='6' y='15' width='48' height='40' rx='4' fill='#2d3a4a' stroke='#18212c'/><path d='M25 22 L25 34 M29 25 L29 31 M33 22 L33 34 M37 25 L37 31' stroke='#dfe7f0' stroke-width='1.6'/><text x='30' y='48' font-family='monospace' font-size='8' font-weight='700' fill='#ffe08a' text-anchor='middle'>V=?</text></svg>",
  },
  {
    id: 'pro-buck',
    label: "Buck Converter (LM2596 DC-DC Step-Down)",
    description:
      "An LM2596 step-down module: 12 V in, 5 V out at up to 3 A, drawing only the power it delivers - available in the online editor",
    category: 'analog',
    thumbnailSvg:
      "<svg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 60 60'><rect x='2' y='12' width='56' height='36' rx='3' fill='#1f5fa8' stroke='#123e72'/><circle cx='7' cy='18' r='2.6' fill='#c9a23a'/><circle cx='7' cy='42' r='2.6' fill='#c9a23a'/><circle cx='53' cy='18' r='2.6' fill='#c9a23a'/><circle cx='53' cy='42' r='2.6' fill='#c9a23a'/><rect x='17' y='16' width='14' height='14' rx='2' fill='#2a2a2e'/><circle cx='24' cy='23' r='4.5' fill='#3a3a40'/><rect x='34' y='17' width='12' height='10' rx='1' fill='#17171a'/><rect x='14' y='33' width='8' height='8' rx='1' fill='#2e6fe0'/><circle cx='18' cy='37' r='2' fill='#d4b257'/><rect x='25' y='33' width='24' height='9' rx='1' fill='#0b1a12'/><text x='37' y='40' font-family='monospace' font-size='7' font-weight='700' fill='#7dffb0' text-anchor='middle'>5.00</text></svg>",
  },
  {
    id: 'pro-cd4017',
    label: "CD4017 Decade Counter",
    description:
      "CD4017 decade counter with ten decoded outputs: each rising CLK edge moves the single HIGH output from Q0 to Q9 and back - available in the online editor",
    category: 'logic',
    thumbnailSvg:
      "<svg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 60 60'><rect x='9.0' y='12' width='2.4' height='7' fill='#b9c0c6'/><rect x='9.0' y='41' width='2.4' height='7' fill='#b9c0c6'/><rect x='15.0' y='12' width='2.4' height='7' fill='#b9c0c6'/><rect x='15.0' y='41' width='2.4' height='7' fill='#b9c0c6'/><rect x='21.0' y='12' width='2.4' height='7' fill='#b9c0c6'/><rect x='21.0' y='41' width='2.4' height='7' fill='#b9c0c6'/><rect x='27.0' y='12' width='2.4' height='7' fill='#b9c0c6'/><rect x='27.0' y='41' width='2.4' height='7' fill='#b9c0c6'/><rect x='33.0' y='12' width='2.4' height='7' fill='#b9c0c6'/><rect x='33.0' y='41' width='2.4' height='7' fill='#b9c0c6'/><rect x='39.0' y='12' width='2.4' height='7' fill='#b9c0c6'/><rect x='39.0' y='41' width='2.4' height='7' fill='#b9c0c6'/><rect x='45.0' y='12' width='2.4' height='7' fill='#b9c0c6'/><rect x='45.0' y='41' width='2.4' height='7' fill='#b9c0c6'/><rect x='51.0' y='12' width='2.4' height='7' fill='#b9c0c6'/><rect x='51.0' y='41' width='2.4' height='7' fill='#b9c0c6'/><rect x='6' y='18' width='48' height='24' rx='2' fill='#1b1b1e' stroke='#08080a' stroke-width='1'/><path d='M6 26 A4 4 0 0 1 6 34' fill='#2c2c30'/><text x='31' y='33' font-family='monospace' font-size='8' font-weight='600' fill='#e6e6e6' text-anchor='middle'>4017</text></svg>",
  },
  {
    id: 'pro-cd4094',
    label: "CD4094 Shift Register (shift and store)",
    description:
      "CD4094 8-stage shift-and-store register with three-state outputs: shiftOut() or SPI clocks bits in on CLK, STR HIGH passes them to Q1-Q8 (MSB on Q8), OE HIGH drives the outputs - available in the online editor",
    category: 'logic',
    thumbnailSvg:
      "<svg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 60 60'><rect x='9.0' y='12' width='2.4' height='7' fill='#b9c0c6'/><rect x='9.0' y='41' width='2.4' height='7' fill='#b9c0c6'/><rect x='15.0' y='12' width='2.4' height='7' fill='#b9c0c6'/><rect x='15.0' y='41' width='2.4' height='7' fill='#b9c0c6'/><rect x='21.0' y='12' width='2.4' height='7' fill='#b9c0c6'/><rect x='21.0' y='41' width='2.4' height='7' fill='#b9c0c6'/><rect x='27.0' y='12' width='2.4' height='7' fill='#b9c0c6'/><rect x='27.0' y='41' width='2.4' height='7' fill='#b9c0c6'/><rect x='33.0' y='12' width='2.4' height='7' fill='#b9c0c6'/><rect x='33.0' y='41' width='2.4' height='7' fill='#b9c0c6'/><rect x='39.0' y='12' width='2.4' height='7' fill='#b9c0c6'/><rect x='39.0' y='41' width='2.4' height='7' fill='#b9c0c6'/><rect x='45.0' y='12' width='2.4' height='7' fill='#b9c0c6'/><rect x='45.0' y='41' width='2.4' height='7' fill='#b9c0c6'/><rect x='51.0' y='12' width='2.4' height='7' fill='#b9c0c6'/><rect x='51.0' y='41' width='2.4' height='7' fill='#b9c0c6'/><rect x='6' y='18' width='48' height='24' rx='2' fill='#1b1b1e' stroke='#08080a' stroke-width='1'/><path d='M6 26 A4 4 0 0 1 6 34' fill='#2c2c30'/><text x='31' y='33' font-family='monospace' font-size='8' font-weight='600' fill='#e6e6e6' text-anchor='middle'>4094</text></svg>",
  },
  {
    id: 'pro-cd4511',
    label: "CD4511 BCD to 7-Segment Decoder",
    description:
      "CD4511 BCD-to-7-segment latch, decoder and driver for common-cathode displays - available in the online editor",
    category: 'logic',
    thumbnailSvg:
      "<svg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 60 60'><rect x='9.0' y='12' width='2.4' height='7' fill='#b9c0c6'/><rect x='9.0' y='41' width='2.4' height='7' fill='#b9c0c6'/><rect x='15.0' y='12' width='2.4' height='7' fill='#b9c0c6'/><rect x='15.0' y='41' width='2.4' height='7' fill='#b9c0c6'/><rect x='21.0' y='12' width='2.4' height='7' fill='#b9c0c6'/><rect x='21.0' y='41' width='2.4' height='7' fill='#b9c0c6'/><rect x='27.0' y='12' width='2.4' height='7' fill='#b9c0c6'/><rect x='27.0' y='41' width='2.4' height='7' fill='#b9c0c6'/><rect x='33.0' y='12' width='2.4' height='7' fill='#b9c0c6'/><rect x='33.0' y='41' width='2.4' height='7' fill='#b9c0c6'/><rect x='39.0' y='12' width='2.4' height='7' fill='#b9c0c6'/><rect x='39.0' y='41' width='2.4' height='7' fill='#b9c0c6'/><rect x='45.0' y='12' width='2.4' height='7' fill='#b9c0c6'/><rect x='45.0' y='41' width='2.4' height='7' fill='#b9c0c6'/><rect x='51.0' y='12' width='2.4' height='7' fill='#b9c0c6'/><rect x='51.0' y='41' width='2.4' height='7' fill='#b9c0c6'/><rect x='6' y='18' width='48' height='24' rx='2' fill='#1b1b1e' stroke='#08080a' stroke-width='1'/><path d='M6 26 A4 4 0 0 1 6 34' fill='#2c2c30'/><text x='31' y='33' font-family='monospace' font-size='8' font-weight='600' fill='#e6e6e6' text-anchor='middle'>4511</text></svg>",
  },
  {
    id: 'pro-emergency-stop',
    label: "Emergency Stop Button",
    description:
      "A latching mushroom-head emergency stop with one NC and one NO contact, wired the fail-safe way: pressed or a cut wire reads as stop - available in the online editor",
    category: 'input',
    thumbnailSvg:
      "<svg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 60 60'><rect x='6' y='6' width='48' height='48' rx='6' fill='#f2c200' stroke='#a88600' stroke-width='1.2'/><circle cx='30' cy='30' r='21' fill='#ffd21a' stroke='#a88600' stroke-width='0.8'/><circle cx='30' cy='30' r='17.5' fill='#2a2a2a'/><circle cx='30' cy='30' r='16' fill='none' stroke='#2fb34a' stroke-width='2'/><circle cx='31' cy='31.8' r='14' fill='#000' opacity='0.28'/><circle cx='30' cy='30' r='14' fill='#c4161c' stroke='#7a0c10' stroke-width='1'/><circle cx='26.5' cy='26' r='6' fill='#e8454a' opacity='0.55'/></svg>",
  },
  {
    id: 'pro-oled-128x32',
    label: "SSD1306 OLED 0.91 inch 128x32 (I2C)",
    description:
      "The 0.91 inch 128x32 SSD1306 OLED on its long 4-pin I2C module, drawn by Adafruit_SSD1306, U8g2 and MicroPython as on the bench - available in the online editor",
    category: 'displays',
    thumbnailSvg:
      "<svg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 60 60'><rect x='2' y='18' width='56' height='24' rx='2' fill='#025caf' stroke='#be9b72' stroke-width='0.6'/><circle cx='6' cy='23.5' r='1.5' fill='#9d9d9a'/><circle cx='6' cy='28' r='1.5' fill='#9d9d9a'/><circle cx='6' cy='32.5' r='1.5' fill='#9d9d9a'/><circle cx='6' cy='37' r='1.5' fill='#9d9d9a'/><rect x='11' y='19' width='45' height='22' rx='1' fill='#0c0e13' stroke='#3a3f4a' stroke-width='0.5'/><rect x='15' y='25' width='37' height='10' fill='#05070a'/><rect x='17' y='27' width='16' height='2.5' rx='0.5' fill='#c8e6ff'/><rect x='17' y='31' width='26' height='2' rx='0.5' fill='#c8e6ff'/></svg>",
  },
  {
    id: 'pro-oled-72x40',
    label: "SSD1306 OLED 0.42 inch 72x40 (I2C)",
    description:
      "The tiny 0.42 inch 72x40 SSD1306 OLED on a 4-pin I2C module, with the 28-column window U8g2's 72X40_ER driver writes - available in the online editor",
    category: 'displays',
    thumbnailSvg:
      "<svg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 60 60'><rect x='12' y='8' width='36' height='44' rx='2.5' fill='#025caf' stroke='#be9b72' stroke-width='0.6'/><circle cx='22.5' cy='13' r='1.8' fill='#9d9d9a'/><circle cx='27.5' cy='13' r='1.8' fill='#9d9d9a'/><circle cx='32.5' cy='13' r='1.8' fill='#9d9d9a'/><circle cx='37.5' cy='13' r='1.8' fill='#9d9d9a'/><rect x='15' y='21' width='30' height='24' rx='1' fill='#0c0e13' stroke='#3a3f4a' stroke-width='0.5'/><rect x='18' y='26' width='24' height='13' fill='#05070a'/><rect x='20' y='28' width='12' height='2.5' rx='0.5' fill='#c8e6ff'/><rect x='20' y='33' width='18' height='2' rx='0.5' fill='#c8e6ff'/></svg>",
  },
  {
    id: 'pro-rotary-selector',
    label: "Rotary Selector Switch (1P12T)",
    description:
      "A 1-pole, 12-throw rotary selector with an adjustable stop, read with one pin per position or a resistor ladder into one analog pin - available in the online editor",
    category: 'input',
    thumbnailSvg:
      "<svg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 60 60'><rect x='5' y='5' width='50' height='50' rx='5' fill='#2b2e33' stroke='#16181b' stroke-width='1'/><line x1='15.5' y1='27.1' x2='11.6' y2='26.1' stroke='#aeb4bb' stroke-width='1.6' stroke-linecap='round'/><line x1='19.4' y1='20.4' x2='16.6' y2='17.6' stroke='#ffcf33' stroke-width='1.6' stroke-linecap='round'/><line x1='26.1' y1='16.5' x2='25.1' y2='12.6' stroke='#aeb4bb' stroke-width='1.6' stroke-linecap='round'/><line x1='33.9' y1='16.5' x2='34.9' y2='12.6' stroke='#aeb4bb' stroke-width='1.6' stroke-linecap='round'/><line x1='40.6' y1='20.4' x2='43.4' y2='17.6' stroke='#aeb4bb' stroke-width='1.6' stroke-linecap='round'/><line x1='44.5' y1='27.1' x2='48.4' y2='26.1' stroke='#aeb4bb' stroke-width='1.6' stroke-linecap='round'/><circle cx='30.8' cy='32.2' r='12' fill='#000' opacity='0.3'/><g transform='rotate(-45 30 31)'><circle cx='30' cy='31' r='12' fill='#1b1c1f' stroke='#0b0c0d' stroke-width='1'/><rect x='27.8' y='20' width='4.4' height='22' rx='2' fill='#33363b'/><line x1='30' y1='21.5' x2='30' y2='27' stroke='#f4f4f4' stroke-width='2' stroke-linecap='round'/></g><g fill='#b9c0c6'><rect x='9.4' y='51' width='1.4' height='6'/><rect x='12.9' y='51' width='1.4' height='6'/><rect x='16.4' y='51' width='1.4' height='6'/><rect x='19.9' y='51' width='1.4' height='6'/><rect x='23.4' y='51' width='1.4' height='6'/><rect x='26.9' y='51' width='1.4' height='6'/><rect x='30.4' y='51' width='1.4' height='6'/><rect x='33.9' y='51' width='1.4' height='6'/><rect x='37.4' y='51' width='1.4' height='6'/><rect x='40.9' y='51' width='1.4' height='6'/><rect x='44.4' y='51' width='1.4' height='6'/><rect x='47.9' y='51' width='1.4' height='6'/><rect x='51.4' y='51' width='1.4' height='6'/></g></svg>",
  },
  {
    id: 'pro-nrf24l01',
    label: 'nRF24L01+ 2.4 GHz Radio Module',
    description:
      'Two boards, each with its own module, exchange packets with the RF24 library - available in the online editor',
    category: 'communication',
    thumbnailSvg:
      "<svg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 60 60'><rect x='4' y='16' width='52' height='28' rx='2' fill='#17181b' stroke='#07070a' stroke-width='1'/><rect x='6' y='19' width='10' height='22' rx='1' fill='#0c0c0e'/><circle cx='8.7' cy='22' r='1.5' fill='#d9b24a'/><circle cx='13.3' cy='22' r='1.5' fill='#d9b24a'/><circle cx='8.7' cy='27.5' r='1.5' fill='#d9b24a'/><circle cx='13.3' cy='27.5' r='1.5' fill='#d9b24a'/><circle cx='8.7' cy='33' r='1.5' fill='#d9b24a'/><circle cx='13.3' cy='33' r='1.5' fill='#d9b24a'/><circle cx='8.7' cy='38.5' r='1.5' fill='#d9b24a'/><circle cx='13.3' cy='38.5' r='1.5' fill='#d9b24a'/><rect x='22' y='25' width='10' height='10' rx='1' fill='#2a2b30' stroke='#0a0a0c' stroke-width='0.6'/><rect x='21' y='18.5' width='11' height='4' rx='2' fill='#c4c9cd'/><path d='M35 36 H39 V21 H43 V33 H47 V21 H51 V33 H53.5 V21' fill='none' stroke='#d9b24a' stroke-width='1.4'/><text x='27' y='41.5' font-family='monospace' font-size='3.6' font-weight='600' fill='#e6e6e6' text-anchor='middle'>nRF24</text></svg>",
  },
  {
    id: 'pro-esc',
    label: 'Brushless ESC with Motor',
    description:
      'A hobby ESC with its outrunner motor and propeller: arms, then follows writeMicroseconds as a throttle - available in the online editor',
    category: 'motors',
    thumbnailSvg:
      "<svg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 60 60'><path d='M2 24 H8' stroke='#c0392b' stroke-width='2' stroke-linecap='round'/><path d='M2 29 H8' stroke='#22262a' stroke-width='2' stroke-linecap='round'/><path d='M2 36 H8' stroke='#e8a21c' stroke-width='1.2' stroke-linecap='round'/><rect x='7' y='19' width='22' height='22' rx='2.5' fill='#1f5fa8' stroke='#143f72' stroke-width='1'/><rect x='10' y='25' width='16' height='10' rx='1' fill='#f1c232' stroke='#b8901a' stroke-width='0.5'/><text x='18' y='32.4' font-family='monospace' font-size='5.4' font-weight='700' fill='#1b2545' text-anchor='middle'>ESC</text><path d='M29 27 C33 27 33 28 36 28.6' stroke='#d8a31a' stroke-width='1.2' fill='none'/><path d='M29 30 H36' stroke='#22262a' stroke-width='1.2' fill='none'/><path d='M29 33 C33 33 33 32 36 31.4' stroke='#c0392b' stroke-width='1.2' fill='none'/><circle cx='43' cy='30' r='15.5' fill='#aeb9c2' opacity='0.28'/><circle cx='43' cy='30' r='7.5' fill='#30363b' stroke='#15181b' stroke-width='0.8'/><g transform='translate(43 30) rotate(-38)'><path d='M0 -1.6 C5 -3.4 11 -3 15.5 -0.6 C16 0.2 15.5 0.8 14.6 1 C10 1.8 5 2 0 1.6 Z' fill='#e8ecef' stroke='#8d979f' stroke-width='0.5'/><path d='M0 -1.6 C5 -3.4 11 -3 15.5 -0.6 C16 0.2 15.5 0.8 14.6 1 C10 1.8 5 2 0 1.6 Z' fill='#e8ecef' stroke='#8d979f' stroke-width='0.5' transform='rotate(180)'/></g><circle cx='43' cy='30' r='2.8' fill='#9aa4ac' stroke='#5d666c' stroke-width='0.5'/></svg>",
  },
];
