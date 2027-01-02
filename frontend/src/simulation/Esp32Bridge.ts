/**
 * Esp32Bridge
 *
 * Manages the WebSocket connection from the frontend to the backend
 * QEMU manager for one ESP32/ESP32-S3/ESP32-C3 board instance.
 *
 * Protocol (JSON frames):
 *   Frontend → Backend
 *     { type: 'start_esp32',        data: { board: BoardKind, firmware_b64?: string } }
 *     { type: 'stop_esp32' }
 *     { type: 'load_firmware',      data: { firmware_b64: string } }
 *     { type: 'esp32_serial_input', data: { bytes: number[], uart?: number } }
 *     { type: 'esp32_gpio_in',      data: { pin: number, state: 0 | 1 } }
 *     { type: 'esp32_adc_set',      data: { channel: number, millivolts: number } }
 *     { type: 'esp32_i2c_response', data: { addr: number, response: number } }
 *     { type: 'esp32_bus_map',       data: { spi?: BusMapEntry[], i2c?: I2cMapEntry[],
 *                                          uart?: UartMapEntry[], pulls?: PullEntry[] } }
 *     { type: 'esp32_bus_attrs',     data: { owner: string, attrs: Record<string, number> } }
 *     { type: 'esp32_sensor_attach', data: { sensor_type: string, pin: number, ... } }
 *     { type: 'esp32_sensor_update', data: { pin: number, ... } }
 *     { type: 'esp32_sensor_detach', data: { pin: number } }
 *     { type: 'esp32_chip_net',     data: { net: string, level: 0 | 1, ts: number } }
 *
 *   Backend → Frontend
 *     { type: 'serial_output', data: { data: string, uart?: number } }
 *     { type: 'gpio_change',   data: { pin: number, state: 0 | 1 } }
 *     { type: 'gpio_dir',      data: { pin: number, dir: 0 | 1 } }
 *     { type: 'gpio_pull',     data: { pin: number, pull: 0 | 1 | 2 } }  // 0=none 1=up 2=down
 *     { type: 'ledc_duty',     data: { channel: number, duty_pct: number } }
 *     { type: 'gpio_routing',  data: { gpio: number, signal_id: number } }
 *     { type: 'gpio_routing_clear', data: { gpio: number } }
 *     { type: 'ws2812_update', data: { channel: number, pin?: number,
 *                                        pixels: Array<{r,g,b}> | [r,g,b][] } }
 *     { type: 'i2c_event',        data: { addr: number, data: number } }
 *     { type: 'i2c_transaction',  data: { addr: number, data: number[], owner?: string } }
 *     { type: 'spi_event',        data: { bus: number, event: number } }
 *     { type: 'chip_net',      data: { net: string, level: 0 | 1, ts: number } }
 *     { type: 'system',        data: { event: string, ... } }
 *       event 'bus_blob': { owner, name, offset, data (base64) }, a span a
 *       hosted model wrote into its named storage (the card image)
 *     { type: 'error',         data: { message: string } }
 */

import type { BoardKind } from '../types/board';
import type { SerialLink } from '../store/serialWire';
import { MicroPythonSession, type MpyProgram } from './micropythonSession';
import type { Esp32MicroPythonTarget } from './Esp32MicroPythonLoader';
import { getProBoard } from '../lib/proBoardRegistry';
import { sensorRecordOwnsPin as recordOwnsPin } from './sensorModels';
import { withHostClock } from './parts/hostClock';
import type { LineSupport } from './line/LineHost';
import { recordPartGap } from './line/requestLine';
import { generateUUID } from '../utils/uuid';
import { relayWorkerChipEvent, workerChipsStarted } from './customChips/chipOutput';

/**
 * Map any ESP32-family board kind to the 3 base QEMU machine types understood
 * by the backend esp_qemu_manager.
 */
export function toQemuBoardType(kind: BoardKind): 'esp32' | 'esp32-s3' | 'esp32-c3' | 'esp32-c6' {
  // Overlay-registered boards carry their base chip in the registry.
  const proFam = getProBoard(kind)?.esp32Family;
  // Chips with NO QEMU machine anywhere (backend esp_qemu_manager knows
  // esp32/s3/c3 only; c6 is at least mapped): reaching this bridge means the
  // JS engine was skipped for a chip that has no other path — fail loudly
  // instead of booting the wrong machine and wedging on the first register.
  if (proFam === 'esp32-p4' || proFam === 'esp32-c5' || proFam === 'esp32-s31') {
    throw new Error(
      `${kind}: the ${proFam} has no QEMU machine - it runs only on its in-browser engine`,
    );
  }
  if (proFam) return proFam;
  if (kind === 'esp32-s3' || kind === 'xiao-esp32-s3' || kind === 'arduino-nano-esp32')
    return 'esp32-s3';
  if (kind === 'esp32-c3' || kind === 'xiao-esp32-c3' || kind === 'aitewinrobot-esp32c3-supermini')
    return 'esp32-c3';
  return 'esp32'; // esp32, esp32-devkit-c-v4, esp32-cam, wemos-lolin32-lite
}

/**
 * Upsert sensor records by `pin` — the one merge every bridge uses.
 *
 * Same kind on the same pin merges per FIELD. Two registration paths describe
 * one sensor knowing different halves: the part resolves its extra pins through
 * the wire walk, the store's pre-registration knows the component's properties.
 * Replacing the object let the coarser path silently drop `echo_pin`, and the
 * QEMU worker then fell back to TRIG+1 and pulsed a pin nobody was reading
 * (the 1k/2k2 divider report). Whoever writes last still wins per field.
 *
 * A DIFFERENT kind on the same pin replaces outright: a DHT22 swapped for an
 * HC-SR04 must not inherit a stale `echo_pin` that ownsSensorPin would then
 * keep guarding against the host.
 */
export function upsertSensorRecords(
  existing: ReadonlyArray<Record<string, unknown>>,
  incoming: ReadonlyArray<Record<string, unknown>>,
): Array<Record<string, unknown>> {
  const merged = existing.slice();
  for (const s of incoming) {
    const idx = merged.findIndex((e) => e['pin'] === s['pin']);
    if (idx < 0) merged.push(s);
    else
      merged[idx] = merged[idx]['sensor_type'] === s['sensor_type'] ? { ...merged[idx], ...s } : s;
  }
  return merged;
}

// The sensors whose model owns its line are declared once, in sensorModels.
// Re-exported here because this bridge is the import site the overlay engines
// and the tests already use; the list itself lives with the wiring spec so it
// cannot drift from what the store pre-registers.
export {
  SINGLE_WIRE_SENSOR_TYPES,
  isSingleWireSensorRecord,
  sensorRecordOwnsPin,
} from './sensorModels';

/** How long a waveform that the guest has is not sent again, in ms. */
const WAVEFORM_AGAIN_MS = 1000;

