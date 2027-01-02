import { deviceFiles } from '../utils/projectOnlyFiles';
import { create } from 'zustand';
import {
  cancelDeferredStart,
  decideEngine,
  deferUntilInstantEngine,
  getInstantEngine,
} from '../lib/instantEngine';
import { boardStartAsked } from '../simulation/remoteBoardAutostart';
import {
  areProBoardsSettled,
  getBoardSeedFiles,
  getProBoard,
  getGuestSetup,
  isProBoardSimulator,
  subscribeProBoards,
  type ProBoardSimulator,
} from '../lib/proBoardRegistry';
import { AVRSimulator } from '../simulation/AVRSimulator';
import { attachSlavesFromCanvas } from '../simulation/piSlaveScanner';
import { RP2040Simulator } from '../simulation/RP2040Simulator';
import { RiscVSimulator } from '../simulation/RiscVSimulator';
import { Esp32C3Simulator } from '../simulation/Esp32C3Simulator';
import { PinManager } from '../simulation/PinManager';
import { BridgeScopeFeed } from '../simulation/externalPinScope';
import { SignalRouter } from '../simulation/SignalRouter';
import { requestElectricalResolve } from '../simulation/spice/electricalResolveHook';
import { boardPinGroupFor } from '../simulation/spice/boardPinGroups';
import { applyPinDac } from '../simulation/pinDac';
import { seedPull } from '../simulation/pullSeeds';
import { fromSolve } from '../simulation/solvedLevels';
import type { BridgeDesk, ReadBackDesk, ReadBackSeat } from '../simulation/readBack/seat';
import { ledcSignalForChannel } from '../simulation/esp32-signals';
import type { Wire, WireInProgress, WireEndpoint } from '../types/wire';
import type { BoardKind, BoardInstance, LanguageMode, WifiStatus } from '../types/board';
import {
  BOARD_KIND_FQBN,
  BOARD_SUPPORTS_ESPIDF,
  readWaitingFiles,
  BOARD_SUPPORTS_MICROPYTHON,
  EMULATED_WIFI_SSIDS,
  isKnownBoardKind,
  isPiBoardKind,
  isStm32BoardKind,
} from '../types/board';
import { annotateSerialChunk } from '../utils/serialDiagnostics';
import { bluetoothNote } from '../utils/bluetoothNote';
import { blockedByBoardGate, reportBoardRunRefused } from '../lib/proBoardGate';
import { getSerialTxInterceptor } from '../lib/proHardwareSerial';
import { boardBox, boardSize, normalizeRotation, normalizeScale } from '../utils/boardGeometry';
import { refusalText, savedProgramFor } from '../utils/firmwareLoader';
import { calculatePinPosition } from '../utils/pinPositionCalculator';
import {
  useOscilloscopeStore,
  type OscRun,
  type OscSample,
  type OscSeed,
} from './useOscilloscopeStore';
import { RaspberryPi3Bridge } from '../simulation/RaspberryPi3Bridge';
import { PiBridgeShim } from '../simulation/PiBridgeShim';
import { Esp32Bridge } from '../simulation/Esp32Bridge';
import type { PinDac, Ws2812Pixel } from '../simulation/Esp32Bridge';
import { createEsp32Bridge } from '../simulation/Esp32BridgeFactory';
import { Stm32Bridge } from '../simulation/Stm32Bridge';
import { createStm32Engine } from '../simulation/Stm32EngineFactory';
import { CHIP_GROUP_PREFIX, useEditorStore } from './useEditorStore';
import { useProjectStore } from './useProjectStore';
import {
  boardlessProgram,
  changeLanguageFiles,
  dropIdleGroup,
  fateOfProgram,
  giveProgramBack,
  hasWaitingFiles,
  languageOn,
  giveProgramToBoard,
  handProgramOn,
  isProgramFile,
  programAfter,
  programLanguage,
  takeBoardlessProgram,
} from '../utils/boardlessSketch';
import {
  fingerprintSources,
  type BoardBuildSettings,
  type FingerprintFile,
} from '../utils/sourceFingerprint';
import { useVfsStore } from './useVfsStore';
import { buildProjectSdImage, cardFullNote, decodeSdFiles } from '../utils/sdCardFiles';
import {
  autoWireColor,
  DEFAULT_WIRE_COLOR,
  normalizeWireWaypoints,
  previewElbow,
} from '../utils/wireUtils';
import { computeWireSplit } from '../utils/wireSplit';
import { isSamePin } from '../utils/wireStartPin';
import { generateUUID } from '../utils/uuid';
import { toOurFormat } from '../utils/savedProject';
import {
  routeAroundObstacles,
  collectComponentObstacles,
  collectComponentRects,
  collectWireSegments,
  endpointKeepOut,
} from '../utils/wireAutoRoute';
import { readPinInfo } from '../utils/readPinInfo';
import { isBreadboard } from '../utils/breadboardNets';
import { isBoardSeated } from '../utils/socketSnap';
import { computeSeating, SEAT_TOLERANCE } from '../utils/breadboardSnap';
import {
  BREADBOARD_PITCH,
  boardPadOffsets,
  boardSeatWireId,
  breadboardHolesInUse,
  canSeatOnBreadboard,
  holeWorld,
  isOverTerminalArea,
  isSeatableBreadboard,
  planBoardSeat,
  readBoardHeader,
  type BoardHeader,
  type BoardSeatPlan,
} from '../utils/boardSeat';
import { createSerialBatcher } from './serialBatcher';
import { emitSerialTap, emitSimulatorNote } from './serialTap';
import { applySerialWireDisplay, applySerialWireTransmit, nominalBaud } from './serialWire';
import type { SerialLink } from './serialWire';

/** A simulator that publishes the line its console is clocking. */
type SerialLineReporter = {
  onBaudRateChange: ((baud: number, link: SerialLink) => void) | null;
};
import {
  reensureSerialHooks as icReensureSerialHooks,
  bindBoard as icBindBoard,
  unbindBoard as icUnbindBoard,
  updateWires as icUpdateWires,
  setInterconnectRuntime,
  type TimedSim,
} from '../simulation/Interconnect';
import {
  SENSOR_CONTROLS,
  getSensorControl,
  getSensorControlForComponent,
  projectSensorValues,
} from '../simulation/sensorControlConfig';
import { SINGLE_WIRE_SENSOR_MODELS } from '../simulation/sensorModels';
import type { LineSupport } from '../simulation/line/LineHost';
import { traceBoardGpio } from '../simulation/PinTrace';
import { isChipPart } from '../simulation/customChips/chipBackedParts';
import {
  attachSpiDevice,
  busRegistry,
  createStoreNetResolver,
  RemoteSpiLane,
  type HardwareBusSignal,
} from '../simulation/buses';
import { inputDoors } from '../simulation/buses/boardPins';
import { RemoteI2cLane } from '../simulation/buses/remoteI2c';
import { RemoteUartLane } from '../simulation/buses/remoteUart';
import { I2cEchoListeners } from '../simulation/buses/i2cEchoListeners';
import { remotePullLane, type RemotePullLane } from '../simulation/buses/remotePulls';
import { i2cPartWorkerPin, parseI2cAddress } from '../simulation/parts/i2cPart';
import {
  loadSdBusChip,
  SdSpiCard,
  sdCardRemoteBlobWrite,
  sdCardHasRemoteModel,
  sdCardRemoteModel,
  sdSpiFabricDevice,
} from '../simulation/parts/sdSpiCard';
import {
  getSensorUpdate,
  isReplayingProjectValues,
  replayProjectSensorValues,
} from '../simulation/SensorUpdateRegistry';

// ── Sensor pre-registration ──────────────────────────────────────────────────
// Sensors whose model drives its own line (DHT22, HC-SR04) — declared once in
// simulation/sensorModels, which the ESP32 bridge also reads to know which pads
// the host must not touch. Used here to pre-register them in the start_esp32
// payload so the worker has them before the firmware runs.
const SENSOR_COMPONENT_MAP = SINGLE_WIRE_SENSOR_MODELS;

/** Classic ESP32 ADC2 channel → GPIO (soc/adc_channel.h): ch0..9. */
const ESP32_ADC2_GPIO = [4, 0, 2, 15, 13, 12, 14, 27, 25, 26];

// ── I2C sensor pre-registration ───────────────────────────────────────────────
// An I2C sensor's worker record is keyed by a slot of its own component
// (i2cPartWorkerPin), not by a GPIO, and carries the component as its owner:
// the bus map the tab sends names the controller each owner is wired to.
// `addrProp` is the component property that overrides the default address.
interface I2cSensorDef {
  sensorType: string;
  defaultAddr: number;
  /**
   * Property keys that hold the I2C address, the first one set wins. The
   * keys, and their order, are those the part itself reads.
   */
  addrProp?: string | string[];
  /** The addresses the chip can be strapped to. Any other value is the default. */
  addrs?: number[];
  addrIsBool?: boolean; // true when addrProp is a boolean flag (e.g. AD0 → 0x68/0x69)
  addrBoolHigh?: number; // address when the boolean flag is truthy
  propertyKeys?: string[]; // additional sensor values to forward (e.g. temperature, pressure)
}

const I2C_SENSOR_MAP: Record<string, I2cSensorDef> = {
  mpu6050: {
    sensorType: 'mpu6050',
    defaultAddr: 0x68,
    addrProp: 'ad0',
    addrIsBool: true,
    addrBoolHigh: 0x69,
  },
  bmp280: {
    sensorType: 'bmp280',
    defaultAddr: 0x76,
    // As the part (ProtocolParts, 'bmp280'): `i2cAddress` is the name a
    // Grove brick sets, and SDO selects one of two addresses. Read as
    // `address` only, this record said 0x76 for a part that answers at 0x77.
    addrProp: ['i2cAddress', 'address'],
    addrs: [0x76, 0x77],
    propertyKeys: ['temperature', 'pressure'],
  },
  ds1307: { sensorType: 'ds1307', defaultAddr: 0x68 },
  ds3231: { sensorType: 'ds3231', defaultAddr: 0x68, propertyKeys: ['temperature'] },
  ssd1306: { sensorType: 'ssd1306', defaultAddr: 0x3c },
  pcf8574: { sensorType: 'pcf8574', defaultAddr: 0x27, addrProp: 'i2cAddress' },
};

/**
 * The address in the worker record of an I2C sensor, from the properties of
 * its component. It has to be the address the part puts its own record at:
 * the two are one record in the worker, keyed by the part's slot.
 */
export function i2cSensorAddress(
  metadataId: string,
  properties: Record<string, unknown>,
): number | null {
  const def = I2C_SENSOR_MAP[metadataId];
  if (!def) return null;
  const keys = ([] as string[]).concat(def.addrProp ?? []);
  const raw = keys.map((key) => properties[key]).find((v) => v !== undefined && v !== null);
  if (def.addrIsBool) {
    // Boolean flag (e.g. AD0 on MPU-6050): truthy → high address
    const high = raw === true || raw === 'true' || raw === '1';
    return high ? (def.addrBoolHigh ?? def.defaultAddr) : def.defaultAddr;
  }
  const addr = parseI2cAddress(raw, def.defaultAddr);
  return def.addrs && !def.addrs.includes(addr) ? def.defaultAddr : addr;
}

// ── Legacy type aliases (keep external consumers working) ──────────────────
/**
 * The active board's kind.
 *
 * This was a four-literal union left over from when those were the only boards
 * Velxio had, while setBoardType below already handled the whole space by
 * casting to BoardKind. The stale narrow type is one of the three copies that
 * made an ESP32 project unimportable (#268) — the zip importer and the import
 * dispatcher each carried their own. It is BoardKind, which is what it always
 * was at runtime; the overlay's kinds register into that union too.
 */
export type BoardType = BoardKind;

// BOARD_FQBN and BOARD_LABELS used to live here: two more four-board records
// from the same era, exported and imported by nothing. The names that are
// actually used are BOARD_KIND_LABELS (types/board.ts, exhaustive over
// BoardKind) and the fqbn each board declares. Removed rather than widened —
// a fifth stale copy of "Velxio has four boards" is not worth keeping.

export const DEFAULT_BOARD_POSITION = { x: 50, y: 50 };
export const ARDUINO_POSITION = DEFAULT_BOARD_POSITION;

/** The level a pad's own pull gives it with nothing outside on it; none when it floats. */
function pullLevel(pins: PinManager, pin: number): boolean | undefined {
  const pull = pins.getPinPull(pin);
  return pull === 0 ? undefined : pull === 1;
}

// ── Lightweight shim wrapping Esp32Bridge so component simulations (DHT22, etc.)
// can call setPinState / pinManager just like they would on a local simulator. ──
// Exported for tests only: the ADC channel map below is chip-specific and was
// wrong for two whole chip families for months with nothing asserting it.
export class Esp32BridgeShim {
  pinManager: PinManager;
  // Digital input pins are driven from the SPICE solve
  // (connectDigitalInputsToMcu), not the part-level seed — so a button reads
  // the real circuit (pull-up, GND, shorts) like hardware. Parts check this
  // flag and skip their direct setPinState seed for this board.
  readonly spiceDrivenInputs = true;
  onSerialData: ((ch: string) => void) | null = null;
  onPinChangeWithTime: ((pin: number, state: boolean, timeMs: number) => void) | null = null;
  onBaudRateChange: ((baud: number) => void) | null = null;
  /** Levels the circuit applies; the engine only reports the ones it drives. */
  private readonly externalScope: BridgeScopeFeed;
  private bridge: Esp32Bridge;

  /** The clock this board's scope samples are stamped on (see boardScopeClockMs). */
  scopeClockMs(): number {
    return this.externalScope.clockMs();
  }
  /** See scopeUndrawnBusSignal. */
  get scopeDrawsHardwareBuses(): boolean {
    return this.externalScope.drawsHardwareBuses;
  }

  /**
   * Canvas parts waiting for a decoded WS2812 frame, keyed by their DIN pin.
   *
   * A NeoPixel part normally recovers its colours by timing the edges on DIN
   * (createNeopixelDecoder), which is what a bit-banging core like the AVR
   * produces. The ESP32 does not bit-bang: Adafruit_NeoPixel drives the pixel
   * through the RMT peripheral, the engine consumes that stream itself, and
   * the pin never toggles — so the edge decoder sees nothing and the part
   * stays black forever, with no error anywhere (the "NeoPixel never lights on
   * ESP32" reports). The engine hands us the decoded frame instead; this is
   * where a part collects it.
   *
   * Keyed by pin, and the shim is already per-board, so two boards each with a
   * pixel on GPIO 6 stay separate.
   */
  private ws2812Sinks = new Map<number, (pixels: Ws2812Pixel[]) => void>();

  /**
   * The board's SPI lane when the firmware runs in a backend worker (project
   * board-buses-2026-09, F4): the controller port the worker's bytes arrive
   * on, and the bus map that goes the other way. Built for every ESP32 board
   * and used only when the bridge has no ports of its own, which is exactly
   * when the CPU is not in this tab.
   */
  private readonly remoteLane: RemoteSpiLane;
  /**
   * The same board's I2C, for the same worker (F5): its controllers as ports
   * for the fabric, and the half of the bus map that says which controller
   * each I2C target is on. It travels with the SPI half on the same message.
   */
  private readonly i2cLane: RemoteI2cLane;
  /**
   * The same board's UART, for the same worker (F6): its controllers as
   * ports, fed with the bytes the worker relays and carrying what a part
   * answers back, and the half of the map that says which controller each
   * UART endpoint's legs are wired to.
   */
  private readonly uartLane: RemoteUartLane;
  /**
   * The owners of the sensor records this shim sent its worker, by the
   * worker's pin. The UART half of the map names, among them, the ones the
   * fabric put on no wire of this board, so the worker keeps those silent
   * instead of leaving them on the UART their record alone named.
   */
  private readonly sensorOwners = new Map<number, string>();
  /** The module pulls on this board's pins, the `pulls` half of the map. */
  private readonly pullLane: RemotePullLane;

  constructor(bridge: Esp32Bridge, pm: PinManager) {
    this.bridge = bridge;
    this.externalScope = new BridgeScopeFeed(bridge);
    this.pinManager = pm;
    this.i2cLane = new RemoteI2cLane(bridge.boardId, bridge.boardKind);
    this.uartLane = new RemoteUartLane(bridge.boardId, bridge.boardKind, (unit, bytes) =>
      bridge.sendSerialBytes(bytes, unit),
    );
    this.remoteLane = new RemoteSpiLane(
      bridge.boardId,
      bridge.boardKind,
      (spi) =>
        (
          bridge as unknown as {
            sendBusMap?: (m: unknown[], i2c?: unknown[], uart?: unknown[]) => void;
          }
        ).sendBusMap?.(spi, this.i2cLane.poll().i2c, this.uartLane.poll(this.sensorOwners.values()).uart),
      (owner, attrs) =>
        (
          bridge as unknown as {
            sendBusAttrs?: (o: string, a: Record<string, number>) => void;
          }
        ).sendBusAttrs?.(owner, attrs),
    );
    // The worker's MOSI bytes, and the chip selects the SPI peripheral drives
    // itself. They arrive in order with the pin edges around them, so the
    // fabric arbitrates them with the same information a local engine gives
    // it. What a device here answers goes nowhere: see RemoteSpiPort.
    bridge.onSpiBatch = (mosi) => this.remoteLane.port?.deliver(mosi);
    // Only the lane's own controller: the worker also relays HSPI's selects,
    // and HSPI's CS0 is not the pad this port's CS0 is on.
    bridge.onSpiCsChange = (csIdx, low, unit) => {
      const port = this.remoteLane.port;
      if (!port || (unit !== undefined && unit !== port.unit)) return;
      port.hardwareCs(csIdx, low);
    };
    // What a hosted model wrote (the guest saved to the card) comes back as a
    // span, because the worker keeps the bytes no sink here can see.
    bridge.onBusBlob = (owner, name, offset, data, blobId) =>
      this.remoteLane.applyBlob(owner, name, offset, data, blobId);
    // The bytes the guest transmitted on each UART, into that controller's
    // port; what an endpoint here answers goes back through sendSerialBytes.
    bridge.onUartTxBytes = (uart, bytes) => this.uartLane.deliver(uart, bytes);
    // The start config asks for the I2C and UART halves as they are when the
    // socket opens: a first Run may come before any membership change pushed
    // one.
    // The module pulls on the board's pins, for the worker's pad model: sent
    // with the start and whenever a part's resistors come or go.
    this.pullLane = remotePullLane(pm, (pulls) =>
      (bridge as unknown as { sendPullMap?: (m: unknown[]) => void }).sendPullMap?.(pulls),
    );
    (bridge as unknown as { onBusMapRequest?: unknown }).onBusMapRequest = () => ({
      i2c: this.i2cLane.poll().i2c,
      uart: this.uartLane.poll(this.sensorOwners.values()).uart,
      pulls: this.pullLane.poll().pulls,
    });
  }

  setPinState(pin: number, state: boolean): void {
    this.bridge.sendPinEvent(pin, state);
    this.reportExternalLevel(pin, state);
  }

  /**
   * Nothing in the circuit drives the pad any more (its wire was deleted): it
   * goes back to its own pull, or floats. Optional call: a stand-in bridge may
   * have nothing to let go of.
   */
  releasePinState(pin: number): void {
    const pull = pullLevel(this.pinManager, pin);
    this.bridge.releasePinEvent?.(pin, pull);
    if (pull !== undefined) this.reportExternalLevel(pin, pull);
  }

  /** What the program reads through the circuit (simulation/readBack/), of an engine that can ask. */
  seatReadBack(desk: ReadBackDesk): ReadBackSeat | null {
    const bridge = this.bridge as { seatReadBack?: (desk: BridgeDesk) => ReadBackSeat | null };
    const level = (pin: number, state: boolean) =>
      fromSolve(() => this.reportExternalLevel(pin, state));
    return bridge.seatReadBack?.({ ...desk, level }) ?? null;
  }

  /**
   * The level the circuit has on the board's reset pad: LOW holds the chip in
   * reset. A bridge whose engine has the pin takes it, running or not.
   */
  setResetPin(level: boolean): void {
    (this.bridge as { setResetPin?: (level: boolean) => void }).setResetPin?.(level);
  }

  /** The board's supply, in volts, which its ADC converts against (partUtils.analogRailVolts). */
  get analogRail(): number {
    return boardPinGroupFor(this.bridge.boardKind).vcc;
  }

  /**
   * Show the oscilloscope a level the CIRCUIT applied.
   *
   * The engine reports `gpio_change` when the FIRMWARE drives a pad; an
   * `esp32_gpio_in` injection moves the guest's GPIO_IN register and comes
   * back as nothing, so a probed button pin drew the last driven level for
   * ever (see simulation/externalPinScope). Skipped when the bridge dropped
   * the injection because a backend sensor owns that line — reporting a level
   * that was never applied is the one thing worse than reporting none.
   */
  private reportExternalLevel(pin: number, state: boolean): void {
    if (this.bridge.ownsSensorPin(pin)) return;
    // The pad lives in another process, so its drive can only be asked of the
    // sticky "has driven this session" set — the same gate the connector uses
    // to decide what to inject in the first place.
    if (this.pinManager.getOutputPins().has(pin)) return;
    // The wire's level channel hears it too: a chip in this tab watching the
    // pin (an in-browser ESP32 engine hosts chips here) reads the
    // PinManager's level, and the injection only moved the guest's GPIO_IN
    // (finding chip-board-pin-read-blind-to-other-parts; the AVR's
    // setPinState is the model). Same gates as the scope: not for a pad the
    // guest drives, nor for a line a backend sensor owns.
    this.pinManager.triggerPinChange(pin, state, 'external');
    this.externalScope.emit(this.onPinChangeWithTime, pin, state);
  }

  /**
   * The same thing under the name the bridge uses. `detectSimulatorKind` in
   * simulation/customChips/simulatorBridges.ts identifies an ESP32 host by
   * this method, and says so in its own header comment, but the shim only
   * ever had `setPinState`. So a custom chip on an ESP32 board was classified
   * 'unknown' and took the browser chip runtime rather than the backend one:
   * the chip ran in the tab while its firmware ran in QEMU, which is exactly
   * the split docs/wiki/custom-chips-esp32-backend-runtime.md exists to avoid.
   */
  sendPinEvent(pin: number, state: boolean): void {
    this.bridge.sendPinEvent(pin, state);
  }

  /**
   * Whether custom chips wired to this board run in the bridge's backend
   * worker (CustomChipPart ships the WASM with registerSensor) or in the
   * browser runtime. The OSS QEMU bridge has no opinion and hosts them; an
   * overlay's in-browser engine answers false, because a chip handed to it
   * as a sensor would never run. Read by simulatorBridges.hostsChipsInWorker.
   */
  hostsCustomChips(): boolean {
    const b = this.bridge as unknown as { hostsCustomChips?: () => boolean };
    return typeof b.hostsCustomChips === 'function' ? b.hostsCustomChips() !== false : true;
  }

  /** Whether the bridge's engine runs a copy of an I2C part of this type (simulatorBridges.hostsI2cModel). */
  hostsI2cModel(type: string): boolean {
    return (this.bridge as unknown as { hostsI2cModel?: (t: string) => boolean }).hostsI2cModel?.(type) === true;
  }

  /** Send the worker the board's SPI bus map, for a board whose firmware runs
   *  there. A board running in this tab has no worker and its bridge has no
   *  sendBusMap, so this is a no-op for it. */
  pushBusMap(): void {
    this.remoteLane.pushMap();
  }

  /**
   * Send the I2C half of the map alone when it changed since the last one
   * (F5). It runs whenever the registry says this board's I2C membership may
   * have changed (onI2cMapChange: a target placed or gone, a wire moved
   * mid-run) and after a part registers or drops a sensor record; the lane
   * compares, so a call that changes nothing sends nothing. Same no-op rule
   * as pushBusMap.
   */
  pushI2cMap(): void {
    const { i2c, changed } = this.i2cLane.poll();
    if (!changed) return;
    (this.bridge as unknown as { sendI2cBusMap?: (m: unknown[]) => void }).sendI2cBusMap?.(i2c);
  }

  /**
   * The UART half of the map alone when it changed since the last one (F6):
   * an endpoint placed, moved or gone, a controller rerouted, a sensor record
   * sent or withdrawn. Same compare-then-send rule as the I2C half.
   */
  pushUartMap(): void {
    const { uart, changed } = this.uartLane.poll(this.sensorOwners.values());
    if (!changed) return;
    (this.bridge as unknown as { sendUartBusMap?: (m: unknown[]) => void }).sendUartBusMap?.(uart);
  }

  /** A responder's live inputs, for the worker that hosts its model. Same
   *  no-op rule as pushBusMap for a board running in this tab. */
  pushBusAttrs(owner: string, attrs: Record<string, number>): void {
    this.remoteLane.pushAttrs(owner, attrs);
  }

  /**
   * The board's OWN microSD slot, on the bus fabric (project
   * board-buses-2026-09, F4).
   *
   * A slot soldered to the board is a device of the bus like any canvas card:
   * it is on the bus its clock pin is on, and it only answers while its own
   * chip select is low, which is what lets the panel and the card share the
   * other three wires. Until F4 the QEMU worker was handed the image in its
   * start config and served it from a Python card of its own
   * (`esp32_sd_slave.py`), a third hand-kept copy of the same protocol; now
   * the slot travels in the bus map like everything else and the portable
   * model answers beside the guest.
   *
   * The card object stays here regardless, because it is what the SD panel
   * lists: the worker sends back every span the hosted model writes
   * (`bus_blob`), so this copy follows the guest's writes.
   */
  syncBuiltinSdCard(): void {
    // Only for a board whose CPU is NOT in this tab. An in-browser engine puts
    // the same slot on the bus itself, under the same owner, and two cards
    // built from two images racing for one owner is precisely the attach-order
    // bug this project exists to remove.
    if (this.bridgeHasOwnPorts()) {
      this.sdHandle?.();
      this.sdHandle = null;
      this.sdCard = null;
      this.sdImageBytes = 0;
      return;
    }
    const slot = getProBoard(this.bridge.boardKind)?.builtInSd;
    const pins =
      slot && slot.bus === 'spi' && slot.sck !== undefined
        ? { sck: slot.sck, mosi: slot.mosi, miso: slot.miso, cs: slot.csPin }
        : null;
    const image = this.bridge.sdImage;
    if (!pins || !image) {
      this.sdHandle?.();
      this.sdHandle = null;
      this.sdCard = null;
      this.sdImageBytes = 0;
      return;
    }
    if (!this.sdCard) {
      this.sdImageBytes = image.length;
      this.sdCard = new SdSpiCard(image);
      this.sdCard.setCs(false);
    }
    const card = this.sdCard;
    const bytes = this.sdImageBytes;
    const boardId = this.bridge.boardId;
    loadSdBusChip();
    this.sdHandle?.();
    const unpublish = registerSdImageReader(boardId, () => {
      const image = card.dumpImage(bytes);
      return image.length > 0 ? image : null;
    });
    // The owner is the one the overlay's own built-in registration uses, so a
    // board that switches between the in-browser engine and QEMU replaces the
    // slot instead of ending up with two cards answering one bus.
    const handle = attachSpiDevice(
      {
        owner: `builtin:${boardId}:sd`,
        pins: {
          sck: { kind: 'board', boardId, pin: pins.sck },
          ...(pins.mosi === undefined
            ? {}
            : { mosi: { kind: 'board' as const, boardId, pin: pins.mosi } }),
          ...(pins.miso === undefined
            ? {}
            : { miso: { kind: 'board' as const, boardId, pin: pins.miso } }),
          cs: { kind: 'board', boardId, pin: pins.cs },
        },
        // SD cards clock on modes 0 and 3, and CS (DAT3) carries the card's
        // own pull-up: a slot whose select the guest has not driven yet reads
        // as deselected and stays quiet.
        modes: [0, 3],
        csWhenFloating: 'deselected',
        remoteModel: () => {
          const model = sdCardRemoteModel(card, bytes);
          if (!model) return null;
          // A built-in names BOARD pins, not pad names, so the map the model's
          // own chip-select watch needs is spelled out here.
          const pinMap: Record<string, number> = { SCK: pins.sck, CS: pins.cs };
          if (pins.mosi !== undefined) pinMap.DI = pins.mosi;
          if (pins.miso !== undefined) pinMap.DO = pins.miso;
          return { ...model, pinMap };
        },
        hasRemoteModel: () => sdCardHasRemoteModel(card, bytes),
        remoteBlobWrite: sdCardRemoteBlobWrite(card),
      },
      sdSpiFabricDevice(card),
    );
    this.sdHandle = () => {
      handle.dispose();
      unpublish();
    };
  }

  /** True when the engine behind this shim runs in the tab and publishes its
   *  own controller ports; false for the QEMU lane. */
  private bridgeHasOwnPorts(): boolean {
    const bridge = this.bridge as unknown as {
      getBusBinding?: (pins: unknown) => unknown | null;
    };
    if (typeof bridge.getBusBinding !== 'function') return false;
    try {
      return bridge.getBusBinding({
        onPinChange: () => () => {},
        peekPinState: () => null,
        driveInput: () => {},
      }) != null;
    } catch {
      return false;
    }
  }

  private sdCard: SdSpiCard | null = null;
  private sdHandle: (() => void) | null = null;
  private sdImageBytes = 0;

  /** One byte into the guest's RX of UART `uart`. What a part on the fabric
   *  answers arrives through its controller port; this is the byte-sized form
   *  of sendSerialBytes for callers that already hold one byte. */
  sendSerialByte(byte: number, uart = 0): void {
    this.sendSerialBytes([byte & 0xff], uart);
  }

  /**
   * Claim the decoded WS2812 frames going out on `pin` while the part is
   * attached. Returns the unsubscribe, like every other part subscription.
   */
  subscribeWs2812(pin: number, sink: (pixels: Ws2812Pixel[]) => void): () => void {
    this.ws2812Sinks.set(pin, sink);
    return () => {
      if (this.ws2812Sinks.get(pin) === sink) this.ws2812Sinks.delete(pin);
    };
  }

  /** The store hands a frame the engine decoded to whoever claimed that pin. */
  publishWs2812(pin: number, pixels: Ws2812Pixel[]): void {
    const sink = this.ws2812Sinks.get(pin);
    if (!sink) return;
    try {
      sink(pixels);
    } catch (e) {
      console.warn(`[Esp32BridgeShim] ws2812 sink for pin ${pin} threw`, e);
    }
  }

  getCurrentCycles(): number {
    // Deliberately -1, even when the in-browser engine below DOES have a cycle
    // counter: several parts read `getCurrentCycles() >= 0` to tell an AVR from
    // an ESP32 bridge (ComplexParts' servo picks its whole strategy on it).
    // Guest TIME is exposed separately, through getGuestMicros(), and the
    // cycle clock the interconnect times edges on through linkClock().
    return -1;
  }
  /**
   * The engine's cycle clock and edge scheduler, for the interconnect's timed
   * delivery between boards (Interconnect.ts, #397): a board wired to this
   * one hears its edges at their spacing in guest time, and this one hears
   * the other's so. Null (the default, the QEMU bridge) keeps the immediate
   * write.
   */
  linkClock(): TimedSim | null {
    const b = this.bridge as unknown as { linkClock?: () => TimedSim | null };
    return typeof b.linkClock === 'function' ? b.linkClock() : null;
  }
  getClockHz(): number {
    return 240_000_000;
  }
  /**
   * Elapsed guest time in microseconds, or -1 when this board's clock is not
   * readable from the browser (backend QEMU runs in another process).
   *
   * An in-browser engine carries its own virtual clock, and a part generating a
   * time-varying signal has to step it on THAT clock — see `guestMillis` in
   * simulation/parts/partUtils. Optional on the bridge: the stock QEMU
   * `Esp32Bridge` does not implement it and answers -1 here.
   */
  getGuestMicros(): number {
    const b = this.bridge as unknown as { getGuestMicros?: () => number };
    return typeof b.getGuestMicros === 'function' ? b.getGuestMicros() : -1;
  }
  isRunning(): boolean {
    return this.bridge.connected;
  }
  serialWrite(text: string): void {
    this.bridge.sendSerialBytes(Array.from(new TextEncoder().encode(text)));
  }
  /**
   * Feed RAW BYTES into a hardware UART's RX. Use this, not `feedUart`, for
   * anything that is not text.
   *
   * `feedUart`/`serialWrite` take a string and run it through TextEncoder,
   * which is UTF-8: every byte >= 0x80 comes out as TWO bytes. That is
   * invisible for NMEA or AT chatter and silently fatal for a binary frame —
   * a reply of `AA 55 04 00 FF FD 01 FD 55 AA` reaches the guest as
   * `C2 AA 55 04 00 C3 BF C3 BD 01 C3 BD 55 C2 AA` and no parser recovers.
   * Byte-oriented device models (framed UART protocols with checksums and
   * 0xAA/0x55 sync words) need the bytes to arrive as written.
   */
  sendSerialBytes(bytes: number[], uart = 0): void {
    this.bridge.sendSerialBytes(bytes, uart);
  }
  /**
   * Feed TEXT into a hardware UART's RX from an external part (GPS module,
   * a wired peer board via Interconnect, …). Uniform seam across simulators
   * (`sim.feedUart(uart, data)`). The backend QEMU worker routes the bytes
   * into the requested UART (0 = Serial / GPIO3, 2 = Serial2 / GPIO16 on
   * the classic ESP32 pinout). Text only — see `sendSerialBytes` above.
   */
  feedUart(uart: number, data: string): boolean {
    this.bridge.sendSerialBytes(Array.from(new TextEncoder().encode(data)), uart);
    return true;
  }
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  getADC(): any {
    return null;
  }

  /**
   * GPIO -> ADC channel, for `setAdcVoltage` and `setAdcWaveform`.
   *
   * The mapping is CHIP-specific, and there are two sources for it:
   *
   *   1. The bridge, when it implements `adcChannelForGpio`. A bridge that
   *      knows which engine will run the board is the better authority,
   *      because the answer can differ per BACKEND and not just per chip
   *      (see the QEMU-only indices below). Private overlays install such a
   *      bridge; it answers before connect(), which matters because part
   *      attaches seed their ADC values before the run starts.
   *   2. This map, otherwise. The plain `Esp32Bridge` does not implement
   *      the method, so every QEMU-backed run lands here.
   *
   * Chip coverage of the fallback, all QEMU-backed:
   *   - Classic ESP32: ADC1 on GPIO 36-39 (CH0-3) and 32-35 (CH4-7).
   *   - ESP32-S3 family, including xiao-esp32-s3 and the S3-based
   *     arduino-nano-esp32: ADC1 = GPIO 1-10 (CH0-9), ADC2 = GPIO 11-20 at
   *     channel index 10-19, which is what the machine's SENS stub uses.
   *     Without this branch analogRead always saw 0 there (2026-07
   *     emulation-gaps audit, F1).
   *   - ESP32-C3 family: ADC1 = GPIO0-4 -> CH0-4, and GPIO5 (ADC2_CH0) at
   *     index 5. Verified against the qemu SARADC: esp32_adc_set{channel:3}
   *     is what analogRead(3) returns (emulation-gaps harness, 2026-07-31).
   *
   * This used to be TWO methods with the same name in this class body, one
   * holding the per-chip map and one holding the bridge delegation. Only
   * the later definition existed at runtime, so the per-chip map was dead
   * code and every QEMU run fell through to the classic ESP32 map: an S3 or
   * C3 board resolved -1 for its real ADC pins and setAdcVoltage dropped the
   * value, silently, which is the regression the per-chip map had been
   * written to fix. esbuild warned on every build ("Duplicate member
   * adcChannelForPin in class body") and the warning scrolled past.
   */
  private adcChannelForPin(pin: number): number {
    const b = this.bridge as unknown as { adcChannelForGpio?: (gpio: number) => number };
    if (typeof b.adcChannelForGpio === 'function') return b.adcChannelForGpio(pin);
    const kind = this.bridge.boardKind as string;
    if (kind === 'esp32-s3' || kind === 'xiao-esp32-s3' || kind === 'arduino-nano-esp32') {
      if (pin >= 1 && pin <= 10) return pin - 1;
      if (pin >= 11 && pin <= 20) return 10 + (pin - 11);
      return -1;
    }
    if (
      kind === 'esp32-c3' ||
      kind === 'xiao-esp32-c3' ||
      kind === 'aitewinrobot-esp32c3-supermini'
    ) {
      return pin >= 0 && pin <= 5 ? pin : -1;
    }
    if (pin >= 36 && pin <= 39) return pin - 36; // GPIO 36→CH0 … 39→CH3
    if (pin >= 32 && pin <= 35) return pin - 28; // GPIO 32→CH4 … 35→CH7
    // Classic ESP32 ADC2: GPIO4/0/2/15/13/12/14/27/25/26 → ch0..9, answered as
    // 10 + ch (channels ≥ 10 are the second unit, the same convention the S3
    // map above uses for GPIO11-20). Until 2026-10-29 these pins answered -1,
    // so setAdcVoltage dropped the value and analogRead() read 0 on every
    // engine: a pH probe on GPIO27 and an NTC on GPIO26 printed pH 0.0 / -90 C.
    const adc2 = ESP32_ADC2_GPIO.indexOf(pin);
    if (adc2 >= 0) return 10 + adc2;
    return -1;
  }

  setAdcVoltage(pin: number, voltage: number): boolean {
    const channel = this.adcChannelForPin(pin);
    if (channel < 0) return false;
    // The exact pad voltage, fraction and all: a 12-bit step over 3.3 V is
    // 0.806 mV, so rounding to whole millivolts here skipped 795 of the 4096
    // codes before any engine saw the value, and the in-browser engine
    // converts fractional millivolts at the attenuation the sketch set
    // (velxio/velxio-prod#171).
    this.bridge.setAdc(channel, voltage * 1000);
    return true;
  }

  /** The pins the chip has an analog output (a DAC) on, on an engine that has it too. */
  get analogOutputs(): readonly number[] {
    return (this.bridge as unknown as { analogOutputs?: readonly number[] }).analogOutputs ?? [];
  }

