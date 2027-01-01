/**
 * Bus fabric contracts (project board-buses-2026-09, DESIGN sections 3 and 4).
 *
 * Three roles, one contract each:
 *  - a CONTROLLER PORT is the engine's face: one per serial peripheral of the
 *    SoC, created once per board and re-bound by its adapter whenever the
 *    engine rebuilds the SoC (reset, Stop/Run, firmware reload, engine swap);
 *  - a DEVICE is anything that talks on a bus: canvas parts, the board's own
 *    peripherals, custom chips, the software-bus decoders;
 *  - the FABRIC sits between them, decides membership from the circuit's nets
 *    and arbitrates like the wire does (chip select, address, line).
 *
 * Nothing here knows a simulator object. A device never touches an engine
 * hook, and an engine never sees a device, so neither can depend on the order
 * the other one attached in.
 */

import type { BusKind } from './pinFunctions';
import type { SpiBus } from './spiBus';
import type { UartFrameErrors } from './uartFrame';
import type { BoardPinHost } from '../customChips/busNets';
import type { PinLine } from '../pinLines';

// ── Pins ────────────────────────────────────────────────────────────────────

/** A pin of a canvas component, resolved through the circuit's nets. */
export interface ComponentPinRef {
  kind: 'component';
  componentId: string;
  pinName: string;
}

/** A pin of a board directly: a board's own peripheral (the M5Stack LCD). */
export interface BoardPinRef {
  kind: 'board';
  boardId: string;
  pin: number;
}

export type PinRef = ComponentPinRef | BoardPinRef;

/**
 * Where a device pin lands once the nets are walked.
 *  - board: a GPIO of `boardId` (a PinManager key, >= 0);
 *  - chip: a synthetic chip-net key (a custom chip drives it, not a board);
 *  - rail: tied to ground or to a supply;
 *  - floating: wired to nothing that drives it (or not wired at all).
 */
export type ResolvedPin =
  | { kind: 'board'; boardId: string; pin: number }
  | { kind: 'chip'; boardId: string | null; pin: number }
  | { kind: 'rail'; rail: 'gnd' | 'vcc' }
  | { kind: 'floating' };

/** What the fabric needs to know about the circuit. Backed by the store in the
 *  app; a plain object in tests. */
export interface NetResolver {
  resolve(ref: PinRef): ResolvedPin;
  /**
   * Every board pin on the pin's net, one per board it reaches, and the rail
   * when the net is tied to one. A net that runs from one board's SDA to
   * another's carries a chip on it to BOTH masters, and an I2C target is
   * placed on each of them (F5, the cross-board case). With `everyPad`, also
   * the other pins of a board that share the node. Optional: a resolver
   * without it reaches one board, the one `resolve` names.
   */
  resolveAll?(ref: PinRef, everyPad?: boolean): ResolvedPin[];
  /** Board kind of a board id, or undefined for a board that is gone. */
  boardKind(boardId: string): string | undefined;
  /** What the user calls the board, for the notes. */
  boardName?(boardId: string): string | undefined;
  /** Board ids present in the project, in canvas order. */
  boards(): string[];
  /**
   * Whether the board's firmware is running. A wiring diagnostic is a verdict
   * on the circuit the firmware is about to talk to, so the registry says it
   * when the board runs and keeps quiet while the circuit is still being
   * wired: the agent lands one wire per call, and a chip whose SDA arrived
   * before its SCL is not miswired, it is half done. Optional: a resolver
   * without it reports as the circuit changes.
   */
  running?(boardId: string): boolean;
  /** Whether two pins of one board are on one node (a jumper from MOSI to MISO). */
  joined?(boardId: string, a: number, b: number): boolean;
  /**
   * What the nets are made of: the same values while no wire has changed and
   * the parts and the boards are the same ones, where they were (a board is on
   * a socket by where the two are). The store tells of a change at every line
   * a board prints, and at every property of a part that moves (a level a part
   * shows, a slider), and what is kept of the circuit is kept over those.
   * Optional: without it every change told is one of the circuit.
   */
  drawn?(): { readonly wires: unknown; readonly parts: unknown; readonly boards?: unknown };
  /** Whether a wire is on a part's pin at all. Optional: without it nobody can say. */
  wired?(ref: ComponentPinRef): boolean;
  /**
   * Every pad of every board on the line of a part's pin, and whether a supply
   * or ground holds it. Optional: without it no line goes over two boards.
   */
  line?(ref: ComponentPinRef): PinLine;
  /** What the page has of a board beside its engine's binding (BoardSeat). */
  seat?(boardId: string): BoardSeat | null;
}

/** A board's two objects on the page: some bindings leave out their PinManager, and none says what these do. */
export interface BoardSeat {
  readonly pins: BoardPinHost | null;
  /** Its simulator: pull seeds are noted by it (pullSeeds), and its clock may run behind its engine's. */
  readonly sim: {
    setPinState?(pin: number, level: boolean): void;
    linkClock?(): { readonly deferred?: boolean } | null;
  } | null;
}