const API_BASE = (): string => {
  // The desktop shell injects the sidecar URL at runtime (random port) via
  // window.__VELXIO_API_BASE__; honor it first so the QEMU-board WebSocket
  // reaches the local Python sidecar instead of the build-time / dev
  // default. Without this, ESP32 / Pi / STM32 simulations never start in
  // the desktop app (the WS dialed localhost:8001, not the sidecar port).
  if (typeof window !== 'undefined') {
    const injected = (window as { __VELXIO_API_BASE__?: string }).__VELXIO_API_BASE__;
    if (typeof injected === 'string' && injected) {
      return injected.replace(/\/+$/, '');
    }
  }
  return (import.meta.env.VITE_API_BASE as string | undefined) ?? 'http://localhost:8001/api';
};

/** Returns a stable UUID for this browser tab (persists across reloads, resets on new tab). */
export function getTabSessionId(): string {
  // sessionStorage is not available in Node/test environments
  if (typeof sessionStorage === 'undefined') return generateUUID();
  const KEY = 'velxio-tab-id';
  let id = sessionStorage.getItem(KEY);
  if (!id) {
    id = generateUUID();
    sessionStorage.setItem(KEY, id);
  }
  return id;
}

export interface Ws2812Pixel {
  r: number;
  g: number;
  b: number;
}
/** LEDC duty event — channel + duty only. The frontend resolves
 *  channel→signal_id→pin via its SignalRouter mirror. */
export interface LedcDuty {
  channel: number;
  duty_pct: number;
  /** Carrier frequency in Hz, when the engine knows it. The JS engines derive
   *  it from the LEDC timer registers; without it a speaker on a PWM pin can
   *  only ever play one fixed note, which is how the M5Stack Core's piano
   *  spent months stuck on 660 Hz. */
  freq_hz?: number;
}
/** PWM observed on a PIN, already resolved through the GPIO matrix by the
 *  engine. Engine- and peripheral-agnostic: an engine that knows which pad
 *  carries a PWM signal (LEDC, MCPWM, anything else that makes one) reports the
 *  pin directly, so the frontend needs no mirror of the matrix for it. */
export interface PinPwm {
  gpio: number;
  duty_pct: number;
  /** Repetition rate in Hz, when the engine knows it. A servo reads its pulse
   *  width from duty and frequency together: ESP32Servo drives servos at 50,
   *  200 or 330 Hz, and a fixed 20 ms period misreads every one but the first. */
  freq_hz?: number;
}
/** What an analog output of the chip (a channel of its DAC) has on a pin, null as it lets go of it. */
export interface PinDac {
  gpio: number;
  volts: number | null;
  /** The chip's output buffer is on (PinVolts.buffered). */
  buffered: boolean;
}
/** GPIO Matrix routing event — `gpio_out_sel[gpio]` was set to
 *  `signal_id`.  Maintained by the backend SignalRouter; emitted on
 *  every observed change so the frontend mirror stays in lock-step. */
export interface GpioRouting {
  gpio: number;
  signal_id: number;
}
export interface WifiStatus {
  status: string;
  ssid?: string;
  ip?: string;
  /** True when the board's network stack lives in THIS browser tab (in-browser
   *  JS engine). The IoT gateway must then open in the in-app iframe: a new
   *  tab backgrounds this one, the emulation gets timer-throttled, and the
   *  in-chip HTTP server can't answer. Unset = server runs backend-side. */
  inBrowser?: boolean;
}
/** What a camera sensor puts out: pictures of this size, as JPEG or in the pixel format named. */
export interface CameraMode {
  format: string;
  width: number;
  height: number;
}

export interface BleStatus {
  status: string;
}

/** One `chip_framebuffer` event: rows y0..y1 of a chip's RGBA buffer. */
export interface ChipFramebufferFrame {
  width: number;
  height: number;
  y0: number;
  y1: number;
  rowsZlibB64: string;
}

export class Esp32Bridge {
  readonly boardId: string;
  readonly boardKind: BoardKind;

  /** Set to true before connect() to enable WiFi NIC in QEMU. */
  wifiEnabled = false;

  /**
   * The FAT16 image of the card in the BOARD's own microSD slot, set before
   * connect(). Undefined for a board with no slot.
   *
   * It is not sent to the worker any more (project board-buses-2026-09, F4):
   * the slot is a device of the bus fabric, and the card that answers the
   * guest is the portable model the bus map carries. This is what the shim
   * builds that card from, on every engine.
   */
  sdImage: Uint8Array | undefined = undefined;