  /**
   * The ADC pad `pin` is on one wire with `output`, a pin that an analog output
   * of the chip holds: a conversion reads what the output is at by then, where
   * a solve has what it was at some time ago. False on an engine with no way
   * to do it: the pad then takes the solve's voltage, as any other.
   */
  followAnalogOutput(pin: number, output: number): boolean {
    const channel = this.adcChannelForPin(pin);
    if (channel < 0) return false;
    const b = this.bridge as unknown as { followAdc?: (channel: number, gpio: number) => boolean };
    return b.followAdc?.(channel, output) ?? false;
  }

  /**
   * Nothing feeds this ADC pad any more: its voltage goes, and a signal that
   * repeats with it. An overlay's bridge may have a way to say so (`clearAdc`);
   * for the QEMU worker it is the 0 V of a channel never fed.
   */
  clearAdcVoltage(pin: number): void {
    const channel = this.adcChannelForPin(pin);
    if (channel < 0) return;
    const b = this.bridge as unknown as { clearAdc?: (channel: number) => void };
    if (typeof b.clearAdc === 'function') {
      b.clearAdc(channel);
      return;
    }
    this.bridge.clearAdcWaveform(channel);
    this.bridge.setAdc(channel, 0);
  }

  /**
   * Push a 12-bit waveform LUT to QEMU for per-read ADC interpolation.
   * Call once per SPICE `.tran` solve; QEMU interpolates at every MMIO
   * read against its virtual clock. See `Esp32Bridge.setAdcWaveform`.
   *
   * `pin` follows the same GPIO→channel mapping as `setAdcVoltage`.
   * `samples` are 12-bit raw values (0-4095) aligned on a uniform grid.
   */
  setAdcWaveform(pin: number, samples: Uint16Array, periodNs: number): boolean {
    const channel = this.adcChannelForPin(pin);
    if (channel < 0) return false;
    this.bridge.setAdcWaveform(channel, samples, periodNs);
    return true;
  }
  getMCU(): null {
    return null;
  }
  start(): void {
    /* managed by bridge */
  }
  stop(): void {
    /* managed by bridge */
  }
  reset(): void {
    /* managed by bridge */
  }
  setSpeed(_s: number): void {
    /* no-op */
  }
  getSpeed(): number {
    return 1;
  }
  loadHex(_hex: string): void {
    /* no-op */
  }
  loadBinary(_b64: string): void {
    /* no-op */
  }

  // ── Generic sensor registration (board-agnostic API) ──────────────────────
  // ESP32 delegates sensor protocols to the backend QEMU.

  /** The line contract's declaration: whatever the bridge behind this shim
   *  can host (the QEMU worker's models, or an in-browser engine's). */
  lineSupport(): LineSupport {
    return this.bridge.lineSupport();
  }

  registerSensor(type: string, pin: number, properties: Record<string, unknown>): boolean {
    this.bridge.sendSensorAttach(type, pin, properties);
    this.noteSensorOwner(pin, properties);
    // An I2C or UART part registers with the fabric in the same attach,
    // before or after this call: look once both are done.
    queueMicrotask(() => {
      this.pushI2cMap();
      this.pushUartMap();
    });
    return true; // backend handles the protocol
  }

  /** The identity the worker's record carries for the bus map (uart_bus_table.owner_of). */
  private noteSensorOwner(pin: number, properties: Record<string, unknown>): void {
    const owner = properties['owner'] ?? properties['component_id'];
    if (typeof owner === 'string' && owner) this.sensorOwners.set(pin, owner);
    else this.sensorOwners.delete(pin);
  }

  /**
   * Does the worker run this part (its record is there)? It then drives the
   * board's pads from the worker, where the tab does not see what it puts on
   * them: connectDigitalInputsToMcu and connectAnalogInputsToMcu let go of no
   * pad it is on. A custom chip is one, on a board that hosts them there.
   */
  hostsPart(componentId: string): boolean {
    return [...this.sensorOwners.values()].includes(componentId);
  }

  /** Pins a backend-emulated single-wire sensor drives itself. The generic
   *  seam connectDigitalInputsToMcu asks before thresholding a pin into the
   *  guest — see simulation/partPinOwnership for the same rule on the part
   *  side. Both exist because they know different halves: the part layer knows
   *  what the canvas attached, the bridge knows what the worker was told. */
  ownsPin(pin: number): boolean {
    // Optional call on purpose: this shim wraps whichever bridge the build
    // installed (the OSS QEMU one, or an overlay's in-browser engine), and a
    // missing answer must degrade to "not owned", never to a TypeError thrown
    // inside the SPICE subscription.
    return this.bridge.ownsSensorPin?.(pin) ?? false;
  }

  /**
   * Expose the underlying Esp32Bridge so simulation parts can subscribe to
   * board-specific WS events (a worker-hosted chip's framebuffer, a camera
   * frame). Hooks should restore any handler they overwrite.
   */
  getBridge(): Esp32Bridge {
    return this.bridge;
  }

  // The shim has no SPI channel of its own (project board-buses-2026-09, F3).
  // A part is on this board's SPI because its pins are on a controller's nets,
  // and the in-browser engines answer each frame from their fabric port. A
  // QEMU board answers from the worker's own copy of the same bus (F4), fed by
  // the map this shim sends.

  /**
   * The bus fabric's binding for this board (project board-buses-2026-09).
   * The pins are this shim's PinManager. The SPI controller ports come from
   * the bridge when it has them: the in-browser engines, through the overlay's
   * delegating bridge, which keeps the same ports across every run. A QEMU
   * bridge has none of its own, so it gets the REMOTE port instead (F4): the
   * worker's bytes reach the tab's devices through it, and the responders that
   * have to answer travel the other way, as the bus map. An MCU reset the bridge reports reaches the fabric after
   * the board's pins were reset, so a chip select reads as undriven until the
   * rebooted firmware drives it again.
   */
  getBusBinding(): import('../simulation/buses').EngineBinding {
    const pins: import('../simulation/buses').BoardPins = {
      onPinChange: (pin, cb) => this.pinManager.onPinChange(pin, cb),
      peekPinState: (pin) => this.pinManager.peekPinState(pin),
      ...inputDoors(this),
      // The net a software I2C bus puts its pull-ups on (softI2c.ts): an
      // ESP32 says it released a line on the direction channel only.
      pinHost: this.pinManager,
    };
    const bridge = this.bridge as unknown as {
      getBusBinding?: (
        pins: import('../simulation/buses').BoardPins,
      ) => import('../simulation/buses').EngineBinding | null;
    };
    const binding = typeof bridge.getBusBinding === 'function' ? bridge.getBusBinding(pins) : null;
    if (!binding) {
      return { ...this.remoteLane.binding(pins), i2c: this.i2cLane.ports, uart: this.uartLane.ports };
    }
    return {
      ...binding,
      setResetHandler: (handler) =>
        binding.setResetHandler?.(
          handler
            ? () => {
                this.pinManager.hardResetPinStates();
                handler();
              }
            : null,
        ),
    };
  }
  updateSensor(pin: number, properties: Record<string, unknown>): void {
    this.bridge.sendSensorUpdate(pin, properties);
  }
  unregisterSensor(pin: number): void {
    this.bridge.sendSensorDetach(pin);
    this.sensorOwners.delete(pin);
    queueMicrotask(() => {
      this.pushI2cMap();
      this.pushUartMap();
    });
  }

  // ── I2C write-only device relay (SSD1306, PCF8574) ───────────────────────
  private _i2cTransactionListeners = new I2cEchoListeners();

  /** `owner` is the part's component id, which the worker's echo names. */
  addI2CTransactionListener(addr: number, fn: (data: number[]) => void, owner?: string): void {
    this._i2cTransactionListeners.add(addr, fn, owner);
    this.bridge.onI2cTransaction = (a: number, data: number[], o?: string) => {
      this._i2cTransactionListeners.deliver(a, data, o);
    };
  }

  removeI2CTransactionListener(addr: number, owner?: string): void {
    this._i2cTransactionListeners.remove(addr, owner);
    if (this._i2cTransactionListeners.size === 0) {
      this.bridge.onI2cTransaction = null;
    }
  }

  /** A rebuilt board gets a fresh shim. The parts on the canvas attach to it
   *  when the canvas renders next (DynamicComponent: the simulator of their
   *  board was built anew); until then their closures hold the old shim, so
   *  the new one starts with what the old one had. */
  adoptPartsFrom(prev: Esp32BridgeShim): void {
    // A NeoPixel part subscribed to the OLD shim: without this its pixel is
    // black from a bridge rebuild until the part is attached again.
    for (const [pin, sink] of prev.ws2812Sinks) this.ws2812Sinks.set(pin, sink);
    // SPI and I2C need nothing here: a device is on the board's bus because
    // its pins are on a controller's nets, and the fabric holds that binding
    // across every rebuild of the shim (project board-buses-2026-09).
  }

  /**
   * Attach (or clear, with null) the microphone sample source feeding the
   * board's I2S RX path: one signed 16-bit sample per call. The in-browser
   * JS-engine bridges implement setMicrophoneSource (velxio-prod overlay);
   * everywhere else it's a no-op, which reads as a silent mic.
   */
  setMicrophoneSource(source: (() => number) | null): boolean {
    const b = this.bridge as { setMicrophoneSource?: (s: (() => number) | null) => void };
    if (typeof b?.setMicrophoneSource === 'function') {
      b.setMicrophoneSource(source);
      return true;
    }
    // No bridge, or one without an audio path: the caller learns the truth
    // instead of talking into a void — a part can then SAY the host has no
    // I2S rather than pretending to stream.
    return false;
  }

  /**
   * Watch the board's audio OUTPUT: the callback gets the peak level of each
   * block the guest played (0..32767). The audio itself goes to the host's
   * sound card — a board with an on-board speaker/jack plays through YOUR
   * speakers, so nothing is wired for it on the canvas; this is only the
   * "is it making sound" signal a part needs to animate. Pass null to stop.
   * No-op on bridges without an audio path (a silent speaker).
   */
  setSpeakerMonitor(cb: ((peak: number) => void) | null): void {
    (
      this.bridge as { setSpeakerMonitor?: (c: ((p: number) => void) | null) => void }
    ).setSpeakerMonitor?.(cb);
  }

  /**
   * Gate the board's audio OUTPUT at the sink end: muted, the guest keeps
   * clocking I2S TX samples out exactly like real hardware with nothing
   * plugged in, but the host speakers stay silent. The part that IS the
   * speaker (seated or wired) opens the gate while it is connected and
   * closes it when it is lifted off. No-op on bridges without an audio path.
   */
  setSpeakerMuted(muted: boolean): void {
    (this.bridge as { setSpeakerMuted?: (m: boolean) => void }).setSpeakerMuted?.(muted);
  }

}

// ── LEDC duty handler ───────────────────────────────────────────────────
//
// Resolves a (channel, duty_pct) event from the worker into one or more
// (gpio_pin, duty_cycle) updates by consulting the per-board
// SignalRouter mirror. Replaces the legacy `ledc_update` path that
// embedded the gpio in the event and needed a per-channel memo + a
// PinManager.broadcastPwm fallback to survive the worker's gpio=-1
// race window.

function makeLedcDutyHandler(boardId: string) {
  return (duty: { channel: number; duty_pct: number; freq_hz?: number }) => {
    const boardPm = pinManagerMap.get(boardId);
    const router = signalRouterMap.get(boardId);
    if (!boardPm || !router) return;
    const signalId = ledcSignalForChannel(duty.channel);
    // Multi-pin routing: one LEDC channel CAN legally drive multiple
    // pins via the GPIO Matrix (rare but documented in TRM). Iterate
    // all of them — each gets its own update.
    for (const pin of router.pinsForSignal(signalId)) {
      applyPinPwm(boardPm, pin, duty.duty_pct, duty.freq_hz);
      scopePinPwm(boardId, boardPm, pin, duty.duty_pct, duty.freq_hz);
    }
  };
}

/** PWM an engine already resolved to a pin (Esp32Bridge.onPinPwm). */
function makePinPwmHandler(boardId: string) {
  return (pwm: { gpio: number; duty_pct: number; freq_hz?: number }) => {
    const boardPm = pinManagerMap.get(boardId);
    if (!boardPm) return;
    applyPinPwm(boardPm, pwm.gpio, pwm.duty_pct, pwm.freq_hz);
    scopePinPwm(boardId, boardPm, pwm.gpio, pwm.duty_pct, pwm.freq_hz);
  };
}

/** An analog output of the chip on a pin (Esp32Bridge.onPinDac). */
function makePinDacHandler(boardId: string) {
  return (dac: PinDac) => {
    const boardPm = pinManagerMap.get(boardId);
    if (!boardPm) return;
    const board = useSimulatorStore.getState().boards.find((b) => b.id === boardId);
    applyPinDac(boardPm, board?.boardKind ?? '', dac);
  };
}

/**
 * The PWM on a pin, to the scope channels that watch it: an LEDC pin moves no
 * GPIO edge, and its row stayed flat at the pin's last GPIO level, at 100 %
 * duty too (velxio/velxio-prod#302). Stamped on the board's scope clock, as
 * its edges are. The frequency is the one the engine gave, else the last
 * one the pin had.
 */
function scopePinPwm(boardId: string, pm: PinManager, pin: number, dutyPct: number, freqHz?: number): void {
  const osc = useOscilloscopeStore.getState();
  if (!osc.running) return;
  if (!osc.channels.some((c) => c.kind === 'digital' && c.boardId === boardId && c.pin === pin)) return;
  const timeMs = boardScopeClockMs(boardId);
  if (timeMs === null) return;
  const freq = freqHz && freqHz > 0 ? freqHz : pm.getPwmFreq(pin);
  osc.pushPinPwm(boardId, pin, Math.min(100, Math.max(0, dutyPct)) / 100, freq > 0 ? freq : 0, timeMs);
}

/** The one place a PWM observation reaches a pin, whichever path it came by. */
export function applyPinPwm(pm: PinManager, pin: number, dutyPct: number, freqHz?: number): void {
  // The frequency rides alongside, when the engine knows it: a speaker reads it
  // back with getPwmFreq to play the sketch's actual note, and a servo to turn
  // the duty into a real pulse width.
  if (freqHz && freqHz > 0) pm.setPwmFreq(pin, freqHz);
  // A duty is 0..100 %. QEMU's LEDC divides by 2^N - 1 where the chip divides by
  // 2^N, so arduino-esp32's full-on write (ledcWrite(pin, 255) at 8 bits, which
  // it sends as 256) reported 100.39 % and the circuit saw 3.313 V on a 3.3 V
  // pin (velxio/velxio-prod#174). No engine can drive a pad above 100 %.
  pm.updatePwm(pin, Math.min(100, Math.max(0, dutyPct)) / 100);
  // An LEDC channel at duty 0 holds its pad LOW. The pad's GPIO latch is not
  // what drives it while the GPIO matrix routes the LEDC signal there, and it
  // can be HIGH for reasons that have nothing to do with the PWM (the solver's
  // input feedback before the sketch attached the channel, a digitalWrite
  // before ledcAttach). collectPinStates falls back to that latch whenever the
  // duty is 0, so ledcWrite(pin, 0) used to put 3.3 V into the circuit: an RC
  // filter behind it sat at full scale instead of 0 V. A later digitalWrite
  // after ledcDetach still sets the latch as usual.
  if (dutyPct <= 0) pm.setPinState(pin, false, 'mcu');
}

/**
 * Listeners for the decoded WS2812 frames of one board, keyed by board id:
 * the LED soldered ON the board (the S3 DevKitC-1's RGB on GPIO48, the C3
 * DevKitM-1's on GPIO8) is lit from here by the canvas. Deliberately not
 * Esp32BridgeShim.subscribeWs2812: that is a part's claim on a pin, one sink
 * per pin and the last caller wins, so an on-board LED registered through it
 * would either take the frames from a strip the user wired to the same GPIO
 * or lose its own to that strip. Both deserve the frame: on the DevKitC-1
 * GPIO48 feeds the RGB LED's DIN and the header pin alike.
 */
const boardWs2812Observers = new Map<
  string,
  Set<(pin: number, pixels: Ws2812Pixel[]) => void>
>();

export function observeBoardWs2812(
  boardId: string,
  fn: (pin: number, pixels: Ws2812Pixel[]) => void,
): () => void {
  let set = boardWs2812Observers.get(boardId);
  if (!set) {
    set = new Set();
    boardWs2812Observers.set(boardId, set);
  }
  set.add(fn);
  return () => {
    set.delete(fn);
    if (set.size === 0) boardWs2812Observers.delete(boardId);
  };
}

/**
 * A decoded WS2812 frame from the engine's RMT peripheral.
 *
 * Two destinations, because there are two kinds of NeoPixel on the canvas:
 *  - a part the user placed and wired — reached by its DIN pin through the
 *    board's shim (Esp32BridgeShim.subscribeWs2812). This is the path that
 *    makes `neopixel` / `led-ring` / `neopixel-matrix` work on ESP32 at all:
 *    those parts otherwise time the edges on DIN, and the RMT peripheral
 *    produces none;
 *  - the legacy `ws2812-{boardId}-{channel}` DOM contract, kept because a
 *    board element that draws its own strip may still claim that id.
 */
function makeWs2812Handler(boardId: string) {
  return (channel: number, pixels: Ws2812Pixel[], pin?: number | null) => {
    if (pin != null) {
      const shim = simulatorMap.get(boardId);
      if (shim instanceof Esp32BridgeShim) shim.publishWs2812(pin, pixels);
      boardWs2812Observers.get(boardId)?.forEach((fn) => fn(pin, pixels));
    }
    const eventTarget = document.getElementById(`ws2812-${boardId}-${channel}`);
    if (eventTarget) {
      eventTarget.dispatchEvent(new CustomEvent('ws2812-pixels', { detail: { pixels } }));
    }
  };
}

function makeGpioRoutingHandler(boardId: string) {
  return (routing: { gpio: number; signal_id: number }) => {
    signalRouterMap.get(boardId)?.updateRouting(routing.gpio, routing.signal_id);
  };
}

function makeGpioRoutingClearHandler(boardId: string) {
  return (gpio: number) => {
    signalRouterMap.get(boardId)?.clearRouting(gpio);
  };
}

function makePinPullHandler(boardId: string) {
  return (gpio: number, pull: 0 | 1 | 2) => {
    // Record the internal pull so the netlist stamps a weak resistor
    // (vcc_rail for pull-up, GND for pull-down) and request a re-solve.
    const pm = pinManagerMap.get(boardId);
    pm?.setPinPull(gpio, pull);
    // Seed the guest input to the pull's RESTING level immediately (real
    // silicon raises the pad in nanoseconds). Two failure modes this
    // closes (2026-07 audit): (a) the boot window before the first SPICE
    // solve where INPUT_PULLUP read LOW and phantom-triggered buttons,
    // and (b) an INPUT_PULLUP pin with NOTHING wired — no net in
    // pinNetMap, so connectDigitalInputsToMcu never drives it and the
    // guest read 0 forever. On wired+sourced nets the connector overrides
    // with the solved level right after, so the "mis-wired button still
    // works" bug does NOT come back: the solve remains authoritative. A pad
    // the circuit holds whatever its pull, by a wire, a closed contact or a
    // resistor, has nothing to wait for (seedPull).
    // An engine that says it reads its own pulls (`readsOwnPulls`) needs none
    // of it, and loses by it: a pull that comes and goes inside one pinMode
    // would leave its level behind, and so would the one a 10 kohm resistor
    // of the board beats.
    const bridge = (stm32BridgeMap.get(boardId) ?? esp32BridgeMap.get(boardId)) as
      | { readsOwnPulls?: boolean }
      | undefined;
    if (pull !== 0 && !bridge?.readsOwnPulls && !pm?.getOutputPins().has(gpio)) {
      const sim = simulatorMap.get(boardId) as
        | { setPinState?: (pin: number, state: boolean) => void }
        | undefined;
      if (sim?.setPinState) sim.setPinState(gpio, seedPull(sim, gpio, pull === 1));
    }
    requestElectricalResolve();
  };
}

// ── Lightweight shim wrapping Stm32Bridge so PartSimulationRegistry parts
// (I2C displays, sensors, SPI panels) attach to an STM32 board the same way
// they attach to ESP32.  Like the STM32 firmware itself, every device model
// runs in the backend QEMU worker: `registerSensor` builds the QEMU-side I2C
// slave, write-only devices (SSD1306, PCF8574) stream their bytes back via
// `i2c_transaction`, and SPI panels read MOSI bytes off the `spi_batch`
// channel through the `.spi` adapter — identical surface to Esp32BridgeShim,
// minus the ESP32-only WiFi / proxy-resync machinery. ──────────────────────
class Stm32BridgeShim {
  // Drive digital INPUT pins from the solved circuit (connectDigitalInputsToMcu)
  // instead of the legacy part-seed, so digitalRead() reflects the REAL wiring.
  // The internal pull is reported by the backend QEMU worker via the bridge's
  // `gpio_pull` message (wired to makePinPullHandler in the store). Mirrors AVR
  // / RP2040 / ESP32; event-driven parts with no SPICE model are protected by
  // the `sourcedNets` gate in the connector.
  readonly spiceDrivenInputs = true;
  pinManager: PinManager;
  onSerialData: ((ch: string) => void) | null = null;
  onPinChangeWithTime: ((pin: number, state: boolean, timeMs: number) => void) | null = null;
  onBaudRateChange: ((baud: number) => void) | null = null;
  /** Levels the circuit applies; the worker only reports the ones it drives. */
  private readonly externalScope: BridgeScopeFeed;
  private bridge: Stm32Bridge;
  private _i2cTransactionListeners = new I2cEchoListeners();

  /** The clock this board's scope samples are stamped on (see boardScopeClockMs). */
  scopeClockMs(): number {
    return this.externalScope.clockMs();
  }
  /** See scopeUndrawnBusSignal. */
  get scopeDrawsHardwareBuses(): boolean {
    return this.externalScope.drawsHardwareBuses;
  }

  /** The board's SPI lane: the STM32 runs in a backend QEMU worker, so its
   *  controller port is fed by the worker's batches and its responders travel
   *  there as a bus map (project board-buses-2026-09, F4). */
  private readonly remoteLane: RemoteSpiLane;
  /** Its I2C controllers and the I2C half of the same map (F5); see
   *  Esp32BridgeShim.i2cLane. */
  private readonly i2cLane: RemoteI2cLane;
  /** Its USARTs as ports and the UART half of the map (F6); see
   *  Esp32BridgeShim.uartLane. */
  private readonly uartLane: RemoteUartLane;
  /** The owners of the records the worker holds, by pin; see Esp32BridgeShim.sensorOwners. */
  private readonly sensorOwners = new Map<number, string>();
  /** The module pulls on its pins (the `pulls` half); see Esp32BridgeShim.pullLane. */
  private readonly pullLane: RemotePullLane;

  constructor(bridge: Stm32Bridge, pm: PinManager) {
    this.bridge = bridge;
    this.externalScope = new BridgeScopeFeed(bridge);
    this.pinManager = pm;
    this.i2cLane = new RemoteI2cLane(bridge.boardId, bridge.boardKind);
    this.uartLane = new RemoteUartLane(bridge.boardId, bridge.boardKind, (unit, bytes) =>
      bridge.sendSerialBytes(bytes, unit),
    );
    this.remoteLane = new RemoteSpiLane(
      bridge.boardId,
      bridge.boardKind,
      (spi) =>
        bridge.sendBusMap(spi, this.i2cLane.poll().i2c, this.uartLane.poll(this.sensorOwners.values()).uart),
      (owner, attrs) => bridge.sendBusAttrs(owner, attrs),
    );
    bridge.onSpiBatch = (mosi) => this.remoteLane.port?.deliver(mosi);
    bridge.onUartTxBytes = (uart, bytes) => this.uartLane.deliver(uart, bytes);
    // The module pulls on the board's pins, for the worker's pad model; see
    // Esp32BridgeShim.pullLane.
    this.pullLane = remotePullLane(pm, (pulls) => bridge.sendPullMap(pulls));
    bridge.onBusMapRequest = () => ({
      i2c: this.i2cLane.poll().i2c,
      uart: this.uartLane.poll(this.sensorOwners.values()).uart,
      pulls: this.pullLane.poll().pulls,
    });
  }

  // ── Lifecycle stubs (the store drives the real bridge via getStm32Bridge) ──
  start(): void {}
  stop(): void {}
  reset(): void {}
  setSpeed(_s: number): void {}
  getSpeed(): number {
    return 1;
  }
  loadHex(_hex: string): void {}
  loadBinary(_b64: string): void {}
  isRunning(): boolean {
    return this.bridge.connected;
  }

  /** Drive a GPIO input from a part. `pin` is the linear pin (port*16+pin). */
  setPinState(pin: number, state: boolean): void {
    this.bridge.sendPinEvent(pin, state);
    // …and tell the scope, which otherwise only ever hears the edges the
    // firmware drives (see simulation/externalPinScope).
    if (this.pinManager.getOutputPins().has(pin)) return;
    // And the wire's level channel, as on every other board (see the ESP32
    // shim above): a chip in this tab watching the pin reads it there.
    this.pinManager.triggerPinChange(pin, state, 'external');
    this.externalScope.emit(this.onPinChangeWithTime, pin, state);
  }

  /** Nothing in the circuit drives the pad any more; see Esp32BridgeShim.releasePinState. */
  releasePinState(pin: number): void {
    const pull = pullLevel(this.pinManager, pin);
    if (pull !== undefined) this.setPinState(pin, pull);
  }

  /**
   * The same thing under the name the custom-chip part keys on:
   * `detectSimulatorKind` reads `sendPinEvent` as "a worker-backed board",
   * and with it CustomChipPart ships a chip's WASM to this board's worker
   * through registerSensor instead of running it in the browser with GPIO
   * alone. The STM32 worker has hosted `custom-chip` sensors (I2C slave,
   * pin watches, timers) since it was split from the ESP32 one; only this
   * name was missing for a user's chip to reach it.
   */
  sendPinEvent(pin: number, state: boolean): void {
    this.bridge.sendPinEvent(pin, state);
  }

  /** The STM32 worker hosts custom chips; see Esp32BridgeShim.hostsCustomChips. */
  hostsCustomChips(): boolean {
    return true;
  }

  /** Raw-byte counterpart of `feedUart` — see the note on the ESP32 shim:
   *  feedUart is UTF-8 and mangles any byte >= 0x80, so binary protocols
   *  must use this. */
  sendSerialBytes(bytes: number[], uart = 0): void {
    this.bridge.sendSerialBytes(bytes, uart);
  }
  /**
   * Feed TEXT into a hardware USART's RX from an external part (GPS module,
   * a wired peer board via Interconnect, …). Uniform seam across simulators
   * (`sim.feedUart(uart, data)`). uart 0 = USART1 (PA10 RX), 1 = USART2 (PA3).
   * Text only — see `sendSerialBytes` above.
   */
  feedUart(uart: number, data: string): boolean {
    this.bridge.sendSerialBytes(Array.from(new TextEncoder().encode(data)), uart);
    return true;
  }

  /** The line contract's declaration: whatever the bridge behind this shim
   *  can host. The STM32 worker takes every line sensor and refuses, one by
   *  one and with a reason, the ones it has no model for — so the answer is
   *  the bridge's rather than a copy of its capabilities kept here. */
  lineSupport(): LineSupport {
    return this.bridge.lineSupport();
  }

  /** Pads a worker-side model drives itself. The generic seam
   *  connectDigitalInputsToMcu asks before thresholding a pin into the guest
   *  — see simulation/partPinOwnership for the same rule on the part side. */
  ownsPin(pin: number): boolean {
    return this.bridge.ownsSensorPin(pin);
  }

  /** Does the worker run this part? See Esp32BridgeShim.hostsPart. */
  hostsPart(componentId: string): boolean {
    return [...this.sensorOwners.values()].includes(componentId);
  }

  // ── Generic sensor registration (delegated to the backend QEMU worker) ──
  registerSensor(type: string, pin: number, properties: Record<string, unknown>): boolean {
    this.bridge.sendSensorAttach(type, pin, properties);
    // See Esp32BridgeShim.registerSensor.
    const owner = properties['owner'] ?? properties['component_id'];
    if (typeof owner === 'string' && owner) this.sensorOwners.set(pin, owner);
    else this.sensorOwners.delete(pin);
    queueMicrotask(() => {
      this.pushI2cMap();
      this.pushUartMap();
    });
    return true;
  }
  updateSensor(pin: number, properties: Record<string, unknown>): void {
    this.bridge.sendSensorUpdate(pin, properties);
  }
  unregisterSensor(pin: number): void {
    this.bridge.sendSensorDetach(pin);
    this.sensorOwners.delete(pin);
    queueMicrotask(() => {
      this.pushI2cMap();
      this.pushUartMap();
    });
  }

  /** Send the worker the board's SPI bus map (project board-buses-2026-09). */
  pushBusMap(): void {
    this.remoteLane.pushMap();
  }

  /** The I2C half alone, when it changed (F5); see Esp32BridgeShim.pushI2cMap. */
  pushI2cMap(): void {
    const { i2c, changed } = this.i2cLane.poll();
    // Optional for the same reason as on the ESP32 shim: this runs from a
    // microtask after a sensor attach, so a bridge without the seam (an older
    // bridge, or a test double) must not turn into an uncaught exception there.
    if (changed)
      (this.bridge as unknown as { sendI2cBusMap?: (m: unknown[]) => void }).sendI2cBusMap?.(i2c);
  }

  /** The UART half alone, when it changed (F6); see Esp32BridgeShim.pushUartMap. */
  pushUartMap(): void {
    const { uart, changed } = this.uartLane.poll(this.sensorOwners.values());
    if (changed)
      (this.bridge as unknown as { sendUartBusMap?: (m: unknown[]) => void }).sendUartBusMap?.(uart);
  }

  /** A responder's live inputs, for the worker that hosts its model. */
  pushBusAttrs(owner: string, attrs: Record<string, number>): void {
    this.remoteLane.pushAttrs(owner, attrs);
  }

  /** Expose the bridge so a part can subscribe to the worker's own events. */
  getBridge(): Stm32Bridge {
    return this.bridge;
  }

  /**
   * The bus fabric's binding for this board (project board-buses-2026-09):
   * its pins, and the remote SPI port the backend worker feeds (F4). The
   * bytes the guest clocked arrive as batches and are pushed into the fabric
   * here; a device that has to ANSWER travels the other way instead, as a
   * portable model in the bus map, because nothing in this tab can answer a
   * byte the guest clocked before the batch was even sent.
   */
  getBusBinding(): import('../simulation/buses').EngineBinding {
    return {
      ...this.remoteLane.binding({
        onPinChange: (pin, cb) => this.pinManager.onPinChange(pin, cb),
        peekPinState: (pin) => this.pinManager.peekPinState(pin),
        ...inputDoors(this),
      }),
      i2c: this.i2cLane.ports,
      uart: this.uartLane.ports,
    };
  }

  // ── I2C write-only device relay (SSD1306, PCF8574) ────────────────────────
  addI2CTransactionListener(addr: number, fn: (data: number[]) => void, owner?: string): void {
    this._i2cTransactionListeners.add(addr, fn, owner);
    this.bridge.onI2cTransaction = (a: number, data: number[], o?: string) => {
      this._i2cTransactionListeners.deliver(a, data, o);
    };
  }
  removeI2CTransactionListener(addr: number, owner?: string): void {
    this._i2cTransactionListeners.remove(addr, owner);
    if (this._i2cTransactionListeners.size === 0) {
      this.bridge.onI2cTransaction = null;
    }
  }

}

// ── Runtime Maps (outside Zustand — not serialisable) ─────────────────────

/**
 * Every path that gives a board its simulator (addBoard, setBoardType,
 * initSimulator, rebuilds, project loads...) goes through this map, so it is
 * the one place that tells the bus fabric a board's engine changed. A new
 * simulator object is bound; a removed one is unbound. The fabric keeps its
 * devices either way (project board-buses-2026-09).
 */
class BusBoundSimulatorMap<V> extends Map<string, V> {
  set(id: string, sim: V): this {
    super.set(id, sim);
    busRegistry.bindBoard(id, sim);
    return this;
  }

  delete(id: string): boolean {
    const had = super.delete(id);
    if (had) busRegistry.unbindBoard(id);
    return had;
  }
}

/**
 * One board drag in progress (dragBoardTo / endBoardDrag). Kept outside the
 * store state on purpose: it is gesture bookkeeping, nothing renders from it
 * and nothing should persist it.
 */
interface BoardDragGesture {
  /** Pose the board had when the drag began: a cancelled gesture puts it
   *  back exactly (cancelBoardDrag). */
  start: { x: number; y: number; rotation: number | undefined; scale: number | undefined };
  /** Rotation the board returns to off the breadboard: the one it had when
   *  the drag began, or what R set mid-drag. */
  startRotation: number;
  /** Header geometry read once per drag (null: the board cannot seat). */
  header: BoardHeader | null;
  /** The seat the board is previewing, written on drop. */
  plan: BoardSeatPlan | null;
  /** Rotation to try first on the breadboard: the seat's when the drag
   *  began seated, then whatever the last preview (or a flip) chose. */
  seatRotation: number | null;
  /** Added to the pointer-derived position: what a flip in the preview
   *  shifted the footprint by to keep the header in place. */
  offset: { x: number; y: number };
  /** Position the last plan was made for (re-plans are rate-limited). */
  lastWant: { x: number; y: number } | null;
  /** The pose this gesture last gave the board. A board found in any other
   *  pose was changed by something else since, and the gesture is dropped. */
  lastPose: { x: number; y: number; rotation: number; scale: number } | null;
  /** The breadboard a seated board began the drag on, and where it was: if
   *  it moves during the gesture (a running board carries it), the start
   *  pose moves with it, so restoring never pulls the board off its holes. */
  startBb: { id: string; x: number; y: number } | null;
}
const boardDrags = new Map<string, BoardDragGesture>();
/** A previewed seat holds on while the board's centre stays within this
 *  margin of the breadboard's rows, so it does not flicker at the edge. */
const SEAT_RELEASE_MARGIN = 2 * BREADBOARD_PITCH;

const simulatorMap = new BusBoundSimulatorMap<
  | AVRSimulator
  | RP2040Simulator
  | RiscVSimulator
  | Esp32C3Simulator
  | Esp32BridgeShim
  | Stm32BridgeShim
  | PiBridgeShim
>();
const pinManagerMap = new Map<string, PinManager>();
// Per-board ESP32 GPIO Matrix mirror.  Populated for boards whose kind
// is an ESP32 variant (others don't have a GPIO Matrix in the same
// sense; AVR/RP2040 wire signals to pins directly without the IO_MUX).
// Lifecycle parallels pinManagerMap — created in addBoard / setBoardType
// / initSimulator, deleted in removeBoard / cleanup.
const signalRouterMap = new Map<string, SignalRouter>();
const bridgeMap = new Map<string, RaspberryPi3Bridge>();
const esp32BridgeMap = new Map<string, Esp32Bridge>();
// STM32 bridge — created lazily, only when isStm32BoardKind(boardKind).
const stm32BridgeMap = new Map<string, Stm32Bridge>();
/** The instant engine's run each board is on (lib/instantEngine.ts). */
const instantRuns = new Map<string, Promise<void> | undefined>();

export const getBoardSimulator = (id: string) => simulatorMap.get(id);
export const getBoardPinManager = (id: string) => pinManagerMap.get(id);
export const getBoardBridge = (id: string) => bridgeMap.get(id);

/**
 * The clock a board's oscilloscope samples are stamped on, in ms: the guest's
 * cycle counter for an engine in the tab, the page's clock for a bridge that
 * stamps the edges it is sent. null for an engine that keeps none. The scope
 * scrolls on it while it free-runs, so a wait with no edge still moves the
 * trace (velxio/velxio-prod#196).
 */
export function boardScopeClockMs(id: string): number | null {
  const sim = simulatorMap.get(id) as { scopeClockMs?: () => number } | undefined;
  const t = sim?.scopeClockMs?.();
  return typeof t === 'number' && Number.isFinite(t) ? t : null;
}

/**
 * The hardware I2C or SPI line on a board pin that the scope does NOT draw,
 * for the note on its channel (velxio/velxio-prod#160): the AVR and RP2040
 * engines draw their transfers (simulation/busScope.ts); the others move no
 * pin for one, and the trace stays flat while the bus is busy. null when the
 * pin carries no such line, or the engine draws it.
 */
export function scopeUndrawnBusSignal(boardId: string, pin: number): HardwareBusSignal | null {
  const sim = simulatorMap.get(boardId) as { scopeDrawsHardwareBuses?: boolean } | undefined;
  if (sim?.scopeDrawsHardwareBuses) return null;
  return busRegistry.hardwareSignalOf(boardId, pin);
}

/**
 * Where a scope channel on `pin` of a RUNNING board starts: the level the pin
 * has now, at the board's clock. The channel then knows its level from that
 * moment and shows "no data" before it, where it used to draw LOW until the
 * first edge (velxio/velxio-prod#196). null for a board that is not running
 * (every pad starts the run LOW) or keeps no clock.
 */
export function scopeSeedFor(boardId: string, pin: number): OscSeed | null {
  const board = useSimulatorStore.getState().boards.find((b) => b.id === boardId);
  if (!board?.running) return null;
  const timeMs = boardScopeClockMs(boardId);
  const pm = pinManagerMap.get(boardId);
  if (timeMs === null || !pm) return null;
  const volts = pm.getPinVolts(pin)?.volts;
  return { timeMs, state: pm.getPinState(pin), ...(volts === undefined ? {} : { volts }) };
}

/** The files of a board's sketch; the open ones for a board whose group has none. */
function sketchFiles(board: BoardInstance) {
  const { fileGroups, files } = useEditorStore.getState();
  const own = fileGroups[board.activeFileGroupId];
  return own?.length ? own : files;
}