// ── SPI ─────────────────────────────────────────────────────────────────────

export type SpiMode = 0 | 1 | 2 | 3;
export type BitOrder = 'msb' | 'lsb';

/** A device pin: a pin name of the owning component, or an explicit ref. */
export type DevicePin = string | PinRef;

export interface SpiDeviceDescriptor {
  /** Identity: the component id, or 'builtin:<boardId>:<name>'. Unique. A
   *  module with two chips on one board (a display and its touch controller)
   *  registers two owners, e.g. '<id>:display' and '<id>:touch'. */
  owner: string;
  /** What the notes to the user call it. Defaults to `owner`. */
  label?: string;
  /** Component whose pin names `pins` refers to. Defaults to `owner`. */
  componentId?: string;
  pins: {
    sck: DevicePin;
    mosi?: DevicePin;
    miso?: DevicePin;
    /** Omitted = the chip has no select line (a 74HC595 latch). */
    cs?: DevicePin;
  };
  /**
   * Which leg the chip answers on. Default 'miso'. A three-wire SPI chip (an
   * ST7789 wired SDA-only, the M5 Cardputer's panel) has one data line: it
   * listens on it and answers on it, and the master reads it half-duplex
   * (ESP32 SPI_USR_SIO). The engines clock bytes, not wires, so such a chip
   * answers whenever the master reads, provided its MOSI leg is wired.
   */
  dataOut?: 'miso' | 'mosi';
  /** Level that selects the chip. Default 'low'. */
  csActive?: 'low' | 'high';
  /** What an undriven CS means for this chip (its internal pull). Default:
   *  deselected, with a diagnostic, because most breakouts have no pull. */
  csWhenFloating?: 'deselected' | 'selected';
  /** SPI modes the chip accepts. Default: any. */
  modes?: SpiMode[];
  /** Bit order the chip shifts in. Default 'msb'. */
  bitOrder?: BitOrder;
  /**
   * The chip as a portable model, for a board whose master is not in this tab
   * (project board-buses-2026-09, F4). A QEMU worker asks for MISO
   * synchronously, so a responder that only exists here answers a byte the
   * guest clocked long ago. The fabric ships this model to the worker instead
   * and the model answers beside the guest; the device object above stays the
   * tab's copy (it paints, it collects the user's input).
   *
   * Returns null while the part has nothing to send - the bytes are not
   * loaded yet, or the chip has no portable model at all. On a remote lane a
   * selected responder in that state is reported
   * (`bus-remote-responder-missing`) rather than left half working, so this is
   * deliberately synchronous: a model that arrives after the guest has started
   * clocking is the same late answer this whole design exists to avoid.
   */
  remoteModel?(): RemoteSpiModel | null;
  /**
   * Whether `remoteModel()` would return a model, answered WITHOUT building
   * one. The bus asks on every chip-select edge of a remote lane, to name a
   * selected responder that has no model (`bus-remote-responder-missing`),
   * and building the microSD's model is a dump and a base64 of its whole
   * image: 8 MB per edge. A part whose model is that expensive answers here;
   * one that leaves it out is asked through `remoteModel()` itself.
   */
  hasRemoteModel?(): boolean;
  /**
   * The tab still needs the bytes clocked under this device's select when a
   * worker hosts its model: the model only answers MISO, and what the master
   * WRITES is decoded here. A panel that answers its id (M5GFX's board probe)
   * and is otherwise a display is the case: hosted for the id, a sink for the
   * pixels. Without this a hosted responder counts as fully served by the
   * worker, which then keeps its bytes to itself (RemoteSpiSinksEntry) and the
   * screen stays dark while the id reads right.
   */
  remoteKeepsTabCopy?: boolean;
  /**
   * The model's LIVE inputs, read now: the finger on the glass, the voltage
   * the circuit solve put on a channel, a temperature slider. They are the
   * model's attributes (vx_attr_read), so the same names a map entry carries in
   * `model.attrs`, and they win over those when both are present.
   *
   * Separate from `remoteModel()` because they travel separately: the map goes
   * once per membership change and carries the whole artifact, while these go
   * every time the part calls `BusHandle.attrsChanged()`, as a message a few
   * dozen bytes long. A drag of a finger re-sending the map would push the
   * artifact (and an SD card's whole image) at the pointer's rate.
   */
  remoteAttrs?(): Record<string, number>;
  /**
   * The hosted model wrote into one of its named blobs (the guest saved a
   * file on the card): `data` now sits at `offset` of blob `name`. The tab's
   * copy is what the SD panel lists and what the next map ships back, so it
   * has to follow. It used to follow by decoding the relayed bytes; the worker
   * now keeps a transaction no sink can see to itself (F4-SPEC, "Worker, por
   * byte", step 3) and sends the written span instead (`bus_blob`).
   *
   * A device whose model carries blobs and does NOT implement this is treated
   * as a sink, so its bytes keep being relayed: without either path its copy
   * would silently fall behind what the guest wrote.
   */
  remoteBlobWrite?(name: string, offset: number, data: Uint8Array, blobId?: string): void;
}