  // Callbacks wired up by useSimulatorStore
  /** Console text. `source` 'usb': it came over the board's USB and was on no UART's wire. */
  onSerialData: ((char: string, uart?: number, source?: 'usb') => void) | null = null;
  /**
   * The bytes the guest transmitted on a UART, as they were on the pin, for
   * the fabric's UART port of this board (project board-buses-2026-09, F6):
   * the raw chunk when the backend relays it (`b64`), else the text's char
   * codes, which is all an older backend gives. Separate from onSerialData,
   * which is the monitor's, so a part wired to Serial2 never depends on what
   * the console chose to show.
   */
  onUartTxBytes: ((uart: number, bytes: Uint8Array) => void) | null = null;
  onPinChange: ((gpioPin: number, state: boolean) => void) | null = null;
  /**
   * Timestamped version of onPinChange — wired to the oscilloscope so the
   * scope can render ESP32 GPIO activity at the same resolution as AVR /
   * RP2040 boards.  Also receives the synthesized UART TX frame bits from
   * `emitUartTxFrame` so a scope on GPIO1 / GPIO43 / etc. shows real bit-
   * level UART waveforms during `Serial.print`, matching real silicon.
   *
   * QEMU virtual time isn't exposed cleanly across the WebSocket, so the
   * timestamps come from `performance.now()` (wall-clock).  At 1× sim
   * speed this matches the AVR / RP2040 simulator-time within ~1 ms which
   * is invisible on any practical sweep.
   */
  onPinChangeWithTime: ((gpioPin: number, state: boolean, timeMs: number) => void) | null = null;
  onPinDir: ((gpioPin: number, dir: 0 | 1) => void) | null = null;
  /**
   * A custom chip on this board drove a chip-to-chip net that also has members
   * in another board's worker.  `ts` is the sender's monotonic nanosecond
   * clock, carried for diagnostics and ordering. The two workers do not share
   * an epoch, so only the differences between a sender's own timestamps are
   * meaningful.  Wired by Interconnect.ts; see docs/wiki/custom-chips-chip-nets.md.
   */
  onChipNet: ((net: string, level: 0 | 1, ts: number) => void) | null = null;
  /** Internal pull config the guest programmed into IO_MUX (INPUT_PULLUP /
   *  INPUT_PULLDOWN). 0 = none, 1 = pull-up, 2 = pull-down. The frontend
   *  netlist adds the matching weak resistor so idle inputs read the right
   *  level (real ESP32 internal pulls aren't otherwise visible to SPICE). */
  onPinPull: ((gpioPin: number, pull: 0 | 1 | 2) => void) | null = null;
  /**
   * Override baud rate used to space synthesized UART bits.  QEMU
   * transmits bytes "instantly" so the backend doesn't surface a real
   * baud rate, but for the scope to show a realistic frame we need a
   * bit period.  Defaults to 115200 (Arduino default).  The store
   * updates this when the firmware's `Serial.begin(N)` is observable.
   */
  uartBaudRate: number = 115200;
  /** Wired by the store to `makeLedcDutyHandler` which routes
   *  channel→pin via the per-board SignalRouter mirror. */
  onLedcDuty: ((duty: LedcDuty) => void) | null = null;
  /** Fires whenever the backend observes a write to `gpio_out_sel[N]`.
   *  The store's handler updates the per-board SignalRouter mirror so
   *  subsequent `onLedcDuty` events can resolve channel→pin correctly. */
  onGpioRouting: ((routing: GpioRouting) => void) | null = null;
  /** Pin is no longer routed to any peripheral (firmware reset the
   *  matrix entry). */
  onGpioRoutingClear: ((gpio: number) => void) | null = null;
  /** PWM on a pin, resolved by the engine (see PinPwm). Wired by the store to
   *  `makePinPwmHandler`. */
  onPinPwm: ((pwm: PinPwm) => void) | null = null;
  /** An analog output of the chip moved, on an engine that has a DAC. Wired by
   *  the store to `makePinDacHandler`. */
  onPinDac: ((dac: PinDac) => void) | null = null;
  /**
   * A decoded WS2812 frame from the engine's RMT peripheral.
   *
   * `pin` is the GPIO the frame went out on, and it is what a NeoPixel PART on
   * the canvas is keyed by — the channel alone cannot reach one. The in-browser
   * engines know the pin (the GPIO matrix routing they emit alongside is
   * derived from it); the QEMU worker sends the channel only, so it stays
   * optional and the pin-keyed delivery is skipped when it is absent.
   */
  onWs2812Update: ((channel: number, pixels: Ws2812Pixel[], pin?: number | null) => void) | null =
    null;
  /**
   * A worker-hosted custom chip painted its framebuffer. The QEMU path runs the
   * chip's WASM next to the guest, so its pixels arrive here: the RGBA rows
   * y0..y1 (inclusive) the chip touched since the last flush, zlib-deflated
   * and base64 (esp32_worker `chip_framebuffer`, ~20 fps ceiling). Routed by
   * componentId to the chip's element.
   */
  onChipFramebuffer: ((componentId: string, frame: ChipFramebufferFrame) => void) | null = null;
  onI2cEvent: ((addr: number, data: number) => void) | null = null;
  /** A write phase a write sink echoed, with the component id of the part
   *  whose record answered it (absent from a worker that does not say). */
  onI2cTransaction: ((addr: number, data: number[], owner?: string) => void) | null = null;
  /**
   * A whole batch of MOSI bytes the guest clocked, in order: the bus fabric
   * takes a block in one call (its selection cannot change inside a batch,
   * because the worker flushes before every chip-select and pin edge), which
   * is what keeps a full-screen TFT redraw off a per-byte path. Bytes reach
   * the tab through this and nothing else.
   */
  onSpiBatch: ((mosi: Uint8Array) => void) | null = null;
  /** Fires on every CS line change emitted by the SoC's SPI peripheral that
   * reaches a pad (the worker keeps the others). `csIdx` is the index of the
   * CS pin within the SPI bus (0-3 typical), `low` is true when CS goes LOW
   * (slave selected), false when HIGH, and `unit` the controller as the SoC
   * names it (VSPI = 3), the map's numbering; undefined from a worker that
   * predates the translation. */
  onSpiCsChange: ((csIdx: number, low: boolean, unit?: number) => void) | null = null;
  /**
   * A model the worker hosts wrote `data` at `offset` of its blob `name` (the
   * guest saved to the card). The worker keeps the bytes of a transaction no
   * sink here can see, so this is how the tab's copy of the card follows.
   */
  onBusBlob: ((owner: string, name: string, offset: number, data: Uint8Array, blobId?: string) => void) | null =
    null;
  onConnected: (() => void) | null = null;
  onDisconnected: (() => void) | null = null;
  onError: ((msg: string) => void) | null = null;
  onSystemEvent: ((event: string, data: Record<string, unknown>) => void) | null = null;
  onCrash: ((data: Record<string, unknown>) => void) | null = null;
  /**
   * A line for the user about this board's run, from an engine an overlay runs
   * in the tab (this worker's protocol has none). The store writes it into the
   * monitor as its own (appendSimulatorNote): given to onSerialData it would
   * pass for something the firmware printed.
   */
  onNote?: ((text: string) => void) | null;
  onWifiStatus: ((status: WifiStatus) => void) | null = null;
  onBleStatus: ((status: BleStatus) => void) | null = null;
  /**
   * The console line the guest has programmed — decoded out of the chip's UART
   * divider by the engine, not guessed from the sketch. null when the console is
   * not on a wire at all (USB-CDC) or nothing has configured it yet. The store
   * publishes it on the board so the serial monitor can be honest about a baud
   * mismatch (see store/serialWire.ts).
   */
  onSerialLink: ((link: SerialLink | null) => void) | null = null;

  private socket: WebSocket | null = null;
  /** The waveform that the guest has on each ADC channel, and when it was sent. */
  private readonly sentWaveforms = new Map<
    number,
    { samples: Uint16Array; periodNs: number; at: number }
  >();
  private _connected = false;
  private _pendingFirmware: string | null = null;
  private _pendingSensors: Array<Record<string, unknown>> = [];

  // MicroPython: the queued project, and the session that boots the board to
  // its raw REPL, writes the project's files onto the board filesystem and
  // starts the program. See simulation/micropythonSession.ts.
  private _pendingMicroPythonProgram: MpyProgram | null = null;
  private _mpySession: MicroPythonSession | null = null;
  micropythonMode = false;

  readonly microPythonFirmwareTarget: Esp32MicroPythonTarget;

  constructor(
    boardId: string,
    boardKind: BoardKind,
    microPythonFirmwareTarget: Esp32MicroPythonTarget = 'standard',
  ) {
    this.boardId = boardId;
    this.boardKind = boardKind;
    this.microPythonFirmwareTarget = microPythonFirmwareTarget;
  }

  get connected(): boolean {
    return this._connected;
  }

  /**
   * Default UART0 TX GPIO for each ESP32 family variant.  The actual pin
   * is selectable via the GPIO Matrix at runtime, but exposing the live
   * matrix state across the WebSocket isn't worth it — these defaults
   * match what the IO_MUX picks up for the standard `Serial` port and
   * are what every Arduino-ESP32 sketch ends up using unless the user
   * explicitly remaps via `Serial.setPins()`.
   */
  private uart0TxPin(): number {
    switch (this.boardKind) {
      case 'esp32-s3':
      case 'xiao-esp32-s3':
      case 'arduino-nano-esp32':
        return 43;
      case 'esp32-c6':
        return 16; // U0TXD default on the C6 (silkscreen TX on the DevKitC-1)
      case 'esp32-c3':
      case 'xiao-esp32-c3':
      case 'aitewinrobot-esp32c3-supermini':
        return 21;
      default:
        // esp32, esp32-devkit-c-v4, esp32-cam, wemos-lolin32-lite, …
        return 1;
    }
  }