/** Ahead of what the program prints: it uses Bluetooth, which the simulator does not have. */
function noteBluetooth(board: BoardInstance): void {
  const note = bluetoothNote(board.boardKind, sketchFiles(board));
  if (note) appendSimulatorNote(board.id, note);
}

/**
 * The image of a memory card at Run: the data files of the sketch of the board
 * that reads it (null: of the board in the editor), and the files the user put
 * on it, as the card's panel keeps them. That board's monitor names the files
 * the card has no room for.
 */
export function projectSdImage(boardId: string | null, sdFiles: unknown): Uint8Array {
  const { boards, activeBoardId } = useSimulatorStore.getState();
  const board = boards.find((b) => b.id === (boardId ?? activeBoardId));
  const files = board ? sketchFiles(board) : useEditorStore.getState().files;
  return buildProjectSdImage(files, decodeSdFiles(sdFiles), {
    onLeftOut: (names) => {
      const note = cardFullNote(names);
      // once: a card on the canvas is made again with every wire it gets
      if (board && !board.serialOutput.includes(note)) appendSimulatorNote(board.id, note);
    },
  });
}

/**
 * The image of the card in a board's OWN microSD slot; undefined for a board
 * with none.
 *
 * It is made here because such a card has no component on the canvas to carry
 * it. A card the user wired there is another one: it builds its own image in the
 * part and reaches its bus through its own wires. One with no wire at all stands
 * for the card in the slot, as it did before boards had a panel for theirs.
 */
function builtInSdImage(board: BoardInstance): Uint8Array | undefined {
  if (getProBoard(board.boardKind)?.builtInSd === undefined) return undefined;
  const { components, wires } = useSimulatorStore.getState();
  const isWired = (id: string) =>
    wires.some((w) => w.start.componentId === id || w.end.componentId === id);
  const loose = components.find((c) => c.metadataId === 'microsd-card' && !isWired(c.id));
  return projectSdImage(
    board.id,
    board.sdFiles?.length ? board.sdFiles : loose?.properties.sdFiles,
  );
}

/** Upload a QEMU-Linux board's editor file group into the guest home and run
 * its script (guestHome/autoRun overridable per overlay board). Used by the
 * boot auto-run and by Run on an already-booted board. */
export async function piSyncAndRunScript(boardId: string, boardKind: string): Promise<void> {
  const bridge = bridgeMap.get(boardId);
  if (!bridge || !bridge.connected) return;
  const proDef = getProBoard(boardKind);
  const home = (proDef?.guestHome ?? '/home/pi').replace(/\/+$/, '');
  const board = useSimulatorStore.getState().boards.find((b) => b.id === boardId);
  const groupId = board?.activeFileGroupId ?? `group-${boardId}`;
  // Project-only files (utils/projectOnlyFiles) stay out of the guest.
  const groupFiles = deviceFiles(useEditorStore.getState().getGroupFiles(groupId));
  const files = groupFiles.map((f) => ({ path: `${home}/${f.name}`, content: f.content }));
  try {
    const { uploadFilesToPi } = await import('../utils/piUpload');
    await uploadFilesToPi(bridge, files);
  } finally {
    // Reveal the shell (ends quietBoot) right before the script starts, so
    // the user's first visible output is their own program.
    bridge.setQuiet(false);
  }
  const cmd = proDef?.autoRun ?? `python3 ${home}/${piMainScript(groupFiles)}`;
  bridge.sendSerialText(cmd.endsWith('\n') ? cmd : cmd + '\n');
}

/** The file the guest runs: `script.py` when the group has one, else the
 * first `.py` — the same rule the in-browser engine applies, so a project
 * whose only script is `main.py` starts in either mode instead of the guest
 * printing "No such file" for a name the user never typed. */
export function piMainScript(files: readonly { name: string }[]): string {
  return (
    files.find((f) => f.name === 'script.py')?.name ??
    files.find((f) => f.name.endsWith('.py'))?.name ??
    'script.py'
  );
}

/** Re-run on a BOOTED QEMU-Linux board without rebooting: interrupt the
 * running script (Ctrl-C), re-upload the file group, run again. */
export async function piRerunScript(boardId: string, boardKind: string): Promise<void> {
  const bridge = bridgeMap.get(boardId);
  if (!bridge || !bridge.connected) return;
  bridge.sendSerialBytes([0x03]);
  await new Promise((r) => setTimeout(r, 400));
  await piSyncAndRunScript(boardId, boardKind);
}
/**
 * Live microSD contents, by owner.
 *
 * The card the guest talks to is the one on the bus fabric, and it belongs to
 * whoever registered it: the `microsd-card` part on the canvas (owner = its
 * component id, on every engine family), or a board's own slot built by the
 * board's built-ins (owner = the board id). Whoever holds the model publishes
 * a reader here, and the SD panel's live listing asks for it by owner instead
 * of going through an engine bridge - which only ever had a card for the ESP32
 * families, and now only for a board that declares a built-in slot.
 *
 * `fromPart` marks a card that is a component on the canvas, which is what
 * lets a panel opened on the card itself find it without being told which
 * component it belongs to (see readCanvasSdCardImage).
 */
export type SdImageReader = () => Uint8Array | null;

interface SdImageEntry {
  read: SdImageReader;
  fromPart: boolean;
}

const sdImageReaders = new Map<string, SdImageEntry>();

/** Publish a card's contents under `ownerId`. Returns the unregister; calling
 *  it again for the same owner replaces the previous reader, so a re-attach
 *  never leaves a dead card answering the panel. */
export function registerSdImageReader(
  ownerId: string,
  read: SdImageReader,
  opts: { fromPart?: boolean } = {},
): () => void {
  const entry: SdImageEntry = { read, fromPart: opts.fromPart ?? false };
  sdImageReaders.set(ownerId, entry);
  return () => {
    if (sdImageReaders.get(ownerId) === entry) sdImageReaders.delete(ownerId);
  };
}

/** Current contents of the card owned by `ownerId`, or null when nothing of
 *  that name holds one. */
export function readSdCardImage(ownerId: string | null | undefined): Uint8Array | null {
  if (!ownerId) return null;
  try {
    return sdImageReaders.get(ownerId)?.read() ?? null;
  } catch (e) {
    console.warn('[microsd] reading the card failed:', e);
    return null;
  }
}

/** The canvas card, when the project has exactly one. The property dialog
 *  opens on a card without telling the panel which component it is; with a
 *  single card on the canvas there is no ambiguity to resolve. Two cards and
 *  this answers null rather than guess. */
export function readCanvasSdCardImage(): Uint8Array | null {
  let only: string | null = null;
  for (const [id, entry] of sdImageReaders) {
    if (!entry.fromPart) continue;
    if (only !== null) return null;
    only = id;
  }
  return readSdCardImage(only);
}

export const getEsp32Bridge = (id: string) => esp32BridgeMap.get(id);
export const getStm32Bridge = (id: string) => stm32BridgeMap.get(id);

/** Set a board's WiFi status (used by the pro PIO peripheral to surface the
 *  Pico W's WiFi state into the canvas badge). */
export const setBoardWifiStatus = (id: string, ws: WifiStatus) =>
  useSimulatorStore.setState((s) => ({
    boards: s.boards.map((b) => (b.id === id ? { ...b, wifiStatus: ws } : b)),
  }));

// Xtensa-based ESP32 boards — use QEMU bridge (backend)
const ESP32_KINDS = new Set<BoardKind>([
  'esp32',
  'esp32-devkit-c-v4',
  'esp32-cam',
  'wemos-lolin32-lite',
  'esp32-s3',
  'xiao-esp32-s3',
  'arduino-nano-esp32',
]);

// RISC-V ESP32 boards — also use QEMU bridge (qemu-system-riscv32 -M esp32c3)
// The browser-side Esp32C3Simulator cannot handle the 150+ ROM functions ESP-IDF needs.
const ESP32_RISCV_KINDS = new Set<BoardKind>([
  'esp32-c3',
  'xiao-esp32-c3',
  'aitewinrobot-esp32c3-supermini',
]);

function isEsp32Kind(kind: BoardKind): boolean {
  if (ESP32_KINDS.has(kind) || ESP32_RISCV_KINDS.has(kind)) return true;
  // Overlay-registered ESP32-class boards route through the same bridge path.
  return getProBoard(kind)?.esp32Family !== undefined;
}

/**
 * Does this sketch need the emulated WiFi NIC?
 *
 * Single source of truth for two callers that must agree: startBoard(),
 * which decides whether QEMU gets `-nic` at all, and
 * loadMicroPythonProgram(), which decides whether to shadow `network`
 * with the offline stub. Disagreement between them is precisely the
 * failure reported in #262 — a real driver with no device behind it, or
 * a stub in front of a device that works.
 *
 * Arduino is detected from its includes; MicroPython from its import
 * forms. `from network import WLAN` is listed because omitting it left
 * hasWifi false for a sketch that genuinely uses WiFi, and the board
 * then hung for ~26s on a peripheral that was never attached.
 */
export function sketchUsesWifi(files: Array<{ content: string }>): boolean {
  return files.some(
    (f) =>
      f.content.includes('#include <WiFi.h>') ||
      f.content.includes('#include <esp_wifi.h>') ||
      f.content.includes('#include "WiFi.h"') ||
      f.content.includes('WiFi.begin(') ||
      /import\s+network\b/.test(f.content) ||
      /from\s+network\s+import\b/.test(f.content) ||
      /network\.WLAN/.test(f.content),
  );
}

function isRiscVEsp32Kind(kind: BoardKind): boolean {
  const fam = getProBoard(kind)?.esp32Family;
  return ESP32_RISCV_KINDS.has(kind) || fam === 'esp32-c3' || fam === 'esp32-c6';
}

// ── Component type ────────────────────────────────────────────────────────
interface Component {
  id: string;
  metadataId: string;
  x: number;
  y: number;
  properties: Record<string, unknown>;
}

// ── Undo/redo history ────────────────────────────────────────────────────
/**
 * One entry on the canvas undo/redo stack.
 *
 *   description  — human-readable label shown as the undo/redo button
 *                  tooltip ("Undo: Move LED").
 *   execute()    — applied on redo. Should be idempotent against the
 *                  current state at redo time (the user may have undone
 *                  several steps then started a new branch).
 *   undo()       — reverts the change. Same idempotency contract.
 *
 * Commands that capture the inverse on construction (e.g. `recordMove`
 * captures fromX/fromY) are pushed with `applyNow:false` because the
 * mutation already happened — the command only needs to remember how to
 * undo/redo it later. Commands that ARE the canonical mutation (e.g.
 * `recordAddComponent`) are pushed with `applyNow:true` so a single call
 * both performs the action and stores the undo path.
 */
export interface CanvasCommand {
  description: string;
  execute(): void;
  undo(): void;
}

const HISTORY_MAX = 50;

// ── Store interface ───────────────────────────────────────────────────────
/** What copyBoard keeps for pasteClipboard: the board's kind, settings and code,
 *  never its runtime state (firmware, serial log) or its wires. */
export interface BoardClipboard {
  boardKind: string;
  name?: string;
  x: number;
  y: number;
  rotation: number;
  languageMode: BoardInstance['languageMode'];
  serialBaudRate: BoardInstance['serialBaudRate'];
  boardOptions?: BoardInstance['boardOptions'];
  spiffsFiles?: BoardInstance['spiffsFiles'];
  sdFiles?: BoardInstance['sdFiles'];
  libraries?: string[];
  files: Array<{ name: string; content: string }>;
  folders: string[];
}

/** A copied component: its part, properties and where it was (the paste
 *  lands offset from there). Custom chips carry their sources in
 *  properties, so copying properties copies the chip. */
export interface ComponentClipboard {
  metadataId: string;
  x: number;
  y: number;
  properties: Record<string, unknown>;
}

export type CanvasClipboard =
  | { kind: 'board'; board: BoardClipboard }
  | { kind: 'component'; component: ComponentClipboard };

interface SimulatorState {
  // ── Multi-board state ───────────────────────────────────────────────────
  boards: BoardInstance[];
  activeBoardId: string | null;

  /** `keepProgram`: a person adds this board, or an assistant for them. On a
   *  canvas with no board it opens with the program that is there, if any,
   *  and not with the example of its kind (utils/boardlessSketch.ts). A loader
   *  or an importer, which brings the board's files, leaves it out. */
  addBoard: (
    boardKind: BoardKind,
    x: number,
    y: number,
    explicitId?: string,
    options?: { keepProgram?: boolean },
  ) => string;
  /** Recreate an ESP32-family board's simulation bridge + shim through the
   *  Esp32BridgeFactory seam. Called by the pro overlay after it installs a
   *  factory (the overlay loads via async import, so a deep-linked example
   *  can create boards before the factory exists). An STM32 board is rebuilt
   *  the same way through the Stm32EngineFactory seam. No-op (false) for any
   *  other kind or while the board is running. */
  rebuildEsp32Bridge: (boardId: string) => boolean;
  /** Bumped every time rebuildEsp32Bridge swaps a board's bridge, setBoardType
   *  gives a board a new simulation (also when the kind stays the same: a
   *  project imported over a board like its own), or a board whose kind
   *  registered late gets its simulation (#209). Whatever captured the old
   *  bridge (a board's built-ins: its buttons, keyboard, speaker) keys on it
   *  to re-attach against the new one. */
  esp32BridgeEpoch: number;
  /** `keepProgram`: a person removes it, and the program it holds stays in
   *  the project (utils/boardlessSketch.ts, fateOfProgram). */
  removeBoard: (boardId: string, options?: { keepProgram?: boolean; to?: string | null }) => void;
  /** Reload the entire workspace from a saved project payload. Tears down
   *  all current boards, recreates them with their saved IDs (so wire
   *  endpoints remain valid), restores file groups, components, wires. */
  loadProjectState: (payload: {
    boards: BoardInstance[];
    fileGroups: Record<string, { name: string; content: string }[]>;
    folderGroups?: Record<string, string[]>;
    components: Component[];
    wires: Wire[];
    activeBoardId: string | null;
  }) => void;
  updateBoard: (boardId: string, updates: Partial<BoardInstance>) => void;
  /** Turn a board 90 degrees clockwise and re-stamp its wire endpoints. A
   *  board seated on a breadboard turns 180 degrees instead and re-seats (a
   *  quarter turn can never straddle the trench); it stays put when the
   *  turned seat is blocked. */
  rotateBoard: (boardId: string) => void;
  /**
   * Plug a board into a breadboard from code (the agent, the load repair):
   * the board takes the breadboard's real scale, a rotation whose header rows
   * straddle the trench, and one `bb` seat wire per header pad
   * (utils/boardSeat.ts). With `anchorPin` + `anchorHole` the named pad lands
   * in that hole (what the agent's server solved); otherwise the nearest free
   * seat to where the board is. Returns false, changing nothing, when the
   * board cannot be read yet or does not fit.
   */
  seatBoardOnBreadboard: (
    boardId: string,
    opts?: {
      bbId?: string;
      rotation?: number;
      anchorPin?: string;
      anchorHole?: string;
      maxMove?: number;
    },
  ) => boolean;
  /** Take a board off its breadboard: scale back to 1, seat wires removed,
   *  rotation kept. A board that is not seated is left alone. */
  unseatBoard: (boardId: string) => void;
  /** Start a board drag (the canvas calls it once the pointer has left its
   *  click dead zone). Replaces whatever an earlier gesture left behind. */
  beginBoardDrag: (boardId: string) => void;
  /**
   * One frame of a board drag. Over a breadboard the board previews its seat
   * (real scale, turned to straddle, snapped to the nearest free spot); off
   * it, it follows the pointer at scale 1 with the rotation it had when the
   * drag began. Nothing electrical changes until endBoardDrag.
   */
  dragBoardTo: (boardId: string, x: number, y: number) => void;
  /** End of a board drag: write the previewed seat, or unseat a board that
   *  was dragged off its breadboard. */
  endBoardDrag: (boardId: string) => void;
  /** A board drag that turned out to be a click, or was cancelled: put the
   *  board back exactly as the drag found it, seat untouched. */
  cancelBoardDrag: (boardId: string) => void;
  /** A move the canvas makes to a board it is dragging (the socket magnet),
   *  recorded by the gesture so its end and cancel stay right. */
  moveBoardInDrag: (boardId: string, pos: { x: number; y: number }) => void;
  /**
   * A board saved as seated whose seat wires are gone (a save path that
   * drops them, a hand-edited file) or whose breadboard is gone: re-seat it
   * once where it is, or unseat it. A board with no `seatedOn` is never
   * touched, so projects from before seating existed load unchanged.
   */
  repairBoardSeat: (boardId: string) => void;
  /** The canvas clipboard: the last board or component copied (one slot,
   *  last copy wins). Null = nothing copied yet. */
  canvasClipboard: CanvasClipboard | null;
  copyBoard: (boardId: string) => void;
  copyComponent: (componentId: string) => void;
  /** Place what canvasClipboard holds: a board to the right of `nearBoardId`
   *  (or of the copied board), a component next to where it was copied.
   *  Recorded for undo when it is a component. Returns what was created. */
  pasteClipboard: (nearBoardId?: string) => { kind: 'board' | 'component'; id: string } | null;
  setBoardPosition: (pos: { x: number; y: number }, boardId?: string) => void;
  setActiveBoardId: (boardId: string) => void;
  /**
   * Record a board's build: what its simulator runs. `extras` is what is
   * known of it: what the compile said (BoardInstance.wifiRewritten), and
   * what it was built from, fingerprinted to detect a stale build. A build
   * made from sources read before it ran passes `sourceFiles` (and the
   * settings in `buildSettings`), so code typed while it compiled makes it
   * stale; without them the live sources and settings stand in. `sourceHash`
   * carries a fingerprint already taken (the same build, into another runtime).
   * Throws when the board's loader does not take the program: the board keeps
   * the one it had.
   */
  compileBoardProgram: (boardId: string, program: string, extras?: {
    wifiRewritten?: boolean;
    buildSettings?: BoardBuildSettings;
    sourceFiles?: readonly FingerprintFile[];
    sourceHash?: string | null;
  }) => void;
  loadMicroPythonProgram: (
    boardId: string,
    files: Array<{ name: string; content: string }>,
  ) => Promise<void>;
  setBoardLanguageMode: (boardId: string, mode: LanguageMode) => void;
  startBoard: (boardId: string) => void;
  stopBoard: (boardId: string) => void;
  resetBoard: (boardId: string) => void;

  // ── Legacy single-board API (reads/writes activeBoardId board) ───────────
  /** @deprecated use boards[]/activeBoardId directly */
  boardType: BoardType;
  /** @deprecated use boards[x].x/y */
  boardPosition: { x: number; y: number };
  /** @deprecated use getBoardSimulator(activeBoardId) */
  simulator:
    | AVRSimulator
    | RP2040Simulator
    | RiscVSimulator
    | Esp32C3Simulator
    | Esp32BridgeShim
    | Stm32BridgeShim
    | PiBridgeShim
    | null;
  /** @deprecated use getBoardPinManager(activeBoardId) */
  pinManager: PinManager;
  running: boolean;
  compiledHex: string | null;
  hexEpoch: number;
  /** Bumped on every Reset so the open SensorControlPanel remounts and
   *  snaps back to each interactive sensor's project value. */
  sensorResetNonce: number;
  /** Ids of components destroyed at runtime (P4 burnout) — the canvas renders
   *  them charred. Cleared on Reset / restart. */
  burntComponents: Set<string>;
  /** Mark a component destroyed (called by the runtime burnout monitor). */
  markComponentBurnt: (componentId: string) => void;
  /** Clear all runtime-destroyed components (on Reset / restart). */
  clearBurntComponents: () => void;
  serialOutput: string;
  serialBaudRate: number;
  serialMonitorOpen: boolean;
  /** @deprecated use getBoardBridge(activeBoardId) */
  remoteConnected: boolean;
  remoteSocket: WebSocket | null;

  setBoardType: (type: BoardType) => void;
  initSimulator: () => void;
  loadHex: (hex: string) => void;
  loadBinary: (base64: string) => void;
  startSimulation: () => void;
  stopSimulation: () => void;
  resetSimulation: () => void;
  /** Bump hexEpoch to force every component part to re-attach (e.g. so a
   *  board-less custom chip picks up freshly compiled WASM). */
  restartParts: () => void;
  setCompiledHex: (hex: string) => void;
  setCompiledBinary: (base64: string) => void;
  setRunning: (running: boolean) => void;
  connectRemoteSimulator: (clientId: string) => void;
  disconnectRemoteSimulator: () => void;
  sendRemotePinEvent: (pin: string, state: number) => void;

  // ── ESP32 crash notification ─────────────────────────────────────────────
  esp32CrashBoardId: string | null;
  /** What the engine said when it failed; null for a crash that the server's engine reads in what
   *  the firmware prints. */
  esp32CrashReason: string | null;
  dismissEsp32Crash: () => void;

  // ── Components ──────────────────────────────────────────────────────────
  components: Component[];
  addComponent: (component: Component) => void;
  removeComponent: (id: string) => void;
  updateComponent: (id: string, updates: Partial<Component>) => void;
  /**
   * A property a RUNNING part writes on its own (the sensor panel, a knob, a
   * button): the canvas routes every part's property-change event here. For a
   * sensor with panel controls the value is a live input, not a project edit:
   * the project value it replaces is kept aside and Reset puts it back. Any
   * other write to that property (updateComponent: the property dialog, the
   * agent) makes the new value the project value.
   */
  applyLivePropertyChange: (id: string, propName: string, value: unknown) => void;
  /** Recompute the breadboard seating wires (bb: true) of one component. */
  reseatComponentOnBreadboard: (id: string) => void;
  updateComponentState: (id: string, state: boolean) => void;
  handleComponentEvent: (componentId: string, eventName: string, data?: unknown) => void;
  setComponents: (components: Component[]) => void;
  /**
   * Bumped on every BULK canvas replacement (setComponents / setWires —
   * project load, example load, .vlx/wokwi import, clear). Lets observers
   * that diff `components`/`wires` between updates (overlay telemetry)
   * tell hydration apart from a user deliberately adding one part: bulk
   * loads are not usage signal. The circuit service reads it too: the
   * circuit a bulk load brings powers up anew, its relays released and its
   * latches in their power-up state (velxio/velxio-prod#109, #147).
   */
  hydrationSeq: number;

  // ── Wires ───────────────────────────────────────────────────────────────
  wires: Wire[];
  selectedWireId: string | null;
  wireInProgress: WireInProgress | null;
  addWire: (wire: Wire) => void;
  removeWire: (wireId: string) => void;
  /**
   * Drop a junction node onto `wireId` at (x, y), splitting it in two, and
   * optionally land the wire currently being drawn on the new node.
   *
   * The whole gesture is ONE undo command: Ctrl+Z restores the original wire
   * and removes the node, rather than leaving the user to unpick a half-split
   * circuit. Returns the junction's component id, or null when the point is
   * not actually on the wire (the caller then treats the click normally).
   */
  splitWireWithJunction: (
    wireId: string,
    x: number,
    y: number,
    threshold: number,
    opts?: { finishWireInProgress?: boolean },
  ) => string | null;
  updateWire: (wireId: string, updates: Partial<Wire>) => void;
  setSelectedWire: (wireId: string | null) => void;
  setWires: (wires: Wire[]) => void;
  startWireCreation: (endpoint: WireEndpoint, color: string) => void;
  updateWireInProgress: (x: number, y: number) => void;
  addWireWaypoint: (x: number, y: number) => void;
  setWireInProgressColor: (color: string) => void;
  /**
   * End the wire in the hand on `endpoint`. Answers the wire it made, or null
   * when it made none: no wire in the hand, or an end on the pin it starts from
   * (utils/wireStartPin), which leaves the wire in the hand as it was.
   */
  finishWireCreation: (endpoint: WireEndpoint) => Wire | null;
  cancelWireCreation: () => void;
  updateWirePositions: (componentId: string) => void;
  recalculateAllWirePositions: () => void;

  // ── Drag-to-front stacking ───────────────────────────────────────────────
  /**
   * Items the user has DRAGGED, in drag order: id -> monotonic rank. The
   * canvas raises an item on the first movement of its drag, so whatever you
   * dragged last paints above everything it overlaps — boards over parts,
   * parts over boards, symmetrically. Click-select alone never raises
   * (deliberate: selection should not reshuffle a scene you arranged), and
   * untouched items keep the static layering (components above unseated
   * boards, seated boards above their socket). Ephemeral: not saved with the
   * project.
   */
  zOrders: Record<string, number>;
  /** Highest rank handed out so far. */
  zTop: number;
  /** Move an item (board or component id) to the top of the dragged stack. */
  raiseItem: (id: string) => void;

  // ── Undo/redo ────────────────────────────────────────────────────────────
  /** Bounded ring buffer of canvas mutations (HISTORY_MAX = 50). */
  history: CanvasCommand[];
  /** Index of the last APPLIED command. -1 = empty / fully undone. */
  historyIndex: number;
  /** Push a command and (by default) execute it. Truncates the redo stack. */
  pushCommand: (cmd: CanvasCommand, opts?: { applyNow?: boolean }) => void;
  undo: () => void;
  redo: () => void;
  canUndo: () => boolean;
  canRedo: () => boolean;
  /** Wipe the stack (called on project load / clear). */
  clearHistory: () => void;
  /**
   * Recorded canvas actions — these are the public API the UI and agent
   * tools should use to mutate the canvas. Each one wraps a raw mutator
   * with a CanvasCommand so the change is undoable. Drag-preview frames
   * still use the raw mutators (addComponent / updateComponent / addWire
   * / removeWire / updateWire) which DO NOT touch history.
   */
  recordAddComponent: (component: Component) => void;
  recordRemoveComponent: (id: string) => void;
  recordMove: (id: string, from: { x: number; y: number }, to: { x: number; y: number }) => void;
  recordRotate: (id: string, prevRotation: number, nextRotation: number) => void;
  recordSetProperty: (id: string, key: string, prevValue: unknown, nextValue: unknown) => void;
  recordAddWire: (wire: Wire) => void;
  recordRemoveWire: (wireId: string) => void;
  recordUpdateWire: (
    wireId: string,
    prev: Partial<Wire>,
    next: Partial<Wire>,
    description?: string,
  ) => void;

  // ── Serial monitor ──────────────────────────────────────────────────────
  toggleSerialMonitor: () => void;
  serialWrite: (text: string) => void;
  serialWriteToBoard: (boardId: string, text: string) => void;
  /** Publish the line a board's console is clocking (engine bridges; see serialWire). */
  setBoardSerialLink: (boardId: string, link: SerialLink | null) => void;
  clearSerialOutput: () => void;
  clearBoardSerialOutput: (boardId: string) => void;
}

/**
 * What the last re-route pass of recalculateAllWirePositions produced, and
 * from which inputs. Every part calls that action once its pinInfo is
 * readable, and the canvas adds settle timers on top: a 71-part project ran
 * the whole router 70+ times on load, ~600 ms each, and froze the page for
 * 47 s. When the wires are still the array the last pass stored and neither
 * an endpoint nor an obstacle moved, the routes it would compute are the
 * ones already stored.
 */
let lastRouted: { wires: readonly Wire[]; key: string } | null = null;

/**
 * Each wire's shape as decided, with the two ends it was decided for: the
 * saved shape for a loaded project, the route computed after that. A pass
 * re-routes an auto-routed wire only when its ends moved away from that
 * (or its shape was replaced from outside). Without this, opening a project re-routed every
 * auto-routed wire, so a wire could come back in a different shape than it
 * was saved in although nobody touched it (17 of 40 public projects
 * sampled on 2026-10-30).
 */
const routedFrom = new Map<string, string>();
const endsKey = (w: Pick<Wire, 'start' | 'end' | 'waypoints'>) =>
  [w.start.x, w.start.y, w.end.x, w.end.y, ...(w.waypoints ?? []).flatMap((p) => [p.x, p.y])]
    .map((v) => Math.round(v * 10) / 10)
    .join(',');
/**
 * Marker for a wire whose saved shape is kept whatever its ends resolve to
 * on the first pass that finds both pins. Saved ends are often a few px off
 * the pin they resolve to today (a rotated part, a part drawn by an older
 * release), and that is not the user moving anything.
 */
const ADOPT_ENDS = '*';
/**
 * A loaded project's wires keep the shapes they were saved with. Only an
 * auto-routed wire saved without a shape (never routed, e.g. one the agent
 * placed) is routed.
 */
export function keepWireShapes(wires: readonly Wire[]): void {
  routedFrom.clear();
  for (const w of wires) {
    if (!w.autoRouted || (w.waypoints?.length ?? 0) > 0) routedFrom.set(w.id, ADOPT_ENDS);
  }
}

// ── Helper: create a simulator for a given board kind ─────────────────────
function createSimulator(
  boardKind: BoardKind,
  pm: PinManager,
  onSerial: (ch: string) => void,
  onBaud: (baud: number, link: SerialLink) => void,
  onPinTime: (pin: number, state: boolean, t: number) => void,
): AVRSimulator | RP2040Simulator | RiscVSimulator | Esp32C3Simulator | ProBoardSimulator | null {
  let sim: AVRSimulator | RP2040Simulator | RiscVSimulator | Esp32C3Simulator | ProBoardSimulator;
  const proDef = getProBoard(boardKind);
  if (proDef?.createSimulator) {
    // Overlay-provided in-browser simulator (e.g. the RP2350/Hazard3 engine).
    sim = proDef.createSimulator(pm);
  } else if (boardKind === 'arduino-mega') {
    sim = new AVRSimulator(pm, 'mega');
  } else if (boardKind === 'attiny85') {
    sim = new AVRSimulator(pm, 'tiny85');
  } else if (boardKind === 'raspberry-pi-pico' || boardKind === 'pi-pico-w') {
    sim = new RP2040Simulator(pm);
  } else if (isRiscVEsp32Kind(boardKind)) {
    // ESP32-C3 / XIAO-C3 / C3 SuperMini — browser-side RV32IMC emulator
    sim = new Esp32C3Simulator(pm);
  } else if (BOARD_KIND_FQBN[boardKind]?.startsWith('arduino:avr:')) {
    // arduino-uno, arduino-nano, and an AVR board an overlay registers
    // without a simulator of its own.
    sim = new AVRSimulator(
      pm,
      BOARD_KIND_FQBN[boardKind]?.startsWith('arduino:avr:mega') ? 'mega' : 'uno',
    );
  } else {
    // Never the Uno's simulator for a board that is not one: a board kind the
    // overlay has not registered (yet) ran AVR frames under the board's name
    // (velxio/velxio-prod#209). No simulator; Run says why.
    console.warn(`[${boardKind}] no in-browser simulator for this board kind`);
    return null;
  }
  sim.onSerialData = onSerial;
  // Every simulator that reports its console line (AVR, RP2040, the overlay's RP2350)
  // carries the same slot; the ESP32 engines report through their bridge instead.
  if ('onBaudRateChange' in sim) (sim as SerialLineReporter).onBaudRateChange = onBaud;
  sim.onPinChangeWithTime = onPinTime;
  return sim;
}

// ── Default initial board (Arduino Uno — same as old behaviour) ───────────
const INITIAL_BOARD_ID = 'arduino-uno';
const INITIAL_BOARD: BoardInstance = {
  id: INITIAL_BOARD_ID,
  boardKind: 'arduino-uno',
  x: DEFAULT_BOARD_POSITION.x,
  y: DEFAULT_BOARD_POSITION.y,
  running: false,
  compiledProgram: null,
  serialOutput: '',
  serialBaudRate: 0,
  serialLink: undefined,
  serialMonitorOpen: false,
  activeFileGroupId: `group-${INITIAL_BOARD_ID}`,
  languageMode: 'arduino' as LanguageMode,
};

// ── Serial batching ───────────────────────────────────────────────────────
// USART callbacks fire once per byte. Sketches doing `Serial.println(x)` at
// ~200 Hz emit ~600 bytes/s, and a raw `set()` per byte overwhelms React's
// useSyncExternalStore reconciliation (→ "Maximum update depth exceeded").
// The batcher coalesces chunks per animation frame (≤60 Hz), grouped by board.
// Whoever empties a monitor calls flushSerial() first: what waits for the frame
// is as old as the rest, and would come back after it.
const { append: appendSerial, flushNow: flushSerial } = createSerialBatcher((perBoard) => {
  for (const [id, raw] of perBoard) emitSerialTap(id, raw);
  useSimulatorStore.setState((s) => {
    let globalOut = s.serialOutput;
    const boards = s.boards.map((b) => {
      const raw = perBoard.get(b.id);
      if (!raw) return b;
      // What a terminal at the other end of the link decodes. Identity unless a
      // receiver model is installed AND its settings disagree with the board's
      // (see store/serialWire.ts) — the tap above still gets the raw bytes.
      const wired = applySerialWireDisplay(b.id, raw);
      // Attach the one-line explanation when a known cryptic firmware error
      // scrolls past (issue #270); a no-op for ordinary output.
      const chunk = annotateSerialChunk(b.serialOutput, wired);
      if (s.activeBoardId === b.id) globalOut += chunk;
      return { ...b, serialOutput: b.serialOutput + chunk };
    });
    return { boards, serialOutput: globalOut };
  });
});

/**
 * Pro overlay seam: append bytes coming from a REAL board's UART (Web
 * Serial hardware monitor) into a board's serial output. Goes through the
 * same per-frame batcher as simulator bytes, so the SerialMonitor needs no
 * changes and hardware chatter cannot trigger the per-byte set() storm.
 */
export function appendHardwareSerial(boardId: string, chunk: string): void {
  appendSerial(boardId, chunk);
}

/**
 * A line from the SIMULATOR, not from the firmware, in a board's serial
 * monitor: a part explaining why what the person sees is what a real one
 * would show (an e-paper that refreshed blank because the picture went to the
 * wrong RAM plane). The Circuit check carries the same sentence, but it is
 * read at the NEXT Run; this is read while the blank panel is on screen.
 * `kind`: 'error' for one that says why the board's run ends there.
 *
 * It is no byte of the board's UART: the raw tap does not hear it (a consumer
 * that waits for what the firmware prints must not take ours for it), and a
 * monitor set to another baud rate still shows it as it is.
 */
export function appendSimulatorNote(
  boardId: string,
  text: string,
  kind: 'note' | 'error' = 'note',
): void {
  const line = `\r\n[Velxio] ${text}\r\n`;
  // A Linux board's console is a terminal fed by the bridge's serial callback,
  // not by the store: a note that only lands in serialOutput stays invisible
  // there until the terminal is mounted again. Send it down the path the
  // guest's own bytes take; that callback appends to the store as well.
  const onSerial = bridgeMap.get(boardId)?.onSerialData;
  if (onSerial) {
    onSerial(line);
  } else {
    // What the firmware printed before it comes before it.
    flushSerial();
    useSimulatorStore.setState((s) => ({
      boards: s.boards.map((b) =>
        b.id === boardId ? { ...b, serialOutput: b.serialOutput + line } : b,
      ),
      ...(s.activeBoardId === boardId ? { serialOutput: s.serialOutput + line } : {}),
    }));
  }
  emitSimulatorNote(boardId, { kind, text });
}

// ── Store ─────────────────────────────────────────────────────────────────
// ── Live sensor values mirrored into properties ──────────────────────────────
// Per component, per property: the project value a live write replaced
// (`had` false when the project did not set the property at all) and the last
// live value written. Reset restores `original` only while the property still
// holds `live`, so a later write from anywhere else wins.
interface LivePropertyRecord {
  had: boolean;
  original: unknown;
  live: unknown;
}
const liveSensorProperties = new Map<string, Map<string, LivePropertyRecord>>();

const sameValue = (a: unknown, b: unknown): boolean =>
  Object.is(a, b) ||
  (typeof a === 'object' && a !== null && typeof b === 'object' && b !== null &&
    JSON.stringify(a) === JSON.stringify(b));

/** Properties with every live sensor value taken back out; the same object
 *  when there is nothing to undo. */
function withoutLiveSensorValues(c: Component): Component['properties'] {
  const recs = liveSensorProperties.get(c.id);
  if (!recs || recs.size === 0) return c.properties;
  let props: Component['properties'] | null = null;
  for (const [key, rec] of recs) {
    if (!sameValue(c.properties[key], rec.live)) continue;
    props ??= { ...c.properties };
    if (rec.had) props[key] = rec.original;
    else delete props[key];
  }
  return props ?? c.properties;
}