/**
 * What the worker needs to run a responder next to the guest: the same shape
 * a custom chip is shipped with, because it is the same runtime
 * (`wasm_chip_runtime.py`, `ChipRuntime.ts`).
 */
export interface RemoteSpiModel {
  /** The compiled chip, base64. */
  wasmB64: string;
  /** Chip pin name -> board GPIO. The fabric fills the bus pins it resolved;
   *  a model with extra legs (an interrupt output) adds them here. */
  pinMap?: Record<string, number>;
  /**
   * The chip's own pad name for each bus signal, when the part registers
   * under different names. A card inside a shield registers the shield's pads
   * (D8, D10, D9, D2) because that is what the circuit resolves, while the
   * model watches its select under the chip's name (CS). Without this the
   * watch is registered against a pad the host never moves and the card
   * never ends a command frame.
   */
  chipPads?: Partial<Record<'sck' | 'mosi' | 'miso' | 'cs', string>>;
  /** vx_attr values, by name. */
  attrs?: Record<string, number>;
  /** Named byte storage (the SD card image), base64 per name. */
  blobs?: Record<string, string>;
  /**
   * Which image each blob is, by name: changes when the part loads a
   * different one, never when the guest writes to it. A host keeps a running
   * model across maps while its identity (artifact, select, pins, these ids)
   * holds, because its copy of the blob is newer than the map's; see
   * `hosted_model_identity` in wasm_chip_runtime.py. A blob with no id is
   * compared by content, which cannot tell a card that is behind from a card
   * that was swapped.
   */
  blobIds?: Record<string, string>;
}

export interface SpiDevice {
  /**
   * True when this model never drives MISO, in any state: a display that is
   * only ever written to. Whether a device ANSWERS is a fact about the model,
   * not about the silkscreen. A real ILI9341 has an SDO leg, and a user who
   * wires it is wiring something real, but a model that implements no read
   * command leaves that leg in high impedance for the whole run.
   *
   * The bus asks this, not "does the descriptor name a MISO pin", whenever it
   * needs to know if the device is a responder: it then never counts the
   * device as a MISO driver, never reports it as a responder a remote lane
   * cannot host (`bus-remote-responder-missing`), and never tells the user to
   * wire a MISO the model would not use. The wiring checks that compare where
   * the leg lands with the controller's pins still apply: a crossed wire is a
   * crossed wire. Leave it out for anything that can answer; the default is
   * the safe one, since a responder mistaken for a sink reads idle silently.
   */
  readonly writeOnly?: boolean;
  /** Chip select went active: a transaction starts. */
  select?(): void;
  /** Chip select went inactive: the real chip resets its frame state here. */
  deselect?(): void;
  /**
   * One frame clocked while this device is selected. Return the MISO the chip
   * drives for it, or null when it leaves MISO in high impedance (a write-only
   * display). `bits` is the frame width (8 for almost everything).
   */
  transfer(mosi: number, bits: number): number | null;
  /**
   * What the chip will shift out on its NEXT frame, without consuming
   * anything. A real chip puts its MISO bits on the wire before it has seen the
   * byte the master is clocking in, so a software (bit-banged) master reads
   * them bit by bit ahead of time. Responders implement it, and answer null
   * for a frame they leave the line in high impedance in; write-only sinks
   * leave it out (their MISO always is). Hardware controllers never need it:
   * the engine exchanges the whole frame in one call.
   */
  peekMiso?(): number | null;
  /**
   * The clocks the chip lets go by, after the frame it has just taken, before
   * the first bit of its answer: the dummy clock of an ST7789's or an
   * ILI9341's RDDID (0x04), during which the chip leaves the line alone. A
   * bit-banged master's decoder asks once after every frame and shifts
   * nothing in or out for that many clocks. Hardware controllers clock their
   * own dummy cycles and never ask. Leave it out for a chip whose answer
   * starts on the next clock, which is almost all of them.
   */
  readDummyBits?(): number;
  /**
   * Optional fast path for write-only sinks: a whole block clocked in one go
   * while the selection could not change (DMA, a W-buffer transaction). A
   * device that implements it must behave exactly as if every byte had gone
   * through transfer() with a null answer.
   */
  transferBlock?(mosi: Uint8Array): void;
  /** The MCU was reset (Stop/Run, reset, reload). Protocol state, not data. */
  boardReset?(): void;
}

export interface SpiControllerConfig {
  enabled: boolean;
  mode?: SpiMode;
  bitOrder?: BitOrder;
  bits?: number;
  hz?: number;
}

/** Pins a controller is routed to right now, when the engine knows it. */
export interface SpiRouting {
  sck?: number;
  mosi?: number;
  miso?: number;
  /** Hardware chip-select outputs, by index. */
  cs?: Array<number | undefined>;
}

/**
 * The engine's side of one SPI controller. Created ONCE per board by the
 * engine adapter and kept across every rebuild of the SoC.
 */