  /**
   * Bit-level UART frame synthesis on the TX GPIO.  QEMU's UART
   * peripheral transmits bytes "instantly" at the virtual-time layer
   * and never toggles the SoC pad — same gap closed in AVRSimulator
   * and RP2040Simulator.  We rebuild the standard 8N1 frame (start
   * LOW + 8 data LSB-first + stop HIGH) at `this.uartBaudRate`, stamp
   * each transition with wall-clock-spaced timestamps starting now,
   * and push them through `onPinChangeWithTime` so the oscilloscope
   * draws the waveform a real ESP32 would put on the pin.
   *
   * Only UART0 is synthesized today — UART1 / UART2 would need their
   * own per-board GPIO mapping which Velxio doesn't currently track.
   */
  private emitUartTxFrame(byte: number, uart: number = 0): void {
    if (uart !== 0) return; // UART0 only for now
    if (!this.onPinChangeWithTime) return;
    const baud = this.uartBaudRate || 115200;
    if (baud <= 0) return;

    const txPin = this.uart0TxPin();
    const bitMs = 1000 / baud;
    const startMs = performance.now();

    // Seed idle HIGH right before the start bit so the scope renders the
    // start-bit transition against a HIGH baseline, matching how the line
    // sits between bytes on real hardware.
    this.onPinChangeWithTime(txPin, true, Math.max(0, startMs - bitMs));

    // 8N1: start LOW, then 8 data bits LSB-first, then stop HIGH.
    const bits: boolean[] = [false];
    for (let i = 0; i < 8; i++) bits.push(((byte >> i) & 1) !== 0);
    bits.push(true);

    let prev = true;
    for (let i = 0; i < bits.length; i++) {
      if (bits[i] !== prev) {
        this.onPinChangeWithTime(txPin, bits[i], startMs + i * bitMs);
        prev = bits[i];
      }
    }
  }

  get clientId(): string {
    return getTabSessionId() + '::' + this.boardId;
  }