export const useSimulatorStore = create<SimulatorState>((set, get) => {
  // Initialise runtime objects for the default board
  const initialPm = new PinManager();
  pinManagerMap.set(INITIAL_BOARD_ID, initialPm);

  function getOscilloscopeCallback(boardId: string) {
    const feed = (pin: number, state: boolean, timeMs: number) => {
      const { channels, pushSample } = useOscilloscopeStore.getState();
      for (const ch of channels) {
        // Analog channels are fed by the SPICE bridge, not by GPIO edges —
        // they carry a net name, not a (board, pin).
        if (ch.kind !== 'digital') continue;
        if (ch.boardId === boardId && ch.pin === pin) pushSample(ch.id, timeMs, state);
      }
    };
    // Whether a sample for this pin would land anywhere. A producer whose
    // timestamp costs something (times millions of edges on a bit-banged
    // bus) asks first; the answer is the same test the feed runs, so
    // skipping it drops nothing. The bus synthesizers ask on every Wire or
    // SPI step (simulation/busScope.ts), so the board's watched pins are
    // kept as a set, rebuilt when the channel list changes.
    let seenChannels: unknown = null;
    let watched = new Set<number>();
    const wants = (pin: number): boolean => {
      const { channels } = useOscilloscopeStore.getState();
      if (channels !== seenChannels) {
        seenChannels = channels;
        watched = new Set();
        for (const ch of channels) {
          if (ch.kind === 'digital' && ch.boardId === boardId) watched.add(ch.pin);
        }
      }
      return watched.has(pin);
    };
    // Many samples in one store update, a run per pin: the shape a
    // synthesized Wire or SPI transfer comes in (simulation/busScope.ts,
    // velxio/velxio-prod#160).
    const runs = (pinRuns: readonly { pin: number; samples: readonly OscSample[] }[]) => {
      const { channels, pushSampleRuns } = useOscilloscopeStore.getState();
      const out: OscRun[] = [];
      for (const r of pinRuns) {
        for (const ch of channels) {
          if (ch.kind === 'digital' && ch.boardId === boardId && ch.pin === r.pin) {
            out.push({ channelId: ch.id, samples: r.samples });
          }
        }
      }
      if (out.length > 0) pushSampleRuns(out);
    };
    return Object.assign(feed, { wants, runs });
  }

  /**
   * Handler for the end of a bridge's run: its board has stopped. Not once
   * another bridge has the board. A socket closes a while after it is told to,
   * and the bridge that took over (rebuildEsp32Bridge, setBoardType) can be
   * running by then: the board was shown as stopped, with no Stop, over a
   * program that ran on.
   */
  function makeRunOverHandler(
    id: string,
    bridges: ReadonlyMap<string, unknown>,
    bridge: unknown,
  ): () => void {
    return () => {
      if (bridges.get(id) !== bridge) return;
      set((s) => {
        const boards = s.boards.map((b) => (b.id === id ? { ...b, running: false } : b));
        const isActive = s.activeBoardId === id;
        return { boards, ...(isActive ? { running: false } : {}) };
      });
    };
  }

  // Create + fully wire the simulation bridge and shim for an ESP32-family
  // board. Shared by addBoard and rebuildEsp32Bridge: the pro overlay rebuilds
  // a board's bridge when it installs an Esp32BridgeFactory AFTER the board
  // was already created — main.tsx loads the overlay via an async import, so a
  // deep-linked example can call addBoard before the factory exists and would
  // otherwise silently keep the stock QEMU bridge.
  /**
   * Handler for the `error` of a board's bridge (a Linux board's, an STM32's,
   * an ESP32's). The message is the server's answer to a start that will not
   * happen — the board is Pro-gated for this session, a quota ran out,
   * the box is full — and until 2026-09 it went nowhere: the bridges have
   * an onError slot, nothing filled it, so the UI showed a board that was
   * "running" and a terminal that never booted. An engine in the tab says
   * there why it could not go on. Write it to the serial monitor, stop the
   * board, open the monitor. Then tell the gate's owner (an overlay keys its
   * verdict on state the server just contradicted).
   *
   * `disconnect` closes the bridge's socket. The server refuses without
   * closing, and both bridges send their start message from `onopen` and
   * make connect() a no-op on a live socket — so without this the next
   * Run set `running`, called connect(), and nothing left the tab: a
   * board "running" over nothing, for a user who was just told to try
   * again. A fresh socket on the next Run re-sends the start.
   */
  function makeRunRefusedHandler(
    id: string,
    boardKind: BoardKind,
    disconnect: () => void,
  ): (message: string, code?: string) => void {
    return (message: string, code?: string) => {
      console.error(`[${boardKind}:${id}] ${message}`);
      appendSimulatorNote(id, message, 'error');
      set((s) => {
        const boards = s.boards.map((b) => (b.id === id ? { ...b, running: false } : b));
        const isActive = s.activeBoardId === id;
        return {
          boards,
          serialMonitorOpen: true,
          ...(isActive ? { running: false } : {}),
        };
      });
      try {
        disconnect();
      } catch (e) {
        console.warn(`[${boardKind}:${id}] disconnect after refusal failed:`, e);
      }
      reportBoardRunRefused({ boardId: id, kind: boardKind, message, code });
    };
  }

  /** The program the store keeps of a board. MicroPython leaves a mark in its place, which is none. */
  const keptProgram = (board?: BoardInstance): string | null =>
    board?.compiledProgram === 'micropython-loaded' ? null : (board?.compiledProgram ?? null);

  /**
   * Gives a bridge with no program the one the store kept (after a page
   * refresh, say). False for one the board cannot run: this Run ends with the
   * reason in the serial monitor, and the next one compiles.
   */
  function restoreProgram(
    board: BoardInstance,
    bridge: Pick<Esp32Bridge | Stm32Bridge, 'hasFirmware' | 'loadFirmware'>,
  ): boolean {
    const program = keptProgram(board);
    if (!program || bridge.hasFirmware()) return true;
    try {
      bridge.loadFirmware(savedProgramFor(board.boardKind, program));
      return true;
    } catch (err) {
      get().updateBoard(board.id, { compiledProgram: null });
      makeRunRefusedHandler(board.id, board.boardKind, () => {})(
        refusalText(err),
        'firmware_refused',
      );
      return false;
    }
  }

  /**
   * What an ESP32's bridge says of a run, wherever the bridge is made: a line
   * of ours, the end of the run with its reason, a crash for the notice on the
   * canvas.
   */
  function wireRunReports(id: string, boardKind: BoardKind, bridge: Esp32Bridge): void {
    bridge.onNote = (text) => appendSimulatorNote(id, text);
    bridge.onError = makeRunRefusedHandler(id, boardKind, () => bridge.disconnect());
    bridge.onCrash = ({ message }) =>
      set({ esp32CrashBoardId: id, esp32CrashReason: typeof message === 'string' ? message : null });
  }

  /**
   * The simulation behind a board: its bridge or in-browser simulator, picked
   * by family, with the serial, pin, pull and bus hooks the rest of the app
   * reads. addBoard runs it for a kind it knows; a kind the overlay registers
   * later gets it from the registry watch (resolvePendingBoards).
   */
  function attachBoardRuntime(id: string, boardKind: BoardKind, pm: PinManager): void {
    // UART0 only, as in setBoardType: a bridge that names another UART is
    // talking to a peripheral on the header, not to the console.
    const serialCallback = (ch: string, uart?: number) => {
      if (!uart) appendSerial(id, ch);
    };

    if (isPiBoardKind(boardKind)) {
      const bridge = new RaspberryPi3Bridge(id, boardKind);
      const piDef = getProBoard(boardKind);
      if (piDef?.quietBoot) {
        bridge.quietBootDefault = true;
        bridge.quietBootLabel = piDef.label;
      }
      bridge.onSerialData = (ch: string) => {
        serialCallback(ch);
        // Cross-board routing now handled by Interconnect (see bind below).
      };
      bridge.onError = makeRunRefusedHandler(id, boardKind, () => bridge.disconnect());
      bridge.onPinChange = (gpioPin, state) => {
        // Feed the guest's GPIO writes into this board's PinManager so they
        // reach wired components and the SPICE solver (the LED brightness
        // path) — same as the ESP32 branch. Without this the Pi could print
        // "LED on" but the canvas LEDs stayed dark. Interconnect preserves
        // and calls this before its own cross-board routing.
        const boardPm = pinManagerMap.get(id);
        if (boardPm) boardPm.triggerPinChange(gpioPin, state, 'mcu');
      };
      // Guest Linux finished booting (shell prompt reached). Flip piBooted so
      // the workspace swaps the "Booting…" overlay for the live terminal and
      // uploads know the shell is ready. Overlay boards may declare a
      // guestSetup line (hostname/PS1/clear) to de-brand the generic image;
      // it runs before piBooted flips so the VFS upload (gated on piBooted)
      // cannot interleave with it.
      bridge.onBooted = () => {
        const setup = getGuestSetup(boardKind);
        // Attach the slave models for I2C/SPI/UART components wired to
        // this Pi. This used to live in RaspberryPiWorkspace, which the
        // unified terminal replaced — leaving the scan with no caller,
        // so a BMP280 on the Pi's I2C pins never got its backend model.
        try {
          const st = get();
          attachSlavesFromCanvas(id, bridge, st.components as never, st.wires as never);
        } catch (e) {
          console.warn('[pi] slave scan failed:', e);
        }
        const flip = () =>
          set((s) => ({
            boards: s.boards.map((b) => (b.id === id ? { ...b, piBooted: true } : b)),
          }));
        // After boot (+setup) the board's editor file group is uploaded
        // into the guest home and the run command executed, so one click
        // on Run boots, uploads and starts the user's script — same UX as
        // every other board's compile-and-run. Overlay boards can override
        // home/command via guestHome/autoRun.
        void (async () => {
          if (setup) {
            await bridge.sendAndWaitForPrompt(setup.endsWith('\n') ? setup : setup + '\n');
          }
          flip();
          try {
            await piSyncAndRunScript(id, boardKind);
          } catch (e) {
            console.warn(`[${boardKind}] auto-run failed:`, e);
          }
        })();
      };
      bridge.onDisconnected = () => {
        set((s) => {
          const boards = s.boards.map((b) =>
            b.id === id ? { ...b, running: false, piBooted: false } : b,
          );
          const isActive = s.activeBoardId === id;
          return { boards, ...(isActive ? { running: false } : {}) };
        });
      };
      bridgeMap.set(id, bridge);
      // The simulator-shaped object the parts attach to (I2C devices, SPI
      // panels, PWM consumers, the ADC refusal). Both engines route their
      // bus requests through it, so a sensor answers the same in either.
      const shim = new PiBridgeShim({
        boardId: id,
        boardKind,
        bridge,
        pinManager: pm,
        boardState: () => get().boards.find((b) => b.id === id),
      });
      simulatorMap.set(id, shim);
      // The guest's pulls reach the netlist and rest the pin, like every
      // MCU board; its PWM reaches the servo / dimmed LED listeners; its
      // bus operations reach the device models on the canvas.
      bridge.onPinPull = makePinPullHandler(id);
      bridge.onGpioPwm = (pin, frequency, dutyCycle, event) =>
        shim.applyPwm(pin, frequency, event === 'stop' ? 0 : dutyCycle);
      bridge.onBusRequest = (_rid, line) => shim.answerBusLine(line);
      // A backend that answers the guest's bus from the canvas announces
      // it once per guest; the shim then publishes the bus map and keeps
      // it true, and the board says so (a part that used to be handed to
      // the guest can stay in the tab).
      bridge.onBusRelay = () => {
        shim.startBusSync();
        set((s) => ({
          boards: s.boards.map((b) => (b.id === id ? { ...b, busRelay: true } : b)),
        }));
      };
      // The host took a line sensor it has no model for and said so. The
      // refusal lands on the component that asked and the circuit check
      // prints it at Run, exactly like one the browser made itself.
      bridge.onSystemEvent = (event, data) => {
        if (event === 'sensor_refused') shim.noteSensorRefused(data);
        else if (event === 'bus_blob') shim.applyBusBlob(data);
      };
      const disconnected = bridge.onDisconnected;
      bridge.onDisconnected = () => {
        shim.stopBusSync();
        disconnected?.();
      };
      // The UART routes were built at page load, when this bridge did
      // not exist — re-attempt the TX hook now that it does, or the
      // guest's header-UART bytes never reach the canvas wire.
      icReensureSerialHooks(id);
    } else if (isEsp32Kind(boardKind)) {
      wireEsp32Board(id, boardKind, pm);
    } else if (isStm32BoardKind(boardKind)) {
      // An overlay may run this board in the tab (Stm32EngineFactory): wired
      // as an in-tab ESP32 engine is, kept where every STM32 bridge is kept.
      const engine = createStm32Engine(id, boardKind);
      if (engine) {
        wireEsp32Board(id, boardKind, pm, engine, stm32BridgeMap as unknown as Map<string, Esp32Bridge>);
        // The crash notice of wireEsp32Board is about an ESP32. The engine
        // said the fault when it happened (onNote); this is the firmware's
        // end, after the last it printed.
        engine.onCrash = (data) => {
          flushSerial();
          const text = String(data['message'] ?? 'The firmware crashed.');
          emitSimulatorNote(id, { kind: 'crash', text });
        };
        return;
      }
      const bridge = new Stm32Bridge(id, boardKind);
      bridge.onSerialData = serialCallback;
      const refused = makeRunRefusedHandler(id, boardKind, () => bridge.disconnect());
      // As makeRunOverHandler: a bridge that lost the board has nothing to say of it.
      bridge.onError = (message, code) => {
        if (stm32BridgeMap.get(id) === bridge) refused(message, code);
      };
      bridge.onPinChange = (gpioPin, state) => {
        const boardPm = pinManagerMap.get(id);
        if (boardPm) boardPm.triggerPinChange(gpioPin, state, 'mcu');
      };
      bridge.onPinChangeWithTime = getOscilloscopeCallback(id);
      // A pin the firmware made an input drives nothing, whatever it drove
      // before: a scanned key matrix holds one row at a time.
      bridge.onPinDir = (gpioPin, dir) => pinManagerMap.get(id)?.setPinDirection(gpioPin, dir);
      // Record the guest's internal pull so NetlistBuilder stamps the weak
      // resistor; the connector then drives the pin from the solved circuit.
      bridge.onPinPull = makePinPullHandler(id);
      bridge.onDisconnected = makeRunOverHandler(id, stm32BridgeMap, bridge);
      stm32BridgeMap.set(id, bridge);
      // Shim so PartSimulationRegistry parts (I2C displays, sensors, SPI
      // panels) attach to this STM32 the same way they do on ESP32.
      simulatorMap.set(id, new Stm32BridgeShim(bridge, pm));
      // The Interconnect's serial fan-out wraps the INSTANCE's
      // onSerialData; a fresh simulator (compile, reset, engine
      // swap) drops that wrapper, so a wired peer stopped
      // hearing this board mid-session. Re-ensure it here.
      icReensureSerialHooks(id);
    } else {
      const sim = createSimulator(
        boardKind,
        pm,
        serialCallback,
        (baud, link) => {
          set((s) => {
            const boards = s.boards.map((b) =>
              b.id === id ? { ...b, serialBaudRate: nominalBaud(baud), serialLink: link } : b,
            );
            const isActive = s.activeBoardId === id;
            return { boards, ...(isActive ? { serialBaudRate: nominalBaud(baud) } : {}) };
          });
        },
        getOscilloscopeCallback(id),
      );
      // Cross-board routing now handled by Interconnect (see bind below).
      if (sim) simulatorMap.set(id, sim);
      // The Interconnect's serial fan-out wraps the INSTANCE's
      // onSerialData; a fresh simulator (compile, reset, engine
      // swap) drops that wrapper, so a wired peer stopped
      // hearing this board mid-session. Re-ensure it here.
      icReensureSerialHooks(id);

      // ── Attach a PIO bus peripheral if a factory supports this board.
      // The pro overlay registers a CYW43 WiFi peripheral for 'pi-pico-w'
      // (paid feature); OSS has no factory, so this is a no-op and a Pico W
      // simulates as a plain Pico. The peripheral owns its own WS bridge and
      // surfaces WiFi status via setBoardWifiStatus().
      if (sim instanceof RP2040Simulator) {
        sim.attachPioPeripheral(boardKind, id);
      } else if (isProBoardSimulator(sim)) {
        (sim as { attachPioPeripheral?: (k: string, i: string) => void }).attachPioPeripheral?.(
          boardKind,
          id,
        );
      }
    }
  }

  // ── Boards whose kind is not registered yet (velxio/velxio-prod#209) ─────
  // A saved project on an overlay board can be loaded before the overlay has
  // registered its kinds (mountPro registers them after its async import and
  // the launch flags). Such a board is on the canvas with its files, wires and
  // settings, and no simulation behind it until the kind arrives: the last
  // branch of createSimulator used to make it an Uno, and Run then ran AVR
  // frames or failed with "Simulator already running or not initialized".
  const pendingBoardKinds = new Map<string, BoardKind>();
  let boardRegistryWatch: (() => void) | null = null;

  function awaitBoardKind(id: string, boardKind: BoardKind): void {
    pendingBoardKinds.set(id, boardKind);
    if (!boardRegistryWatch) boardRegistryWatch = subscribeProBoards(resolvePendingBoards);
    console.info(`[${boardKind}] ${id}: board kind not registered; its simulator waits for it`);
  }

  function resolvePendingBoards(): void {
    for (const [id, kind] of [...pendingBoardKinds]) {
      const board = get().boards.find((b) => b.id === id);
      const pm = pinManagerMap.get(id);
      if (!board || !pm || board.boardKind !== kind) {
        pendingBoardKinds.delete(id);
        continue;
      }
      // Still unknown: wait (a settled registry makes Run say why it cannot).
      if (!isKnownBoardKind(kind)) continue;
      pendingBoardKinds.delete(id);
      attachBoardRuntime(id, kind, pm);
      // The part of addBoard that read the registry before it knew the kind.
      if (isPiBoardKind(kind)) {
        const home = getProBoard(kind)?.guestHome;
        useVfsStore
          .getState()
          .initBoardVfs(id, home ? { home, withShellSample: false } : undefined);
      }
      console.info(`[${kind}] ${id}: board kind registered; simulator attached`);
      // Parts attach against the active board's flat mirror, and the canvas
      // re-attaches a board's built-ins on the epoch (as after a bridge rebuild).
      set((s) => ({
        ...(s.activeBoardId === id ? { simulator: simulatorMap.get(id) ?? null } : {}),
        esp32BridgeEpoch: s.esp32BridgeEpoch + 1,
      }));
      // A build that finished while the board waited goes into the new runtime.
      const built = get().boards.find((b) => b.id === id);
      const program = keptProgram(built);
      if (!program) continue;
      try {
        // Keep the build metadata when attaching the same program to a new runtime.
        get().compileBoardProgram(id, savedProgramFor(kind, program), {
          wifiRewritten: built?.wifiRewritten,
          sourceHash: built?.compiledSourceHash,
        });
      } catch (err) {
        // The boards behind it still get theirs, and this one's next Run compiles.
        console.error(`[${kind}] ${id}: the board does not take its program:`, err);
        get().updateBoard(id, { compiledProgram: null });
        appendSimulatorNote(id, refusalText(err), 'error');
      }
    }
  }

  function wireEsp32Board(
    id: string,
    boardKind: BoardKind,
    pm: PinManager,
    bridge: Esp32Bridge = createEsp32Bridge(id, boardKind),
    bridges: Map<string, Esp32Bridge> = esp32BridgeMap,
  ): void {
    // UART0 only, as in setBoardType: a bridge that names another UART is
    // talking to a peripheral on the header, not to the console. A bridge
    // whose board has its console on another UART says which one it is, and
    // its UART0 may be such a peripheral's. What names no UART comes from the
    // one console the board has.
    const consoleOf = bridge as unknown as { isConsoleUart?: (uart: number) => boolean };
    const serialCallback = (ch: string, uart?: number) => {
      const shown = uart === undefined || (consoleOf.isConsoleUart?.(uart) ?? uart === 0);
      if (shown) appendSerial(id, ch);
    };
    bridge.onSerialData = serialCallback;
    wireRunReports(id, boardKind, bridge);
    bridge.onPinChange = (gpioPin, state) => {
      const boardPm = pinManagerMap.get(id);
      if (boardPm) boardPm.triggerPinChange(gpioPin, state, 'mcu');
    };
    // Wire scope sampling for ESP32 (GPIO transitions + synthesized
    // UART TX bits).  Mirrors what AVR/RP2040 simulators get for free
    // by passing the oscilloscope callback into createSimulator().
    bridge.onPinChangeWithTime = getOscilloscopeCallback(id);
    bridge.onDisconnected = makeRunOverHandler(id, bridges, bridge);
    signalRouterMap.set(id, new SignalRouter());
    bridge.onLedcDuty = makeLedcDutyHandler(id);
    bridge.onPinPwm = makePinPwmHandler(id);
    bridge.onPinDac = makePinDacHandler(id);
    bridge.onGpioRouting = makeGpioRoutingHandler(id);
    bridge.onGpioRoutingClear = makeGpioRoutingClearHandler(id);
    bridge.onPinPull = makePinPullHandler(id);
    // The direction the guest programmed for a pad — reported by every engine
    // and by the QEMU worker, and until now read by nobody.
    //
    // Two things follow from a pad becoming an OUTPUT, and the app used to do
    // neither until the firmware's FIRST EDGE: the netlist has to stamp its
    // V-source (a pad with no source cannot light the LED wired to it), and
    // the host has to stop driving it. The second one is what broke the P4's
    // blink: connectDigitalInputsToMcu pushes the solved level into every
    // wired pin it does not yet know as an output, the engine models a
    // host-held pad faithfully, and so the pad stayed the host's for the rest
    // of the run — the sketch printed LED ON while the LED sat dark.
    bridge.onPinDir = (gpioPin, dir) => {
      pinManagerMap.get(id)?.setPinDirection(gpioPin, dir);
      if (dir === 1) bridge.releasePinEvent(gpioPin);
    };
    bridge.onWs2812Update = makeWs2812Handler(id);
    bridge.onWifiStatus = (ws) => {
      set((s) => ({
        boards: s.boards.map((b) => (b.id === id ? { ...b, wifiStatus: ws } : b)),
      }));
    };
    bridge.onBleStatus = (bs) => {
      set((s) => ({
        boards: s.boards.map((b) => (b.id === id ? { ...b, bleStatus: bs } : b)),
      }));
    };
    // The console line the engine decoded out of the UART divider. Same shape for
    // every board kind, so the monitor needs no per-chip knowledge.
    bridge.onSerialLink = (link) => {
      useSimulatorStore.getState().setBoardSerialLink(id, link);
    };
    bridges.set(id, bridge);
    // Provide a shim so PartSimulationRegistry components (DHT22, etc.)
    // can call setPinState / access pinManager on ESP32 boards.
    const shim = new Esp32BridgeShim(bridge, pm);
    shim.onSerialData = serialCallback;
    // A shim may already exist for this id (tests recreate the same kind
    // after reset, or the pro overlay rebuilds the bridge). The parts on the
    // canvas subscribed to the OLD shim (their attach closures hold it) and
    // attach to this one only when the canvas renders next: carry over what
    // they gave it.
    const existingShim = simulatorMap.get(id) as any;
    if (existingShim instanceof Esp32BridgeShim) {
      try {
        shim.adoptPartsFrom(existingShim);
      } catch {
        /* ignore */
      }
    }
    simulatorMap.set(id, shim);
    // The Interconnect's serial fan-out wraps the INSTANCE's
    // onSerialData; a fresh simulator (compile, reset, engine
    // swap) drops that wrapper, so a wired peer stopped
    // hearing this board mid-session. Re-ensure it here.
    icReensureSerialHooks(id);
  }

  const initialSim = createSimulator(
    'arduino-uno',
    initialPm,
    (ch) => appendSerial(INITIAL_BOARD_ID, ch),
    (baud, link) => {
      set((s) => {
        const boards = s.boards.map((b) =>
          b.id === INITIAL_BOARD_ID
            ? { ...b, serialBaudRate: nominalBaud(baud), serialLink: link }
            : b,
        );
        const isActive = s.activeBoardId === INITIAL_BOARD_ID;
        return { boards, ...(isActive ? { serialBaudRate: nominalBaud(baud) } : {}) };
      });
    },
    getOscilloscopeCallback(INITIAL_BOARD_ID),
  );
  // Cross-board routing for the initial board is handled by the Interconnect
  // (registered after the store is created — see bottom of this file).
  if (initialSim) simulatorMap.set(INITIAL_BOARD_ID, initialSim);

  // ── Legacy single-board PinManager (references initial board's pm) ───────
  const legacyPinManager = initialPm;

  /**
   * The flat fields of the store as they are while `board` is the selected
   * one: they mirror it. A click on a board sets them all, and so does the
   * removal of the selected board, for the one that takes its place: a field
   * left out goes on telling of the board that was selected before.
   */
  const mirrorsOf = (board: BoardInstance) => ({
    boardType: (isPiBoardKind(board.boardKind) ? 'arduino-uno' : board.boardKind) as BoardType,
    boardPosition: { x: board.x, y: board.y },
    simulator: simulatorMap.get(board.id) ?? null,
    pinManager: pinManagerMap.get(board.id) ?? legacyPinManager,
    running: board.running,
    compiledHex: board.compiledProgram,
    serialOutput: board.serialOutput,
    serialBaudRate: board.serialBaudRate,
    serialMonitorOpen: board.serialMonitorOpen,
    remoteConnected:
      bridgeMap.get(board.id)?.connected ?? esp32BridgeMap.get(board.id)?.connected ?? false,
    remoteSocket: null,
  });

  /**
   * Those fields while no board is on the canvas: those of no board, and not
   * those of the last one that was removed. `pinManager` stays an object, and
   * the same one each time: the stand-in that a part with no board is handed
   * reads it, and the parts with no board reach each other through it.
   * `boardType` and `boardPosition` are left as they were: a canvas with no
   * board has no kind of its own, and a click on a board gives them its own.
   * The first board that is put on the canvas does not: it is selected
   * without a click (velxio/velxio-prod#780).
   */
  const mirrorsOfNoBoard = () => ({
    simulator: null,
    pinManager: legacyPinManager,
    running: false,
    compiledHex: null,
    serialOutput: '',
    serialBaudRate: 0,
    serialMonitorOpen: false,
    remoteConnected: false,
    remoteSocket: null,
  });

  // ── Boards on the breadboard (utils/boardSeat.ts) ────────────────────────
  /** A seat wire of `boardId`: a bb wire with the board on one end. */
  const isSeatWireOf = (w: Wire, boardId: string): boolean =>
    !!w.bb && (w.start.componentId === boardId || w.end.componentId === boardId);

  /** Holes already taken on each breadboard, leaving out `boardId`'s own
   *  seat, read once per call site (a drag frame asks per breadboard). */
  function seatObstacles(boardId: string): (bbId: string) => ReadonlySet<string> {
    const s = get();
    const cache = new Map<string, ReadonlySet<string>>();
    return (bbId) => {
      let used = cache.get(bbId);
      if (!used) {
        const bb = s.components.find((c) => c.id === bbId);
        used = bb ? breadboardHolesInUse(bb, s.boards, s.wires, boardId) : new Set<string>();
        cache.set(bbId, used);
      }
      return used;
    };
  }

  /** Move / turn / scale a board without touching its seat. */
  function setBoardPose(
    boardId: string,
    pose: { x: number; y: number; rotation: number; scale: number },
  ): void {
    set((st) => ({
      boardPosition: st.activeBoardId === boardId ? { x: pose.x, y: pose.y } : st.boardPosition,
      boards: st.boards.map((b) =>
        b.id === boardId
          ? {
              ...b,
              x: pose.x,
              y: pose.y,
              rotation: pose.rotation,
              scale: pose.scale === 1 ? undefined : pose.scale,
            }
          : b,
      ),
    }));
  }

  /** A simulation is running: the board's own, or the active board's (the
   *  store's flat flag). No seat changes then (the parts resolved their pins
   *  when the run started, and nothing re-resolves them mid-run). */
  function simulationBusy(board: BoardInstance): boolean {
    return board.running || get().running;
  }

  /** True for a board that is NOT seated but carries board-ended bb wires to
   *  a breadboard: a Wokwi import's `$bb` connections. Those pins are plugged
   *  by the imported mapping, not by geometry, so the board is left to them:
   *  it moves as it always did and is never re-seated from its footprint
   *  (which has no relation to that mapping). */
  function hasForeignSeatWires(board: BoardInstance): boolean {
    if (board.seatedOn) return false;
    const s = get();
    return s.wires.some(
      (w) =>
        w.bb &&
        ((w.start.componentId === board.id &&
          s.components.some((c) => c.id === w.end.componentId && isBreadboard(c.metadataId))) ||
          (w.end.componentId === board.id &&
            s.components.some((c) => c.id === w.start.componentId && isBreadboard(c.metadataId)))),
    );
  }

  function newBoardGesture(board: BoardInstance): BoardDragGesture {
    const bb = board.seatedOn ? get().components.find((c) => c.id === board.seatedOn) : undefined;
    return {
      start: { x: board.x, y: board.y, rotation: board.rotation, scale: board.scale },
      startRotation: normalizeRotation(board.rotation),
      header:
        canSeatOnBreadboard(board.boardKind) && !hasForeignSeatWires(board)
          ? readBoardHeader(board.id)
          : null,
      plan: null,
      seatRotation: board.seatedOn ? normalizeRotation(board.rotation) : null,
      offset: { x: 0, y: 0 },
      lastWant: null,
      lastPose: null,
      startBb: bb ? { id: bb.id, x: bb.x, y: bb.y } : null,
    };
  }

  function rememberPose(g: BoardDragGesture, boardId: string): void {
    const b = get().boards.find((x) => x.id === boardId);
    if (!b) return;
    g.lastPose = {
      x: b.x,
      y: b.y,
      rotation: normalizeRotation(b.rotation),
      scale: normalizeScale(b.scale),
    };
  }

  /**
   * Whether a seated board's seat still holds where the board is drawn: one
   * seat wire per header pad, each in a hole with a pad OF THAT NAME on it
   * (a board can name two pads alike, an STM32 pill's GND, so any pad of the
   * name will do). False when the seat is gone, short, or the board was
   * moved or turned behind the store's back. Null when the element cannot be
   * read yet.
   */
  function seatIsSound(board: BoardInstance): boolean | null {
    const s = get();
    const bb = s.components.find((c) => c.id === board.seatedOn);
    if (!bb || !isSeatableBreadboard(bb)) return false;
    const header = readBoardHeader(board.id);
    if (!header) return null;
    const seat = s.wires.filter(
      (w) =>
        isSeatWireOf(w, board.id) &&
        (w.start.componentId === bb.id || w.end.componentId === bb.id),
    );
    if (seat.length !== header.pads.length) return false;
    const offsets = boardPadOffsets(
      header.pads,
      boardSize(board.boardKind),
      normalizeRotation(board.rotation),
      normalizeScale(board.scale),
    );
    return seat.every((w) => {
      const onBoard = w.start.componentId === board.id ? w.start : w.end;
      const holeName = w.end.componentId === bb.id ? w.end.pinName : w.start.pinName;
      const at = holeWorld(bb, holeName);
      if (!at) return false;
      return header.pads.some(
        (p, i) =>
          (p.name === onBoard.pinName || p.names.includes(onBoard.pinName)) &&
          Math.hypot(board.x + offsets[i].dx - at.x, board.y + offsets[i].dy - at.y) <= SEAT_TOLERANCE,
      );
    });
  }

  /** The pose a gesture began with. The seat (wires, seatedOn) is never
   *  touched by a gesture, so this is all a cancel has to undo; but a board
   *  whose seat was cleared meanwhile (its breadboard removed by something
   *  else) must not come back at the seat scale. */
  function restoreGestureStart(boardId: string, g: BoardDragGesture): void {
    const board = get().boards.find((b) => b.id === boardId);
    // Still on the breadboard it began on: back to its holes, wherever that
    // breadboard is now (a running seated board drags its breadboard along).
    let dx = 0;
    let dy = 0;
    if (board && g.startBb && board.seatedOn === g.startBb.id) {
      const bb = get().components.find((c) => c.id === g.startBb!.id);
      if (bb) {
        dx = bb.x - g.startBb.x;
        dy = bb.y - g.startBb.y;
      }
    }
    const x = g.start.x + dx;
    const y = g.start.y + dy;
    set((st) => ({
      boardPosition: st.activeBoardId === boardId ? { x, y } : st.boardPosition,
      boards: st.boards.map((b) =>
        b.id === boardId
          ? {
              ...b,
              x,
              y,
              rotation: g.start.rotation,
              scale: b.seatedOn ? g.start.scale : undefined,
            }
          : b,
      ),
    }));
    get().updateWirePositions(boardId);
  }

  /**
   * Write a seat in ONE store update: the board's pose, `seatedOn`, and one
   * bb wire per header pad (replacing any seat wires it had), so the
   * netlist, the Interconnect and autosave each see a single change. The
   * board also loses its drag-to-front rank: seated, it sits just above the
   * breadboard and below the parts plugged in beside it.
   */
  function writeBoardSeat(boardId: string, plan: BoardSeatPlan, header: BoardHeader): boolean {
    const s = get();
    const board = s.boards.find((b) => b.id === boardId);
    const bb = s.components.find((c) => c.id === plan.bbId);
    if (!board || !bb || !isSeatableBreadboard(bb)) return false;
    const offsets = boardPadOffsets(header.pads, boardSize(board.boardKind), plan.rotation, plan.scale);
    const byName = new Map(offsets.map((o) => [o.name, o]));
    const seatWires: Wire[] = [];
    plan.holes.forEach((h, i) => {
      const o = byName.get(h.pinName);
      const at = holeWorld(bb, h.holeName);
      if (!o || !at) return;
      seatWires.push({
        id: boardSeatWireId(boardId, i, h.holeName),
        start: { componentId: boardId, pinName: h.pinName, x: plan.x + o.dx, y: plan.y + o.dy },
        end: { componentId: bb.id, pinName: h.holeName, x: at.x, y: at.y },
        waypoints: [],
        color: '#000000',
        bb: true,
      });
    });
    set((st) => {
      const zOrders = { ...st.zOrders };
      delete zOrders[boardId];
      return {
        zOrders,
        boardPosition:
          st.activeBoardId === boardId ? { x: plan.x, y: plan.y } : st.boardPosition,
        boards: st.boards.map((b) =>
          b.id === boardId
            ? {
                ...b,
                x: plan.x,
                y: plan.y,
                rotation: plan.rotation,
                scale: plan.scale === 1 ? undefined : plan.scale,
                seatedOn: bb.id,
              }
            : b,
        ),
        wires: [...st.wires.filter((w) => !isSeatWireOf(w, boardId)), ...seatWires],
      };
    });
    get().updateWirePositions(boardId);
    return true;
  }

  /**
   * The same seat turned end for end, with the HEADER kept where it is: the
   * centre of the pads, not the footprint, is what must not move, or a board
   * whose header sits off-centre (an ESP32-CAM by 32 px) would land several
   * columns away and R would fail against whatever sits there.
   */
  function planFlip(
    board: BoardInstance,
    header: BoardHeader,
    bb: Component,
    fromRotation: number,
    fromX: number,
    fromY: number,
  ): BoardSeatPlan | null {
    const size = boardSize(board.boardKind);
    const centroid = (o: { dx: number; dy: number }[]) => ({
      x: o.reduce((a, p) => a + p.dx, 0) / o.length,
      y: o.reduce((a, p) => a + p.dy, 0) / o.length,
    });
    const here = centroid(boardPadOffsets(header.pads, size, fromRotation, header.seatScale));
    return planBoardSeat({
      boardKind: board.boardKind,
      header,
      wantX: fromX,
      wantY: fromY,
      rotations: [fromRotation + 180],
      breadboards: [bb],
      used: seatObstacles(board.id),
      maxMove: BREADBOARD_PITCH,
      wantFor: (_rotation, offsets) => {
        const there = centroid(offsets);
        return { x: fromX + here.x - there.x, y: fromY + here.y - there.y };
      },
    });
  }

  /** Unseat every board plugged into `bbId` (the breadboard left the canvas
   *  or turned): scale back to 1, seat wires gone. */
  function unseatBoardsOn(bbId: string): void {
    for (const b of get().boards) {
      if (b.seatedOn === bbId) clearBoardSeat(b.id);
    }
  }

  /** Unseat: scale back to 1, `seatedOn` cleared, seat wires removed. Only
   *  a SEATED board's bb wires are its seat; an unseated board can carry
   *  board-ended bb wires from a Wokwi import, and those are left alone. */
  function clearBoardSeat(boardId: string): void {
    const board = get().boards.find((b) => b.id === boardId);
    if (!board) return;
    const wasSeated = !!board.seatedOn;
    set((st) => ({
      boards: st.boards.map((b) =>
        b.id === boardId ? { ...b, scale: undefined, seatedOn: undefined } : b,
      ),
      wires:
        wasSeated && st.wires.some((w) => isSeatWireOf(w, boardId))
          ? st.wires.filter((w) => !isSeatWireOf(w, boardId))
          : st.wires,
    }));
    get().updateWirePositions(boardId);
  }

  return {
    // ── Multi-board state ─────────────────────────────────────────────────
    boards: [INITIAL_BOARD],
    activeBoardId: INITIAL_BOARD_ID,

    rebuildEsp32Bridge: (boardId: string): boolean => {
      const board = get().boards.find((b) => b.id === boardId);
      const pm = pinManagerMap.get(boardId);
      if (!board || !pm) return false;
      const stm32 = isStm32BoardKind(board.boardKind);
      if (!stm32 && !isEsp32Kind(board.boardKind)) return false;
      if (board.running) return false; // never yank a live simulation
      const old = stm32 ? stm32BridgeMap.get(boardId) : esp32BridgeMap.get(boardId);
      if (old) {
        try {
          old.disconnect();
        } catch {
          /* ignore */
        }
      }
      if (stm32) attachBoardRuntime(boardId, board.boardKind, pm);
      else wireEsp32Board(boardId, board.boardKind, pm);
      // A deep-linked overlay board is created BEFORE the overlay registers
      // its kinds, so isEsp32Kind() was false at addBoard time and the board
      // was wired as a generic AVR. Parts attach their device models against
      // the flat `simulator` field — if it still holds that placeholder, the
      // whole part layer (I2C devices included) is talking to a simulator
      // nobody will ever run: the C6 gesture example booted with an empty
      // engine I2C bus and every Wire transaction died. DynamicComponent
      // attaches the parts of a board again when its simulator is built anew,
      // and hands the flat field to a part that reaches no board: keep that
      // one in step for the selected board.
      if (get().activeBoardId === boardId) {
        set({
          simulator: (simulatorMap.get(boardId) ?? null) as never,
          pinManager: pinManagerMap.get(boardId) ?? legacyPinManager,
        });
      }
      set((s) => ({ esp32BridgeEpoch: s.esp32BridgeEpoch + 1 }));
      return true;
    },

    addBoard: (
      boardKind: BoardKind,
      x: number,
      y: number,
      explicitId?: string,
      options?: { keepProgram?: boolean },
    ) => {
      let id: string;
      if (explicitId) {
        id = explicitId;
      } else {
        const existing = get().boards.filter((b) => b.boardKind === boardKind);
        id = existing.length === 0 ? boardKind : `${boardKind}-${existing.length + 1}`;
      }

      const pm = new PinManager();
      pinManagerMap.set(id, pm);

      // A kind this build does not know (yet) gets no runtime at all, never the
      // Uno's simulator for someone else's board (velxio/velxio-prod#209): the
      // overlay registers its kinds after its async import lands, and a saved
      // project can be opened before that. The registry watch attaches it.
      if (isKnownBoardKind(boardKind)) attachBoardRuntime(id, boardKind, pm);
      else awaitBoardKind(id, boardKind);

      // Arduino is the default language everywhere EXCEPT on a board that has
      // no FQBN at all: the ESP32-C5 kits have no arduino-esp32 core, so a
      // board seeded into 'arduino' can never compile and the toolbar's
      // language select (which hides the Arduino option for them) would show
      // a value it does not carry. Seed those into a mode they can run.
      const seededLanguage: LanguageMode = BOARD_KIND_FQBN[boardKind]
        ? 'arduino'
        : BOARD_SUPPORTS_MICROPYTHON.has(boardKind)
          ? 'micropython'
          : BOARD_SUPPORTS_ESPIDF.has(boardKind)
            ? 'espidf'
            : 'arduino';

      // The first board a person adds takes the program the canvas has, in its
      // language when it runs it. Any other opens with the example of its kind.
      const program =
        options?.keepProgram && get().boards.length === 0 ? takeBoardlessProgram() : null;
      if (options?.keepProgram) dropIdleGroup(`group-${id}`);
      const language = program && programLanguage(program.files);
      const opensOnExample = !program?.files.some((f) => isProgramFile(f.name));

      const newBoard: BoardInstance = {
        id,
        boardKind,
        x,
        y,
        running: false,
        compiledProgram: null,
        serialOutput: '',
        serialBaudRate: 0,
        serialLink: undefined,
        serialMonitorOpen: false,
        activeFileGroupId: `group-${id}`,
        languageMode: language?.kinds.has(boardKind) ? language.mode : seededLanguage,
      };

      set((s) => {
        // If there's no current active board (or the stored id doesn't point
        // to one that exists), promote the new board to active. Without this,
        // an agent that does add_board → compile_sketch fails on step 2 with
        // "no active board on the canvas" and has to spend a turn on
        // set_active_board. Manual placements via the UI already auto-active
        // through the picker; this just closes the API gap.
        const stillExists = s.boards.some((b) => b.id === s.activeBoardId);
        const nextActive = stillExists ? s.activeBoardId : id;
        // Keep `simulator` in sync with `activeBoardId`. setActiveBoardId is the
        // only other place that promotes a board, and it sets BOTH — if addBoard
        // promotes a board (first board, or the active one was removed) without
        // syncing the simulator, s.simulator stays pointed at the previous board.
        // Parts that read s.simulator (SPI displays like ILI9341, which attach
        // `spi.onByte` to the active simulator) then wire onto the wrong board's
        // bus and never receive data — the "boards[] ESP32 TFT renders black"
        // bug. When nextActive is unchanged this is a no-op (same reference).
        return {
          boards: [...s.boards, newBoard],
          activeBoardId: nextActive,
          simulator: simulatorMap.get(nextActive) ?? s.simulator,
        };
      });
      // Create the editor file group for this board. A board that ships its
      // own seed code (vendor library boards: M5Stack, UNIHIKER, ...) gets it
      // here — the editor's family default is an LED_BUILTIN blink / an
      // RPi.GPIO script, neither of which runs on such a board, so the very
      // first Run on a freshly placed board would fail. QEMU-Linux boards seed
      // their guest script ('python'); the rest start in the language the board
      // was given above. An ESP32-C5 opened in MicroPython with the Arduino
      // blink in a sketch.ino, which nothing builds for it.
      const seedMode = isPiBoardKind(boardKind) ? 'python' : seededLanguage;
      if (opensOnExample) {
        useEditorStore
          .getState()
          .createFileGroup(
            `group-${id}`,
            getBoardSeedFiles(boardKind, seedMode) ?? seededLanguage,
            boardKind,
          );
      }
      if (program) giveProgramToBoard(program, `group-${id}`);
      // The seed sketch includes the board's vendor library, so declare it in
      // the board's manifest (= the compile resolution scope) right away.
      // A program that a removed board left comes with the libraries that
      // board had declared for it.
      const seedLibs = [
        ...((opensOnExample ? getProBoard(boardKind)?.defaultLibraries : undefined) ?? []),
        ...(program?.libraries ?? []),
      ];
      if (seedLibs.length) {
        set((s) => ({
          boards: s.boards.map((b) => (b.id === id ? { ...b, libraries: [...new Set(seedLibs)] } : b)),
        }));
      }
      // If this board is now the active one (it's the first board, or the
      // previously-active board was removed), point the editor at its file
      // group too. The canvas board picker calls addBoard directly WITHOUT
      // setActiveBoardId (which is the only other place that syncs the editor
      // group), so without this the editor keeps editing the previous/deleted
      // board's group while compile reads THIS board's group — the code you
      // type is silently dropped and the board runs its default sketch.
      if (get().activeBoardId === id) {
        useEditorStore.getState().setActiveGroup(`group-${id}`);
      }
      // Init VFS for QEMU-Linux boards. Overlay boards may declare their
      // guest home (e.g. '/root' when the guest logs in as root); those
      // also drop the historic hello.sh sample.
      if (isPiBoardKind(boardKind)) {
        const home = getProBoard(boardKind)?.guestHome;
        useVfsStore
          .getState()
          .initBoardVfs(id, home ? { home, withShellSample: false } : undefined);
      }
      // ── Interconnect: register the board and rebuild routes ──────────
      icBindBoard(id, boardKind);
      icUpdateWires(get().wires);
      return id;
    },

    removeBoard: (boardId: string, options?: { keepProgram?: boolean; to?: string | null }) => {
      const board = get().boards.find((b) => b.id === boardId);
      const removedWasActive = get().activeBoardId === boardId;
      pendingBoardKinds.delete(boardId);
      // A board that leaves takes its run with it. A start that still waits
      // for the engine in the tab is given up, and the script that engine runs
      // for a Raspberry Pi is stopped, as the bridges below are disconnected:
      // the board that comes under this id, of the project loaded next, is
      // another, and the script went on over its pins.
      cancelDeferredStart(boardId);
      if (instantRuns.has(boardId)) {
        instantRuns.delete(boardId);
        // As with the PIO peripheral below: the board leaves the canvas
        // whether the engine takes the stop well or not.
        try {
          getInstantEngine()?.stop(boardId);
        } catch (error) {
          console.warn(
            `[${board?.boardKind ?? 'board'}] ${boardId}: its script was not stopped`,
            error,
          );
        }
      }
      // Kept in hand: the map forgets it here, and its PIO peripheral is
      // detached below.
      const removed = getBoardSimulator(boardId);
      removed?.stop();
      simulatorMap.delete(boardId);
      pinManagerMap.delete(boardId);
      signalRouterMap.delete(boardId);
      const bridge = getBoardBridge(boardId);
      if (bridge) {
        bridge.disconnect();
        bridgeMap.delete(boardId);
      }
      const esp32Bridge = getEsp32Bridge(boardId);
      if (esp32Bridge) {
        esp32Bridge.disconnect();
        esp32BridgeMap.delete(boardId);
      }
      const stm32Bridge = getStm32Bridge(boardId);
      if (stm32Bridge) {
        stm32Bridge.disconnect();
        stm32BridgeMap.delete(boardId);
      }
      // Detach the PIO peripheral (it disconnects its own bridge). The board
      // leaves the canvas whether that goes well or not: half removed, it
      // would be on the canvas with no simulator and no pins.
      try {
        if (removed instanceof RP2040Simulator) removed.detachPioPeripheral();
        else if (isProBoardSimulator(removed)) removed.detachPioPeripheral?.();
      } catch (error) {
        console.warn(`[${board?.boardKind ?? 'board'}] ${boardId}: its PIO peripheral was not detached`, error);
      }
      set((s) => {
        const boards = s.boards.filter((b) => b.id !== boardId);
        const activeBoardId =
          s.activeBoardId === boardId ? (boards[0]?.id ?? null) : s.activeBoardId;
        // Remove wires connected to this board
        const wires = s.wires.filter(
          (w) => w.start.componentId !== boardId && w.end.componentId !== boardId,
        );
        // Reconcile the flat `running` mirror. This flag tracks the ACTIVE
        // board's run state (see startBoard/stopBoard/setActiveBoardId's
        // `isActive` sync). Removing the active board reassigns
        // `activeBoardId` above, but used to leave `running` stale — so
        // deleting the running/active board left the UI stuck in a fake
        // "running" state, and SimulatorCanvas's auto-start effect (which
        // then took `running` for a master switch of the remote boards) spun
        // a sibling board up. Re-derive it from whatever board is active
        // now (false if none remain).
        const nextActive = activeBoardId
          ? (boards.find((b) => b.id === activeBoardId) ?? null)
          : null;
        const running = nextActive ? nextActive.running : false;
        // The other flat fields mirror the selected board too. The board that
        // takes the place of the removed one is selected without a click, and
        // gets them here as at a click. With no board left they are those of
        // no board: the last one's stayed, and a part that reaches no board
        // was handed its simulator. A chip counted its timers on that clock,
        // which runs no more, so on a canvas whose boards had been removed a
        // chip with a timer stood still (velxio/velxio-prod#432). A canvas
        // that mounts on no board makes no simulator either: initSimulator.
        const mirrors = !boards.length
          ? mirrorsOfNoBoard()
          : s.activeBoardId === boardId && nextActive
            ? mirrorsOf(nextActive)
            : {};
        return { boards, activeBoardId, wires, running, ...mirrors };
      });
      // The last board of a canvas that had a program before its first one
      // leaves its files there. A board that a person removes leaves the
      // program it holds whoever brought it: on the canvas when it is the
      // last, on a board that has only its example when there is one
      // (boardlessSketch.ts, fateOfProgram; velxio/velxio-prod#657).
      const others = get().boards.map((b) => ({
        id: b.id,
        kind: b.boardKind,
        groupId: b.activeFileGroupId,
        running: b.running,
        waiting: hasWaitingFiles(b),
      }));
      const fate =
        board && options?.keepProgram ? fateOfProgram(board.activeFileGroupId, others, options.to) : null;
      const kept = fate?.kind === 'stays' ? { ...fate.program, libraries: board?.libraries } : null;
      const left = fate
        ? kept
        : board && others.length === 0
          ? programAfter(board.activeFileGroupId)
          : null;
      // Clean up file group in editor store
      if (board) {
        useEditorStore.getState().deleteFileGroup(board.activeFileGroupId);
      }
      if (fate?.kind === 'moves') {
        const { program, to } = fate;
        handProgramOn(program, to.groupId);
        // The board runs the program in its language (fateOfProgram picked
        // one that can), and builds it with the libraries it was written
        // against. What it had compiled was its example.
        const language = languageOn(to.kind, program.files);
        const taken = program.files.some((f) => isProgramFile(f.name));
        set((s) => ({
          boards: s.boards.map((b) =>
            b.id !== to.id || !taken
              ? b
              : {
                  ...b,
                  languageMode: language ?? b.languageMode,
                  libraries: board?.libraries ? [...board.libraries] : b.libraries,
                  compiledProgram: null,
                  hasWifi: undefined,
                  wifiRewritten: undefined,
                },
          ),
          // The flat field is the selected board's: when the program went to
          // that one, what it had built is gone there too.
          ...(taken && s.activeBoardId === to.id ? { compiledHex: null } : {}),
        }));
        // The editor goes where the program went, not to the first board.
        if (removedWasActive && get().activeBoardId !== to.id) get().setActiveBoardId(to.id);
      }
      // The removed board may have been the active one; activeBoardId was just
      // reassigned (above) to a remaining board, or null. Re-point the editor's
      // active file group at whatever board is active now, so the editor never
      // keeps showing/editing the deleted board's group.
      const newActiveId = get().activeBoardId;
      if (newActiveId) {
        const nb = get().boards.find((b) => b.id === newActiveId);
        if (nb) useEditorStore.getState().setActiveGroup(nb.activeFileGroupId);
      }
      giveProgramBack(left);
      // With no board and no program the editor is on no group: the section
      // of a programmable chip took its place, and the next file created went
      // into the chip's program.
      if (fate && get().boards.length === 0 && !left) {
        const editor = useEditorStore.getState();
        if (editor.activeGroupId.startsWith(CHIP_GROUP_PREFIX)) editor.setActiveGroup('');
      }
      // ── Interconnect: drop board and rebuild routes ──────────────────
      icUnbindBoard(boardId);
      icUpdateWires(get().wires);
    },

    updateBoard: (boardId: string, updates: Partial<BoardInstance>) => {
      // The same rule as setBoardPosition for a patch that moves, turns or
      // rescales a seated board (an embed re-centring every board, say):
      // the seat goes first, unless the patch writes the seat itself.
      const before = get().boards.find((b) => b.id === boardId);
      if (
        before?.seatedOn &&
        !boardDrags.has(boardId) &&
        !('seatedOn' in updates) &&
        ((updates.x !== undefined && updates.x !== before.x) ||
          (updates.y !== undefined && updates.y !== before.y) ||
          ('rotation' in updates && normalizeRotation(updates.rotation) !== normalizeRotation(before.rotation)) ||
          ('scale' in updates && normalizeScale(updates.scale) !== normalizeScale(before.scale)))
      ) {
        if (simulationBusy(before)) return;
        clearBoardSeat(boardId);
      }
      set((s) => ({
        boards: s.boards.map((b) => (b.id === boardId ? { ...b, ...updates } : b)),
      }));
    },

    rotateBoard: (boardId: string) => {
      const board = get().boards.find((b) => b.id === boardId);
      if (!board) return;
      // A seated board under a running sketch is never turned, not even
      // mid-drag (a running seated board drags its breadboard along).
      if (board.seatedOn && simulationBusy(board)) return;
      const g = boardDrags.get(boardId);
      if (g?.plan && g.header) {
        // R while a seat preview is up: flip the PREVIEW end for end in place
        // (a quarter turn could never straddle). Blocked: nothing changes.
        const bb = get().components.find((c) => c.id === g.plan!.bbId);
        const flipped = bb && planFlip(board, g.header, bb, g.plan.rotation, g.plan.x, g.plan.y);
        if (flipped) {
          // The flip keeps the HEADER where it was, so the footprint moved:
          // later frames add that shift to the pointer, or the next pixel of
          // movement would re-plan from the old footprint and slide the
          // board several columns.
          const shiftX = flipped.x - g.plan.x;
          const shiftY = flipped.y - g.plan.y;
          g.offset = { x: g.offset.x + shiftX, y: g.offset.y + shiftY };
          if (g.lastWant) g.lastWant = { x: g.lastWant.x + shiftX, y: g.lastWant.y + shiftY };
          g.seatRotation = flipped.rotation;
          g.plan = flipped;
          setBoardPose(boardId, {
            x: flipped.x,
            y: flipped.y,
            rotation: flipped.rotation,
            scale: flipped.scale,
          });
          rememberPose(g, boardId);
          get().updateWirePositions(boardId);
        }
        return;
      }
      if (g) {
        // Mid-drag and off any breadboard (a board that began the drag
        // seated included: it only comes off at the drop): a plain quarter
        // turn, which is also what the board keeps off the breadboard.
        const rotation = (normalizeRotation(board.rotation) + 90) % 360;
        set((s) => ({
          boards: s.boards.map((b) => (b.id === boardId ? { ...b, rotation } : b)),
        }));
        g.startRotation = rotation;
        rememberPose(g, boardId);
        get().recalculateAllWirePositions();
        return;
      }
      if (board.seatedOn) {
        // Seated: R flips the board end for end and re-seats it in place.
        // When that spot is blocked (a part in the way) the board stays as
        // it is: R is never the way off the breadboard, dragging is. Nor does
        // it re-plug while a simulation runs: every pin would change strip
        // under the sketch (re-plugging is an edit-mode gesture).
        if (simulationBusy(board)) return;
        const header = readBoardHeader(boardId);
        const bb = get().components.find((c) => c.id === board.seatedOn);
        if (!header || !bb || !isSeatableBreadboard(bb)) return;
        const plan = planFlip(board, header, bb, normalizeRotation(board.rotation), board.x, board.y);
        if (plan) writeBoardSeat(boardId, plan, header);
        return;
      }
      const rotation = (normalizeRotation(board.rotation) + 90) % 360;
      set((s) => ({
        boards: s.boards.map((b) => (b.id === boardId ? { ...b, rotation } : b)),
      }));
      get().recalculateAllWirePositions();
    },

    seatBoardOnBreadboard: (boardId, opts = {}) => {
      const s = get();
      const board = s.boards.find((b) => b.id === boardId);
      if (!board || !canSeatOnBreadboard(board.boardKind)) return false;
      // Never re-plug under a running sketch: the parts already resolved
      // their pins, and nothing would re-resolve them until the next run.
      if (simulationBusy(board)) return false;
      // Nor over a Wokwi import's own plugging (see hasForeignSeatWires).
      if (hasForeignSeatWires(board)) return false;
      const header = readBoardHeader(boardId);
      if (!header) return false;
      const bbs = s.components.filter(
        (c) => isSeatableBreadboard(c) && (!opts.bbId || c.id === opts.bbId),
      );
      if (bbs.length === 0) return false;
      const cur = normalizeRotation(board.rotation);
      const rotations =
        opts.rotation !== undefined
          ? [normalizeRotation(opts.rotation)]
          : [cur, cur + 90, cur + 270, cur + 180];
      // Anchored: the named pad must land in the named hole, as the agent's
      // server solved it. Each rotation puts the board somewhere else for
      // that, and the tight maxMove keeps the browser on the same holes.
      let wantFor: ((rotation: number, offsets: { name: string; dx: number; dy: number }[]) => {
        x: number;
        y: number;
      } | null) | undefined;
      let maxMove = opts.maxMove;
      if (opts.anchorPin || opts.anchorHole) {
        // Every full breadboard has a hole of that name: with two on the
        // canvas the anchor means nothing unless the caller says which one.
        if (!opts.anchorPin || !opts.anchorHole || bbs.length !== 1) return false;
        const target = holeWorld(bbs[0], opts.anchorHole);
        const pad = header.pads.find(
          (p) => p.name === opts.anchorPin || p.names.includes(opts.anchorPin!),
        );
        if (!target || !pad) return false;
        wantFor = (_rotation, offsets) => {
          const o = offsets.find((x) => x.name === pad.name);
          return o ? { x: target.x - o.dx, y: target.y - o.dy } : null;
        };
        maxMove = maxMove ?? BREADBOARD_PITCH / 2;
      }
      const plan = planBoardSeat({
        boardKind: board.boardKind,
        header,
        wantX: board.x,
        wantY: board.y,
        rotations,
        breadboards: bbs,
        used: seatObstacles(boardId),
        maxMove,
        wantFor,
      });
      if (!plan) return false;
      return writeBoardSeat(boardId, plan, header);
    },

    unseatBoard: (boardId) => {
      const board = get().boards.find((b) => b.id === boardId);
      if (!board || (!board.seatedOn && board.scale === undefined)) return;
      if (simulationBusy(board)) return;
      clearBoardSeat(boardId);
    },

    beginBoardDrag: (boardId) => {
      const board = get().boards.find((b) => b.id === boardId);
      if (!board) return;
      // A fresh gesture, whatever an earlier one left behind.
      boardDrags.set(boardId, newBoardGesture(board));
    },

    dragBoardTo: (boardId, x, y) => {
      const s = get();
      let board = s.boards.find((b) => b.id === boardId);
      if (!board) return;
      let g = boardDrags.get(boardId);
      if (g?.lastPose) {
        const p = g.lastPose;
        const same =
          Math.abs(board.x - p.x) < 1e-6 &&
          Math.abs(board.y - p.y) < 1e-6 &&
          normalizeRotation(board.rotation) === p.rotation &&
          Math.abs(normalizeScale(board.scale) - p.scale) < 1e-9;
        if (!same) {
          // Something else changed the board since (an undo, the agent, a
          // gesture whose end never arrived): this is a new gesture. A seated
          // board moved that way is off its holes unless its breadboard
          // carried it: then its seat still holds; otherwise it comes off.
          boardDrags.delete(boardId);
          g = undefined;
          if (board.seatedOn && !simulationBusy(board) && seatIsSound(board) === false) {
            clearBoardSeat(boardId);
            board = get().boards.find((b) => b.id === boardId) ?? board;
          }
        }
      }
      if (!g) {
        g = newBoardGesture(board);
        boardDrags.set(boardId, g);
      }
      // Where the pointer wants the footprint, plus whatever a flip in the
      // preview shifted it by.
      const wx = x + g.offset.x;
      const wy = y + g.offset.y;
      // A board that can never seat, or any board while a simulation runs,
      // just moves: x/y only, so R pressed mid-drag sticks.
      if (!g.header || simulationBusy(board)) {
        if (g.plan) {
          g.plan = null;
          g.offset = { x: 0, y: 0 };
          setBoardPose(boardId, { x, y, rotation: g.startRotation, scale: 1 });
        } else {
          get().setBoardPosition({ x, y }, boardId);
        }
        rememberPose(g, boardId);
        return;
      }
      // The solver is the costly part: re-plan only once the pointer has
      // moved a third of a hole since the last plan. In between a previewed
      // board stays on its holes and a free one simply follows the pointer.
      if (g.lastWant && Math.hypot(wx - g.lastWant.x, wy - g.lastWant.y) < BREADBOARD_PITCH / 3) {
        if (!g.plan) {
          get().setBoardPosition({ x: wx, y: wy }, boardId);
          rememberPose(g, boardId);
        }
        return;
      }
      g.lastWant = { x: wx, y: wy };
      let plan: BoardSeatPlan | null = null;
      // The footprint centre is the one point neither the seat scale nor
      // the turn moves, so it is what decides "over the breadboard".
      const size = boardSize(board.boardKind);
      const cx = wx + size.w / 2;
      const cy = wy + size.h / 2;
      const margin = g.plan ? SEAT_RELEASE_MARGIN : 0;
      const bbs = s.components.filter(
        (c) => isSeatableBreadboard(c) && isOverTerminalArea(c, cx, cy, margin),
      );
      if (bbs.length > 0) {
        const used = seatObstacles(boardId);
        const all = [g.startRotation, g.startRotation + 90, g.startRotation + 270, g.startRotation + 180];
        // Keep the rotation the board already has on the breadboard (the
        // preview's, the last one it previewed in this gesture, or its seat's
        // when the drag began seated): another straddling turn often fits a
        // fraction of a pitch nearer, and taking it would flip the board end
        // for end under the pointer. The rest only when it stops fitting.
        const keep = g.plan ? g.plan.rotation : g.seatRotation;
        const plan1 = planBoardSeat({
          boardKind: board.boardKind,
          header: g.header,
          wantX: wx,
          wantY: wy,
          rotations: keep !== null ? [keep] : all,
          breadboards: bbs,
          used,
        });
        // The other rotations only when the kept one is BLOCKED here (a part
        // in the way), never when it is merely out of reach: at the edge of
        // the solver's reach the half turn is often still in range, and
        // taking it flipped a board dragged out and back end for end.
        const keptIsBlocked =
          !plan1 &&
          keep !== null &&
          planBoardSeat({
            boardKind: board.boardKind,
            header: g.header,
            wantX: wx,
            wantY: wy,
            rotations: [keep],
            breadboards: bbs,
            used: () => new Set<string>(),
          }) !== null;
        plan =
          plan1 ??
          (keptIsBlocked
            ? planBoardSeat({
                boardKind: board.boardKind,
                header: g.header,
                wantX: wx,
                wantY: wy,
                rotations: all,
                breadboards: bbs,
                used,
              })
            : null);
      }
      // A preview flipped with R carries a pointer offset. Before letting the
      // preview go, try once more from the bare pointer: the release test ran
      // on the offset centre, and dropping the preview there only to pick it
      // up again a frame later made the board blink at the breadboard's end.
      if (!plan && g.plan && (g.offset.x !== 0 || g.offset.y !== 0)) {
        const cx0 = x + size.w / 2;
        const cy0 = y + size.h / 2;
        const bbs0 = s.components.filter(
          (c) => isSeatableBreadboard(c) && isOverTerminalArea(c, cx0, cy0, SEAT_RELEASE_MARGIN),
        );
        if (bbs0.length > 0) {
          const retry = planBoardSeat({
            boardKind: board.boardKind,
            header: g.header,
            wantX: x,
            wantY: y,
            rotations: [g.plan.rotation],
            breadboards: bbs0,
            used: seatObstacles(boardId),
          });
          if (retry) {
            plan = retry;
            g.offset = { x: 0, y: 0 };
            g.lastWant = { x, y };
          }
        }
      }
      const wasPreviewing = g.plan !== null;
      g.plan = plan;
      if (plan) {
        g.seatRotation = plan.rotation;
        setBoardPose(boardId, { x: plan.x, y: plan.y, rotation: plan.rotation, scale: plan.scale });
      } else if (wasPreviewing || normalizeScale(board.scale) !== 1) {
        // Leaving a preview or a seat: back to scale 1, to the rotation the
        // board had before the preview turned it, and under the pointer (the
        // offset a flip added only holds while the header sits on holes).
        g.offset = { x: 0, y: 0 };
        g.lastWant = { x, y };
        setBoardPose(boardId, { x, y, rotation: g.startRotation, scale: 1 });
      } else {
        g.offset = { x: 0, y: 0 };
        get().setBoardPosition({ x, y }, boardId);
      }
      rememberPose(g, boardId);
    },

    endBoardDrag: (boardId) => {
      const g = boardDrags.get(boardId);
      boardDrags.delete(boardId);
      if (!g) return;
      const board = get().boards.find((b) => b.id === boardId);
      if (!board) return;
      // No frame of its own ever moved the board (the canvas carried a
      // running seated board by its breadboard): nothing to commit. The seat
      // stays, following the breadboard, even if the run stopped meanwhile.
      if (g.lastPose === null && g.plan === null) {
        if (board.seatedOn) restoreGestureStart(boardId, g);
        return;
      }
      if (simulationBusy(board)) {
        // A simulation started during the gesture: change no seat. A seated
        // board goes back where it was; a preview is simply dropped.
        if (board.seatedOn) restoreGestureStart(boardId, g);
        else if (g.plan) setBoardPose(boardId, { x: board.x, y: board.y, rotation: g.startRotation, scale: 1 });
        return;
      }
      if (g.plan && g.header && writeBoardSeat(boardId, g.plan, g.header)) return;
      if (g.plan || board.seatedOn || board.scale !== undefined) {
        // Dragged off its breadboard, or the previewed breadboard vanished
        // before the drop: off the breadboard, at the rotation it had.
        set((st) => ({
          boards: st.boards.map((b) =>
            b.id === boardId ? { ...b, rotation: g.startRotation } : b,
          ),
        }));
        clearBoardSeat(boardId);
      }
    },

    moveBoardInDrag: (boardId, pos) => {
      // The canvas moving a dragged board itself (the socket magnet): the
      // gesture adopts the pose, so a later cancel still knows its true start
      // and the stale-gesture check does not mistake it for a foreign move.
      let g = boardDrags.get(boardId);
      const board = get().boards.find((b) => b.id === boardId);
      if (!board) return;
      if (!g) {
        g = newBoardGesture(board);
        boardDrags.set(boardId, g);
      }
      if (g.plan) {
        g.plan = null;
        setBoardPose(boardId, { x: pos.x, y: pos.y, rotation: g.startRotation, scale: 1 });
      } else {
        get().setBoardPosition(pos, boardId);
      }
      g.offset = { x: 0, y: 0 };
      g.lastWant = null;
      rememberPose(g, boardId);
    },

    cancelBoardDrag: (boardId) => {
      const g = boardDrags.get(boardId);
      boardDrags.delete(boardId);
      if (!g) return;
      restoreGestureStart(boardId, g);
    },

    repairBoardSeat: (boardId) => {
      const s = get();
      const board = s.boards.find((b) => b.id === boardId);
      if (!board?.seatedOn) return;
      const bb = s.components.find((c) => c.id === board.seatedOn);
      if (!bb || !isSeatableBreadboard(bb)) {
        clearBoardSeat(boardId);
        return;
      }
      // Nothing re-plugs under a running sketch.
      if (simulationBusy(board)) return;
      const sound = seatIsSound(board);
      // Element not readable yet: leave everything as saved and let the
      // caller try again once it is, rather than unseating on a race.
      if (sound === null || sound) return;
      const ok = get().seatBoardOnBreadboard(boardId, {
        bbId: bb.id,
        rotation: normalizeRotation(board.rotation),
        maxMove: BREADBOARD_PITCH,
      });
      if (!ok) clearBoardSeat(boardId);
    },

    canvasClipboard: null,
    esp32BridgeEpoch: 0,

    copyBoard: (boardId: string) => {
      const board = get().boards.find((b) => b.id === boardId);
      if (!board) return;
      const editor = useEditorStore.getState();
      const files = editor.getGroupFiles(board.activeFileGroupId);
      // Deep copies: the clipboard must not alias objects the source board
      // keeps editing after the copy.
      const clone = <T,>(v: T): T => (v === undefined ? v : JSON.parse(JSON.stringify(v)));
      set({
        canvasClipboard: {
          kind: 'board',
          board: {
            boardKind: board.boardKind,
            name: board.name,
            x: board.x,
            y: board.y,
            rotation: normalizeRotation(board.rotation),
            languageMode: board.languageMode,
            serialBaudRate: board.serialBaudRate,
            boardOptions: clone(board.boardOptions),
            spiffsFiles: clone(board.spiffsFiles),
            sdFiles: clone(board.sdFiles),
            libraries: board.libraries ? [...board.libraries] : undefined,
            files: files.map((f) => ({ name: f.name, content: f.content })),
            folders: [...(editor.folderGroups[board.activeFileGroupId] ?? [])],
          },
        },
      });
    },

    copyComponent: (componentId: string) => {
      const c = get().components.find((x) => x.id === componentId);
      if (!c) return;
      set({
        canvasClipboard: {
          kind: 'component',
          component: {
            metadataId: c.metadataId,
            x: c.x,
            y: c.y,
            properties: JSON.parse(JSON.stringify(c.properties ?? {})),
          },
        },
      });
    },

    pasteClipboard: (nearBoardId?: string) => {
      const clipboard = get().canvasClipboard;
      if (!clipboard) return null;
      if (clipboard.kind === 'component') {
        const src = clipboard.component;
        // Down-right of the original, stepping again while another part
        // already sits there, so repeated pastes fan out.
        const STEP = 30;
        let x = src.x + STEP;
        let y = src.y + STEP;
        const taken = (px: number, py: number) =>
          get().components.some((c) => Math.abs(c.x - px) < 4 && Math.abs(c.y - py) < 4);
        for (let i = 0; i < 50 && taken(x, y); i++) {
          x += STEP;
          y += STEP;
        }
        // Same id scheme as createComponentFromMetadata (underscores keep the
        // id safe inside SPICE names).
        const prefix = src.metadataId.replace(/-/g, '_');
        const id = `${prefix}_${Date.now()}_${Math.random().toString(36).slice(2, 11)}`;
        get().recordAddComponent({
          id,
          metadataId: src.metadataId,
          x,
          y,
          properties: JSON.parse(JSON.stringify(src.properties)),
        } as Parameters<SimulatorState['recordAddComponent']>[0]);
        return { kind: 'component', id };
      }
      const clip = clipboard.board;
      const near = nearBoardId ? get().boards.find((b) => b.id === nearBoardId) : undefined;
      // To the right of the anchor board with a gap, stepping further right
      // while that spot overlaps another board, so repeated pastes line up
      // instead of stacking on one point.
      const GAP = 40;
      const anchor = boardBox(
        near ?? { boardKind: clip.boardKind, x: clip.x, y: clip.y, rotation: clip.rotation },
      );
      const pasted = { boardKind: clip.boardKind, x: 0, y: 0, rotation: clip.rotation };
      const place = (left: number) => {
        // left = rotated box's left edge; (x, y) = unrotated top-left.
        const box = boardBox({ ...pasted, x: 0, y: 0 });
        pasted.x = left - box.left;
        pasted.y = anchor.top - box.top;
      };
      // Occupied areas: every board, plus every component's laid-out box (a
      // part has no static size; its wrapper's offset box is what it covers).
      const occupied = [
        ...get().boards.map((b) => boardBox(b)),
        ...get().components.flatMap((c) => {
          const el = document.getElementById(c.id);
          const wrap = (el?.closest('.dynamic-component-wrapper') as HTMLElement | null) ?? el;
          if (!wrap) return [];
          return [{ left: c.x, top: c.y, w: wrap.offsetWidth, h: wrap.offsetHeight }];
        }),
      ];
      const overlaps = () => {
        const p = boardBox(pasted);
        return occupied.some(
          (o) =>
            p.left < o.left + o.w &&
            o.left < p.left + p.w &&
            p.top < o.top + o.h &&
            o.top < p.top + p.h,
        );
      };
      let left = anchor.left + anchor.w + GAP;
      place(left);
      for (let i = 0; i < 40 && overlaps(); i++) {
        left += GAP;
        place(left);
      }
      const x = Math.round(pasted.x);
      const y = Math.round(pasted.y);
      // Onto a canvas with a program and no board, that program stays and the
      // copy's code does not come: it is still in the clipboard. When the two
      // are the same (the board copied, then removed), the copy's language and
      // libraries are the program's.
      const kept = get().boards.length === 0 ? (boardlessProgram()?.files ?? []) : [];
      const same =
        kept.length === clip.files.length &&
        kept.every((f, i) => f.name === clip.files[i].name && f.content === clip.files[i].content);
      const codeStays = !same && kept.some((f) => isProgramFile(f.name));
      const id = get().addBoard(clip.boardKind as BoardKind, x, y, undefined, {
        keepProgram: true,
      });
      const patch: Partial<BoardInstance> = {
        rotation: clip.rotation || undefined,
        serialBaudRate: clip.serialBaudRate,
        boardOptions: clip.boardOptions,
        spiffsFiles: clip.spiffsFiles,
        sdFiles: clip.sdFiles,
        ...(codeStays ? {} : { languageMode: clip.languageMode, libraries: clip.libraries }),
      };
      if (clip.name && clip.name.trim()) patch.name = `${clip.name} (copy)`;
      set((s) => ({
        boards: s.boards.map((b) => (b.id === id ? { ...b, ...patch } : b)),
      }));
      // The new board's code: addBoard seeded its group with the kind's
      // default sketch; replace it with the copied files and folders.
      const gid = get().boards.find((b) => b.id === id)?.activeFileGroupId ?? `group-${id}`;
      const editor = useEditorStore.getState();
      if (!codeStays && clip.files.length > 0) {
        const brought = clip.files.filter((f) => !kept.some((k) => k.name === f.name));
        editor.deleteFileGroup(gid);
        editor.createFileGroup(gid, [...brought, ...kept]);
      }
      if (!codeStays && clip.folders.length > 0) {
        useEditorStore.setState((s) => ({
          folderGroups: { ...s.folderGroups, [gid]: [...clip.folders] },
        }));
      }
      get().setActiveBoardId(id);
      return { kind: 'board', id };
    },

    loadProjectState: (saved) => {
      // Not every project was saved by the editor: a part another program
      // wrote its own way is read into ours before anything looks at it.
      const payload = toOurFormat(saved);
      const {
        stopSimulation,
        removeBoard,
        addBoard,
        setComponents,
        setWires,
        setActiveBoardId,
        recalculateAllWirePositions,
      } = get();
      // Another workspace: a build still running for the old one must not
      // be recorded on these boards (utils/boardCompile compileBoardForFlash).
      useProjectStore.getState().bumpWorkspaceVersion();
      // Tear down current state
      if (get().running) stopSimulation();
      const oldIds = get().boards.map((b) => b.id);
      oldIds.forEach((id) => removeBoard(id));
      // The scope's channels name nets and pins of the circuit going away; in
      // the one coming in, "n0" is another point (velxio/velxio-prod#119).
      useOscilloscopeStore.getState().resetChannels();

      // Recreate boards with their saved ids so wire endpoints (which embed
      // the literal board id) keep matching.
      payload.boards.forEach((b) => {
        addBoard(b.boardKind, b.x, b.y, b.id);
        // Apply the rest of the saved fields that addBoard doesn't set.
        const patch: Partial<BoardInstance> = {};
        if (b.languageMode && b.languageMode !== 'arduino') patch.languageMode = b.languageMode;
        if (b.name && b.name.trim()) patch.name = b.name;
        if (b.rotation) patch.rotation = normalizeRotation(b.rotation);
        // A board plugged into a breadboard: its seat wires ride in `wires`,
        // these two say it IS seated and at what scale. Restored as saved,
        // never re-derived (BoardOnCanvas only repairs a seat whose wires
        // are missing; see repairBoardSeat).
        if (b.seatedOn) {
          patch.seatedOn = b.seatedOn;
          if (b.scale !== undefined && normalizeScale(b.scale) !== 1) patch.scale = normalizeScale(b.scale);
        }
        // P2.4 — restore per-board persisted fields that ride in boards_json.
        if (b.boardOptions) patch.boardOptions = b.boardOptions;
        if (b.spiffsFiles) patch.spiffsFiles = b.spiffsFiles;
        if (b.sdFiles?.length) patch.sdFiles = b.sdFiles;
        if (b.libraries && b.libraries.length) patch.libraries = b.libraries;
        // What the board has waiting in other languages (#664).
        const waiting = readWaitingFiles(b.otherLanguages);
        if (waiting) patch.otherLanguages = waiting;
        if (Object.keys(patch).length > 0) {
          set((s) => ({
            boards: s.boards.map((bb) => (bb.id === b.id ? { ...bb, ...patch } : bb)),
          }));
        }
      });

      // Replace editor file groups atomically. Skip groups that already exist
      // (createFileGroup is a no-op for existing ids) — overwrite their files.
      useEditorStore.getState().replaceFileGroups(payload.fileGroups, payload.folderGroups);

      // Components and wires. Normalize the retired ssd1306-i2c / ssd1306-spi
      // ids (merged into the single auto-detecting `ssd1306`, issues #101/#215)
      // so old .vlx files and pre-migration snapshots still render and simulate;
      // the old id's protocol is pinned so behaviour is preserved exactly.
      const normalizedComponents = payload.components.map((c) =>
        c.metadataId === 'ssd1306-i2c' || c.metadataId === 'ssd1306-spi'
          ? {
              ...c,
              metadataId: 'ssd1306',
              properties: {
                protocol: c.metadataId === 'ssd1306-spi' ? 'spi' : 'i2c',
                ...(c.properties ?? {}),
              },
            }
          : c,
      );
      setComponents(normalizedComponents);
      // A board saved as seated on a breadboard that is not in the save
      // (a corrupt or hand-edited file) loads unseated (setComponents just
      // cleared its marker), and its seat wires, which would point at a
      // component that does not exist, are left out. Only saves that know
      // about seats (seatedOn) are affected.
      const orphanSeated = new Set(
        payload.boards
          .filter((b) => b.seatedOn && !normalizedComponents.some((c) => c.id === b.seatedOn))
          .map((b) => b.id),
      );
      const loadedWires =
        orphanSeated.size > 0
          ? payload.wires.filter(
              (w) =>
                !(w.bb && (orphanSeated.has(w.start.componentId) || orphanSeated.has(w.end.componentId))),
            )
          : payload.wires;
      setWires(loadedWires);
      keepWireShapes(loadedWires);

      // Active board: prefer the saved one, fall back to the first.
      const targetActive =
        payload.activeBoardId && get().boards.find((b) => b.id === payload.activeBoardId)
          ? payload.activeBoardId
          : (get().boards[0]?.id ?? null);
      if (targetActive) setActiveBoardId(targetActive);

      // Wires need a frame for the wokwi-elements to mount in the DOM before
      // pinPositionCalculator can resolve their pinInfo.
      requestAnimationFrame(() => {
        recalculateAllWirePositions();
        icUpdateWires(get().wires);
      });
    },

    setBoardPosition: (pos: { x: number; y: number }, boardId?: string) => {
      const id = boardId ?? get().activeBoardId ?? INITIAL_BOARD_ID;
      // Moving a SEATED board from outside a drag gesture (the agent's
      // move_board, an import) takes it off its breadboard first: a seat is
      // its pose, and a board moved away with its seat kept would stay wired
      // to holes it no longer covers. Under a running sketch it does not move.
      const before = get().boards.find((b) => b.id === id);
      if (
        before?.seatedOn &&
        !boardDrags.has(id) &&
        (before.x !== pos.x || before.y !== pos.y)
      ) {
        if (simulationBusy(before)) return;
        clearBoardSeat(id);
      }
      set((s) => ({
        boardPosition: s.activeBoardId === id ? pos : s.boardPosition,
        boards: s.boards.map((b) => (b.id === id ? { ...b, x: pos.x, y: pos.y } : b)),
      }));
    },

    setActiveBoardId: (boardId: string) => {
      const board = get().boards.find((b) => b.id === boardId);
      if (!board) return;
      // Sync legacy flat fields to this board's values
      set({ activeBoardId: boardId, ...mirrorsOf(board) });
      // Switch the editor to this board's file group
      useEditorStore.getState().setActiveGroup(board.activeFileGroupId);
    },

    compileBoardProgram: (boardId, program, extras) => {
      const board = get().boards.find((b) => b.id === boardId);
      if (!board) {
        console.warn(`[compileBoardProgram] board not found: ${boardId}`);
        return;
      }
      console.log(
        `[compileBoardProgram] ${boardId} kind=${board.boardKind} programLen=${program?.length ?? 0}`,
      );

      if (isEsp32Kind(board.boardKind)) {
        // All ESP32 boards (Xtensa + RISC-V C3): send firmware to QEMU via bridge.
        // Note: isEsp32Kind() includes C3 boards, so they route through Esp32Bridge
        // for full WiFi/BLE emulation via qemu-system-riscv32.
        const esp32Bridge = getEsp32Bridge(boardId);
        if (esp32Bridge) esp32Bridge.loadFirmware(program);
      } else if (isStm32BoardKind(board.boardKind)) {
        // STM32: send the compiled .elf (base64) to QEMU via the bridge.
        getStm32Bridge(boardId)?.loadFirmware(program);
      } else if (isRiscVEsp32Kind(board.boardKind)) {
        // Fallback: browser-only RV32IMC emulation (no WiFi/BLE support).
        // Currently unreachable because isEsp32Kind() above includes C3 boards.
        const sim = getBoardSimulator(boardId);
        if (sim instanceof Esp32C3Simulator) sim.loadFlashImage(program);
      } else {
        const sim = getBoardSimulator(boardId);
        if (sim && !isPiBoardKind(board.boardKind)) {
          // Only the firmware goes in. The I2C bus holds what the canvas
          // wires to it and nothing else: a bus with no parts does not
          // answer, and nothing is put on it that a real part at the same
          // address, on this board or another, could collide with
          // (board-buses D-010).
          if (sim instanceof AVRSimulator) {
            sim.loadHex(program);
          } else if (sim instanceof RP2040Simulator) {
            sim.loadBinary(program);
          } else if (isProBoardSimulator(sim)) {
            // Overlay-registered board: the overlay owns the whole load
            // sequence (PIO/peripheral attach, binary format, board devices).
            getProBoard(board.boardKind)?.loadFirmware?.(sim, program, {
              boardKind: board.boardKind,
              boardId,
            });
          }
        }
      }

      // Remember what this program was built from, so the Flash dialog can
      // tell a fresh build from one the user has edited past.
      const settings = extras?.buildSettings ?? board;
      const compiledSourceHash = extras?.sourceHash !== undefined ? extras.sourceHash : fingerprintSources(
        {
          languageMode: board.languageMode,
          boardOptions: settings.boardOptions,
          libraries: settings.libraries,
          spiffsFiles: settings.spiffsFiles,
        },
        extras?.sourceFiles ?? useEditorStore.getState().getGroupFiles(board.activeFileGroupId),
      );
      set((s) => {
        const boards = s.boards.map((b) =>
          b.id === boardId
            ? {
                ...b,
                compiledProgram: program,
                compiledSourceHash,
                wifiRewritten: extras?.wifiRewritten,
              }
            : b,
        );
        const isActive = s.activeBoardId === boardId;
        return {
          boards,
          // Every board's parts re-attach to its new MCU, the selected one or not.
          hexEpoch: s.hexEpoch + 1,
          ...(isActive ? { compiledHex: program } : {}),
        };
      });
    },

    loadMicroPythonProgram: async (
      boardId: string,
      projectFiles: Array<{ name: string; content: string }>,
    ) => {
      // Project-only files (utils/projectOnlyFiles) never land on the board's
      // filesystem: the RP2040/RP2350 path writes every file it gets to LittleFS.
      const files = deviceFiles(projectFiles);
      const board = get().boards.find((b) => b.id === boardId);
      if (!board) return;
      if (!BOARD_SUPPORTS_MICROPYTHON.has(board.boardKind)) return;

      if (isEsp32Kind(board.boardKind)) {
        // ESP32 path: load MicroPython firmware via QEMU bridge, inject code via raw-paste REPL
        const { getEsp32Firmware, padToFlashSize, uint8ArrayToBase64 } =
          await import('../simulation/Esp32MicroPythonLoader');
        const esp32Bridge = getEsp32Bridge(boardId);
        if (!esp32Bridge) return;

        const firmware = await getEsp32Firmware(
          board.boardKind,
          undefined,
          esp32Bridge.microPythonFirmwareTarget,
        );
        const b64 = uint8ArrayToBase64(padToFlashSize(firmware, board.boardKind));
        esp32Bridge.loadFirmware(b64);

        // Queue the project for after the REPL boots. Multi-file projects:
        // every .py file other than the entry point is materialized onto the
        // MicroPython filesystem before main runs, so `import mylib` resolves.
        //
        // They travel as FILES, not as source inlined into the program. Inlining
        // is what issue #219 was: a 36 KB library became one Python string
        // literal, so compiling it asked a PSRAM-less ESP32 for one contiguous
        // 36 KB allocation and the board answered MemoryError. The bridge now
        // writes each one in bounded steps — see simulation/micropythonSession.ts.
        const mainFile = files.find((f) => f.name === 'main.py') ?? files[0];
        if (mainFile) {
          const auxFiles = files.filter((f) => f !== mainFile && f.name.endsWith('.py'));

          // Does this run get a real, WORKING network driver? Two gates:
          //  - the sketch must want WiFi (must match what startBoard()
          //    decides, because that is what attaches the NIC device —
          //    see sketchUsesWifi()), and
          //  - the backend must be able to serve MicroPython's esp_wifi
          //    blob. The QEMU worker can (issue #262 was reproduced and
          //    fixed there). An overlay bridge that routes MicroPython to
          //    an in-browser engine declares `micropythonWifiSupported =
          //    false` until the engine models what that blob touches —
          //    handing it the real driver today stalls esp_wifi_init with
          //    no output at all, which is strictly worse than the stub.
          //    Absent property (plain OSS bridge) means supported.
          const bridgeMpyWifi = (esp32Bridge as { micropythonWifiSupported?: boolean })
            .micropythonWifiSupported;
          // Does this run get the REAL network driver? Only one thing decides
          // it now: whether the backend behind this board models the radio.
          //
          // It used to also require the sketch to look like a WiFi sketch,
          // because without a NIC `network.WLAN(STA_IF)` hangs forever on
          // status bits nothing sets, and the stub was the lesser evil. The
          // QEMU worker attaches the radio unconditionally since #260 — the
          // chip has one whether or not the sketch uses it — so that condition
          // no longer describes anything real, and keeping it would put the
          // stub in front of a working device whenever the scan misread the
          // sketch. That is the #262 failure, from the other direction.
          //
          // Known gap, not introduced here: QEMU's S3 machine models no radio
          // at all, so a MicroPython sketch that calls WLAN() on an S3 through
          // the backend waits on a device that is not there. That was already
          // true when this was gated on the sketch — such a sketch set hasWifi
          // and took the real driver either way. A sketch that never imports
          // network is unaffected, which is why this widening is safe.
          const wifiOn = bridgeMpyWifi !== false;

          // WiFi compat shim: replace `network`, `ntptime`, `urequests`
          // with smart stubs BEFORE user main.py imports them.
          //
          // `network` is stubbed ONLY when no NIC is attached. With one
          // attached the real driver works (DHCP on 192.168.4.x, DNS,
          // outbound TCP), and shadowing it made MicroPython WiFi look
          // permanently broken while Arduino worked on the same board:
          // scan() returned [], ifconfig() reported QEMU's SLIRP
          // defaults, and sockets raised EHOSTUNREACH — issue #262.
          //
          // Without a NIC the stub still earns its place. The picsimlab
          // QEMU fork's esp32_wifi emulation is enough for Arduino's
          // lightweight WiFi.h but not for MicroPython's full
          // esp_wifi_init path: `network.WLAN(STA_IF)` then hangs
          // forever waiting for peripheral status bits QEMU never sets,
          // tripping the FreeRTOS task watchdog after ~26s. Deleting the
          // stub outright would trade a working-but-fake network for a
          // hung board, so it stays as the offline fallback.
          //
          // ntptime and urequests are stubbed unconditionally: they back
          // the gallery examples' clocks and weather panels, which have
          // no emulated internet to reach either way.
          //
          // Smart stub behaviour (so examples like smart-ui-eyes WORK
          // end-to-end, not just degrade gracefully):
          //   wlan.isconnected() → True after first 2 calls (simulates
          //                        ~1 second connection)
          //   wlan.ifconfig() → plausible LAN IPs
          //   ntptime.settime() → sets machine.RTC to host's current
          //                       UTC so localtime() returns real time
          //   urequests.get(url) → returns a Response stub whose .json()
          //                        decodes a stubbed payload (weather
          //                        for openweathermap URLs, generic {}
          //                        otherwise). Backed by client-side
          //                        fixtures so the example screens show
          //                        useful data instead of "API Error".
          const now = new Date();
          const fakeWeatherCity = 'Simulator City';
          // With a NIC attached: the REAL driver, behind a thin proxy that
          // rewrites unknown SSIDs to the emulated AP. The emulated radio
          // (QEMU esp32_wifi_ap.c and the esp32*js engines both) announces
          // exactly four networks; a sketch that connects to its author's
          // home SSID would scan, find nothing, and busy-wait on
          // isconnected() forever — which is what every gallery example
          // that ships a made-up SSID would do. Redirecting to
          // Velxio-GUEST keeps those sketches on the REAL stack (DHCP on
          // 192.168.4.x, DNS, outbound TCP through SLIRP) instead of
          // reviving the fake stub for them. Known SSIDs pass through
          // untouched, and the rewrite is announced on serial so nobody
          // debugs a connection they didn't make.
          // Custom AP parts (overlay-provided window seam) replace the
          // network list the shim knows about — and the redirect target
          // becomes the FIRST project network instead of Velxio-GUEST.
          // Without the provider (OSS build) the classic four stand.
          const customSsids =
            (
              window as { __velxio_custom_wifi_ssids__?: () => string[] | null }
            ).__velxio_custom_wifi_ssids__?.() ?? null;
          const shimSsids: readonly string[] = customSsids ?? EMULATED_WIFI_SSIDS;
          const networkStub = wifiOn
            ? [
                'import network as _vlx_net',
                'import time as _vlx_time',
                `_VLX_SSIDS = (${shimSsids.map((s) => JSON.stringify(s)).join(', ')},)`,
                'class _VlxWLAN:',
                '    def __init__(self, *a, **k):',
                '        self._w = _vlx_net.WLAN(*a, **k)',
                '    def connect(self, ssid=None, key=None, **kw):',
                '        if ssid is not None and ssid not in _VLX_SSIDS:',
                `            print("[velxio] SSID %r is not part of the emulated network; connecting to ${JSON.stringify(shimSsids[0]).replace(/"/g, "'")} instead" % ssid)`,
                `            ssid, key = ${JSON.stringify(shimSsids[0])}, ""`,
                '        if ssid is None:',
                '            return self._w.connect()',
                '        return self._w.connect(ssid, key, **kw)',
                // The sleepy poll pair. The canonical connect idiom is
                // `while not wlan.isconnected(): pass` — a pure Python busy-wait.
                // The emulated CPU only fast-forwards through WAITI idles, so a
                // busy-wait pins the sim at real execution speed (~2% of the
                // chip) and the handshake that costs ~1.5M instructions under a
                // sleepy loop costs ~194M under a busy one — measured; it reads
                // as "WiFi hangs". Sleeping 20ms per unanswered poll turns the
                // user's busy loop into an idle loop without touching their code.
                '    def isconnected(self):',
                '        ok = self._w.isconnected()',
                '        if not ok:',
                '            _vlx_time.sleep_ms(20)',
                '        return ok',
                '    def status(self, *a):',
                '        st = self._w.status(*a)',
                '        _vlx_time.sleep_ms(20)',
                '        return st',
                '    def __getattr__(self, n):',
                '        return getattr(self._w, n)',
                'class _VlxNetwork:',
                '    STA_IF = _vlx_net.STA_IF',
                '    AP_IF = _vlx_net.AP_IF',
                '    WLAN = _VlxWLAN',
                '    def __getattr__(self, n):',
                '        return getattr(_vlx_net, n)',
                'sys.modules["network"] = _VlxNetwork()',
              ]
            : [
                'class _StubWLAN:',
                '    def __init__(self, *a, **k):',
                '        self._calls = 0',
                '    def active(self, on=None): return True',
                '    def connect(self, ssid=None, pwd=None): pass',
                '    def disconnect(self): pass',
                '    def isconnected(self):',
                '        self._calls += 1',
                '        return self._calls > 2',
                '    def ifconfig(self, c=None): return ("10.0.2.15", "255.255.255.0", "10.0.2.2", "10.0.2.3")',
                '    def config(self, *a, **k): return b"velxio"',
                '    def status(self, *a): return 1010',
                '    def scan(self): return []',
                'class _StubNetwork:',
                '    STA_IF = 0',
                '    AP_IF = 1',
                '    WLAN = _StubWLAN',
                'sys.modules["network"] = _StubNetwork()',
              ];

          const wifiStub = [
            'import sys',
            'import json as _json',
            'try:',
            '    import machine as _machine',
            'except ImportError:',
            '    _machine = None',
            '',
            ...networkStub,
            '',
            '# ntptime: pre-load RTC with host UTC so localtime() works.',
            `_VLX_BOOT_UTC = (${now.getUTCFullYear()}, ${now.getUTCMonth() + 1}, ${now.getUTCDate()}, ${now.getUTCDay() || 7}, ${now.getUTCHours()}, ${now.getUTCMinutes()}, ${now.getUTCSeconds()}, 0)`,
            'class _StubNTP:',
            '    host = "pool.ntp.org"',
            '    timeout = 1',
            '    @staticmethod',
            '    def settime():',
            '        if _machine is not None:',
            '            try: _machine.RTC().datetime(_VLX_BOOT_UTC)',
            '            except Exception: pass',
            '    @staticmethod',
            '    def time(): return 0',
            'sys.modules["ntptime"] = _StubNTP()',
            '',
            '# urequests: fake responses so examples that call HTTP APIs',
            '# show real-looking data on the OLED instead of "API Error".',
            `_VLX_WEATHER = {"main": {"temp": 22.5, "humidity": 58, "pressure": 1013}, "weather": [{"main": "Clouds", "description": "partly cloudy"}], "name": "${fakeWeatherCity}", "wind": {"speed": 3.4}}`,
            'class _StubResponse:',
            '    def __init__(self, payload):',
            '        self._payload = payload',
            '        self.status_code = 200',
            '        self.text = _json.dumps(payload)',
            '        self.content = self.text.encode()',
            '    def json(self): return self._payload',
            '    def close(self): pass',
            '    def __enter__(self): return self',
            '    def __exit__(self, *a): pass',
            'class _StubURequests:',
            '    @staticmethod',
            '    def _route(url):',
            '        u = url.lower()',
            '        if "openweathermap" in u or "weather" in u: return _VLX_WEATHER',
            '        if "ipify" in u or "myip" in u: return {"ip": "10.0.2.15"}',
            '        if "worldtimeapi" in u: return {"datetime": "2026-05-25T00:00:00+00:00"}',
            '        return {}',
            '    @staticmethod',
            '    def get(url, *a, **k): return _StubResponse(_StubURequests._route(url))',
            '    @staticmethod',
            '    def post(url, *a, **k): return _StubResponse({"ok": True})',
            '    @staticmethod',
            '    def head(url, *a, **k): return _StubResponse({})',
            'sys.modules["urequests"] = _StubURequests()',
            'sys.modules["requests"] = _StubURequests()',
          ].join('\n');

          esp32Bridge.setPendingMicroPythonProgram({
            files: auxFiles.map((f) => ({ name: f.name, content: f.content })),
            main: wifiStub + '\n' + mainFile.content,
          });
        }
      } else {
        // Browser-side firmware+filesystem path. Any simulator exposing
        // `loadMicroPython(files)` plugs in here — the OSS RP2040Simulator, or
        // an overlay-registered pro simulator (e.g. the RP2350's ARM
        // MicroPython). Duck-typed rather than `instanceof RP2040Simulator` so
        // pro boards need no change here; a sim without the method is a no-op.
        const sim = getBoardSimulator(boardId) as {
          attachPioPeripheral?: (kind: string, id: string) => void;
          loadMicroPython?: (files: Array<{ name: string; content: string }>) => Promise<void>;
        } | null;
        if (typeof sim?.loadMicroPython !== 'function') return;
        // (Re)attach the PIO peripheral before loading firmware. An example
        // deep-link adds the board during render, which can race the pro
        // overlay's async mountPro that installs the CYW43 factory — so the
        // board-add attach returned null and a paid user's Pico W would boot
        // the plain firmware (no `network` -> ImportError). attachPioPeripheral
        // is idempotent; by run time the factory is installed, so a paid user
        // gets the W peripheral -> the RPI_PICO_W firmware variant. No-op in
        // OSS (no factory) and for free users (factory returns null).
        sim.attachPioPeripheral?.(board.boardKind, boardId);
        await sim.loadMicroPython(files);
      }

      set((s) => {
        const boards = s.boards.map((b) =>
          b.id === boardId ? { ...b, compiledProgram: 'micropython-loaded' } : b,
        );
        const isActive = s.activeBoardId === boardId;
        return {
          boards,
          hexEpoch: s.hexEpoch + 1,
          ...(isActive ? { compiledHex: 'micropython-loaded' } : {}),
        };
      });
    },

    setBoardLanguageMode: (boardId: string, mode: LanguageMode) => {
      const board = get().boards.find((b) => b.id === boardId);
      if (!board) return;

      // Only allow MicroPython / ESP-IDF for supported boards
      if (mode === 'micropython' && !BOARD_SUPPORTS_MICROPYTHON.has(board.boardKind)) return;
      if (mode === 'espidf' && !BOARD_SUPPORTS_ESPIDF.has(board.boardKind)) return;

      // Stop any running simulation
      if (board.running) get().stopBoard(boardId);

      // Clear compiled program since language changed. hasWifi goes with
      // it: it is a property of the compiled sketch, not of the board, and
      // only arduino-cli sets it. Keeping the old value meant a board that
      // had been compiled as Arduino carried that verdict into a later
      // MicroPython run, where the source-scanning fallback never fires
      // (it only runs when hasWifi is undefined) — so a MicroPython WiFi
      // sketch on a reused board silently got no NIC at all (#262).
      //
      // The files that hold work wait on the board under the language they
      // are in, and the ones that waited under this one come back in place of
      // the starter (boardlessSketch.ts, changeLanguageFiles;
      // velxio/velxio-prod#664). Asked for the language it is in, a board gets
      // the starter as before: the assistant resets a board whose files do
      // not fit its mode that way.
      const changed = changeLanguageFiles(
        board.activeFileGroupId,
        board.languageMode ?? 'arduino',
        mode,
        board.otherLanguages,
      );
      set((s) => ({
        boards: s.boards.map((b) => {
          if (b.id !== boardId) return b;
          const { otherLanguages: _was, ...rest } = b;
          return {
            ...rest,
            languageMode: mode,
            compiledProgram: null,
            hasWifi: undefined,
            wifiRewritten: undefined,
            ...(Object.keys(changed.waiting).length ? { otherLanguages: changed.waiting } : {}),
          };
        }),
      }));

      // Replace file group with appropriate default files and activate it.
      // A board's own seed for the target mode wins over the family default:
      // the MicroPython fallback is a Pico `Pin(25)` blink, which is a dead
      // pin on an M5Stack.
      const editorStore = useEditorStore.getState();
      if (!changed.back) {
        const modeSeed = getBoardSeedFiles(
          board.boardKind,
          mode === 'micropython' || mode === 'espidf' ? mode : 'arduino',
        );
        editorStore.createFileGroup(board.activeFileGroupId, modeSeed ?? mode, board.boardKind);
      }
      editorStore.setActiveGroup(board.activeFileGroupId);
    },

    startBoard: (boardId: string) => {
      const boardKindOfBoard = (b: { boardKind: string }): string => b.boardKind;
      const board = get().boards.find((b) => b.id === boardId);
      if (!board) return;

      // Somebody asks for this board: a run the canvas had started for it is
      // not the canvas's to stop from here on (remoteBoardAutostart.ts). Said
      // before the gates below, whether or not this start goes through.
      boardStartAsked(boardId);

      // A kind this build does not know has no simulation behind it (addBoard,
      // velxio/velxio-prod#209): say why nothing starts, before any gate.
      if (!isKnownBoardKind(board.boardKind)) {
        const refuse = makeRunRefusedHandler(boardId, board.boardKind, () => {});
        refuse(
          areProBoardsSettled()
            ? `The board "${board.boardKind}" is not available in this build of Velxio, so it cannot run.`
            : `The board "${board.boardKind}" is still loading. Press Run again in a moment.`,
          'board_kind_unknown',
        );
        return;
      }

      // A fresh run starts with a clean radio state. The WiFi/BLE badges are
      // only visible while the board runs, and nothing else clears them, so
      // without this a re-run opens showing the PREVIOUS run's association
      // (a green got_ip badge for a connection nothing has made yet).
      if (board.wifiStatus || board.bleStatus) {
        set((s) => ({
          boards: s.boards.map((b) =>
            b.id === boardId ? { ...b, wifiStatus: undefined, bleStatus: undefined } : b,
          ),
        }));
      }

      // Pro gate, 'run' action. This is THE gate for a Pro board: placing one
      // is free (the 'add' action normally allows, and examples / loaded
      // projects never asked), so every path that starts a board comes
      // through here. Non-paid web users get the prompt instead of a run.
      if (blockedByBoardGate(board.boardKind, 'run')) return;

      // The notice of a crash is of the run before.
      if (get().esp32CrashBoardId === boardId) get().dismissEsp32Crash();

      useOscilloscopeStore.getState().boardStarted(boardId);

      if (isPiBoardKind(board.boardKind)) {
        // A Run pressed while the overlay's engine is still loading waits for it.
        if (board.enginePinned !== 'linux' && deferUntilInstantEngine(boardId, () => get().startBoard(boardId))) return;
        // Engine routing: most projects are a Python script driving GPIO and
        // a screen, and those run in the browser in seconds instead of
        // booting a Linux guest (a backend process + ~90 s). The detector
        // lives in the overlay; `enginePinned` lets the user override it.
        const decision = decideEngine(boardId, board.enginePinned);
        // One line per start: which engine took the run and why. The
        // toolbar already logs its own [handleRun] trace; without this
        // one, a board that starts nothing at all (wrong engine, missing
        // bridge) is indistinguishable from one that started fine.
        console.info(
          `[pi] start ${boardId}: engine=${decision.engine} pinned=${board.enginePinned ?? 'auto'} — ${decision.reason}`,
        );
        // `running` is set here (not only by the toolbar): the Linux-mode
        // button restarts the board directly, and without this the flag
        // kept whatever the previous run left, so the UI showed Stop for
        // a board that was not running.
        set((s) => ({
          boards: s.boards.map((b) =>
            b.id === boardId ? { ...b, engineMode: decision.engine, running: true } : b,
          ),
          serialMonitorOpen: true,
          ...(s.activeBoardId === boardId ? { running: true } : {}),
        }));
        if (decision.engine === 'instant') {
          const run = getInstantEngine()?.run(boardId);
          instantRuns.set(boardId, run);
          void run?.finally(() => {
            // Stopped, or started again since: the flag is not this run's any more.
            if (instantRuns.get(boardId) !== run) return;
            set((s) => {
              const boards = s.boards.map((b) => (b.id === boardId ? { ...b, running: false } : b));
              const isActive = s.activeBoardId === boardId;
              return { boards, ...(isActive ? { running: false } : {}) };
            });
          });
        } else {
          const bridge = getBoardBridge(boardId);
          if (bridge) {
            bridge.connect();
          } else {
            // A Pi with no bridge cannot boot, and the optional-chain
            // version of this call failed in silence: no guest, no error,
            // and a toolbar still showing Stop. Say so.
            console.warn(
              `[${boardKindOfBoard(board)}] no bridge for ${boardId}: the guest cannot start`,
            );
            set((s) => ({
              boards: s.boards.map((b) => (b.id === boardId ? { ...b, running: false } : b)),
            }));
          }
        }
      } else if (isEsp32Kind(board.boardKind)) {
        // Pre-register sensors connected to this board so the QEMU worker
        // has them ready before the firmware starts executing.
        const esp32Bridge = getEsp32Bridge(boardId);
        if (esp32Bridge) {
          const traceState = get();
          const { components } = traceState;
          const sensors: Array<Record<string, unknown>> = [];
          for (const comp of components) {
            const sensorDef = SENSOR_COMPONENT_MAP[comp.metadataId];
            if (!sensorDef) continue;
            // Resolved with the SAME wire walk the parts use, not by reading
            // one wire's far end. A sensor pin reaches the board through a
            // breadboard strip or a level-shifting divider just as truly as
            // through a jumper landing on the pad, and this entry REPLACES the
            // one the part registered (setSensors is keyed by pin) — so every
            // pin this fails to resolve is silently lost. That is what left an
            // HC-SR04 behind a 1k/2k2 divider with no echo pin at all: the
            // backend fell back to TRIG+1 and pulsed a GPIO nobody was reading.
            const gpioPin = traceBoardGpio(traceState, comp.id, sensorDef.dataPinName, boardId);
            if (gpioPin === null) continue;
            // Collect sensor properties from the component
            const props: Record<string, unknown> = {
              sensor_type: sensorDef.sensorType,
              pin: gpioPin,
            };
            const textKeys = new Set(sensorDef.textPropertyKeys ?? []);
            for (const key of sensorDef.propertyKeys) {
              const val = comp.properties[key];
              if (val === undefined) continue;
              // A text property goes over as it was typed. Everything else is
              // a number the dialog stored as a string.
              props[key] = textKeys.has(key) || typeof val !== 'string' ? val : parseFloat(val);
            }
            // Extra pins (e.g. echo_pin for HC-SR04) resolve the same way
            if (sensorDef.extraPins) {
              for (const [propName, compPinName] of Object.entries(sensorDef.extraPins)) {
                const extraGpio = traceBoardGpio(traceState, comp.id, compPinName, boardId);
                if (extraGpio !== null) props[propName] = extraGpio;
              }
            }
            sensors.push(props);
          }

          // Pre-register I2C sensors under the record each part registers
          // (its own worker slot, its owner), so the two merge into one and
          // the worker places it by the bus map. Only for a worker: an
          // in-browser engine answers the part from the bus fabric, and a
          // record there would add a responder at the address whatever the
          // wiring says.
          const workerI2c =
            (esp32Bridge as unknown as { hostsCustomChips?: () => boolean }).hostsCustomChips?.() !==
            false;
          for (const comp of workerI2c ? components : []) {
            const i2cDef = I2C_SENSOR_MAP[comp.metadataId];
            if (!i2cDef) continue;
            const addr = i2cSensorAddress(comp.metadataId, comp.properties) ?? i2cDef.defaultAddr;
            const props: Record<string, unknown> = {
              sensor_type: i2cDef.sensorType,
              pin: i2cPartWorkerPin(comp.id),
              addr,
              owner: comp.id,
            };
            for (const key of i2cDef.propertyKeys ?? []) {
              const val = comp.properties[key];
              if (val !== undefined) props[key] = typeof val === 'string' ? parseFloat(val) : val;
            }
            sensors.push(props);
          }

          // Built-in bridge peripherals an overlay-registered board declares
          // (e.g. an on-board I2C keyboard) — no canvas wiring involved.
          for (const builtIn of getProBoard(board.boardKind)?.builtInSensors ?? []) {
            sensors.push({ ...builtIn });
          }
          esp32Bridge.setSensors(sensors);

          // Either signal saying "WiFi" is enough. The compiler's flag comes
          // from the build that actually ran, which is why it is consulted at
          // all; the source scan reads every file in the group, which the
          // compiler's Arduino path did not until #260. Neither is authoritative
          // alone, and an OR cannot be talked out of a true by a stale or
          // narrower false — which is the direction that used to hurt.
          //
          // Shared with loadMicroPythonProgram's stub decision so the two
          // cannot disagree about whether this sketch wants WiFi.
          const hasWifi = (board.hasWifi ?? false) || sketchUsesWifi(sketchFiles(board));
          esp32Bridge.wifiEnabled = hasWifi;

          // microSD: until F4 this also shipped the image to the QEMU worker
          // (`sd_card` in the start config) so a Python card of its own could
          // serve it - a third hand-kept copy of the SD protocol. It does not
          // any more: the slot is a device of the bus fabric like everything
          // else and travels in the bus map, where ONE portable model answers
          // beside the guest (project board-buses-2026-09, D-004).
          esp32Bridge.sdImage = builtInSdImage(board);
          // The slot only reaches the bus through the shim, which owns the
          // card object the panel lists and the model the worker runs.
          (
            simulatorMap.get(boardId) as { syncBuiltinSdCard?: () => void } | undefined
          )?.syncBuiltinSdCard?.();

          if (!restoreProgram(board, esp32Bridge)) return;
          // Run All and the canvas can both ask for the same run.
          if (!board.running) noteBluetooth(board);
          esp32Bridge.connect();
        }
      } else if (isStm32BoardKind(board.boardKind)) {
        const stm32Bridge = getStm32Bridge(boardId);
        if (stm32Bridge) {
          // Pre-register I2C devices (BMP280, MPU6050, SSD1306, …) so the QEMU
          // worker builds each slave on the bus BEFORE the firmware's Wire
          // master starts probing. Keyed like the part's own record (see the
          // ESP32 path); the bus map says which controller each is on. Only
          // for a worker, as there: an in-tab engine answers from the fabric.
          const workerI2c =
            (stm32Bridge as unknown as { hostsCustomChips?: () => boolean }).hostsCustomChips?.() !==
            false;
          const { components } = get();
          const sensors: Array<Record<string, unknown>> = [];
          for (const comp of workerI2c ? components : []) {
            const i2cDef = I2C_SENSOR_MAP[comp.metadataId];
            if (!i2cDef) continue;
            const addr = i2cSensorAddress(comp.metadataId, comp.properties) ?? i2cDef.defaultAddr;
            const props: Record<string, unknown> = {
              sensor_type: i2cDef.sensorType,
              pin: i2cPartWorkerPin(comp.id),
              addr,
              owner: comp.id,
            };
            for (const key of i2cDef.propertyKeys ?? []) {
              const val = comp.properties[key];
              if (val !== undefined) props[key] = typeof val === 'string' ? parseFloat(val) : val;
            }
            sensors.push(props);
          }
          stm32Bridge.setSensors(sensors);
          stm32Bridge.sdImage = builtInSdImage(board);

          if (!restoreProgram(board, stm32Bridge)) return;
          // While an overlay loads, the stock bridge waits for it, with the
          // board shown as running: an engine in the tab takes a running board
          // over when it lands, and the server behind this bridge may run no
          // STM32 at all. Not a board that was stopped or replaced meanwhile.
          const ask = () => {
            const bridge = getStm32Bridge(boardId);
            const runs = get().boards.some((b) => b.id === boardId && b.running);
            if (bridge instanceof Stm32Bridge && runs) bridge.connect();
          };
          if (!(stm32Bridge instanceof Stm32Bridge && deferUntilInstantEngine(boardId, ask))) {
            stm32Bridge.connect();
          }
        }
      } else {
        const rpSim = getBoardSimulator(boardId);
        if (!rpSim) {
          // A board the overlay registered without a simulator (createSimulator
          // returns none rather than an Uno's): nothing would run.
          makeRunRefusedHandler(boardId, board.boardKind, () => {})(
            `The board "${board.boardKind}" has no simulator in this build of Velxio, so it cannot run.`,
            'board_no_simulator',
          );
          return;
        }
        rpSim.start();
        // Notify an attached PIO peripheral (the pro CYW43 WiFi co-processor)
        // that the simulation started, with the board's source files so it can
        // detect WiFi usage and open its network bridge. No-op in OSS.
        //
        // Overlay boards carry the same peripheral: the Pimoroni Pico Plus 2 W
        // and Badger 2350 have the RM2 (the same CYW43439 die) on an RP2350
        // simulator, which is NOT an RP2040Simulator. Without this branch they
        // associated to the local virtual AP but never got the network bridge
        // opened, so real internet and the Pro custom-AP config never applied
        // — WiFi that reached an IP and could reach nothing.
        const pioSim = rpSim as
          | (typeof rpSim & {
              getPioPeripheral?: () => { onSimulationStart?: (f: unknown[]) => void } | null;
            })
          | null;
        if (typeof pioSim?.getPioPeripheral === 'function') {
          pioSim.getPioPeripheral()?.onSimulationStart?.(sketchFiles(board));
        }
      }

      set((s) => {
        const boards = s.boards.map((b) =>
          b.id === boardId ? { ...b, running: true, serialMonitorOpen: true } : b,
        );
        const isActive = s.activeBoardId === boardId;
        return { boards, ...(isActive ? { running: true, serialMonitorOpen: true } : {}) };
      });
    },

    stopBoard: (boardId: string) => {
      const board = get().boards.find((b) => b.id === boardId);
      if (!board) return;

      // A start that still waits for the engine in the tab is given up.
      cancelDeferredStart(boardId);

      // Hard reset FIRST, before the engine is told to stop: clear cached pin
      // states AND notify listeners so multiplexed displays (7-segment, LED
      // matrix, NeoPixel) clear the frozen frame they were holding when power
      // was cut, instead of carrying it into the next run.
      //
      // The order matters. Stopping the engine flips this board to
      // running:false, and that store change makes the circuit service
      // rebuild the netlist; its pin collection runs synchronously, so with
      // the pads still classified as outputs the new deck keeps a V-source at
      // each pad's last level. The same store change clears the input
      // connector's memory, and when that solve lands it pushes the pad's own
      // stale level back into it as an external input. On the Grove relay
      // example that re-latched the relay after Stop and the motor ran at
      // full speed with the board powered off. Reset first and the rebuild
      // sees no outputs.
      getBoardPinManager(boardId)?.hardResetPinStates();

      if (isPiBoardKind(board.boardKind)) {
        if (board.engineMode === 'instant') {
          instantRuns.delete(boardId);
          getInstantEngine()?.stop(boardId);
        } else getBoardBridge(boardId)?.disconnect();
        // The shim holds no process, but it may hold a chip-select from an
        // unfinished transfer.
        getBoardSimulator(boardId)?.stop();
      } else if (isEsp32Kind(board.boardKind)) {
        getEsp32Bridge(boardId)?.disconnect();
      } else if (isStm32BoardKind(board.boardKind)) {
        getStm32Bridge(boardId)?.disconnect();
      } else {
        // Stop is "cut power": pressing Run again must boot from setup()
        // not resume mid-loop, so reset the CPU to PC=0 here. Without
        // this the AVR keeps its program counter and the next Run picks
        // up wherever it left off — which is fine for Pause but wrong
        // for the physical Stop button users expect.
        getBoardSimulator(boardId)?.reset();
      }

      set((s) => {
        const boards = s.boards.map((b) => (b.id === boardId ? { ...b, running: false } : b));
        const isActive = s.activeBoardId === boardId;
        return { boards, ...(isActive ? { running: false } : {}) };
      });
      // A powered-off board sources nothing: rebuild the deck without its
      // pads, whatever the stop above did or did not trigger.
      requestElectricalResolve();
    },

    resetBoard: (boardId: string) => {
      const board = get().boards.find((b) => b.id === boardId);
      if (!board) return;

      // A running board behind a bridge starts its program over and runs on,
      // as one whose reset button is pressed, and `running` has to say so: Stop,
      // the serial monitor's input and the parts go by it. The in-tab AVR and
      // RP2040 stop with reset() and wait for Run.
      let runsOn = false;

      if (isEsp32Kind(board.boardKind)) {
        // Reset ESP32: disconnect then reconnect the QEMU bridge. Its pads
        // float from the reset on, whatever its program had on them, and as in
        // Stop the circuit has to know that first.
        getBoardPinManager(boardId)?.hardResetPinStates();
        const esp32Bridge = getEsp32Bridge(boardId);
        if (esp32Bridge?.connected) {
          esp32Bridge.disconnect();
          setTimeout(() => {
            // Run was pressed meanwhile, or the board is gone or has another bridge
            if (esp32Bridge.connected || getEsp32Bridge(boardId) !== esp32Bridge) return;
            useOscilloscopeStore.getState().boardStarted(boardId);
            noteBluetooth(board);
            esp32Bridge.connect();
            set((s) => ({
              boards: s.boards.map((b) => (b.id === boardId ? { ...b, running: true } : b)),
              ...(s.activeBoardId === boardId ? { running: true } : {}),
            }));
          }, 500);
        } else if ((esp32Bridge as unknown as { asksToStart?: boolean } | undefined)?.asksToStart) {
          // One of an overlay's that asks a server first: it starts with the answer.
          runsOn = board.running;
        }
      } else if (!isPiBoardKind(board.boardKind)) {
        const sim = getBoardSimulator(boardId);
        if (sim) {
          sim.reset();
          // Hard reboot: CPU back to PC=0, every pin floats, every
          // output classification dropped, and listeners notified so
          // visual components (7-segment, NeoPixel, LCD) clear their
          // stale frame instead of freezing on whatever was lit.
          // Same semantics as Stop — both behave like cutting power.
          getBoardPinManager(boardId)?.hardResetPinStates();
          // An in-tab STM32 engine is reset through its bridge (its shim's
          // reset() has no CPU); the stock bridge has no such method.
          const engine = getStm32Bridge(boardId) as unknown as
            | { connected?: boolean; resetBoard?: () => void }
            | undefined;
          if (engine?.resetBoard) {
            engine.resetBoard();
            // One that still waits for leave to start (its overlay asks a
            // server) is not connected yet, and will be.
            runsOn = board.running || engine.connected === true;
          }
          // NOTE: do NOT reassign sim.onSerialData here. sim.reset()
          // recreates the USART but the new usart.onByteTransmit
          // already chains through `this.onSerialData`, which is the
          // wrapper Interconnect installed for cross-board UART. The
          // previous "re-wire" line was destroying that wrapper and
          // silently breaking sibling-board serial forwarding after
          // every Reset press.
          if ('onBaudRateChange' in sim) {
            (sim as SerialLineReporter).onBaudRateChange = (baud, link) => {
              set((s) => {
                const boards = s.boards.map((b) =>
                  b.id === boardId
                    ? { ...b, serialBaudRate: nominalBaud(baud), serialLink: link }
                    : b,
                );
                const isActive = s.activeBoardId === boardId;
                return { boards, ...(isActive ? { serialBaudRate: nominalBaud(baud) } : {}) };
              });
            };
          }
        }
      }

      flushSerial();
      set((s) => {
        const boards = s.boards.map((b) =>
          b.id === boardId
            ? { ...b, running: runsOn, serialOutput: '', serialBaudRate: 0, serialLink: undefined }
            : b,
        );
        const isActive = s.activeBoardId === boardId;
        // Bump hexEpoch so every component part re-attaches with a fresh
        // closure. Without this, latched per-part state (e.g. an LED's
        // `burnt` flag after overcurrent) would survive a Reset and the
        // part would stay dead even after the user fixes the circuit —
        // only a recompile would clear it. Mirrors restartParts().
        return {
          boards,
          hexEpoch: s.hexEpoch + 1,
          // A Reset un-chars any runtime-destroyed parts so a fixed circuit
          // comes back to life (mirrors the LED's burnt-latch clearing).
          ...(s.burntComponents.size > 0 ? { burntComponents: new Set<string>() } : {}),
          ...(isActive ? { running: runsOn, serialOutput: '', serialBaudRate: 0 } : {}),
        };
      });

      // Reset interactive sensors (temperature / lux / gas sliders, etc.) back
      // to the value the PROJECT has for them, so a restart starts from what
      // the user configured instead of freezing on the last slider position
      // dragged during the run, and never from the panel's generic default
      // (a BMP280 set to 35 C read 24 C after Reset, and saving then lost the
      // 35). Only live values are undone: properties a running part mirrored
      // a slider into (the NTC's temperature for SPICE) go back to their
      // project value, everything else in properties is left as it is.
      // replayProjectSensorValues re-injects those values into the running
      // sim (the NTC's ADC voltage, a DHT22's element) and refreshes the
      // panel's cache; bumping sensorResetNonce remounts the open
      // SensorControlPanel so its slider snaps back too.
      const hasSensors = get().components.some((c) => getSensorControlForComponent(c));
      if (hasSensors) {
        set((s) => {
          let changed = false;
          const components = s.components.map((c) => {
            if (!getSensorControlForComponent(c)) return c;
            const properties = withoutLiveSensorValues(c);
            liveSensorProperties.delete(c.id);
            if (properties === c.properties) return c;
            changed = true;
            return { ...c, properties };
          });
          return {
            ...(changed ? { components } : {}),
            sensorResetNonce: s.sensorResetNonce + 1,
          };
        });
        for (const c of get().components) {
          const def = getSensorControlForComponent(c);
          if (def) replayProjectSensorValues(c.id, projectSensorValues(c, def));
        }
      }
    },

    // ── Legacy single-board API ───────────────────────────────────────────
    boardType: 'arduino-uno',
    boardPosition: { ...DEFAULT_BOARD_POSITION },
    simulator: initialSim,
    pinManager: legacyPinManager,
    running: false,
    compiledHex: null,
    hexEpoch: 0,
    sensorResetNonce: 0,
    burntComponents: new Set<string>(),
    serialOutput: '',
    serialBaudRate: 0,
    serialLink: undefined,
    serialMonitorOpen: false,
    remoteConnected: false,
    remoteSocket: null,

    esp32CrashBoardId: null,
    esp32CrashReason: null,
    dismissEsp32Crash: () => set({ esp32CrashBoardId: null, esp32CrashReason: null }),

    setBoardType: (type: BoardType) => {
      const { activeBoardId, running, stopSimulation } = get();
      if (running) stopSimulation();
      flushSerial();

      const boardId = activeBoardId ?? INITIAL_BOARD_ID;
      const pm = getBoardPinManager(boardId) ?? legacyPinManager;

      // A board plugged into a breadboard comes off before it changes kind:
      // its seat wires name the old kind's pads, and its seat scale is the
      // old drawing's (a Wokwi import re-kinds the active board this way).
      {
        const before = get().boards.find((b) => b.id === boardId);
        if (before && (before.seatedOn || before.scale !== undefined)) clearBoardSeat(boardId);
      }

      // Stop and remove old simulator / bridge
      getBoardSimulator(boardId)?.stop();
      simulatorMap.delete(boardId);
      getEsp32Bridge(boardId)?.disconnect();
      esp32BridgeMap.delete(boardId);
      getStm32Bridge(boardId)?.disconnect();
      stm32BridgeMap.delete(boardId);

      // The monitor is UART0. A bridge that names another UART (the C3/C5/C6
      // engines and the QEMU worker pass 1 for Serial1) is talking to a
      // peripheral on the header, and on the real chip nothing of that
      // reaches the USB console - so it stays off the monitor here too. The
      // Interconnect still sees every byte with its UART number and routes
      // it to a wired board; parts listen on the UART TX bus.
      const serialCallback = (ch: string, uart?: number) => {
        if (!uart) appendSerial(boardId, ch);
      };

      if (isEsp32Kind(type as BoardKind)) {
        // ESP32: use bridge, not AVR simulator
        const bridge = createEsp32Bridge(boardId, type as BoardKind);
        bridge.onSerialData = serialCallback;
        bridge.onPinChange = (gpioPin, state) => {
          const boardPm = pinManagerMap.get(boardId);
          if (boardPm) boardPm.triggerPinChange(gpioPin, state, 'mcu');
        };
        bridge.onPinChangeWithTime = getOscilloscopeCallback(boardId);
        wireRunReports(boardId, type as BoardKind, bridge);
        bridge.onDisconnected = makeRunOverHandler(boardId, esp32BridgeMap, bridge);
        signalRouterMap.set(boardId, new SignalRouter());
        bridge.onLedcDuty = makeLedcDutyHandler(boardId);
        bridge.onPinPwm = makePinPwmHandler(boardId);
        bridge.onPinDac = makePinDacHandler(boardId);
        bridge.onGpioRouting = makeGpioRoutingHandler(boardId);
        bridge.onGpioRoutingClear = makeGpioRoutingClearHandler(boardId);
        bridge.onPinPull = makePinPullHandler(boardId);
        // The direction the guest programmed, as addBoard's bridge reports
        // it: without it a pad is an output only once it toggles, and a
        // pinMode(INPUT) release reaches nothing that holds the line (a
        // module's pull-up, busNets).
        bridge.onPinDir = (gpioPin, dir) => {
          pinManagerMap.get(boardId)?.setPinDirection(gpioPin, dir);
          if (dir === 1) bridge.releasePinEvent(gpioPin);
        };
        bridge.onWs2812Update = makeWs2812Handler(boardId);
        esp32BridgeMap.set(boardId, bridge);
        const shim = new Esp32BridgeShim(bridge, pm);
        shim.onSerialData = serialCallback;
        simulatorMap.set(boardId, shim);
        // The Interconnect's serial fan-out wraps the INSTANCE's
        // onSerialData; a fresh simulator (compile, reset, engine
        // swap) drops that wrapper, so a wired peer stopped
        // hearing this board mid-session. Re-ensure it here.
        icReensureSerialHooks(boardId);

        set((s) => ({
          boardType: type,
          simulator: shim as any,
          esp32BridgeEpoch: s.esp32BridgeEpoch + 1,
          compiledHex: null,
          serialOutput: '',
          serialBaudRate: 0,
          serialLink: undefined,
          boards: s.boards.map((b) =>
            b.id === boardId
              ? {
                  ...b,
                  boardKind: type as BoardKind,
                  compiledProgram: null,
                  wifiRewritten: undefined,
                  serialOutput: '',
                  serialBaudRate: 0,
                  serialLink: undefined,
                }
              : b,
          ),
        }));
      } else {
        // An STM32 runs behind a bridge, which addBoard's own code builds.
        const stm32 = isStm32BoardKind(type as BoardKind);
        if (stm32) attachBoardRuntime(boardId, type as BoardKind, pm);
        const sim = stm32
          ? (getBoardSimulator(boardId) ?? null)
          : createSimulator(
              type as BoardKind,
              pm,
              serialCallback,
              (baud, link) =>
                set((s) => {
                  const boards = s.boards.map((b) =>
                    b.id === boardId
                      ? { ...b, serialBaudRate: nominalBaud(baud), serialLink: link }
                      : b,
                  );
                  return { boards, serialBaudRate: baud };
                }),
              getOscilloscopeCallback(boardId),
            );
        if (sim) simulatorMap.set(boardId, sim);
        // The Interconnect's serial fan-out wraps the INSTANCE's
        // onSerialData; a fresh simulator (compile, reset, engine
        // swap) drops that wrapper, so a wired peer stopped
        // hearing this board mid-session. Re-ensure it here.
        icReensureSerialHooks(boardId);

        set((s) => ({
          boardType: type,
          simulator: sim as never,
          esp32BridgeEpoch: s.esp32BridgeEpoch + 1,
          compiledHex: null,
          serialOutput: '',
          serialBaudRate: 0,
          serialLink: undefined,
          boards: s.boards.map((b) =>
            b.id === boardId
              ? {
                  ...b,
                  boardKind: type as BoardKind,
                  compiledProgram: null,
                  wifiRewritten: undefined,
                  serialOutput: '',
                  serialBaudRate: 0,
                  serialLink: undefined,
                }
              : b,
          ),
        }));
      }
      console.log(`Board switched to: ${type}`);
    },

    initSimulator: () => {
      const { boardType, activeBoardId } = get();
      const boardId = activeBoardId ?? INITIAL_BOARD_ID;
      const pm = getBoardPinManager(boardId) ?? legacyPinManager;

      // Multi-board flows (addBoard, loadProjectState) already create
      // sims + register them in simulatorMap, AND Interconnect wraps
      // sim.onSerialData for cross-board UART forwarding. SimulatorCanvas
      // runs initSimulator() once on mount as a legacy single-board
      // "make sure a sim exists for the active board" helper. If we let
      // it through here when a sim ALREADY exists we wipe simulatorMap,
      // recreate the sim, and silently drop the Interconnect wrapper —
      // every cross-board wire stops forwarding bytes (Nano never sees
      // anything the Uno sends). Skip out early in that case.
      const existingSim = getBoardSimulator(boardId);
      if (existingSim) return;
      // A canvas with no board gets no simulator. An example or a saved
      // project with none is loaded before the canvas mounts, and what was
      // made here for the first Uno, which is not there, was handed to every
      // part that reaches no board: a chip counted its timers on the clock of
      // a simulator that nobody runs (velxio/velxio-prod#432).
      const activeBoard = get().boards.find((b) => b.id === boardId);
      if (!activeBoard) return;
      // A board whose kind is not registered yet gets its simulator from the
      // registry watch, never a stand-in of the legacy boardType (#209).
      if (!isKnownBoardKind(activeBoard.boardKind)) return;

      getEsp32Bridge(boardId)?.disconnect();
      esp32BridgeMap.delete(boardId);

      // The monitor is UART0. A bridge that names another UART (the C3/C5/C6
      // engines and the QEMU worker pass 1 for Serial1) is talking to a
      // peripheral on the header, and on the real chip nothing of that
      // reaches the USB console - so it stays off the monitor here too. The
      // Interconnect still sees every byte with its UART number and routes
      // it to a wired board; parts listen on the UART TX bus.
      const serialCallback = (ch: string, uart?: number) => {
        if (!uart) appendSerial(boardId, ch);
      };

      if (isEsp32Kind(boardType as BoardKind)) {
        // ESP32: create bridge + shim (same as setBoardType)
        const bridge = createEsp32Bridge(boardId, boardType as BoardKind);
        bridge.onSerialData = serialCallback;
        bridge.onPinChange = (gpioPin, state) => {
          const boardPm = pinManagerMap.get(boardId);
          if (boardPm) boardPm.triggerPinChange(gpioPin, state, 'mcu');
        };
        bridge.onPinChangeWithTime = getOscilloscopeCallback(boardId);
        wireRunReports(boardId, boardType as BoardKind, bridge);
        bridge.onDisconnected = makeRunOverHandler(boardId, esp32BridgeMap, bridge);
        signalRouterMap.set(boardId, new SignalRouter());
        bridge.onLedcDuty = makeLedcDutyHandler(boardId);
        bridge.onPinPwm = makePinPwmHandler(boardId);
        bridge.onPinDac = makePinDacHandler(boardId);
        bridge.onGpioRouting = makeGpioRoutingHandler(boardId);
        bridge.onGpioRoutingClear = makeGpioRoutingClearHandler(boardId);
        bridge.onPinPull = makePinPullHandler(boardId);
        // The direction the guest programmed, as addBoard's bridge reports
        // it: without it a pad is an output only once it toggles, and a
        // pinMode(INPUT) release reaches nothing that holds the line (a
        // module's pull-up, busNets).
        bridge.onPinDir = (gpioPin, dir) => {
          pinManagerMap.get(boardId)?.setPinDirection(gpioPin, dir);
          if (dir === 1) bridge.releasePinEvent(gpioPin);
        };
        bridge.onWs2812Update = makeWs2812Handler(boardId);
        esp32BridgeMap.set(boardId, bridge);
        const shim = new Esp32BridgeShim(bridge, pm);
        shim.onSerialData = serialCallback;
        simulatorMap.set(boardId, shim);
        // The Interconnect's serial fan-out wraps the INSTANCE's
        // onSerialData; a fresh simulator (compile, reset, engine
        // swap) drops that wrapper, so a wired peer stopped
        // hearing this board mid-session. Re-ensure it here.
        icReensureSerialHooks(boardId);
        set({ simulator: shim as any, serialOutput: '', serialBaudRate: 0 });
      } else {
        const sim = createSimulator(
          boardType as BoardKind,
          pm,
          serialCallback,
          (baud, link) =>
            set((s) => {
              const boards = s.boards.map((b) =>
                b.id === boardId
                  ? { ...b, serialBaudRate: nominalBaud(baud), serialLink: link }
                  : b,
              );
              return { boards, serialBaudRate: baud };
            }),
          getOscilloscopeCallback(boardId),
        );
        if (sim) simulatorMap.set(boardId, sim);
        // The Interconnect's serial fan-out wraps the INSTANCE's
        // onSerialData; a fresh simulator (compile, reset, engine
        // swap) drops that wrapper, so a wired peer stopped
        // hearing this board mid-session. Re-ensure it here.
        icReensureSerialHooks(boardId);
        set({ simulator: sim, serialOutput: '', serialBaudRate: 0 });
      }
      console.log(`Simulator initialized: ${boardType}`);
    },

    loadHex: (hex: string) => {
      const { activeBoardId } = get();
      const boardId = activeBoardId ?? INITIAL_BOARD_ID;
      const sim = getBoardSimulator(boardId);
      if (sim && sim instanceof AVRSimulator) {
        try {
          sim.loadHex(hex); // only the firmware: see compileBoardProgram
          set((s) => ({ compiledHex: hex, hexEpoch: s.hexEpoch + 1 }));
          console.log('HEX file loaded successfully');
        } catch (error) {
          console.error('Failed to load HEX:', error);
        }
      } else {
        console.warn('loadHex: simulator not initialized or wrong board type');
      }
    },

    loadBinary: (base64: string) => {
      const { activeBoardId } = get();
      const boardId = activeBoardId ?? INITIAL_BOARD_ID;
      const sim = getBoardSimulator(boardId);
      if (sim && sim instanceof RP2040Simulator) {
        try {
          sim.loadBinary(base64); // only the firmware: see compileBoardProgram
          set((s) => ({ compiledHex: base64, hexEpoch: s.hexEpoch + 1 }));
          console.log('Binary loaded into RP2040 successfully');
        } catch (error) {
          console.error('Failed to load binary:', error);
        }
      } else {
        console.warn('loadBinary: simulator not initialized or wrong board type');
      }
    },

    startSimulation: () => {
      const { activeBoardId } = get();
      const boardId = activeBoardId ?? INITIAL_BOARD_ID;
      get().startBoard(boardId);
    },

    restartParts: () => set((s) => ({ hexEpoch: s.hexEpoch + 1, burntComponents: new Set() })),
    markComponentBurnt: (componentId: string) =>
      set((s) =>
        s.burntComponents.has(componentId)
          ? {}
          : { burntComponents: new Set(s.burntComponents).add(componentId) },
      ),
    clearBurntComponents: () =>
      set((s) => (s.burntComponents.size === 0 ? {} : { burntComponents: new Set() })),

    stopSimulation: () => {
      const { activeBoardId } = get();
      const boardId = activeBoardId ?? INITIAL_BOARD_ID;
      get().stopBoard(boardId);
    },

    resetSimulation: () => {
      const { activeBoardId } = get();
      const boardId = activeBoardId ?? INITIAL_BOARD_ID;
      get().resetBoard(boardId);
    },

    setCompiledHex: (hex: string) => {
      set({ compiledHex: hex });
      get().loadHex(hex);
    },

    setCompiledBinary: (base64: string) => {
      set({ compiledHex: base64 });
      get().loadBinary(base64);
    },

    setRunning: (running: boolean) => set({ running }),

    connectRemoteSimulator: (clientId: string) => {
      // Legacy: connect a Pi bridge for the given clientId
      const boardId = clientId;
      let bridge = getBoardBridge(boardId);
      if (!bridge) {
        bridge = new RaspberryPi3Bridge(boardId);
        bridge.onSerialData = (ch) => appendSerial(boardId, ch);
        bridge.onPinChange = (gpioPin, state) => {
          const { wires } = get();
          const sim = getBoardSimulator(get().activeBoardId ?? INITIAL_BOARD_ID);
          if (!sim) return;
          const wire = wires.find(
            (w) =>
              (w.start.componentId.includes('raspberry-pi') &&
                w.start.pinName === String(gpioPin)) ||
              (w.end.componentId.includes('raspberry-pi') && w.end.pinName === String(gpioPin)),
          );
          if (wire) {
            const isArduinoStart = !wire.start.componentId.includes('raspberry-pi');
            const targetEndpoint = isArduinoStart ? wire.start : wire.end;
            const pinNum = parseInt(targetEndpoint.pinName, 10);
            if (!isNaN(pinNum)) sim.setPinState(pinNum, state);
          }
        };
        bridgeMap.set(boardId, bridge);
      }
      bridge.connect();
      set({ remoteConnected: true });
    },

    disconnectRemoteSimulator: () => {
      const { activeBoardId } = get();
      const boardId = activeBoardId ?? INITIAL_BOARD_ID;
      getBoardBridge(boardId)?.disconnect();
      set({ remoteConnected: false, remoteSocket: null });
    },

    sendRemotePinEvent: (pin: string, state: number) => {
      const { activeBoardId } = get();
      const boardId = activeBoardId ?? INITIAL_BOARD_ID;
      getBoardBridge(boardId)?.sendPinEvent(parseInt(pin, 10), state === 1);
    },

    // ── Components ────────────────────────────────────────────────────────
    // Default canvas shown on a bare /editor visit: an external LED on
    // pin 13 PROTECTED BY A 220Ω SERIES RESISTOR (the canonical Blink
    // wiring textbooks teach). Without the resistor the LED is a direct
    // short forward-biased between 5V and GND — real hardware blows the
    // diode, and the ngspice solver returns an indeterminate / NaN branch
    // current so the visual LED never lights up on the canvas either.
    // NOTE: component ids must NOT contain hyphens. ngspice (WASM build)
    // truncates branch-current vector names at '-', so a sense source
    // named V_led-builtin_sense yields the wrong key in branchCurrents
    // and the LED's update() loop never sees the diode current — the
    // node voltage is correct (the user sees ~1.84V on the wire) but the
    // visual brightness stays at zero. Underscore is safe.
    components: [
      {
        id: 'led_builtin',
        metadataId: 'led',
        x: 380,
        y: 100,
        properties: { color: 'red' },
      },
      {
        id: 'r_builtin',
        metadataId: 'resistor',
        x: 240,
        y: 130,
        properties: { value: '220' },
      },
    ],

    hydrationSeq: 0,

    wires: [
      // Pin 13 → resistor pin 1 (current-limiting side).
      {
        id: 'wire_builtin_pin13',
        start: { componentId: 'arduino-uno', pinName: '13', x: 0, y: 0 },
        end: { componentId: 'r_builtin', pinName: '1', x: 0, y: 0 },
        waypoints: [],
        color: '#22c55e',
      },
      // Resistor pin 2 → LED anode.
      {
        id: 'wire_builtin_anode',
        start: { componentId: 'r_builtin', pinName: '2', x: 0, y: 0 },
        end: { componentId: 'led_builtin', pinName: 'A', x: 0, y: 0 },
        waypoints: [],
        color: '#22c55e',
      },
      // LED cathode → GND.
      {
        id: 'wire_builtin_cathode',
        start: { componentId: 'led_builtin', pinName: 'C', x: 0, y: 0 },
        end: { componentId: 'arduino-uno', pinName: 'GND.1', x: 0, y: 0 },
        waypoints: [],
        color: '#000000',
      },
    ],
    selectedWireId: null,
    wireInProgress: null,

    addComponent: (component) => set((state) => ({ components: [...state.components, component] })),

    removeComponent: (id) => {
      // A breadboard taking its boards' seats with it: those boards come off
      // (scale 1) instead of staying shrunk over nothing.
      const seated = get().boards.filter((b) => b.seatedOn === id).map((b) => b.id);
      set((state) => ({
        components: state.components.filter((c) => c.id !== id),
        wires: state.wires.filter((w) => w.start.componentId !== id && w.end.componentId !== id),
        // A part placed later under the same id is a new one, not a burnt one.
        ...(state.burntComponents.has(id)
          ? { burntComponents: new Set([...state.burntComponents].filter((b) => b !== id)) }
          : {}),
        ...(seated.length > 0
          ? {
              boards: state.boards.map((b) =>
                seated.includes(b.id) ? { ...b, scale: undefined, seatedOn: undefined } : b,
              ),
            }
          : {}),
      }));
      for (const boardId of seated) get().updateWirePositions(boardId);
    },

    updateComponent: (id, updates) => {
      const before = get().components.find((c) => c.id === id);
      // Any write that is not a live one makes its value the project value.
      const recs = updates.properties ? liveSensorProperties.get(id) : undefined;
      if (recs && updates.properties) {
        for (const [key, rec] of recs) {
          if (!(key in updates.properties) || !sameValue(updates.properties[key], rec.live)) {
            recs.delete(key);
          }
        }
      }
      const isBbMove =
        !!before &&
        isBreadboard(before.metadataId) &&
        (updates.x !== undefined || updates.y !== undefined);
      const dx = isBbMove ? (updates.x ?? before.x) - before.x : 0;
      const dy = isBbMove ? (updates.y ?? before.y) - before.y : 0;

      set((state) => ({
        components: state.components.map((c) => (c.id === id ? { ...c, ...updates } : c)),
      }));
      // Re-stamp wire endpoints when the geometry of the component changes:
      // position (x/y) OR rotation. Without this, rotating a component
      // leaves every wire anchored to the pre-rotation pin positions, so
      // the part visually disconnects from its cables.
      const rotationChanged = updates.properties && 'rotation' in updates.properties;
      if (updates.x !== undefined || updates.y !== undefined || rotationChanged) {
        get().updateWirePositions(id);
        // Reseat ONLY on geometry changes (move/rotate) — the DOM pinInfo is
        // still valid for those. Property changes that swap the pin SET
        // (7segment digits, LED flip) re-render asynchronously; reseating
        // now would read the STALE pinout and seat ghost pins (seen live:
        // a digits=4 display seated with the 1-digit COM pinout). Those go
        // through the element's 'pininfo-change' event instead
        // (DynamicComponent listener).
        get().reseatComponentOnBreadboard(id);
      }

      // A moving breadboard carries its seated parts: shift every part
      // plugged into it (bb wires) by the same delta AFTER the board has
      // moved, so each rider's own reseat re-lands on the same holes at
      // their new location regardless of how fast the drag is.
      if (isBbMove && (dx !== 0 || dy !== 0)) {
        const riders = new Set<string>();
        for (const w of get().wires) {
          if (!w.bb) continue;
          if (w.start.componentId === id) riders.add(w.end.componentId);
          if (w.end.componentId === id) riders.add(w.start.componentId);
        }
        riders.delete(id);
        for (const rid of riders) {
          const rc = get().components.find((c) => c.id === rid);
          if (rc) get().updateComponent(rid, { x: rc.x + dx, y: rc.y + dy });
        }
        // Boards plugged into it ride along too. A rigid move keeps every
        // seat hole, so this is a pure translation: no re-solve, and the
        // seat wires keep their ids (they name the holes).
        const boardRiders = get().boards.filter((b) => b.seatedOn === id);
        if (boardRiders.length > 0) {
          set((st) => ({
            boards: st.boards.map((b) =>
              b.seatedOn === id ? { ...b, x: b.x + dx, y: b.y + dy } : b,
            ),
            boardPosition: boardRiders.some((b) => b.id === st.activeBoardId)
              ? { x: st.boardPosition.x + dx, y: st.boardPosition.y + dy }
              : st.boardPosition,
          }));
          for (const b of boardRiders) get().updateWirePositions(b.id);
        }
      }
      // A turned breadboard cannot hold a board (seating supports unrotated
      // breadboards only, as for parts): its boards come off.
      // (A properties write often carries `rotation` unchanged, so judge the
      // breadboard's resulting angle, not the presence of the key.)
      if (
        before &&
        isBreadboard(before.metadataId) &&
        rotationChanged &&
        normalizeRotation(updates.properties?.rotation) !== 0
      ) {
        for (const b of get().boards) {
          if (b.seatedOn === id) clearBoardSeat(b.id);
        }
      }
    },

    reseatComponentOnBreadboard: (id) => {
      const comp = get().components.find((c) => c.id === id);
      if (!comp || isBreadboard(comp.metadataId)) return;
      const seating = computeSeating(comp, get().components);
      // null = geometry unmeasurable (unmounted DOM) — keep whatever
      // seating exists rather than tearing out live connections.
      if (seating === null) return;
      // Nothing seated and nothing to clear: skip the store write. The
      // mount-time reseat (DynamicComponent) calls this for EVERY part as
      // its element becomes measurable — on a project load that would churn
      // the wires array identity once per off-board component for no change.
      if (
        seating.length === 0 &&
        !get().wires.some((w) => w.bb && (w.start.componentId === id || w.end.componentId === id))
      ) {
        return;
      }
      set((state) => {
        const kept = state.wires.filter(
          (w) => !(w.bb && (w.start.componentId === id || w.end.componentId === id)),
        );
        const seated: Wire[] = seating.map((s, i) => ({
          id: `bbwire-${id}-${i}-${s.holeName}`,
          start: { componentId: id, pinName: s.pinName, x: s.pinX, y: s.pinY },
          end: { componentId: s.bbId, pinName: s.holeName, x: s.holeX, y: s.holeY },
          waypoints: [],
          color: '#000000',
          bb: true,
        }));
        return { wires: [...kept, ...seated] };
      });
    },

    updateComponentState: (id, state) => {
      set((prevState) => {
        // No-op guard: this runs per GPIO edge for wire-connected components.
        // Unconditionally minting a new components array re-rendered every
        // subscriber (canvas, editor page, console) thousands of times per
        // second on a fast-toggling sketch — the main cause of the frozen
        // browser on the ESP32 multiplexed-clock projects.
        const comp = prevState.components.find((c) => c.id === id);
        if (!comp || (comp.properties.state === state && comp.properties.value === state)) {
          return prevState;
        }
        return {
          components: prevState.components.map((c) =>
            c.id === id ? { ...c, properties: { ...c.properties, state, value: state } } : c,
          ),
        };
      });
    },

    handleComponentEvent: (_componentId, _eventName, _data) => {},

    applyLivePropertyChange: (id, propName, value) => {
      // A part answering a replay of its project values mirrors them back:
      // properties already hold them.
      if (isReplayingProjectValues()) return;
      const comp = get().components.find((c) => c.id === id);
      if (!comp) return;
      if (!getSensorControlForComponent(comp)) {
        get().updateComponent(id, { properties: { ...comp.properties, [propName]: value } });
        return;
      }
      const prev = liveSensorProperties.get(id)?.get(propName);
      const rec: LivePropertyRecord = prev
        ? { ...prev, live: value }
        : { had: propName in comp.properties, original: comp.properties[propName], live: value };
      get().updateComponent(id, { properties: { ...comp.properties, [propName]: value } });
      let recs = liveSensorProperties.get(id);
      if (!recs) liveSensorProperties.set(id, (recs = new Map()));
      recs.set(propName, rec);
    },

    setComponents: (components) => {
      // Bulk replacement (project load / clear) — any pending undo/redo
      // would point at component IDs that no longer exist after this, and a
      // live sensor value kept for an id belongs to the previous canvas.
      liveSensorProperties.clear();
      // A board seated on a breadboard that is not in the new list comes off
      // (a Wokwi import replaces the canvas this way). loadProjectState sets
      // its boards before its components, so a saved seat survives here.
      const breadboards = new Set(
        components.filter((c) => isBreadboard(c.metadataId)).map((c) => c.id),
      );
      set((state) => ({
        components,
        history: [],
        historyIndex: -1,
        hydrationSeq: state.hydrationSeq + 1,
        // Parts burnt on the canvas going away stay there: the set is by id,
        // and the next project's R1 or D1 would be born open and charred
        // until a page reload (velxio/velxio-prod#257). hexEpoch re-arms the
        // parts that latch a burnout of their own (the LED), as a Reset does.
        ...(state.burntComponents.size > 0
          ? { burntComponents: new Set<string>(), hexEpoch: state.hexEpoch + 1 }
          : {}),
        ...(state.boards.some((b) => b.seatedOn && !breadboards.has(b.seatedOn))
          ? {
              boards: state.boards.map((b) =>
                b.seatedOn && !breadboards.has(b.seatedOn)
                  ? { ...b, scale: undefined, seatedOn: undefined }
                  : b,
              ),
            }
          : {}),
      }));
    },

    addWire: (wire) => set((state) => ({ wires: [...state.wires, wire] })),

    splitWireWithJunction: (wireId, x, y, threshold, opts) => {
      const state = get();
      const original = state.wires.find((w) => w.id === wireId);
      if (!original) return null;

      const split = computeWireSplit(original, x, y, threshold);
      if (!split) return null;

      // The wire being drawn, if the caller wants it landed on the new node.
      // Captured BEFORE the command runs so undo can put it back.
      const wip = opts?.finishWireInProgress ? state.wireInProgress : null;
      let closing: Wire | null = null;
      if (wip) {
        const last = wip.waypoints.length
          ? wip.waypoints[wip.waypoints.length - 1]
          : { x: wip.startEndpoint.x, y: wip.startEndpoint.y };
        const elbow = previewElbow(last, split.endpoint.x, split.endpoint.y);
        closing = {
          id: `wire-${generateUUID()}`,
          start: wip.startEndpoint,
          end: split.endpoint,
          waypoints: normalizeWireWaypoints(
            { x: wip.startEndpoint.x, y: wip.startEndpoint.y },
            elbow ? [...wip.waypoints, elbow] : wip.waypoints,
            { x: split.endpoint.x, y: split.endpoint.y },
          ),
          color: wip.color,
          autoRouted: false,
        };
      }

      const junction = split.junction as Component;
      get().pushCommand({
        description: 'Add wire junction',
        execute: () =>
          set((s2) => ({
            components: [...s2.components, junction],
            wires: [
              ...s2.wires.filter((w) => w.id !== original.id),
              split.wireA,
              split.wireB,
              ...(closing ? [closing] : []),
            ],
            wireInProgress: closing ? null : s2.wireInProgress,
          })),
        undo: () =>
          set((s2) => ({
            components: s2.components.filter((c) => c.id !== junction.id),
            wires: [
              ...s2.wires.filter(
                (w) =>
                  w.id !== split.wireA.id &&
                  w.id !== split.wireB.id &&
                  (!closing || w.id !== closing.id),
              ),
              original,
            ],
          })),
      });

      // The stored endpoint coords are exact by construction, but the node's
      // pinInfo only becomes readable once its element mounts — re-stamp then
      // so a later component move keeps every attached wire on the dot.
      const recalc = () => get().updateWirePositions(junction.id);
      if (typeof requestAnimationFrame === 'function') requestAnimationFrame(recalc);
      else recalc();

      return junction.id;
    },

    removeWire: (wireId) =>
      set((state) => ({
        wires: state.wires.filter((w) => w.id !== wireId),
        selectedWireId: state.selectedWireId === wireId ? null : state.selectedWireId,
      })),

    updateWire: (wireId, updates) =>
      set((state) => ({
        wires: state.wires.map((w) => (w.id === wireId ? { ...w, ...updates } : w)),
      })),

    setSelectedWire: (wireId) => set({ selectedWireId: wireId }),

    setWires: (wires) =>
      set((state) => ({
        // Ensure every wire has waypoints (backwards-compatible with saved projects)
        wires: wires.map((w) => ({ waypoints: [], ...w })),
        // The next project's w3 is another wire under the same id: a wire
        // selected on the canvas going away is not selected in the new one
        // (velxio/velxio-prod#280).
        selectedWireId: null,
        // Bulk replacement clears history for the same reason as setComponents.
        history: [],
        historyIndex: -1,
        hydrationSeq: state.hydrationSeq + 1,
      })),

    startWireCreation: (endpoint, color) =>
      set({
        wireInProgress: {
          startEndpoint: endpoint,
          waypoints: [],
          color,
          currentX: endpoint.x,
          currentY: endpoint.y,
        },
      }),

    updateWireInProgress: (x, y) =>
      set((state) => {
        const wip = state.wireInProgress;
        if (!wip) return state;

        // Live routed preview: while the wire has no user-placed waypoints,
        // route start -> cursor so the preview dodges components and other
        // wires AS THE MOUSE MOVES — the committed shape then matches what
        // the user was seeing instead of snapping on the final click.
        // Throttled: between routings the last route keeps rendering, so
        // the preview trails by at most one throttle window.
        let routedPreview = wip.routedPreview ?? null;
        let lastRouteAt = wip.lastRouteAt ?? 0;
        if (wip.waypoints.length === 0) {
          const now = Date.now();
          if (now - lastRouteAt >= 40) {
            lastRouteAt = now;
            routedPreview = routeAroundObstacles(
              { x: wip.startEndpoint.x, y: wip.startEndpoint.y },
              { x, y },
              collectComponentObstacles(state.components, [wip.startEndpoint.componentId]),
              collectWireSegments(state.wires),
            );
          }
        } else {
          routedPreview = null; // user is hand-guiding — show their path
        }

        return {
          wireInProgress: { ...wip, currentX: x, currentY: y, routedPreview, lastRouteAt },
        };
      }),

    addWireWaypoint: (x, y) =>
      set((state) => {
        if (!state.wireInProgress) return state;
        return {
          wireInProgress: {
            ...state.wireInProgress,
            waypoints: [...state.wireInProgress.waypoints, { x, y }],
          },
        };
      }),

    setWireInProgressColor: (color) =>
      set((state) => {
        if (!state.wireInProgress) return state;
        return { wireInProgress: { ...state.wireInProgress, color } };
      }),

    finishWireCreation: (endpoint) => {
      const state = get();
      if (!state.wireInProgress) return null;
      const { startEndpoint, waypoints, color } = state.wireInProgress;
      if (isSamePin(startEndpoint, endpoint)) return null;

      // Finish wire: auto-detect color from pin name
      const finalColor = color === DEFAULT_WIRE_COLOR ? autoWireColor(endpoint.pinName) : color;

      // First-time auto-routing: a direct pin-to-pin wire (no user-placed
      // waypoints) gets routed around other components AND clear of the
      // wires already on the canvas. The wire is marked `autoRouted`, so
      // the post-move pass keeps it clean when parts move; the moment the
      // user drags a segment the flag is cleared and the shape is theirs.
      let routed: { x: number; y: number }[] | null = null;
      if (waypoints.length === 0) {
        routed = routeAroundObstacles(
          { x: startEndpoint.x, y: startEndpoint.y },
          { x: endpoint.x, y: endpoint.y },
          collectComponentObstacles(state.components, [
            startEndpoint.componentId,
            endpoint.componentId,
          ]),
          collectWireSegments(state.wires),
        );
      }

      // Materialise the elbow of the final leg exactly as the live preview
      // drew it (longer axis first). Without this the committed wire falls
      // back to the implicit horizontal-first corner and visibly changes
      // shape the instant the user clicks the destination pin.
      const last = waypoints.length
        ? waypoints[waypoints.length - 1]
        : { x: startEndpoint.x, y: startEndpoint.y };
      const elbow = previewElbow(last, endpoint.x, endpoint.y);

      const newWire: Wire = {
        id: `wire-${Date.now()}`,
        start: startEndpoint,
        end: endpoint,
        waypoints: normalizeWireWaypoints(
          { x: startEndpoint.x, y: startEndpoint.y },
          routed ?? (elbow ? [...waypoints, elbow] : waypoints),
          { x: endpoint.x, y: endpoint.y },
        ),
        color: finalColor,
        // System-owned shape only when the user placed no waypoints —
        // guided wires are hand-authored from birth.
        autoRouted: waypoints.length === 0,
      };
      routedFrom.set(newWire.id, endsKey(newWire));
      set((state) => ({ wires: [...state.wires, newWire], wireInProgress: null }));
      return newWire;
    },

    cancelWireCreation: () => set({ wireInProgress: null }),

    updateWirePositions: (componentId) => {
      set((state) => {
        const component = state.components.find((c) => c.id === componentId);
        // Check if this componentId matches a board id
        const board = state.boards.find((b) => b.id === componentId);
        // Components have a DynamicComponent wrapper with border:2px +
        // padding:4px on EVERY side → inner element sits at (+6, +6)
        // from the wrapper top-left. Earlier code used (+4, +6) — the
        // 2 px X bias rotated visibly with the component and looked
        // like wires came off the pins when rotated. Boards are
        // rendered directly without that wrapper, so no offset.
        const compX = component ? component.x + 6 : board ? board.x : state.boardPosition.x;
        const compY = component ? component.y + 6 : board ? board.y : state.boardPosition.y;
        // Components carry their angle in properties.rotation; boards in
        // board.rotation, turning about their footprint (no wrapper).
        const rotation = component
          ? Number(component.properties?.rotation) || 0
          : board
            ? normalizeRotation(board.rotation)
            : 0;
        const pivot = !component && board ? boardSize(board.boardKind) : undefined;
        // A board seated on a breadboard is drawn scaled about the same centre.
        const scale = !component && board ? normalizeScale(board.scale) : 1;

        const updatedWires = state.wires.map((wire) => {
          const updated = { ...wire };
          if (wire.start.componentId === componentId) {
            const pos = calculatePinPosition(
              componentId,
              wire.start.pinName,
              compX,
              compY,
              rotation,
              pivot,
              scale,
            );
            if (pos) updated.start = { ...wire.start, x: pos.x, y: pos.y };
          }
          if (wire.end.componentId === componentId) {
            const pos = calculatePinPosition(
              componentId,
              wire.end.pinName,
              compX,
              compY,
              rotation,
              pivot,
              scale,
            );
            if (pos) updated.end = { ...wire.end, x: pos.x, y: pos.y };
          }
          return updated;
        });
        return { wires: updatedWires };
      });
    },

    zOrders: {},
    zTop: 0,
    raiseItem: (id: string) => {
      const s = get();
      // Already on top: re-raising would only churn renders.
      if (s.zOrders[id] === s.zTop && s.zTop > 0) return;
      // A board plugged into a socket sits ON it, so it must keep painting
      // above — raising the socket alone buried its own seated board, and a
      // buried board cannot be grabbed to unplug it.
      const seatedOnIt = s.components.some((c) => c.id === id)
        ? s.boards.filter((b) =>
            isBoardSeated(
              b.id,
              b.boardKind,
              b.x,
              b.y,
              s.components.filter((c) => c.id === id),
            ),
          )
        : [];
      let top = s.zTop;
      const zOrders = { ...s.zOrders, [id]: ++top };
      for (const b of seatedOnIt) zOrders[b.id] = ++top;
      set({ zTop: top, zOrders });
    },

    recalculateAllWirePositions: () => {
      const state = get();
      // Wires whose two ends sit on a pin that is actually in the DOM. A
      // part that has not mounted yet resolves to its corner, and routing
      // hundreds of wires between corners (all overlapping each other) is
      // what froze a 452-wire project on load for good on a slower machine:
      // loadProjectState runs this on the next frame, before the parts
      // render. Those wires keep their stored shape until the pass that
      // runs once their part mounts.
      const pinned = new Set<string>();
      const updatedWires = state.wires.map((wire) => {
        const updated = { ...wire };

        // Resolve start — components have wrapper offset (6,6) on
        // both axes (padding:4 + border:2). Boards have no wrapper.
        const startComp = state.components.find((c) => c.id === wire.start.componentId);
        const startBoard = state.boards.find((b) => b.id === wire.start.componentId);
        const startX = startComp
          ? startComp.x + 6
          : startBoard
            ? startBoard.x
            : state.boardPosition.x;
        const startY = startComp
          ? startComp.y + 6
          : startBoard
            ? startBoard.y
            : state.boardPosition.y;
        const startRotation = startComp
          ? Number(startComp.properties?.rotation) || 0
          : startBoard
            ? normalizeRotation(startBoard.rotation)
            : 0;
        const startPos = calculatePinPosition(
          wire.start.componentId,
          wire.start.pinName,
          startX,
          startY,
          startRotation,
          !startComp && startBoard ? boardSize(startBoard.boardKind) : undefined,
          !startComp && startBoard ? normalizeScale(startBoard.scale) : 1,
        );
        updated.start = startPos
          ? { ...wire.start, x: startPos.x, y: startPos.y }
          : { ...wire.start, x: startX, y: startY };

        // Resolve end — same (6,6) wrapper offset as start above.
        const endComp = state.components.find((c) => c.id === wire.end.componentId);
        const endBoard = state.boards.find((b) => b.id === wire.end.componentId);
        const endX = endComp ? endComp.x + 6 : endBoard ? endBoard.x : state.boardPosition.x;
        const endY = endComp ? endComp.y + 6 : endBoard ? endBoard.y : state.boardPosition.y;
        const endRotation = endComp
          ? Number(endComp.properties?.rotation) || 0
          : endBoard
            ? normalizeRotation(endBoard.rotation)
            : 0;
        const endPos = calculatePinPosition(
          wire.end.componentId,
          wire.end.pinName,
          endX,
          endY,
          endRotation,
          !endComp && endBoard ? boardSize(endBoard.boardKind) : undefined,
          !endComp && endBoard ? normalizeScale(endBoard.scale) : 1,
        );
        updated.end = endPos
          ? { ...wire.end, x: endPos.x, y: endPos.y }
          : { ...wire.end, x: endX, y: endY };
        if (startPos && endPos) pinned.add(wire.id);

        return updated;
      });

      // ── Re-route system-owned wires ──────────────────────────────────
      // Endpoints just moved (component drag, agent batch, mount settle):
      // waypoints stored earlier may now cross parts or ride other wires.
      // Re-route every `autoRouted` wire; hand-authored wires keep their
      // shape untouched, exactly where the user left them.
      //
      // This runs at drag END and on settle timers — never per drag frame
      // (updateWirePositions handles those and does not route).
      //
      // Sequential on purpose: each wire sees the already-re-routed shapes
      // of the ones before it, which is what lays parallel runs out as a
      // tidy side-by-side bus instead of a shuffle of overlaps.
      //
      // ONLY those, plus the hand-authored wires: never the stale shape a
      // later auto-routed wire still carries from the previous pass. With
      // those in, a pass routed against the leftovers of the pass before it,
      // so the same project came out in a different shape depending on how
      // many passes had run (on a slow network a pass ran before the parts
      // were measured, and its leftovers bent the final routes). Without
      // them a pass depends only on the endpoints and the parts, and running
      // it again changes nothing.
      if (updatedWires.some((w) => w.autoRouted && !w.bb)) {
        const rectsById = collectComponentRects(state.components);
        const key = JSON.stringify([
          updatedWires.map((w) => [w.id, w.start.x, w.start.y, w.end.x, w.end.y, pinned.has(w.id)]),
          rectsById.map(({ id, rect }) => [id, rect.x, rect.y, rect.w, rect.h]),
        ]);
        if (lastRouted && lastRouted.wires === state.wires && lastRouted.key === key) return;
        const kept = new Set<string>();
        for (const w of updatedWires) {
          const basis = routedFrom.get(w.id);
          if (basis === ADOPT_ENDS && pinned.has(w.id)) routedFrom.set(w.id, endsKey(w));
          if (basis === ADOPT_ENDS || basis === endsKey(w)) kept.add(w.id);
        }
        // Every pin of a part, where the canvas draws it: the router keeps
        // off the pins of the parts at a wire's ends but the one it leaves
        // from (velxio/velxio-prod#292). Read once per part per pass.
        const pinsById = new Map<string, Array<{ x: number; y: number }>>();
        const pinsOf = (id: string | undefined): Array<{ x: number; y: number }> => {
          if (!id || typeof document === 'undefined') return [];
          const held = pinsById.get(id);
          if (held) return held;
          const pins: Array<{ x: number; y: number }> = [];
          const comp = state.components.find((c) => c.id === id);
          const info = comp ? readPinInfo(document.getElementById(id)) : undefined;
          if (comp && info) {
            const rotation = Number(comp.properties?.rotation) || 0;
            for (const pin of info) {
              const pos = calculatePinPosition(id, pin.name, comp.x + 6, comp.y + 6, rotation);
              if (pos) pins.push(pos);
            }
          }
          pinsById.set(id, pins);
          return pins;
        };
        for (let i = 0; i < updatedWires.length; i++) {
          const wire = updatedWires[i];
          if (!wire.autoRouted || wire.bb || !pinned.has(wire.id) || kept.has(wire.id)) continue;
          // The parts at the wire's own ends are obstacles too: the router
          // carves an exit from the pin through its box and keeps the rest
          // of the body blocked. Left out, routes ran along a resistor over
          // its bands and across a meter's face (velxio/velxio-prod#268).
          const rects = rectsById.map((r) => r.rect);
          const start = { x: wire.start.x, y: wire.start.y };
          const end = { x: wire.end.x, y: wire.end.y };
          const routed = routeAroundObstacles(
            start,
            end,
            rects,
            collectWireSegments(
              updatedWires.filter(
                (w, j) => pinned.has(w.id) && (j < i || !w.autoRouted || kept.has(w.id)),
              ),
              wire.id,
            ),
            {
              keepOut: endpointKeepOut(
                [...pinsOf(wire.start.componentId), ...pinsOf(wire.end.componentId)],
                start,
                end,
              ),
              endParts: rectsById
                .filter((r) => r.id === wire.start.componentId || r.id === wire.end.componentId)
                .map((r) => r.rect),
            },
          );
          // routed === null means the PREVIEW elbow (longer-axis-first) is
          // clear — so that exact elbow must be materialised. Storing []
          // instead renders the implicit horizontal-first corner, a
          // DIFFERENT elbow the router never checked: three agent wires
          // shipped crossing a display that way while their checked route
          // was clean.
          const elbow =
            routed === null
              ? previewElbow({ x: wire.start.x, y: wire.start.y }, wire.end.x, wire.end.y)
              : null;
          updatedWires[i] = {
            ...wire,
            waypoints: normalizeWireWaypoints(
              { x: wire.start.x, y: wire.start.y },
              routed ?? (elbow ? [elbow] : []),
              { x: wire.end.x, y: wire.end.y },
            ),
          };
          routedFrom.set(wire.id, endsKey(updatedWires[i]));
        }
        lastRouted = { wires: updatedWires, key };
      }

      set({ wires: updatedWires });
    },

    // ── Undo/redo ──────────────────────────────────────────────────────────
    history: [],
    historyIndex: -1,

    pushCommand: (cmd, opts) => {
      const applyNow = opts?.applyNow ?? true;
      if (applyNow) cmd.execute();
      set((state) => {
        // Truncate the redo branch — once you push a new command, the
        // entries you'd previously redone are abandoned.
        const truncated = state.history.slice(0, state.historyIndex + 1);
        let next = [...truncated, cmd];
        let nextIdx = next.length - 1;
        // Cap at HISTORY_MAX. When over, drop the oldest entry and shift
        // the index down so it still points at the just-pushed command.
        if (next.length > HISTORY_MAX) {
          const overflow = next.length - HISTORY_MAX;
          next = next.slice(overflow);
          nextIdx = next.length - 1;
        }
        return { history: next, historyIndex: nextIdx };
      });
    },

    undo: () => {
      const state = get();
      if (state.historyIndex < 0) return;
      const cmd = state.history[state.historyIndex];
      try {
        cmd.undo();
      } catch (err) {
        // A failing undo would otherwise leave the index pointing at a
        // half-applied command. Bail out cleanly.
        // eslint-disable-next-line no-console
        console.error('[history] undo failed:', cmd.description, err);
        return;
      }
      set({ historyIndex: state.historyIndex - 1 });
    },

    redo: () => {
      const state = get();
      if (state.historyIndex >= state.history.length - 1) return;
      const cmd = state.history[state.historyIndex + 1];
      try {
        cmd.execute();
      } catch (err) {
        // eslint-disable-next-line no-console
        console.error('[history] redo failed:', cmd.description, err);
        return;
      }
      set({ historyIndex: state.historyIndex + 1 });
    },

    canUndo: () => get().historyIndex >= 0,
    canRedo: () => {
      const s = get();
      return s.historyIndex < s.history.length - 1;
    },

    clearHistory: () => set({ history: [], historyIndex: -1 }),

    // ── Recorded canvas actions ────────────────────────────────────────────
    // Each `record*` builds a CanvasCommand that captures both directions
    // and pushes it. Naming intent: the user has *committed* a change
    // (drag-end, click finalised, agent tool execute) — distinct from the
    // raw mutators above which can be called per-frame during a drag.

    recordAddComponent: (component) => {
      get().pushCommand({
        description: `Add ${component.metadataId}`,
        execute: () => set((s) => ({ components: [...s.components, component] })),
        undo: () => {
          set((s) => ({
            components: s.components.filter((c) => c.id !== component.id),
            // Mirror the cascade in removeComponent so a redo→undo round
            // trip of an add-then-wired pair stays consistent.
            wires: s.wires.filter(
              (w) => w.start.componentId !== component.id && w.end.componentId !== component.id,
            ),
          }));
          // Boards plugged into it since come off (their seat wires went
          // with the cascade above): no board stays shrunk over nothing.
          unseatBoardsOn(component.id);
        },
      });
    },

    recordRemoveComponent: (id) => {
      const removed = get().components.find((c) => c.id === id);
      if (!removed) return;
      // What a removal takes with it, read from the PRESENT state each time
      // the command runs (the first time and every redo): board seats are not
      // in history, so between an undo and a redo a board can have been
      // seated on this breadboard, or moved to another one.
      type SeatSnapshot = {
        id: string;
        scale: number | undefined;
        seatedOn: string | undefined;
        x: number;
        y: number;
        rotation: number;
      };
      let removedWires: Wire[] = [];
      let seatedBoards: SeatSnapshot[] = [];
      // A burnt part leaves the burnt set with it (a part placed later under
      // the same id is a new one, as in removeComponent), and undo gives the
      // same part back still burnt.
      let wasBurnt = false;
      get().pushCommand({
        description: `Remove ${removed.metadataId}`,
        execute: () => {
          const now = get();
          wasBurnt = now.burntComponents.has(id);
          // Capture wires that will be cascaded too — undo must restore both
          // the component AND its wires together.
          removedWires = now.wires.filter(
            (w) => w.start.componentId === id || w.end.componentId === id,
          );
          // Boards plugged into a removed breadboard: undo gives back their
          // seat (scale + seatedOn) together with the seat wires above.
          seatedBoards = now.boards
            .filter((b) => b.seatedOn === id)
            .map((b) => ({
              id: b.id,
              scale: b.scale,
              seatedOn: b.seatedOn,
              x: b.x,
              y: b.y,
              rotation: normalizeRotation(b.rotation),
            }));
          set((s) => ({
            components: s.components.filter((c) => c.id !== id),
            wires: s.wires.filter((w) => w.start.componentId !== id && w.end.componentId !== id),
            ...(wasBurnt
              ? { burntComponents: new Set([...s.burntComponents].filter((b) => b !== id)) }
              : {}),
            ...(seatedBoards.length > 0
              ? {
                  boards: s.boards.map((b) =>
                    b.seatedOn === id ? { ...b, scale: undefined, seatedOn: undefined } : b,
                  ),
                }
              : {}),
          }));
        },
        undo: () => {
          // A board may have moved on since the removal: give a seat back
          // only to a board that still exists, is unseated, and sits exactly
          // where it was. Any other board keeps its present state, and its
          // old seat wires stay out (they would short it to holes it no
          // longer covers).
          const now = get().boards;
          const restorable = new Set(
            seatedBoards
              .filter((x) => {
                const b = now.find((nb) => nb.id === x.id);
                return (
                  !!b &&
                  !b.seatedOn &&
                  b.x === x.x &&
                  b.y === x.y &&
                  normalizeRotation(b.rotation) === x.rotation
                );
              })
              .map((x) => x.id),
          );
          const dropped = new Set(
            seatedBoards.filter((x) => !restorable.has(x.id)).map((x) => x.id),
          );
          const wiresBack = removedWires.filter(
            (w) =>
              !(
                w.bb &&
                (dropped.has(w.start.componentId) || dropped.has(w.end.componentId))
              ),
          );
          set((s) => ({
            components: [...s.components, removed],
            wires: [...s.wires, ...wiresBack],
            ...(wasBurnt ? { burntComponents: new Set(s.burntComponents).add(id) } : {}),
            ...(restorable.size > 0
              ? {
                  boards: s.boards.map((b) => {
                    const seat = seatedBoards.find((x) => x.id === b.id);
                    return seat && restorable.has(b.id)
                      ? { ...b, scale: seat.scale, seatedOn: seat.seatedOn }
                      : b;
                  }),
                }
              : {}),
          }));
          for (const b of seatedBoards.filter((x) => restorable.has(x.id))) {
            const recalcBoard = () => get().updateWirePositions(b.id);
            if (typeof requestAnimationFrame === 'function') requestAnimationFrame(recalcBoard);
            else recalcBoard();
          }
          // Recalc this part's wire endpoints once it re-mounts. Without this
          // a rotated component restored via Ctrl+Z keeps the unrotated wire
          // coords captured at delete time, so its wires sit off the pins
          // until the user rotates again (issue #232). rAF waits for the DOM
          // node so calculatePinPosition can read the wrapper geometry.
          const recalc = () => get().updateWirePositions(id);
          if (typeof requestAnimationFrame === 'function') requestAnimationFrame(recalc);
          else recalc();
        },
      });
    },

    recordMove: (id, from, to) => {
      // The state is already at `to` (caller mutated during drag). We push
      // applyNow:false so we don't redundantly re-apply on first push;
      // execute()/undo() are only invoked on future redo/undo.
      get().pushCommand(
        {
          description: 'Move component',
          // A breadboard goes through updateComponent, which carries what is
          // plugged into it (parts by their seat wires, boards by seatedOn);
          // writing its x/y alone left a seated board behind, still wired to
          // holes that had moved away.
          execute: () => {
            if (isBreadboard(get().components.find((c) => c.id === id)?.metadataId ?? '')) {
              get().updateComponent(id, { x: to.x, y: to.y });
              return;
            }
            set((s) => ({
              components: s.components.map((c) => (c.id === id ? { ...c, x: to.x, y: to.y } : c)),
            }));
            get().updateWirePositions(id);
          },
          undo: () => {
            if (isBreadboard(get().components.find((c) => c.id === id)?.metadataId ?? '')) {
              get().updateComponent(id, { x: from.x, y: from.y });
              return;
            }
            set((s) => ({
              components: s.components.map((c) =>
                c.id === id ? { ...c, x: from.x, y: from.y } : c,
              ),
            }));
            get().updateWirePositions(id);
          },
        },
        { applyNow: false },
      );
    },

    recordRotate: (id, prevRotation, nextRotation) => {
      get().pushCommand(
        {
          description: 'Rotate component',
          execute: () => {
            set((s) => ({
              components: s.components.map((c) =>
                c.id === id ? { ...c, properties: { ...c.properties, rotation: nextRotation } } : c,
              ),
            }));
            // Wires must follow the part on undo / redo too, otherwise a
            // Ctrl+Z after a rotate would re-show the post-rotation pin
            // positions against the now-restored unrotated component.
            get().updateWirePositions(id);
            // A turned breadboard cannot hold a board.
            if (normalizeRotation(nextRotation) !== 0) unseatBoardsOn(id);
          },
          undo: () => {
            set((s) => ({
              components: s.components.map((c) =>
                c.id === id ? { ...c, properties: { ...c.properties, rotation: prevRotation } } : c,
              ),
            }));
            get().updateWirePositions(id);
            if (normalizeRotation(prevRotation) !== 0) unseatBoardsOn(id);
          },
        },
        { applyNow: false },
      );
    },

    recordSetProperty: (id, key, prevValue, nextValue) => {
      get().pushCommand(
        {
          description: `Change ${key}`,
          execute: () =>
            set((s) => ({
              components: s.components.map((c) =>
                c.id === id ? { ...c, properties: { ...c.properties, [key]: nextValue } } : c,
              ),
            })),
          undo: () =>
            set((s) => ({
              components: s.components.map((c) =>
                c.id === id ? { ...c, properties: { ...c.properties, [key]: prevValue } } : c,
              ),
            })),
        },
        { applyNow: false },
      );
    },

    recordAddWire: (wire) => {
      get().pushCommand({
        description: 'Add wire',
        execute: () => set((s) => ({ wires: [...s.wires, wire] })),
        undo: () =>
          set((s) => ({
            wires: s.wires.filter((w) => w.id !== wire.id),
            selectedWireId: s.selectedWireId === wire.id ? null : s.selectedWireId,
          })),
      });
    },

    recordRemoveWire: (wireId) => {
      const removed = get().wires.find((w) => w.id === wireId);
      if (!removed) return;
      get().pushCommand({
        description: 'Remove wire',
        execute: () =>
          set((s) => ({
            wires: s.wires.filter((w) => w.id !== wireId),
            selectedWireId: s.selectedWireId === wireId ? null : s.selectedWireId,
          })),
        undo: () => set((s) => ({ wires: [...s.wires, removed] })),
      });
    },

    recordUpdateWire: (wireId, prev, next, description = 'Update wire') => {
      // applyNow defaults to true: both callers (the wire color palette and the
      // wire right-click menu) pass the new value and expect it applied — they
      // do NOT pre-apply via the raw updateWire mutator. The old `applyNow:false`
      // recorded the change for undo but never executed it, so changing a wire
      // colour from the UI was a silent no-op (only the keyboard shortcut, which
      // calls updateWire directly, actually worked).
      get().pushCommand({
        description,
        execute: () =>
          set((s) => ({
            wires: s.wires.map((w) => (w.id === wireId ? { ...w, ...next } : w)),
          })),
        undo: () =>
          set((s) => ({
            wires: s.wires.map((w) => (w.id === wireId ? { ...w, ...prev } : w)),
          })),
      });
    },

    toggleSerialMonitor: () => set((s) => ({ serialMonitorOpen: !s.serialMonitorOpen })),

    serialWrite: (text: string) => {
      const { activeBoardId } = get();
      const boardId = activeBoardId ?? INITIAL_BOARD_ID;
      const board = get().boards.find((b) => b.id === boardId);
      if (!board) return;

      // The wire runs both ways: a terminal transmitting at the wrong rate hands the
      // board corrupted bytes, which is why a mismatched echo example echoes garbage
      // back. Hardware monitors returned above — those bytes cross a real wire.
      // Encoded ONCE here, so every board kind receives the same bytes a real terminal
      // would put on the line (and the wire model corrupts bytes, never code points).
      const bytes = applySerialWireTransmit(boardId, new TextEncoder().encode(text));
      if (isPiBoardKind(board.boardKind)) {
        const bridge = getBoardBridge(boardId);
        if (bridge) {
          for (const byte of bytes) bridge.sendSerialByte(byte);
        }
      } else if (isEsp32Kind(board.boardKind)) {
        const esp32Bridge = getEsp32Bridge(boardId);
        if (esp32Bridge) {
          esp32Bridge.sendSerialBytes(Array.from(bytes));
        }
      } else {
        let latin1 = '';
        for (const byte of bytes) latin1 += String.fromCharCode(byte);
        getBoardSimulator(boardId)?.serialWrite(latin1);
      }
    },

    clearSerialOutput: () => {
      const { activeBoardId } = get();
      const boardId = activeBoardId ?? INITIAL_BOARD_ID;
      flushSerial();
      set((s) => ({
        serialOutput: '',
        boards: s.boards.map((b) => (b.id === boardId ? { ...b, serialOutput: '' } : b)),
      }));
    },

    setBoardSerialLink: (boardId: string, link: SerialLink | null) => {
      set((s) => {
        const prev = s.boards.find((b) => b.id === boardId)?.serialLink;
        // Same line, same object graph: a re-render per decoded byte is not free.
        if (
          (prev ?? null) === null
            ? link === null
            : link !== null &&
              prev!.baud === link.baud &&
              prev!.source === link.source &&
              prev!.dataBits === link.dataBits &&
              prev!.parity === link.parity &&
              prev!.stopBits === link.stopBits
        ) {
          return {};
        }
        const boards = s.boards.map((b) =>
          b.id === boardId
            ? { ...b, serialLink: link ?? undefined, serialBaudRate: nominalBaud(link?.baud ?? 0) }
            : b,
        );
        const isActive = s.activeBoardId === boardId;
        return { boards, ...(isActive ? { serialBaudRate: nominalBaud(link?.baud ?? 0) } : {}) };
      });
    },

    serialWriteToBoard: (boardId: string, text: string) => {
      const board = get().boards.find((b) => b.id === boardId);
      if (!board) return;
      // A connected hardware serial monitor (pro overlay) takes the input
      // instead of the board's simulator.
      const hardwareTx = getSerialTxInterceptor(boardId);
      if (hardwareTx) {
        hardwareTx(text);
        return;
      }
      if (isPiBoardKind(board.boardKind)) {
        const bridge = getBoardBridge(boardId);
        if (bridge) {
          for (let i = 0; i < text.length; i++) {
            bridge.sendSerialByte(text.charCodeAt(i));
          }
        }
      } else if (isEsp32Kind(board.boardKind)) {
        const esp32Bridge = getEsp32Bridge(boardId);
        if (esp32Bridge) {
          esp32Bridge.sendSerialBytes(Array.from(new TextEncoder().encode(text)));
        }
      } else {
        getBoardSimulator(boardId)?.serialWrite(text);
      }
    },

    clearBoardSerialOutput: (boardId: string) => {
      const isActive = get().activeBoardId === boardId;
      flushSerial();
      set((s) => ({
        ...(isActive ? { serialOutput: '' } : {}),
        boards: s.boards.map((b) => (b.id === boardId ? { ...b, serialOutput: '' } : b)),
      }));
    },
  };
});