export interface SpiControllerPort {
  readonly bus: 'spi';
  /** The SoC's index for this controller (matches the pin function table). */
  readonly unit: number;
  /** Datasheet name, for diagnostics. */
  readonly name: string;
  /**
   * True when the master runs outside this tab (a QEMU worker). The bus reads
   * it to know that a responder here cannot answer in time, and says so once
   * instead of letting the guest read a byte meant for an earlier one.
   */
  readonly remote?: boolean;
  /**
   * The fabric installs the frame handler here. The adapter calls it exactly
   * once per frame the controller clocks and hands the returned MISO to the
   * engine exactly once, synchronously, for THAT frame.
   */
  setFrameHandler(handler: ((mosi: number, bits: number) => number) | null): void;
  /**
   * Optional: a whole transaction the engine clocks in one call. The fabric
   * fills `miso` (when the engine keeps MISO) and returns. Adapters that do
   * not implement it deliver every byte through the frame handler.
   */
  setBlockHandler?(handler: ((mosi: Uint8Array, miso: Uint8Array | null) => void) | null): void;
  config(): SpiControllerConfig;
  /** Live routing, or 'static' when the pins are fixed by the board table. */
  routing(): SpiRouting | 'static';
  /** Hardware chip-select events, for controllers that drive CS themselves. */
  setHardwareCsHandler?(handler: ((index: number, active: boolean) => void) | null): void;
  /** Routing changed (the sketch moved the pins): the fabric recomputes. */
  setRoutingChangeHandler?(handler: (() => void) | null): void;
  /**
   * Optional: the fabric installs a query for MISO while no device of its bus
   * drives it: the level that something else outside the pad has it at,
   * undefined where nothing does and only the pad's own pull is left, null
   * where the line has what the controller sends (MOSI is wired to it). An
   * engine that cannot ask the bus inline (it runs on another thread) answers
   * such reads itself.
   */
  setIdleMisoQuery?(query: (() => boolean | null | undefined) | null): void;
  /** Optional: the fabric installs a query for the bus the controller is routed to (null: none). */
  setBusQuery?(query: (() => SpiBus | null) | null): void;
}

// ── I2C ─────────────────────────────────────────────────────────────────────

export interface I2cTargetDescriptor {
  /** Identity, as for SPI: the component id, or 'builtin:<boardId>:<name>'. */
  owner: string;
  /** What the notes to the user call it. Defaults to `owner`. */
  label?: string;
  /** Component whose pin names `pins` refers to. Defaults to `owner`. */
  componentId?: string;
  pins: { scl: DevicePin; sda: DevicePin };
  /** The one board whose bus it is put on, of the boards its lines reach. Default: every one. */
  onlyOn?: string;
  /**
   * Every 7-bit address the chip answers (an LCD with a separate backlight
   * controller answers two). They all belong to this one registration and all
   * leave with its handle.
   */
  addresses: number[];
  /**
   * The model a remote worker runs for this chip, named by the record type the
   * part sends that worker (`registerSensor('mpu6050', ...)`, 'ssd1306',
   * 'custom-chip', ...). A QEMU guest asks for every ACK and every byte
   * synchronously, so on a board whose master is in a backend worker the
   * target in this tab cannot answer at all: the chip exists there only if
   * the worker has a model of it (`WORKER_I2C_MODELS`). Leave it out for a
   * chip that has none; on a remote bus it is then reported
   * (`bus-remote-responder-missing`) instead of being silently absent.
   */
  remoteModel?: string;
}

/**
 * A chip on an I2C bus. The fabric only calls it for traffic addressed to it:
 * start() for every START or repeated START that names one of its addresses,
 * write()/read() while it is the addressed target, and stop() once per STOP
 * after it took part in the transaction.
 */