  connect(): void {
    // Force a clean reconnect. The old guard here was
    //   if (this.socket && readyState !== CLOSED) return;
    // which made connect() a SILENT NO-OP whenever a socket lingered in any
    // non-CLOSED state (CONNECTING / OPEN / CLOSING). That's exactly the
    // "el agente terminó, di Run y no funcionó; recargué y sí" bug: the
    // agent's run_simulation left a live/half-dead socket, the backend QEMU
    // session had ended, and the user's Run → startBoard → connect() returned
    // without doing anything. A page reload worked only because it built a
    // fresh bridge. Tearing the zombie socket down and opening a new one to
    // the same session key is exactly what that reload does — the backend
    // already handles a new WS replacing an existing session (that's why
    // reload works), so it's safe to do it without the reload.
    if (this.socket) {
      try {
        this.socket.onopen = null;
        this.socket.onmessage = null;
        this.socket.onclose = null;
        this.socket.onerror = null;
        this.socket.close();
      } catch {
        /* already closing/closed */
      }
      this.socket = null;
      this._connected = false;
    }

    const base = API_BASE();
    const wsProtocol = base.startsWith('https') ? 'wss:' : 'ws:';
    const sessionId = getTabSessionId();
    const wsUrl =
      base.replace(/^https?:/, wsProtocol) +
      `/simulation/ws/${encodeURIComponent(sessionId + '::' + this.boardId)}`;

    const socket = new WebSocket(wsUrl);
    this.socket = socket;

    socket.onopen = () => {
      this._connected = true;
      console.log(
        `[Esp32Bridge:${this.boardId}] WebSocket connected → sending start_esp32 (firmware: ${this._pendingFirmware ? `${Math.round((this._pendingFirmware.length * 0.75) / 1024)}KB` : 'none'})`,
      );
      this.onConnected?.();
      // Each chip of this start runs anew: what it said in the last run
      // leaves the Output panel, and its part is no longer marked.
      workerChipsStarted(this._pendingSensors);
      this._send({
        type: 'start_esp32',
        data: {
          board: toQemuBoardType(this.boardKind),
          // The bus map rides with the firmware rather than following it: the
          // worker has to know who is on the bus before the guest clocks its
          // first byte, and a command sent after the start would race the
          // boot.
          bus_map: this.startBusMap(),
          ...(this._pendingFirmware ? { firmware_b64: this._pendingFirmware } : {}),
          // A clock chip's record says the tab's time as of this start.
          sensors: withHostClock(this._pendingSensors),
          wifi_enabled: this.wifiEnabled,
        },
      });
      // What went before the start reached no guest.
      this.sentWaveforms.clear();
    };

    socket.onmessage = (event: MessageEvent) => {
      let msg: { type: string; data: Record<string, unknown> };
      try {
        msg = JSON.parse(event.data as string);
      } catch {
        return;
      }

      switch (msg.type) {
        case 'serial_output': {
          const text = (msg.data.data as string) ?? '';
          const uart = msg.data.uart as number | undefined;
          // What the console shows can be narrower than what the wire carried:
          // a MicroPython upload filters its own protocol out (see below). The
          // waveform below still gets every byte — they really were on the pin.
          let shown = text;
          if (this.onUartTxBytes) {
            const b64 = msg.data.b64;
            const raw =
              typeof b64 === 'string'
                ? Uint8Array.from(atob(b64), (ch) => ch.charCodeAt(0))
                : Uint8Array.from(text, (ch) => ch.charCodeAt(0) & 0xff);
            this.onUartTxBytes(uart ?? 0, raw);
          }
          // Synthesize the per-byte UART waveform on the TX GPIO so the
          // oscilloscope shows a real frame, matching how a real ESP32
          // drives the pin.  Falls back to UART0 when no uart index is
          // provided (which is the case for all current backend events).
          if (this.onPinChangeWithTime) {
            for (let i = 0; i < text.length; i++) {
              this.emitUartTxFrame(text.charCodeAt(i) & 0xff, uart ?? 0);
            }
          }
          // MicroPython project upload — see simulation/micropythonSession.ts.
          // The session owns the boot handshake, writes the project's files to
          // the board filesystem in bounded steps, and starts the program. It
          // also decides what the serial console gets to see: its own hundreds
          // of protocol exchanges stay out, the banner and the program's output
          // go through.
          if (this._mpySession) {
            shown = this._mpySession.feed(text);
          }
          if (this.onSerialData) {
            for (const ch of shown) this.onSerialData(ch, uart);
          }
          break;
        }
        case 'gpio_change': {
          const pin = msg.data.pin as number;
          const state = (msg.data.state as number) === 1;
          // No per-transition logging here: gpio_change fires on every edge
          // (e.g. each SPI clock pulse on a display-heavy sketch), so logging
          // it floods the console and measurably throttles the main thread and
          // simulation throughput. Keep only the functional callbacks below.
          this.onPinChange?.(pin, state);
          // Also feed the scope path so ESP32 digital pin activity shows
          // up on the oscilloscope at parity with AVR / RP2040 boards.
          // Wall-clock timestamp is good enough at 1× sim speed; QEMU
          // virtual time isn't surfaced across the WebSocket today.
          this.onPinChangeWithTime?.(pin, state, performance.now());
          break;
        }
        case 'chip_net': {
          // A custom chip on this board drove a chip-to-chip net whose other
          // members live in another board's worker; the interconnect relays it.
          this.onChipNet?.(
            String(msg.data.net ?? ''),
            (msg.data.level as number) ? 1 : 0,
            Number(msg.data.ts ?? 0),
          );
          break;
        }
        case 'chip_log':
        case 'chip_warning':
        case 'chip_error': {
          // A worker-hosted custom chip's vx_log and runtime diagnostics, the
          // same lines the browser runtime prints for its chips. The worker
          // names the chip (component_id), so with several on one board each
          // line goes to its own group in the Output panel (velxio-prod #506).
          const text = String(msg.data.text ?? msg.data.error ?? JSON.stringify(msg.data));
          const chipId = typeof msg.data.component_id === 'string' ? msg.data.component_id : null;
          const line = `[chip:${chipId ?? this.boardId}] ${text.replace(/\n$/, '')}`;
          if (msg.type === 'chip_log') console.log(line);
          else console.warn(line);
          if (chipId) relayWorkerChipEvent(chipId, msg.type, msg.data as Record<string, unknown>);
          break;
        }
        case 'gpio_dir': {
          const pin = msg.data.pin as number;
          const dir = msg.data.dir as 0 | 1;
          this.onPinDir?.(pin, dir);
          break;
        }
        case 'gpio_pull': {
          const pin = msg.data.pin as number;
          const pull = msg.data.pull as 0 | 1 | 2;
          this.onPinPull?.(pin, pull);
          break;
        }
        case 'ledc_duty': {
          this.onLedcDuty?.(msg.data as unknown as LedcDuty);
          break;
        }
        case 'gpio_routing': {
          this.onGpioRouting?.(msg.data as unknown as GpioRouting);
          break;
        }
        case 'gpio_routing_clear': {
          this.onGpioRoutingClear?.(msg.data.gpio as number);
          break;
        }
        case 'ws2812_update': {
          const channel = msg.data.channel as number;
          // The QEMU worker sends objects ({r,g,b}, esp32_worker._RmtDecoder);
          // the header above documents triplets, and destructuring an object as
          // an array yields three undefineds — a whole strip of NaN. Accept
          // both rather than pick a side and break the other producer.
          const raw = msg.data.pixels as Array<
            [number, number, number] | { r: number; g: number; b: number }
          >;
          const pixels: Ws2812Pixel[] = raw.map((px) =>
            Array.isArray(px) ? { r: px[0], g: px[1], b: px[2] } : px,
          );
          const pin = msg.data.pin as number | undefined;
          this.onWs2812Update?.(channel, pixels, pin ?? null);
          break;
        }
        case 'chip_framebuffer': {
          const componentId = msg.data.component_id as string;
          if (!componentId) break; // an older worker payload: nowhere to route it
          this.onChipFramebuffer?.(componentId, {
            width: msg.data.width as number,
            height: msg.data.height as number,
            y0: msg.data.y0 as number,
            y1: msg.data.y1 as number,
            rowsZlibB64: msg.data.rows_zlib_b64 as string,
          });
          break;
        }
        case 'i2c_event': {
          const addr = msg.data.addr as number;
          const data = msg.data.data as number;
          this.onI2cEvent?.(addr, data);
          break;
        }
        case 'i2c_transaction': {
          const addr = msg.data.addr as number;
          const data = msg.data.data as number[];
          const owner = msg.data.owner ? String(msg.data.owner) : undefined;
          this.onI2cTransaction?.(addr, data, owner);
          break;
        }
        case 'spi_batch': {
          // Every MOSI byte the guest clocked since the worker last flushed
          // (before a chip-select or pin edge, or at its buffer cap: see
          // backend/app/services/esp32_worker.py::_on_spi_event), as one
          // block for the fabric's remote port.
          const b64 = msg.data.b64 as string;
          if (b64 && this.onSpiBatch) {
            const bin = atob(b64);
            const bytes = new Uint8Array(bin.length);
            for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
            this.onSpiBatch(bytes);
          }
          break;
        }
        case 'spi_event': {
          // Worker emits {bus, event}. The 'event' field encodes:
          //   event = mosi << 8        (op = event & 0xFF == 0x00) → byte transfer
          //   event = ((cs<<1)|level) << 8 | 0x01 (op == 0x01)     → CS line change
          // See backend/app/services/esp32_worker.py::_on_spi_event.
          //
          // Bytes travel in 'spi_batch'; a worker of this build sends only
          // chip-select edges here. A single byte from an older worker is a
          // block of one, so it still reaches the fabric in order.
          const event = msg.data.event as number;
          const op = (event ?? 0) & 0xff;
          if (op === 0x00) {
            this.onSpiBatch?.(Uint8Array.of((event >> 8) & 0xff));
          } else if (op === 0x01) {
            const csIdx = (event >> 9) & 0x3;
            const level = (event >> 8) & 0x1;
            // Level 0 is the ASSERTED state: every controller we model drives
            // its chip select low to select. This read `level === 1` until
            // F4, which was harmless only because nothing consumed the
            // callback; the fabric's remote port does.
            const unit = typeof msg.data.bus === 'number' ? (msg.data.bus as number) : undefined;
            this.onSpiCsChange?.(csIdx, level === 0, unit);
          }
          break;
        }
        case 'system': {
          const evt = msg.data.event as string;
          // Before the log line: a card write is a sector of base64 per event.
          if (evt === 'bus_blob') {
            const b64 = typeof msg.data.data === 'string' ? msg.data.data : '';
            const bin = atob(b64);
            const bytes = new Uint8Array(bin.length);
            for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
            this.onBusBlob?.(
              String(msg.data.owner ?? ''),
              String(msg.data.name ?? ''),
              Number(msg.data.offset ?? 0),
              bytes,
              typeof msg.data.blob_id === 'string' ? msg.data.blob_id : undefined,
            );
            break;
          }
          console.log(`[Esp32Bridge:${this.boardId}] system event: ${evt}`, msg.data);
          if (evt === 'crash') {
            this.onCrash?.(msg.data);
          }
          // A new guest has no waveform, also after a hot reload.
          if (evt === 'booted') this.sentWaveforms.clear();
          // The worker took a line sensor it has no model for. It is the only
          // side that knows, which is why the declaration above carries no
          // list; the gap reaches the user through the circuit check.
          if (evt === 'sensor_refused') {
            recordPartGap({
              sensorType: String(msg.data.sensor_type ?? ''),
              pin: Number(msg.data.pin ?? -1),
              why: String(msg.data.why ?? 'this board does not model it'),
              componentId: msg.data.component_id ? String(msg.data.component_id) : undefined,
            });
          }
          this.onSystemEvent?.(evt, msg.data);
          break;
        }
        case 'wifi_status': {
          const wifiStatus = msg.data as unknown as WifiStatus;
          console.log(
            `[Esp32Bridge:${this.boardId}] wifi_status: ${wifiStatus.status} ssid=${wifiStatus.ssid ?? ''} ip=${wifiStatus.ip ?? ''}`,
          );
          this.onWifiStatus?.(wifiStatus);
          break;
        }
        case 'ble_status': {
          const bleStatus = msg.data as unknown as BleStatus;
          console.log(`[Esp32Bridge:${this.boardId}] ble_status: ${bleStatus.status}`);
          this.onBleStatus?.(bleStatus);
          break;
        }
        case 'error':
          console.error(`[Esp32Bridge:${this.boardId}] error: ${msg.data.message as string}`);
          this.onError?.(msg.data.message as string);
          break;
      }
    };

    socket.onclose = (ev) => {
      console.log(`[Esp32Bridge:${this.boardId}] WebSocket closed (code=${ev?.code ?? '?'})`);
      this._connected = false;
      this.socket = null;
      this.onDisconnected?.();
    };

    socket.onerror = (ev) => {
      console.error(`[Esp32Bridge:${this.boardId}] WebSocket error`, ev);
      this.onError?.('WebSocket error');
    };
  }