// ── Sensor project value edited in the property dialog ─────────────────────
/**
 * A component's properties as the PROJECT has them: a live value a running
 * sensor mirrored into properties (the NTC's temperature, for the SPICE
 * netlist) is shown as the project value it replaced. What the property dialog
 * displays, so a slider dragged during the run never reads as a project edit.
 */
export function projectComponentProperties(componentId: string): Record<string, unknown> | undefined {
  const comp = useSimulatorStore.getState().components.find((c) => c.id === componentId);
  return comp ? withoutLiveSensorValues(comp) : undefined;
}

/**
 * The property dialog just wrote a sensor's PROJECT value (the caller did the
 * updateComponent, with its undo record). That value is the project value from
 * now on, even when it equals the live one the panel had put there, so Reset
 * brings the part back to exactly it. While the part is attached it also gets
 * the value at once, as a project value and not a live move: the running
 * firmware reads it, and the part's mirror of it is not taken for a live
 * write. The open sensor panel remounts on the new value.
 *
 * Only `controlKey` is delivered: other controls keep whatever the panel is
 * driving them with. A part that is not attached reads the value from its
 * element when it attaches.
 */
export function commitSensorProjectValue(componentId: string, controlKey: string): void {
  const st = useSimulatorStore.getState();
  const comp = st.components.find((c) => c.id === componentId);
  const def = comp ? getSensorControlForComponent(comp) : undefined;
  if (!comp || !def) return;
  const ctrl = def.controls.find((c) => c.type === 'slider' && c.key === controlKey);
  if (!ctrl || ctrl.type !== 'slider') return;
  liveSensorProperties.get(componentId)?.delete(ctrl.propertyKey ?? ctrl.key);
  if (!getSensorUpdate(componentId)) return;
  const value = projectSensorValues(comp, def)[controlKey];
  if (value === undefined) return;
  replayProjectSensorValues(componentId, { [controlKey]: value });
  useSimulatorStore.setState((s) => ({ sensorResetNonce: s.sensorResetNonce + 1 }));
}