export interface I2cTarget {
  /** Address phase for one of this chip's addresses. Return the ACK. */
  start(address: number, read: boolean): boolean;
  /** A data byte from the controller. Return the ACK. */
  write(byte: number): boolean;
  /** The next byte the controller clocks out of the chip. */
  read(): number;
  /** STOP on the bus. */
  stop(): void;
  /**
   * A START is on the wires, its address still to come: the bus is taken until
   * the STOP, which a chip that has this hears of every transaction. For a chip
   * that is a master too, and keeps off the bus meanwhile.
   */
  busy?(): void;
  /**
   * SCL is held low: the chip cannot have the controller's next event yet,
   * which takes `seconds` on the wire. A controller that can wait asks before
   * each event, and again a little later; to one that cannot, the chip answers
   * as well as it can.
   */
  holds?(seconds: number): boolean;
  /** The MCU was reset (Stop/Run, reset, reload). Protocol state, not data. */
  boardReset?(): void;
  /**
   * The clock of the board whose bus the chip was put on, handed over when
   * it is placed there and taken back (null) when it leaves. For a chip that
   * does something on its own between two transactions: the MPU-6050 takes a
   * sample every period and raises DATA_RDY, fills its FIFO and pulses INT
   * whether the sketch talks to it or not. It is the guest's time (see
   * GuestClock), so a sketch that waits 40 ms finds 40 ms of samples however
   * slowly the emulator ran them; no model reads the browser's clock.
   *
   * The object is the fabric's and outlives every rebuild of the SoC: read
   * it when the time is needed, never keep a value of it across a
   * boardReset(), where the guest's counter starts again. A board with no
   * engine bound, or an engine that keeps no time the tab can read (a guest
   * in a backend worker), answers clockHz() 0: there is no time there, and
   * the chip has to make do with the events it is sent.
   */
  setClock?(clock: GuestClock | null): void;
  /**
   * True when this model can NAK while present: its start() or write() may
   * return false, as a user's custom chip can (a chip that refuses a byte, or
   * its own address while busy). A host that has to answer an ACK before
   * this tab has seen the byte (the Raspberry Pi relay, which would otherwise
   * pay a network round trip per write) asks the tab only for the chips that
   * say so, and ACKs the rest itself. Leave it out for a model that ACKs its
   * address and every byte it is sent, which is every display and sensor
   * here.
   */
  readonly mayNak?: boolean;
  /**
   * The registers a copy of the chip's register file cannot answer for
   * (I2CDevice.volatileReads): a host that answers reads from a copy (the
   * Raspberry Pi relay) asks this tab for every read that touches one.
   */
  readonly volatileReads?: readonly number[];
  /**
   * The registers the chip's pointer does not move past
   * (I2CDevice.pointerStays), for a host that keeps a pointer of its own.
   */
  readonly pointerStays?: readonly number[];
  /**
   * The register after which the chip's pointer wraps to 0x00
   * (I2CDevice.pointerWrapsAfter), for a host that keeps a pointer of its
   * own. Absent: after 0xFF.
   */
  readonly pointerWrapsAfter?: number;
}

/**
 * What an I2C controller port calls, once per bus event the SoC produces.
 * Implemented by the fabric; a port never talks to a target itself.
 */
export interface I2cTransactionHandler {
  /** START (or repeated START) plus the address byte. Returns the address ACK. */
  start(address: number, read: boolean): boolean;
  /** One data byte written by the controller. Returns the data ACK. */
  write(byte: number): boolean;
  /** One data byte read by the controller. 0xFF when nobody drives SDA. */
  read(): number;
  stop(): void;
  /** Optional: the START of a transaction, before its address (I2cTarget.busy). */
  busy?(): void;
  /** Optional: SCL is held low, and the next event waits (I2cTarget.holds). */
  holds?(seconds: number): boolean;
}

/** Pins an I2C controller is routed to right now, when the engine knows it. */
export interface I2cRouting {
  sda?: number;
  scl?: number;
}

/**
 * The engine's side of one I2C controller. Like the SPI port: created ONCE per
 * board by the engine adapter, kept across every rebuild of the SoC.
 */
export interface I2cControllerPort {
  readonly bus: 'i2c';
  /** The SoC's index for this controller (matches the pin function table). */
  readonly unit: number;
  /** Datasheet name, for diagnostics ('TWI', 'I2C1', 'TWIM0'). */
  readonly name: string;
  /**
   * True when the master runs outside this tab (a QEMU worker). Nothing here
   * can answer its events in time, so a target on its bus exists for the
   * guest only through the worker's own model of it; the bus reads this flag
   * to name the targets that have none.
   */
  readonly remote?: boolean;
  /**
   * The fabric installs the handler here. The adapter calls it for every
   * START, byte and STOP the controller puts on the wire and hands the result
   * to the engine exactly once, synchronously, for THAT event.
   */
  setTransactionHandler(handler: I2cTransactionHandler | null): void;
  /** Live routing, or 'static' when the pins are fixed by the board table. */
  routing(): I2cRouting | 'static';
  /** Routing changed (the sketch moved the pins): the fabric recomputes. */
  setRoutingChangeHandler?(handler: (() => void) | null): void;
}

// ── UART ────────────────────────────────────────────────────────────────────

export interface UartEndpointDescriptor {
  /** Identity, as for SPI and I2C: the component id, or 'builtin:<boardId>:<name>'. */
  owner: string;
  /** Component whose pin names `pins` refers to. Defaults to `owner`. */
  componentId?: string;
  /**
   * The device's own RX and TX legs. Each one is placed on its own net: a
   * GPS has only a TX, a display that takes commands only an RX, and a
   * modem both. A leg that reaches no board pin is simply not on any wire.
   */
  pins: { rx?: DevicePin; tx?: DevicePin };
  /**
   * The rate the device talks at (a GPS: 9600). It is what the fabric checks
   * a controller's rate against, what a byte it transmits is clocked at on a
   * plain GPIO, and the bit time a bit-banged byte to it is decoded with.
   * Leave it out for a device that takes whatever rate it is sent (a
   * terminal): no mismatch is ever reported for it, and it cannot sit on a
   * software UART, since a bit time needs a rate.
   */
  baud?: number;
  /** Data bits, parity and stop bits, Arduino style: '8N1' (the default), '7E1', '8N2'. */
  frame?: string;
}