  disconnect(): void {
    if (this.socket) {
      this._send({ type: 'stop_esp32' });
      this.socket.close();
      this.socket = null;
    }
    this._connected = false;
  }

  /**
   * Pre-register sensors so they are included in the start_esp32 payload.
   * This ensures sensors are ready in the QEMU worker BEFORE the firmware
   * begins executing, preventing race conditions where pulseIn() times out
   * because the sensor handler hasn't been registered yet.
   *
   * MERGE semantics (upsert by `pin`): pre-existing entries with a different
   * pin are kept, entries with the same pin are replaced.  An earlier
   * implementation did `this._pendingSensors = sensors` (full replace) which
   * blew away anything PartSimulationRegistry handlers had already
   * registered via `sendSensorAttach` (a device on a virtual pin) the moment
   * `startBoard` later called `setSensors` with only the wire-resolved
   * sensors it knew about (DHT22, HC-SR04, ...). That dropped every early
   * registration on every Run click; the first victim was a display whose
   * firmware then busy-waited on a model the worker never built.
   */
  setSensors(sensors: Array<Record<string, unknown>>): void {
    this._pendingSensors = upsertSensorRecords(this._pendingSensors, sensors);
  }

  /** Returns true if a firmware has been loaded and is ready to send. */
  hasFirmware(): boolean {
    return this._pendingFirmware !== null && this._pendingFirmware !== '';
  }

  /**
   * Load a compiled firmware (base64-encoded .bin) into the running ESP32.
   * If not yet connected, the firmware will be sent on next connect().
   */
  loadFirmware(firmwareBase64: string): void {
    this._pendingFirmware = firmwareBase64;
    if (this._connected) {
      this._send({ type: 'load_firmware', data: { firmware_b64: firmwareBase64 } });
    }
  }

  /** Send a byte to the ESP32 UART0 (or UART1/2) */
  sendSerialByte(byte: number, uart = 0): void {
    this._send({ type: 'esp32_serial_input', data: { bytes: [byte], uart } });
  }

  /** Send multiple bytes at once */
  sendSerialBytes(bytes: number[], uart = 0): void {
    if (bytes.length === 0) return;
    this._send({ type: 'esp32_serial_input', data: { bytes, uart } });
  }

  /**
   * True when a backend-emulated single-wire sensor OWNS this pad — its data
   * line, or an HC-SR04's ECHO. The QEMU worker drives those itself, and a
   * host-injected level outranks it, so whoever pushes one silences the sensor.
   *
   * The caller that makes this matter is connectDigitalInputsToMcu,
   * thresholding the solved SPICE node. Its `sourcedNets` gate is meant to
   * leave part-managed pins alone, but a net stops being "unsourced" the
   * moment a real component sits on it: an HC-SR04 whose ECHO reaches the pad
   * through the 1k/2k2 divider a real 5 V sensor needs solves at ~0 V (nothing
   * models the sensor's output) and pinned the echo pad LOW between trigger
   * and reply — pulseIn() then timed out forever while the worker was pulsing
   * the pin correctly. Same shape as the in-browser engines' ownsPin guard.
   */
  /**
   * What this board can host under the line contract (simulation/line).
   *
   * No list. The models run in the QEMU worker, on the guest's own clock, and
   * the worker is the only thing that knows which ones it has — so it takes
   * every line sensor and sends back a `sensor_refused` for the ones it
   * cannot model (handled above, filed as a gap the circuit check prints).
   * This used to be a hand-kept mirror of esp32_worker.py, and a mirror is a
   * thing that goes stale silently.
   */
  lineSupport(): LineSupport {
    return { mode: 'hosted' };
  }

  ownsSensorPin(gpioPin: number): boolean {
    // ONLY the single-wire sensors own a pad. The same channel registers plenty
    // of other things (every I2C device on a virtual 200+addr pin, a
    // worker-hosted chip) and those still need the host to drive their real
    // GPIOs. Blocking those was the difference
    // between this guard and the in-browser engines' narrow
    // SingleWireSensorHub.ownsPin, which is the behaviour to match.
    return this._pendingSensors.some((s) => recordOwnsPin(s, gpioPin));
  }

  /** Drive a GPIO pin from an external source (e.g. connected Arduino) */
  sendPinEvent(gpioPin: number, state: boolean): void {
    if (this.ownsSensorPin(gpioPin)) return;
    this._send({ type: 'esp32_gpio_in', data: { pin: gpioPin, state: state ? 1 : 0 } });
  }

  /**
   * Stop driving a pin from the host: the pad goes back to whatever decides it
   * on the guest's side — its own output latch while it drives, else the
   * internal pull.
   *
   * The counterpart of `sendPinEvent`, and the seam an in-browser engine needs:
   * those model a host-held pad the way silicon does, so a level injected here
   * (the SPICE input connector pushes one into every wired input) keeps the pad
   * until it is let go — and the guest's own writes never reach the wire again.
   * The QEMU worker has no such ownership (a host injection just writes the
   * GPIO_IN register, and the guest's GPIO_OUT is reported independently), so
   * for a pad the guest takes as an output there is nothing to do; an overlay
   * bridge with an engine overrides it.
   *
   * `pull` is the level of the pad's own pull, given when the circuit lets go
   * of an input (Esp32BridgeShim.releasePinState). The worker has no pulls
   * either: what the register was last told stays in it, so it is told that.
   */
  releasePinEvent(gpioPin: number, pull?: boolean): void {
    if (pull !== undefined) this.sendPinEvent(gpioPin, pull);
  }

  /**
   * Replay a chip-to-chip net level a chip on ANOTHER board drove, into this
   * board's worker. The worker never republishes what it receives here, so two
   * bridged workers cannot echo one edge back and forth.
   */
  sendChipNet(net: string, level: 0 | 1, ts: number): void {
    this._send({ type: 'esp32_chip_net', data: { net, level, ts } });
  }