/**
 * A sensor part just attached: hand it the values the PROJECT sets for it,
 * and the control definition's default for every value the project leaves
 * unset, so it starts from exactly what the panel and the property dialog
 * show whether or not its attach reads them off the element. The control
 * default is the one source of a sensor's starting value: a part that kept a
 * literal of its own used to start somewhere else (an unset BMP280 read 25 C
 * while the panel and the dialog said 24) until the panel opened or Reset
 * replayed the full set, which is what this now does on every Run. The
 * panel's cache is not touched, so its first open still replays the full
 * project set. A replay, so nothing the part mirrors back is taken for a live
 * edit. Chip parts are left alone (a custom chip, or a catalog part that runs
 * a chip model, see customChips/chipBackedParts): they read properties.attrs
 * themselves, once their module loads, and their attribute defaults come from
 * chip.json or the part's registration.
 */
export function replayProjectSensorValuesOnAttach(componentId: string): void {
  if (!getSensorUpdate(componentId)) return;
  const comp = useSimulatorStore.getState().components.find((c) => c.id === componentId);
  if (!comp || isChipPart(comp.metadataId)) return;
  const def = getSensorControlForComponent(comp);
  if (!def) return;
  const all = projectSensorValues(comp, def);
  const set: Record<string, number | boolean> = {};
  for (const ctrl of def.controls) {
    if (ctrl.type !== 'slider') continue;
    if (all[ctrl.key] !== undefined) set[ctrl.key] = all[ctrl.key];
  }
  if (Object.keys(set).length > 0) replayProjectSensorValues(componentId, set, { cache: false });
}