/** A device on a UART line. The fabric hands it every byte that reaches its RX. */
export interface UartEndpoint {
  receive(byte: number): void;
  /** The MCU was reset (Stop/Run, reset, reload). Protocol state, not data. */
  boardReset?(): void;
}

/** The registration handle of a UART endpoint: transmit() puts a byte on its TX net. */
export interface UartHandle extends BusHandle {
  /** A byte the device sends out of its TX leg. Dropped when that leg reaches no board pin. */
  transmit(byte: number): void;
}

/** What a UART controller is configured to, when the engine can say. */
export interface UartConfig {
  /** Baud rate the guest configured; undefined until it has (no invented default). */
  baud?: number;
  /** Frame the guest configured, Arduino style ('8N1'); undefined when the engine cannot say. */
  frame?: string;
  /** Whether its receiver is on. An engine that cannot say leaves it out, and it is taken to be. */
  receives?: boolean;
}

/** Pins a UART controller is routed to right now, when the engine knows it. */
export interface UartRouting {
  tx?: number;
  rx?: number;
}

/**
 * The engine's side of one UART controller. Like the SPI and I2C ports:
 * created ONCE per board by the engine adapter and kept across every rebuild
 * of the SoC. A byte the guest transmits reaches the fabric through the TX
 * handler exactly once; a byte the fabric hands receive() lands in the
 * guest's RX (its FIFO, its data register, its ring buffer) exactly once.
 */
export interface UartControllerPort {
  readonly bus: 'uart';
  /** The SoC's index for this controller (matches the pin function table). */
  readonly unit: number;
  /** Datasheet name, for diagnostics ('USART0', 'UART1', 'PL011'). */
  readonly name: string;
  /**
   * True when the guest runs outside this tab (a QEMU worker). Bytes still
   * flow both ways through this port, later than the guest clocked them; the
   * bus map a worker is sent names the controller each endpoint sits on so a
   * chip the worker hosts is answered there.
   */
  readonly remote?: boolean;
  /**
   * The fabric installs the TX handler here. The adapter calls it once per
   * byte the controller shifts out, synchronously with the guest, and never
   * for a byte it did not transmit (its own RX injections included).
   */
  setTxHandler(handler: ((byte: number) => void) | null): void;
  /** A byte arriving at the controller's RX. */
  receive(byte: number): void;
  /**
   * A byte whose frame was damaged as this receiver sampled it: no stop bit where
   * it looked for one, or a parity bit that does not fit. A chip hands it over
   * with a flag beside it. A port whose engine cannot leaves this out: a byte
   * with a parity error is dropped then, as most drivers drop it, and one with
   * no stop bit comes as any other.
   */
  receiveDamaged?(byte: number, errors: UartFrameErrors): void;
  /**
   * The line is high again after it was low for `seconds`, longer than a frame
   * of this receiver: a break, for one that measures it (LIN). The byte the
   * receiver had of it, zeros with no stop bit, came before (receiveDamaged).
   */
  breakEnded?(seconds: number): void;
  /**
   * Installed by the fabric like the TX handler, for a controller that can send
   * a break: called once the line is high again, with how long it was low.
   */
  setBreakHandler?(handler: ((seconds: number) => void) | null): void;
  config(): UartConfig;
  /**
   * The engine has its receiver hear what it sends when both are on one pad (a
   * half-duplex UART): that byte is not handed back to it by the wire.
   */
  readonly echoesOwnTx?: boolean;
  /**
   * The engine has the pads that a wire of the board joins on one line, and each
   * of its receivers hears its pad: what a transmitter of the board sends is on
   * all of them at its time. The wire hands it to the parts and to other boards
   * then, and to nothing on this one (Interconnect, joinPads).
   */
  readonly hasOwnWires?: boolean;
  /** Live routing, or 'static' when the pins are fixed by the board table. */
  routing(): UartRouting | 'static';
  /** Routing changed (the sketch moved the pins): the fabric recomputes. */
  setRoutingChangeHandler?(handler: (() => void) | null): void;
}

/**
 * The guest's clock, for the lines the fabric has to time itself: a UART on
 * plain GPIOs (SoftwareSerial, a bit-banged TX). Everything is in cycles of
 * clockHz(), the same base the line contract (simulation/line) already uses,
 * so an engine's LineHostPort serves as the first three members.
 *
 * It is the GUEST's time, never the browser's: an emulated board runs slower
 * than real time under load, and a bit time measured on the wall clock is
 * garbage to a sketch that samples on millis() (memory: parts run on the
 * guest clock, not the wall clock).
 */