  /**
   * The worker's analog slots (qemu_picsimlab_set_apin → esp32_sens.c
   * ADC_values[]): ADC1 channel c is slot c, ADC2 channel c is slot 8 + c
   * (`ch = s->channel2 + 8` on the MEAS2 read). The tab's convention is
   * 10 + c for the second unit (adcChannelForPin / adcChannelForGpio), so the
   * number is translated at the one place it leaves the tab.
   */
  private workerAdcSlot(channel: number): number {
    if (toQemuBoardType(this.boardKind) !== 'esp32') return channel; // the S3 stub takes 10-19 as is
    return channel >= 10 ? 8 + (channel - 10) : channel;
  }

  /** Set an ADC channel voltage (millivolts, 0–3300) */
  setAdc(channel: number, millivolts: number): void {
    this._send({
      type: 'esp32_adc_set',
      data: { channel: this.workerAdcSlot(channel), millivolts },
    });
  }

  /**
   * Push a periodic waveform LUT for an ADC channel. The backend forwards
   * the samples to QEMU, which interpolates them against its virtual clock
   * on every MMIO ADC read — matching the per-read fidelity AVR and RP2040
   * get via `onADCRead` monkey-patching.
   *
   *   samples: 12-bit raw values (0-4095) aligned on a uniform time grid
   *   periodNs: full period of the LUT in nanoseconds
   *
   * Samples are sent as base64-encoded uint16 little-endian. Clearing the
   * waveform (returning to DC `setAdc` behavior) is done by passing an
   * empty `samples` array.
   *
   * The feed pushes a waveform again at every line that a program prints, and
   * QEMU plays it from its beginning each time that it gets it. A guest that
   * restarts can lose it, so the same one still goes once in a while.
   */
  setAdcWaveform(channel: number, samples: Uint16Array, periodNs: number): void {
    const sent = this.sentWaveforms.get(channel);
    const at = performance.now();
    if (
      sent?.samples === samples &&
      sent.periodNs === periodNs &&
      at - sent.at < WAVEFORM_AGAIN_MS
    )
      return;
    this.sentWaveforms.set(channel, { samples, periodNs, at });
    // Encode little-endian uint16 → base64 (transport-safe for JSON stdin/WS).
    const bytes = new Uint8Array(samples.buffer, samples.byteOffset, samples.byteLength);
    let binary = '';
    for (let i = 0; i < bytes.length; i++) binary += String.fromCharCode(bytes[i]);
    const base64 =
      typeof btoa === 'function' ? btoa(binary) : Buffer.from(bytes).toString('base64');
    this._send({
      type: 'esp32_adc_waveform',
      data: { channel: this.workerAdcSlot(channel), samples_u12_b64: base64, period_ns: periodNs },
    });
  }

  /** Clear a previously-pushed ADC waveform, reverting to DC `setAdc`. */
  clearAdcWaveform(channel: number): void {
    this.sentWaveforms.delete(channel);
    this._send({
      type: 'esp32_adc_waveform',
      data: { channel: this.workerAdcSlot(channel), samples_u12_b64: '', period_ns: 0 },
    });
  }

  /** Configure the byte an I2C device at addr returns */
  setI2cResponse(addr: number, response: number): void {
    this._send({ type: 'esp32_i2c_response', data: { addr, response } });
  }

  /**
   * Who is on this board's SPI bus and how each one is selected (project
   * board-buses-2026-09, F4). The whole map travels every time, so a device
   * the user deleted is gone by being absent rather than by a second message
   * nobody can be sure arrived.
   *
   * A per-byte answer over the socket cannot do this job: it leaves after the
   * byte it answers was clocked, and the worker would apply it to whatever
   * byte it happened to be clocking when it arrived. So what answers travels
   * as a model, in the map.
   */
  sendBusMap(spi: unknown[], i2c?: unknown[], uart?: unknown[]): void {
    this._busMap = spi;
    if (i2c) this._busMapI2c = i2c;
    if (uart) this._busMapUart = uart;
    if (this._connected) {
      this._send({
        type: 'esp32_bus_map',
        data: { spi, ...(i2c ? { i2c } : {}), ...(uart ? { uart } : {}) },
      });
    }
  }

  /**
   * The I2C half of the map alone (project board-buses-2026-09, F5): which
   * controller each I2C target the fabric placed is on. Sent by itself when
   * only I2C membership changed, so the SPI half, with every hosted model's
   * artifact and card image, does not travel again for nothing; the worker
   * leaves a half that is absent as it has it.
   */
  sendI2cBusMap(i2c: unknown[]): void {
    this._busMapI2c = i2c;
    if (this._connected) this._send({ type: 'esp32_bus_map', data: { i2c } });
  }

  /**
   * The UART half alone (project board-buses-2026-09, F6): which controller
   * each UART endpoint's legs are wired to, and which endpoints are on no
   * wire of this board. Sent by itself when only UART membership changed,
   * for the same reason as the I2C half.
   */
  sendUartBusMap(uart: unknown[]): void {
    this._busMapUart = uart;
    if (this._connected) this._send({ type: 'esp32_bus_map', data: { uart } });
  }

  /**
   * Asked when the start config is built, for the I2C half as the fabric has
   * it NOW. The map is otherwise pushed on membership changes, and one may
   * never have happened before the first Run. An `on` name on purpose: the
   * overlay's delegating bridge forwards every `on*` field to the bridge it
   * builds per Run, so the question reaches the one that opens the socket.
   */
  onBusMapRequest: (() => { i2c?: unknown[]; uart?: unknown[]; pulls?: unknown[] } | null) | null =
    null;

  /** The last map, replayed after a reconnect: the worker starts empty. */
  private _busMap: unknown[] = [];
  /** The last I2C half, or null when none was ever given (a worker then keeps
   *  every I2C target on every controller). */
  private _busMapI2c: unknown[] | null = null;
  /** The last UART half, or null when none was ever given (a worker then
   *  keeps every UART chip silent: a record no map places is on no unit). */
  private _busMapUart: unknown[] | null = null;

  /** The last pulls half, or null when none was ever given. */
  private _busMapPulls: unknown[] | null = null;

  /**
   * The module pulls on the board's pins alone (buses/remotePulls.ts): which
   * board pins a module's resistor is on, and which way. The worker's pad
   * model puts the resistor on a pad nothing strong drives, which is how a
   * line the guest releases with pinMode(INPUT) reads HIGH through a
   * module's pull-up. Sent when the list changed; the worker leaves a half
   * that is absent as it has it.
   */
  sendPullMap(pulls: unknown[]): void {
    this._busMapPulls = pulls;
    if (this._connected) this._send({ type: 'esp32_bus_map', data: { pulls } });
  }