// ── Helper: get the active board instance (convenience for consumers) ─────
export function getActiveBoard(): BoardInstance | null {
  const { boards, activeBoardId } = useSimulatorStore.getState();
  return boards.find((b) => b.id === activeBoardId) ?? null;
}

// ── Cross-board interconnect wiring ────────────────────────────────────────
//
// The Interconnect router subscribes to wire and board changes to propagate
// digital pin transitions and UART bytes between boards. We register the
// runtime accessors once, bind the initial board, and watch for store
// mutations.

setInterconnectRuntime({
  getBoardSimulator: (id: string) => simulatorMap.get(id),
  getBoardPinManager: (id: string) => pinManagerMap.get(id),
  getBoardBridge: (id: string) => bridgeMap.get(id),
  getEsp32Bridge: (id: string) => esp32BridgeMap.get(id),
  getStm32Bridge: (id: string) => stm32BridgeMap.get(id),
  getChipNetState: () => {
    const s = useSimulatorStore.getState();
    return { wires: s.wires, components: s.components, boards: s.boards };
  },
});

// Bind the initial Arduino Uno that ships with the store.
icBindBoard(INITIAL_BOARD_ID, 'arduino-uno');
icUpdateWires(useSimulatorStore.getState().wires);

// React to a change of the circuit from any source (drag, import, setState,
// ...). A breadboard is one of its parts, and may come after the wires on it.
let lastWiresRef: readonly Wire[] = useSimulatorStore.getState().wires;
let lastBoardsRef: readonly BoardInstance[] = useSimulatorStore.getState().boards;
let lastPartsRef: unknown = useSimulatorStore.getState().components;
useSimulatorStore.subscribe((state) => {
  const wiresChanged = state.wires !== lastWiresRef;
  const boardsChanged = state.boards !== lastBoardsRef;
  const partsChanged = state.components !== lastPartsRef;
  if (boardsChanged) {
    lastBoardsRef = state.boards;
    // Bind any boards that appeared in state but not yet in interconnect
    // (covers paths that bypass addBoard, e.g. import-from-zip, hot reload).
    for (const b of state.boards) icBindBoard(b.id, b.boardKind);
  }
  if (wiresChanged || boardsChanged || partsChanged) {
    lastWiresRef = state.wires;
    lastPartsRef = state.components;
    icUpdateWires(state.wires);
  }
});