export interface GuestClock {
  /**
   * Guest cycles now. When a pin callback runs, this is the cycle the edge
   * happened at: the decoder timestamps every edge with it.
   */
  now(): number;
  /** Cycles per second of the guest's configured clock. */
  clockHz(): number;
  /**
   * Put a level on a board pin, as an input to the MCU, at a guest instant.
   * Edges must be applied in order, at their cycle, and the engine's idle
   * skip must not jump over one (the same rule the line models rely on).
   */
  scheduleEdge(pin: number, level: boolean, atCycle: number): void;
  /**
   * Optional: a whole frame of a serial line, its edges in order and the cycle
   * the line is free again. An engine that is ahead of this clock (in a worker)
   * takes every edge late. Edges on their own keep their distances there, all
   * moved by what the latest of them needed; a frame needs no more than the end
   * of the one before it, so what was late once keeps none of the next waiting.
   */
  scheduleFrame?(
    pin: number,
    edges: ReadonlyArray<readonly [level: boolean, atCycle: number]>,
    endCycle: number,
  ): void;
  /**
   * Run `cb` when the guest reaches `atCycle`; returns a cancel. A decoder
   * needs it because a byte whose last bits are ones ends with no edge at
   * all: the only way to know the frame is over is the clock reaching its
   * stop bit, and waiting for the next start bit instead would hold the last
   * byte of every message until the next message.
   */
  at(atCycle: number, cb: () => void): () => void;
  /**
   * Optional: call `cb` every 20 us or so of the guest's time while the guest
   * runs, between two instructions, where any board may be run from it, this
   * one too (null: nobody listens). The boards that are its slaves go on with
   * it so (BusRegistry). With an engine that leaves this out they go on at the
   * events of the bus alone.
   */
  onSlice?(cb: (() => void) | null): void;
}

// ── Engine binding ──────────────────────────────────────────────────────────

/** The minimal pin surface the fabric needs from a board. */
export interface BoardPins {
  /** `source`: whether the program moved the pin or something outside did, when the board can say. */
  onPinChange(
    pin: number,
    cb: (pin: number, level: boolean, source?: 'mcu' | 'external') => void,
  ): () => void;
  /** Last level the MCU (or a part) put on the pin, undefined if never set. */
  peekPinState(pin: number): boolean | undefined;
  /**
   * What the guest is doing to the pad (driving low/high, or released with a
   * pull), for engines that report it; undefined when never reported. The
   * level channel alone misses a pin driven low by its direction register
   * only (pinMode(OUTPUT) with the latch already 0), which on a chip select
   * means "selected".
   */
  peekPad?(pin: number): { drive: 'low' | 'high' | 'z'; pull: 0 | 1 | 2 } | undefined;
  onPadChange?(pin: number, cb: () => void): () => void;
  /** Drive a pin as an INPUT to the MCU (a device answering on MISO/SDA/RX). */
  driveInput?(pin: number, level: boolean): void;
  /** Let go of such a pin: it has again what the rest of the board puts on it,
   *  or its own pull, or it floats. */
  releaseInput?(pin: number): void;
  /**
   * The board's PinManager as a board-pin net sees it (customChips/busNets),
   * for a bus that is a line with drivers and pull resistors on it rather
   * than a stream of bytes: the software I2C bus puts its members' pull-ups
   * and the target's open-drain low there, so a line the master releases with
   * pinMode(INPUT) reads HIGH in the guest. Absent on a test double; the bus
   * then drives the input directly, as before.
   */
  pinHost?: BoardPinHost;
}

/**
 * The program of a board that is the slave of another, as the bus runs it. A
 * board runs a frame's worth of its own time in one go, so while the master
 * clocks a transaction the slave stands still: slaveLink.ts runs it on to the
 * moment of each event.
 */
export interface PeripheralGuest {
  /** Its own time since it started, in seconds. */
  seconds(): number;
  /**
   * Let it go on for so long; the frames the board runs on its own have that
   * much less to do. Nothing while it is held, or running already (the slave
   * is the master of its caller on other wires).
   */
  run(seconds: number): void;
  /**
   * Optional: `left` says how long the next frame of the board's own is, in
   * seconds: to where its master is, or null when it goes by the clock on the
   * wall. The engine asks at the start of each. The two keep one pace so on a
   * host that cannot run the master at its own, and the master gets the time of
   * the host that the slave would have run ahead in.
   */
  keepTo?(left: (() => number | null) | null): void;
}

/** A unit of the SoC as the slave of a master on another board (BusRegistry.relinkSlaves). */
export interface PeripheralPort {
  readonly guest: PeripheralGuest;
  /** Told when what links the port may have changed: its pins, how its program set the unit up. */
  onChange(listener: (() => void) | null): void;
  /** A master's bus has the port now, and waits for what it answers (a guest in a worker comes to the page). */
  linked?(): void;
}

/**
 * The SoC as an SPI SLAVE: a master on another board clocks frames into it
 * through the wires between the two boards' SPI pins. What a port has to do is
 * conformance/spiPeripheralConformance.ts.
 */