  private startBusMap(): {
    spi: unknown[];
    i2c?: unknown[];
    uart?: unknown[];
    pulls?: unknown[];
  } {
    try {
      const fresh = this.onBusMapRequest?.();
      if (fresh?.i2c) this._busMapI2c = fresh.i2c;
      if (fresh?.uart) this._busMapUart = fresh.uart;
      if (fresh?.pulls) this._busMapPulls = fresh.pulls;
    } catch (e) {
      console.warn(`[Esp32Bridge:${this.boardId}] the I2C and UART maps could not be built`, e);
    }
    return {
      spi: this._busMap,
      ...(this._busMapI2c ? { i2c: this._busMapI2c } : {}),
      ...(this._busMapUart ? { uart: this._busMapUart } : {}),
      ...(this._busMapPulls ? { pulls: this._busMapPulls } : {}),
    };
  }

  /**
   * One hosted responder's live inputs (project board-buses-2026-09, F4): the
   * worker applies them to the model it built from the map, through the same
   * `update_attrs` a custom chip's sliders reach. The stored map takes them
   * too, so the next start replays what the user sees now and not what the
   * part showed when the map was built.
   */
  sendBusAttrs(owner: string, attrs: Record<string, number>): void {
    for (const e of this._busMap as Array<{ owner?: string; model?: { attrs?: object } }>) {
      if (e?.owner === owner && e.model) e.model.attrs = { ...(e.model.attrs ?? {}), ...attrs };
    }
    if (this._connected) this._send({ type: 'esp32_bus_attrs', data: { owner, attrs } });
  }

  // ── Generic sensor protocol offloading ────────────────────────────────────
  // Sensors call these to delegate their protocol to the backend QEMU.
  // The sensor type (e.g. 'dht22', 'hc-sr04') tells the backend which
  // protocol handler to use.  Sensor-specific properties (temperature,
  // humidity, distance …) are passed as a generic Record.

  /** Register a sensor on a GPIO pin — backend handles its protocol */
  sendSensorAttach(sensorType: string, pin: number, properties: Record<string, unknown>): void {
    // Buffer into _pendingSensors so it is included in start_esp32 if sent
    // before the WebSocket opens (the common case when attachEvents fires
    // before the user clicks Run).
    const entry = { sensor_type: sensorType, pin, ...properties };
    this._pendingSensors = upsertSensorRecords(this._pendingSensors, [entry]);
    // Also send immediately if already connected (re-attach on hot reload)
    if (this._connected) {
      this._send({ type: 'esp32_sensor_attach', data: entry });
    }
  }

  /** Update sensor properties (temperature, humidity, distance, etc.) */
  sendSensorUpdate(pin: number, properties: Record<string, unknown>): void {
    // Keep _pendingSensors in sync so reconnects get current values
    const idx = this._pendingSensors.findIndex((s) => s['pin'] === pin);
    if (idx >= 0) {
      this._pendingSensors[idx] = { ...this._pendingSensors[idx], ...properties };
    }
    this._send({ type: 'esp32_sensor_update', data: { pin, ...properties } });
  }

  /** Detach a sensor from a GPIO pin */
  sendSensorDetach(pin: number): void {
    this._pendingSensors = this._pendingSensors.filter((s) => s['pin'] !== pin);
    this._send({ type: 'esp32_sensor_detach', data: { pin } });
  }

  // ── ESP32-CAM webcam injection ────────────────────────────────────────────
  /** Tell the backend a frame source is connected (call once when the user
   *  grants webcam permission). */
  sendCameraAttach(): void {
    this._send({ type: 'esp32_camera_attach', data: { board: 'esp32-cam' } });
  }

  /** Push one JPEG frame from the browser webcam to the emulator. The
   *  backend forwards it via ctypes to the QEMU OV2640+I²S device, which
   *  delivers the bytes to the firmware's DMA buffer.
   *
   *  Encoding: base64 in JSON. ~10–14 KB per QVGA frame at quality 0.6.
   *  At 10 fps that's ~120 KB/s — trivial over local WS. */
  sendCameraFrame(jpegBytes: ArrayBuffer | Uint8Array, width = 320, height = 240): void {
    const u8 = jpegBytes instanceof Uint8Array ? jpegBytes : new Uint8Array(jpegBytes);
    // btoa needs a binary string; build one in 32 KB chunks to avoid
    // "argument size limit" issues with very large frames.
    let binary = '';
    const chunkSize = 0x8000;
    for (let i = 0; i < u8.length; i += chunkSize) {
      binary += String.fromCharCode(...u8.subarray(i, i + chunkSize));
    }
    const b64 = btoa(binary);
    this._send({
      type: 'esp32_camera_frame',
      data: { fmt: 'jpeg', w: width, h: height, b64 },
    });
  }

  /** What the program has set the camera sensor to put out: null until it has.
   *  Only of a bridge whose engine knows; the one on the server does not tell. */
  cameraMode?(): CameraMode | null;

  /** Drop the queued frame. Call when the user stops the webcam. */
  sendCameraDetach(): void {
    this._send({ type: 'esp32_camera_detach', data: {} });
  }

  /**
   * Queue the user's MicroPython project for the board.
   *
   * `files` are the project's other .py modules; they are written onto the
   * board filesystem before `main` runs, which is how a MicroPython library
   * works on real hardware — and, since #219, one bounded step at a time
   * rather than one 36 KB string literal. See simulation/micropythonSession.ts.
   */
  setPendingMicroPythonProgram(program: MpyProgram): void {
    this._pendingMicroPythonProgram = program;
    this.micropythonMode = true;
    this.armMicroPythonSession();
  }

  /** Back-compat entry point: a program with no extra files. */
  setPendingMicroPythonCode(code: string): void {
    this.setPendingMicroPythonProgram({ files: [], main: code });
  }

  /**
   * (Re)arm the upload for a fresh boot: the session tracks one boot handshake,
   * and queueing a program is what precedes every run.
   */
  private armMicroPythonSession(): void {
    this._mpySession?.dispose();
    this._mpySession = this._pendingMicroPythonProgram
      ? new MicroPythonSession(
          (bytes) => this.sendSerialBytes(bytes),
          this._pendingMicroPythonProgram,
          {
            tag: `Esp32Bridge:${this.boardId}`,
            // QEMU's own timings, not the in-browser engines'. Over here the
            // chardev holds the prompt until something else writes, so the
            // poke has to wait longer for the prompt to arrive on its own —
            // 800/200 is what this backend has been shipping.
            pokeDelayMs: 800,
            stageDelayMs: 200,
            onNotice: (line) => {
              for (const ch of line) this.onSerialData?.(ch, 0);
            },
          },
        )
      : null;
  }

  /** Check if this bridge is in MicroPython mode */
  isMicroPythonMode(): boolean {
    return this.micropythonMode;
  }

  /**
   * Push a key press/release for a board's built-in matrix keyboard. `row`/
   * `col` are the logical grid position dispatched by the board Web Component;
   * the worker's keyboard slave encodes it and pulses its interrupt line.
   * No-op for boards without a keyboard peripheral configured.
   */
  sendKey(row: number, col: number, pressed: boolean): void {
    this._send({ type: 'esp32_keyboard_key', data: { row, col, pressed } });
  }

  private _send(payload: unknown): void {
    if (this.socket && this.socket.readyState === WebSocket.OPEN) {
      this.socket.send(JSON.stringify(payload));
    }
  }
}