// ── Bus fabric (project board-buses-2026-09) ────────────────────────────────
// The fabric reads the circuit from the store and recomputes which bus every
// device sits on whenever the wiring, the parts or the boards change. Changes
// are coalesced into one recompute per task: a drag emits dozens of updates.
busRegistry.setResolver(
  createStoreNetResolver(
    () => useSimulatorStore.getState(),
    (boardId) => ({ pins: getBoardPinManager(boardId) ?? null, sim: getBoardSimulator(boardId) ?? null }),
  ),
);
{
  let lastWires = useSimulatorStore.getState().wires;
  let lastBoards = useSimulatorStore.getState().boards;
  let lastComponents = useSimulatorStore.getState().components;
  let pending = false;
  useSimulatorStore.subscribe((state) => {
    if (
      state.wires === lastWires &&
      state.boards === lastBoards &&
      state.components === lastComponents
    ) {
      return;
    }
    lastWires = state.wires;
    lastBoards = state.boards;
    lastComponents = state.components;
    if (pending) return;
    pending = true;
    queueMicrotask(() => {
      pending = false;
      busRegistry.netlistChanged();
    });
  });
}
// A board whose firmware runs in a backend worker has to tell it who is on
// its SPI bus, and again whenever that changes (project board-buses-2026-09,
// F4). One listener for the page, resolved through the simulator map, because
// a shim is rebuilt whenever the bridge behind it is and a subscription taken
// by each one would outlive every one of them.
busRegistry.onSpiMapChange((boardId) => {
  const sim = simulatorMap.get(boardId) as { pushBusMap?: () => void } | undefined;
  sim?.pushBusMap?.();
});
// The same for I2C (F5): a target placed, moved or gone, and a wire edited
// mid-run, reach a QEMU board's worker as a new I2C half of its map. The
// registry coalesces the calls to one per board and task; the shim sends only
// when the published list really changed. A board with no worker has no
// pushI2cMap, and the Pi publishes its own topology on its bus tick.
busRegistry.onI2cMapChange((boardId) => {
  const sim = simulatorMap.get(boardId) as { pushI2cMap?: () => void } | undefined;
  sim?.pushI2cMap?.();
});
// And for UART (F6): an endpoint placed, moved or gone, or a controller
// rerouted, reaches a QEMU board's worker as a new UART half of its map. A
// board with no worker has no pushUartMap.
busRegistry.onUartMapChange((boardId) => {
  const sim = simulatorMap.get(boardId) as { pushUartMap?: () => void } | undefined;
  sim?.pushUartMap?.();
});
// Between maps, a hosted responder's live inputs (a finger, a slider, the
// circuit solve) go to the same host on their own, keyed by owner. A board
// running in this tab has no pushBusAttrs: its devices read those inputs
// directly.
busRegistry.onSpiAttrsChange((boardId, owner, attrs) => {
  const sim = simulatorMap.get(boardId) as
    | { pushBusAttrs?: (o: string, a: Record<string, number>) => void }
    | undefined;
  sim?.pushBusAttrs?.(owner, attrs);
});
busRegistry.onDiagnostic((d) => {
  const st = useSimulatorStore.getState();
  appendSimulatorNote(d.boardId ?? st.activeBoardId ?? INITIAL_BOARD_ID, d.message);
});