export interface SpiPeripheralPort extends PeripheralPort {
  /** The board pins its lines are on right now (-1: on none). No `ss`: its program selects it, not a line. */
  readonly pins: { sck: number; mosi: number; miso: number; ss: number };
  /** How its program set the unit up. `enabled`: as a slave. */
  config(): SpiControllerConfig;
  /**
   * One frame of the master's, `seconds` long: the guest goes on during it and
   * has the bits at its end. They are in the order of the wire, the first on
   * top, and so is what comes back: MISO, or null when the slave leaves it alone.
   */
  exchange(mosi: number, bits: number, seconds: number): number | null;
  /** MISO in the next 8 bits as the program has it now, for a master that clocks bit by bit. */
  peek(): number | null;
  /** The master let go of SS: a frame cut short is dropped. */
  deselect(): void;
}

/**
 * The SoC as an I2C SLAVE (target): a master on another board addresses it
 * through the wires between the two boards' I2C pins. What a port has to do is
 * conformance/i2cPeripheralConformance.ts.
 */
export interface I2cPeripheralPort extends PeripheralPort {
  /** The board pins its lines are on right now (-1: on none). */
  readonly pins: { sda: number; scl: number };
  /** The protocol side, driven by the master's transactions. */
  target: I2cTarget;
  /** The 7-bit addresses the guest answers right now, 0 for the general call. */
  addresses(): readonly number[];
}

/** Everything an engine adapter hands the fabric for one board. */
export interface EngineBinding {
  pins: BoardPins;
  spi: SpiControllerPort[];
  /** SPI slave ports, for a master on another board (optional). */
  spiPeripheral?: SpiPeripheralPort[];
  /** I2C slave ports, for a master on another board (optional). */
  i2cPeripheral?: I2cPeripheralPort[];
  /**
   * Every I2C controller of the SoC. Optional only while the engines move
   * over (F5): an engine that leaves it out has no hardware I2C on the fabric,
   * and its I2C pins are served by the software decoder alone.
   */
  i2c?: I2cControllerPort[];
  /**
   * Every UART controller of the SoC. Optional only while the engines move
   * over (F6): an engine that leaves it out has no hardware UART on the
   * fabric, and its UART pins are served by the software decoder alone.
   */
  uart?: UartControllerPort[];
  /**
   * The guest's clock and edge scheduler, for the software UART. An engine
   * that leaves it out cannot host one: an endpoint on plain GPIOs of that
   * board is reported (`uart-no-clock`) instead of silently hearing nothing.
   */
  clock?: GuestClock;
  /**
   * MCU reset notifications (Stop/Run, reset, reload). `runsOn`: its own
   * program restarted it, and the clock goes on with the edges scheduled on it.
   */
  setResetHandler?(handler: ((runsOn?: boolean) => void) | null): void;
}

/** Implemented by any simulator that exposes its buses to the fabric. */
export interface BusCapableSimulator {
  getBusBinding(): EngineBinding | null;
}

export function isBusCapable(sim: unknown): sim is BusCapableSimulator {
  return (
    typeof sim === 'object' &&
    sim !== null &&
    typeof (sim as { getBusBinding?: unknown }).getBusBinding === 'function'
  );
}

// ── Diagnostics ─────────────────────────────────────────────────────────────

export type BusDiagnosticCode =
  | 'spi-contention'
  | 'spi-multiple-selected'
  | 'spi-cs-floating'
  | 'spi-wiring'
  | 'spi-mode'
  | 'spi-bit-order'
  | 'spi-no-controller'
  | 'spi-cross-board'
  | 'i2c-address-conflict'
  | 'i2c-wiring'
  | 'i2c-target-asleep'
  | 'i2c-target-unmodelled'
  | 'uart-baud-mismatch'
  | 'uart-tx-contention'
  | 'uart-wiring'
  | 'uart-no-clock'
  | 'uart-no-baud'
  | 'bus-remote-responder-missing'
  /** A part that is no device of the bus is on one of its lines (leftOut.ts). */
  | 'bus-plain-part'
  /** The select of a slave board comes from a part, not from a pin of its master. */
  | 'spi-cs-from-part'
  /** An SPI device on the bus of one board is clocked by another as well. */
  | 'spi-device-shared'
  /** A board is wired as the slave of another, and its emulator has no slave for that bus. */
  | 'bus-slave-unmodelled'
  /** A wire between two boards, one of which has no clock in the tab. */
  | 'line-no-clock';

export interface BusDiagnostic {
  code: BusDiagnosticCode;
  /** `line`: a wire between two boards that is no bus. */
  bus: BusKind | 'line';
  boardId: string | null;
  /** Devices involved, by owner. */
  owners: string[];
  message: string;
}

/** A registration handle: dispose() takes the device off its bus, by identity. */
export interface BusHandle {
  dispose(): void;
  /**
   * The device's live inputs (`remoteAttrs()`) may have changed. On a board
   * whose master runs outside the tab the new values go to the host that runs
   * the device's portable model; anywhere else, and when nothing changed since
   * the last send, this does nothing. Cheap enough to call on every pointer
   * move and every circuit solve.
   */
  attrsChanged(): void;
}
