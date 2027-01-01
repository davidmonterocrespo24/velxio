/**
 * BusRegistry: every bus device of the project, and the fabric of every board.
 *
 * A device registers ONCE with its pins named on its own component. The
 * registry walks the nets to find the board and pins each device lands on,
 * puts it on the bus of its SCK net, and keeps its chip select up to date. It
 * recomputes membership when the circuit changes, so editing a wire moves the
 * device between buses without anyone re-attaching, and it re-watches chip
 * selects when a board's engine is bound again. Nothing depends on the order
 * devices registered in.
 *
 * I2C targets live in the same registry with the same rules: registered once
 * by their own pin names, placed on the bus of their SDA net, moved when the
 * circuit changes, removed by the identity of their handle. One more: an SDA
 * net that reaches two boards (their I2C pins wired to each other) puts the
 * target on both boards' buses, so either master finds it, as on the bench.
 *
 * UART endpoints too, with one difference that is the protocol's: a UART has
 * no bus, so each LEG is placed on its own. The RX leg lands on the net of
 * the board pin it reaches and the TX leg on the net of its own, each with
 * whatever controller is routed there; a leg that reaches no board pin is on
 * no wire. Nothing here picks a UART for a part (no boards[0], no default
 * unit): the wire decides, or the guest's clock does on a plain GPIO.
 *
 * A chip's pin on none of these may be wired to another board than its home:
 * what carries such a line is installed from outside (boardLines.ts).
 */

import {
  NO_BOARD_LINES,
  type BoardLines,
  type DigitalPartDescriptor,
  type DigitalPartHandle,
  type MakeBoardLines,
} from './boardLines';
import { isDark } from '../supplyCuts';
import { BoardBusFabric, type HardwareBusSignal } from './fabric';
import type { I2cBus, I2cMember } from './i2cBus';
import { leftOut, type Around, type BusUse, type SpiOnBus } from './leftOut';
import { nameOf } from './nameOf';
import { PlainPads, type PlainPart } from './plainPads';
import { I2cSlaveLink, SlaveTime, SpiSlaveLink } from './slaveLink';
import { drives as answersOnMiso, hasRemoteModel, type SpiBus, type SpiMember } from './spiBus';
import type {
  BusDiagnostic,
  BusDiagnosticCode,
  BusHandle,
  DevicePin,
  EngineBinding,
  I2cPeripheralPort,
  I2cTarget,
  I2cTargetDescriptor,
  NetResolver,
  PeripheralGuest,
  PeripheralPort,
  PinRef,
  RemoteSpiModel,
  ResolvedPin,
  SpiDevice,
  SpiDeviceDescriptor,
  SpiPeripheralPort,
  UartEndpoint,
  UartEndpointDescriptor,
  UartHandle,
} from './types';
import { isBusCapable } from './types';
import { uartMember, type UartMember, type UartNet } from './uartBus';

/** Where a device's chip select comes from, once resolved. */
type CsSource =
  | { kind: 'none' }
  /** `viaChip`: the line is driven by a chip on the canvas, not by the board,
   *  so a remote worker has no level for it (see remoteSinks). */
  | { kind: 'pin'; pin: number; viaChip?: boolean }
  | { kind: 'const'; active: boolean };

interface SpiEntry {
  desc: SpiDeviceDescriptor;
  device: SpiDevice;
  member: SpiMember;
  /** Current placement, or null when the device is not on any bus. */
  fabric: BoardBusFabric | null;
  bus: SpiBus | null;
  cs: CsSource;
  /** Identity of the placement, to skip no-op recomputes. */
  key: string;
  unwatch: (() => void) | null;
}

/** One board's bus an I2C target sits on. */
interface I2cPlacement {
  member: I2cMember;
  fabric: BoardBusFabric;
  bus: I2cBus;
}

interface I2cEntry {
  desc: I2cTargetDescriptor;
  target: I2cTarget;
  /** Addresses as the bus indexes them: 7-bit, deduplicated. */
  addresses: number[];
  /**
   * Every bus the target is on: one per board whose SDA and SCL pins are on
   * its nets. One board is the common case; two when the boards' I2C pins
   * are wired to each other, and then the same chip answers both masters,
   * as on the bench. The first one is the board `resolve` names.
   */
  placements: I2cPlacement[];
  /** Identity of the placement set, to skip no-op recomputes. */
  key: string;
}

/** One leg of a UART endpoint on one board's net. */
interface UartLeg {
  member: UartMember;
  fabric: BoardBusFabric;
  net: UartNet;
}

interface UartEntry {
  desc: UartEndpointDescriptor;
  endpoint: UartEndpoint;
  /** Where the RX leg listens and where the TX leg drives; null = on no wire. */
  rx: UartLeg | null;
  tx: UartLeg | null;
  /** Identity of the placement, to skip no-op recomputes. */
  key: string;
}

type BoardPin = Extract<ResolvedPin, { kind: 'board' }>;

/** A board on the bus of a master on another (relinkSlaves). */
interface SlaveLink {
  port: PeripheralPort;
  slave: string;
  master: string;
  /** Where its lines go, and how its program set the unit up: a link lasts while this does. */
  key: string;
  time: SlaveTime;
  /** The slave's select pad, which the bus drives (padDriver), or -1. */
  ss: number;
  /** Of an SPI slave: the pins of its own that its unit has its data on right now. */
  dataPins?(): { readonly mosi: number; readonly miso: number };
  attach(): BusHandle;
  /** Its place on the bus, once it has one. */
  handle?: BusHandle;
}

export type DiagnosticListener = (d: BusDiagnostic) => void;

/**
 * One responder of the bus map the tab sends a remote worker (project
 * board-buses-2026-09, F4-SPEC "Protocolo"). Field names are the wire's, which
 * is Python's, because this object is serialised straight into the command.
 */
export interface RemoteSpiMapEntry {
  owner: string;
  /** The controller this device is on, or null when the tab cannot tell. */
  bus_id: number | null;
  cs:
    | { kind: 'pin'; gpio: number; active_low: boolean }
    | { kind: 'hw'; index: number; gpio: number; active_low: boolean }
    | { kind: 'const'; active: boolean }
    | { kind: 'none' };
  model: {
    wasm_b64: string;
    pin_map: Record<string, number>;
    attrs: Record<string, number>;
    blobs: Record<string, string>;
    blob_ids: Record<string, string>;
  };
}

/**
 * The last entry of a published map: the chip selects of every device the tab
 * KEEPS on that board (displays, e-paper, a responder with no portable model),
 * so the worker relays a byte only while one of them could be selected
 * (F4-SPEC, "Worker, por byte", step 3). `all` says some device's select is
 * one the worker cannot follow, and then every byte goes.
 *
 * Carried inside the `spi` list rather than beside it so that nothing between
 * the tab and the worker has to learn a new field: a worker that does not know
 * it skips an entry with no model, and one that does not receive it relays
 * everything, which is what it did before.
 */
export interface RemoteSpiSinksEntry {
  sinks: { all: boolean; cs: Array<RemoteSpiMapEntry['cs']> };
}

export type SpiMapListener = (boardId: string) => void;

/** The I2C membership of `boardId` may have changed (see onI2cMapChange). */
export type I2cMapListener = (boardId: string) => void;

/** The UART membership of `boardId` may have changed (see onUartMapChange). */
export type UartMapListener = (boardId: string) => void;

/**
 * One endpoint of the UART half of the bus map a remote worker is sent: the
 * controller unit that feeds its RX and the one that reads its TX, as the
 * circuit wires them, or null for a leg on no controller (unwired, or on a
 * plain GPIO). Field names are the wire's, which is Python's.
 */
export interface RemoteUartMapEntry {
  owner: string;
  /** Controller whose TX the endpoint's RX leg is wired to. */
  rx_uart: number | null;
  /** Controller whose RX the endpoint's TX leg is wired to. */
  tx_uart: number | null;
  rx_pin: number | null;
  tx_pin: number | null;
  baud: number | null;
  frame: string | null;
}

/** A placed device's live inputs changed: `attrs` is the whole set, now. */
export type SpiAttrsListener = (boardId: string, owner: string, attrs: Record<string, number>) => void;

const NO_RESOLVER: NetResolver = {
  resolve: () => ({ kind: 'floating' }),
  boardKind: () => undefined,
  boards: () => [],
};

export class BusRegistry {
  private resolver: NetResolver = NO_RESOLVER;
  private readonly fabrics = new Map<string, BoardBusFabric>();
  private readonly fabricHooks = new Map<string, Array<() => void>>();
  private readonly spi = new Map<string, SpiEntry>();
  private readonly i2c = new Map<string, I2cEntry>();
  private readonly uart = new Map<string, UartEntry>();
  private readonly diagListeners = new Set<DiagnosticListener>();
  private readonly seenDiag = new Set<string>();
  /** Boards the resolver last said were running; see netlistChanged. */
  private wasRunning = new Set<string>();
  private readonly mapListeners = new Set<SpiMapListener>();
  private readonly i2cMapListeners = new Set<I2cMapListener>();
  /** Boards whose I2C changed since the listeners last heard; see i2cMapChanged. */
  private readonly i2cDirty = new Set<string>();
  private i2cFlushQueued = false;
  private readonly uartMapListeners = new Set<UartMapListener>();
  private readonly uartDirty = new Set<string>();
  private uartFlushQueued = false;
  /** relinkUart is running: a net it creates or refreshes must not start another. */
  private uartRelinking = false;
  private readonly attrListeners = new Set<SpiAttrsListener>();
  /**
   * What each remote host was last told a device's live inputs are, by owner,
   * as a key. A pointer move that lands on the same values, or a circuit solve
   * that did not move this chip's nets, sends nothing. A map carries the
   * inputs too, so publishing one resets this to what it carried: otherwise a
   * value that went A (sent), B (only in a map), A again would be skipped as
   * "already sent" while the host holds B.
   */
  private readonly sentAttrs = new Map<string, string>();
  private lines: BoardLines = NO_BOARD_LINES;

  // ── Circuit ───────────────────────────────────────────────────────────────

  setResolver(resolver: NetResolver | null): void {
    this.resolver = resolver ?? NO_RESOLVER;
    this.drawn = null;
    this.netlistChanged();
  }

  /**
   * Where a part's pin lands in the circuit as it stands: a board pin, a
   * rail, a net between chips, or nothing. For a part that reads a strap at
   * attach time (the MPU-6050's AD0 picks its address).
   */
  resolvePin(componentId: string, pinName: string): ResolvedPin {
    return this.resolver.resolve({ kind: 'component', componentId, pinName });
  }

  /** What the nets were last made of, and the boards that ran (redrawn). */
  private drawn: { wires: unknown; parts: unknown; placed: unknown; boards: string } | null =
    null;

  /**
   * Whether the circuit is another one than at the last change told. The store
   * tells of a change at every line a board prints as well, and at every level
   * that a part shows, and those are none: the same wires, the same parts and
   * boards where they were, and the same boards running.
   */
  private redrawn(present: ReadonlySet<string>): boolean {
    const made = this.resolver.drawn?.();
    if (!made) return true;
    let boards = '';
    for (const id of present) {
      boards += `${id}|${this.resolver.boardKind(id) ?? ''}|${this.runs(id) ? 1 : 0};`;
    }
    const was = this.drawn;
    const same =
      was &&
      was.wires === made.wires &&
      was.parts === made.parts &&
      was.placed === made.boards &&
      was.boards === boards;
    if (same) return false;
    this.drawn = { wires: made.wires, parts: made.parts, placed: made.boards, boards };
    return true;
  }

  /** Whether a board runs its program. One that a resolver cannot say it of is taken to. */
  private runs(boardId: string): boolean {
    return this.resolver.running ? this.resolver.running(boardId) : true;
  }

  /** The circuit changed (wires, components, boards): recompute membership. */
  netlistChanged(): void {
    const present = new Set(this.resolver.boards());
    const redrawn = this.redrawn(present);
    if (redrawn) this.plain.forget();
    for (const [id, f] of this.fabrics) {
      if (!present.has(id) && !f.bound) this.dropFabric(id);
      else {
        f.circuitChanged();
        if (redrawn) f.lookAgain();
      }
    }
    // A board that just started runs its firmware against the circuit as it
    // is NOW, so what was said about it on an earlier run is forgotten and
    // the placements below report what is still wrong, once per run.
    if (this.resolver.running) {
      const running = new Set<string>();
      for (const id of present) if (this.resolver.running(id)) running.add(id);
      for (const id of running) {
        if (this.wasRunning.has(id)) continue;
        this.forgetDiagnostics(id);
        // The remote-gap verdict waited for this moment (see the fabric's
        // sink above); a device whose placement did not change is not
        // re-placed below, so the fabric says it now for every bus it holds.
        this.fabrics.get(id)?.reportRemoteGaps();
      }
      this.wasRunning = running;
    }
    for (const e of this.spi.values()) this.place(e);
    for (const e of this.i2c.values()) this.placeI2c(e);
    for (const e of this.uart.values()) this.placeUart(e);
    // A wire between two boards' UART pins carries no endpoint, so nothing
    // above notices it: the links are recomputed here as well.
    this.relinkUart();
    // Nor does one between two boards' SPI or I2C pins.
    this.relinkSlaves();
  }

  // ── One board the slave of another ────────────────────────────────────────

  /** The links in force, by the owner each has on its master's bus. */
  private readonly slaveLinks = new Map<string, SlaveLink>();
  /** By master: the links to its slaves, then to theirs, each board once. */
  private followers = new Map<string, SlaveLink[]>();
  /** The board that takes its slaves along right now (lead). */
  private leading: string | null = null;
  /** The boards that are slaves now, which keep to their masters (left). */
  private kept = new Set<PeripheralGuest>();
  private relinking = false;
  private relinkAgain = false;

  /**
   * Two boards wired SPI pin to SPI pin, or SDA to SDA and SCL to SCL, and the
   * program of one of them has set its unit up as a slave: that board is one
   * more device on the bus of the other, whatever engine is under each. An
   * engine hands over the port of the unit (EngineBinding.spiPeripheral,
   * i2cPeripheral) and the master finds it there as it finds a sensor. Being a
   * slave, and at what address, is the guest's choice at run time, so a port
   * tells of every change and the links are worked out again.
   */
  private relinkSlaves(): void {
    this.relinkAgain = true;
    if (this.relinking) return; // a link made or cut may change a port: once more after it
    this.relinking = true;
    try {
      while (this.relinkAgain) {
        this.relinkAgain = false;
        this.linkSlaves(this.wantedSlaves());
      }
    } finally {
      this.relinking = false;
    }
    // A line leaves a slave's select to its bus.
    this.lines.relink();
  }

  private linkSlaves(want: Map<string, SlaveLink>): void {
    for (const [owner, link] of this.slaveLinks) {
      if (want.get(owner)?.key === link.key) continue;
      this.slaveLinks.delete(owner);
      link.handle?.dispose();
    }
    for (const [owner, link] of want) {
      if (this.slaveLinks.has(owner)) continue;
      this.slaveLinks.set(owner, link); // first: its SS is the bus's from here on
      link.handle = link.attach();
      link.port.linked?.();
    }
    this.followers = new Map();
    for (const { master } of this.slaveLinks.values()) {
      if (!this.followers.has(master)) this.followers.set(master, this.linksFrom(master));
    }
    for (const [id, f] of this.fabrics) {
      f.clock?.onSlice?.(this.followers.has(id) ? () => this.lead(id) : null);
    }
    const slaves = new Map([...this.slaveLinks.values()].map((l) => [l.port.guest, l.slave]));
    for (const guest of this.kept) if (!slaves.has(guest)) guest.keepTo?.(null);
    for (const [guest, id] of slaves) guest.keepTo?.(() => this.left(id));
    this.kept = new Set(slaves.keys());
  }

  private linksFrom(master: string): SlaveLink[] {
    const links: SlaveLink[] = [];
    const boards = [master];
    for (const board of boards) {
      for (const l of this.slaveLinks.values()) {
        if (l.master !== board || boards.includes(l.slave)) continue;
        boards.push(l.slave);
        links.push(l);
      }
    }
    return links;
  }

  /**
   * A board has run a little further: its slaves go on to where it is, and
   * theirs. Not from one that is run so itself: with two boards that are each
   * other's slaves each would take the other along for ever.
   */
  private lead(master: string): void {
    if (this.leading !== null) return;
    this.leading = master;
    try {
      for (const l of this.followers.get(master) ?? []) l.time.follow();
    } finally {
      this.leading = null;
    }
  }

  /**
   * How long the next frame of a slave's own is (PeripheralGuest.keepTo): to
   * the furthest of its masters. One that is a slave of this board too, through
   * however many others, is none to wait for: it waits for this one, and each
   * takes the other along.
   */
  private left(slave: string): number | null {
    const times = new Set<SlaveTime>(); // one for all the buses between two boards
    for (const l of this.slaveLinks.values()) {
      if (l.slave === slave && !this.followers.get(slave)?.some((f) => f.slave === l.master))
        times.add(l.time);
    }
    const left = [...times].map((t) => t.left()).filter((s) => s !== null);
    return left.length > 0 ? Math.max(...left) : null;
  }

  /** Every slave whose lines reach a master, by owner. */
  private wantedSlaves(): Map<string, SlaveLink> {
    const want = new Map<string, SlaveLink>();
    if (!this.resolver.resolveAll) return want;
    for (const [id, f] of this.fabrics) {
      f.spiPeripherals.forEach((port, i) => this.wantSpiSlave(want, id, port, i));
      f.i2cPeripherals.forEach((port, i) => this.wantI2cSlave(want, id, port, i));
    }
    return want;
  }

  /** What the net of a board's pin reaches beyond the board itself. */
  private netBeyond(boardId: string, pin: number): { pins: BoardPin[]; rail: 'gnd' | 'vcc' | null } {
    const pins: BoardPin[] = [];
    let rail: 'gnd' | 'vcc' | null = null;
    if (pin >= 0) {
      for (const r of this.resolver.resolveAll!({ kind: 'board', boardId, pin })) {
        if (r.kind === 'rail') rail = r.rail;
        else if (r.kind === 'board' && r.boardId !== boardId) pins.push(r);
      }
    }
    return { pins, rail };
  }

  private wantSpiSlave(want: Map<string, SlaveLink>, id: string, port: SpiPeripheralPort, index: number): void {
    const { enabled, mode, bitOrder } = port.config();
    if (!enabled) return;
    const lines = port.pins;
    const mosiNet = this.netBeyond(id, lines.mosi).pins;
    const misoNet = this.netBeyond(id, lines.miso).pins;
    const ssNet = this.netBeyond(id, lines.ss);
    // Selected for good: by its program, or by a wire to ground.
    const always = lines.ss < 0 || (ssNet.pins.length === 0 && ssNet.rail === 'gnd');
    // Another slave on the clock's net clocks nothing.
    const masters = this.netBeyond(id, lines.sck).pins.filter((m) => !this.isSpiSlave(m));
    const label = `${this.boardName(id)} (SPI slave)`;
    let selected = always;
    for (const sck of masters) {
      const on = (net: BoardPin[]) => net.find((p) => p.boardId === sck.boardId);
      const mosi = on(mosiNet);
      const miso = on(misoNet);
      const cs = on(ssNet.pins) ?? ssNet.pins.find((p) => !masters.some((m) => m.boardId === p.boardId));
      if (!always && !cs) continue;
      selected = true;
      const master = this.fabric(sck.boardId);
      const select = cs?.boardId === sck.boardId ? cs.pin : null;
      const drive = (level: boolean) => this.fabric(id).pins?.driveInput?.(lines.ss, level);
      // A link that is cut lets go of SS, but the wire may still be there, and the master hold it low.
      const wired = () => this.netBeyond(id, lines.ss).pins.some((p) => p.boardId === sck.boardId && p.pin === select);
      const owner = `spi-slave:${id}:${index}@${sck.boardId}`;
      const desc: SpiDeviceDescriptor = {
        owner,
        label,
        pins: { sck, ...(mosi && { mosi }), ...(miso && { miso }), ...(cs && { cs }) },
        // A master that never drives the line never selects the slave.
        csWhenFloating: 'deselected',
        ...(mode !== undefined && { modes: [mode] }),
        ...(bitOrder && { bitOrder }),
      };
      const time = this.slaveTime(want, sck.boardId, id, port.guest);
      want.set(owner, {
        port,
        slave: id,
        master: sck.boardId,
        key: [sck.pin, mosi?.pin, miso?.pin, cs?.boardId, cs?.pin, lines.ss, mode, bitOrder].join(),
        time,
        ss: select === null ? -1 : lines.ss,
        dataPins: () => port.pins,
        attach: () => {
          if (select !== null && master.level(select)) drive(true); // high already: no edge tells
          let cut = false;
          const link = new SpiSlaveLink(port, time, {
            hz: () => {
              const c = master.spiBuses.get(sck.pin)?.controller?.config();
              return c?.enabled ? (c.hz ?? 1_000_000) : 0;
            },
            mosi: mosi !== undefined,
            lsbFirst: bitOrder === 'lsb',
            ss: select === null ? undefined : (level) => drive(level && !(cut && wired() && !master.level(select))),
          });
          const handle = this.attachSpi(desc, link);
          return {
            ...handle,
            dispose: () => {
              cut = true;
              handle.dispose();
            },
          };
        },
      });
    }
    if (selected || masters.length === 0) return;
    // A part that only listens there holds nothing: the line is open.
    const part = this.plain.on(id, lines.ss).find((p) => p.drives() === true);
    if (part) {
      // The line is not open: a part holds it, which the bus does not follow.
      this.emitWiring({
        code: 'spi-cs-from-part',
        bus: 'spi',
        boardId: id,
        owners: [`spi-slave:${id}:${index}`, part.componentId],
        message:
          `${label}: its SS is wired to ${part.label} (its ${part.pad}), a part, and to no pin ` +
          `of the board that clocks it. The bus takes the select of a slave board from a pin of ` +
          `its master, not from a part, so it is never selected. Wire SS straight to a GPIO of ` +
          `that board.`,
      });
      return;
    }
    this.emitWiring({
      code: 'spi-cs-floating',
      bus: 'spi',
      boardId: id,
      owners: [`spi-slave:${id}:${index}`],
      message:
        `${label}: its SS is wired to no pin of the board that clocks it, so it is never selected. ` +
        `Wire SS to a GPIO of that board, or to GND if it is the only device on the bus.`,
    });
  }

  private isSpiSlave({ boardId, pin }: BoardPin): boolean {
    const ports = this.fabrics.get(boardId)?.spiPeripherals ?? [];
    return ports.some((p) => p.config().enabled && p.pins.sck === pin);
  }

  private wantI2cSlave(want: Map<string, SlaveLink>, id: string, port: I2cPeripheralPort, index: number): void {
    const addresses = [...port.addresses()];
    if (addresses.length === 0) return;
    const sclNet = this.netBeyond(id, port.pins.scl).pins;
    for (const sda of this.netBeyond(id, port.pins.sda).pins) {
      const scl = sclNet.find((p) => p.boardId === sda.boardId);
      if (!scl) continue;
      const owner = `i2c-slave:${id}:${index}@${sda.boardId}`;
      const time = this.slaveTime(want, sda.boardId, id, port.guest);
      want.set(owner, {
        port,
        slave: id,
        master: sda.boardId,
        key: `${addresses.join()}|${sda.pin}|${scl.pin}`,
        time,
        ss: -1,
        attach: () => {
          const link = new I2cSlaveLink(port, time);
          const label = `${this.boardName(id)} (I2C slave)`;
          const handle = this.attachI2c({ owner, label, pins: { sda, scl }, onlyOn: sda.boardId, addresses }, link);
          return {
            ...handle,
            dispose: () => {
              handle.dispose();
              port.target.boardReset?.();
            },
          };
        },
      });
    }
  }

  /** The time of a slave by its master's: one for every bus between the two, tied to the one of the other way round. */
  private slaveTime(want: Map<string, SlaveLink>, master: string, slave: string, guest: PeripheralGuest): SlaveTime {
    const links = [...this.slaveLinks.values(), ...want.values()];
    const same = links.find((l) => l.master === master && l.slave === slave && l.port.guest === guest);
    if (same) return same.time;
    const time = new SlaveTime(this.fabric(master).targetClock, guest);
    const back = links.find((l) => l.master === slave && l.slave === master);
    if (back) time.tie(back.time);
    return time;
  }

  private boardName(boardId: string): string {
    return this.resolver.boardName?.(boardId) ?? boardId;
  }

  /**
   * The master whose bus drives this pad of another board, or null: the SS of
   * an SPI slave has each edge of the select from there at its moment, through
   * whatever the line goes, and nothing else is to write it meanwhile.
   */
  padDriver(boardId: string, pin: number): string | null {
    for (const l of this.slaveLinks.values()) if (l.slave === boardId && l.ss === pin) return l.master;
    return null;
  }

  /** Does a bus put its own levels on this pad: the select of a slave, or the answers of a device? */
  drivesPad(boardId: string, pin: number): boolean {
    return (
      this.padDriver(boardId, pin) !== null || (this.fabrics.get(boardId)?.answersOn(pin) ?? false)
    );
  }

  /**
   * In how long, from `to`'s present, a level lands there that `from` puts now
   * on another wire between them, in seconds; null when no bus holds the two
   * together. Boards run in turn, a frame each, and nothing says more of the
   * clocks of two of them. But a slave is run on to its master's present, so
   * the master's level lands at once; and a slave that its master takes along
   * is never far behind it.
   */
  aheadOf(from: string, to: string): number | null {
    let back: SlaveLink | null = null;
    for (const l of this.slaveLinks.values()) {
      if (l.slave === from && l.master === to) back = l;
      else if (l.master === from && l.slave === to && this.leading !== to) {
        l.time.catchUp();
        return 0;
      }
    }
    return back && back.time.lands();
  }

  // ── Boards ────────────────────────────────────────────────────────────────

  fabric(boardId: string): BoardBusFabric {
    let f = this.fabrics.get(boardId);
    if (!f) {
      f = new BoardBusFabric(
        boardId,
        () => this.resolver.boardKind(boardId),
        // "The worker has no model of this part" is a verdict about the engine
        // the board will run on, and that engine is only decided at Run
        // (DelegatingEsp32Bridge picks JS or QEMU per run). Said at wiring
        // time it was said about the stock QEMU bridge a board starts with
        // before the overlay rebuilds it, and users read "runs in the backend
        // and has no model of the part" about a BME280 that answered fine two
        // seconds later. So it waits for the board to run, like the wiring
        // verdicts; the run re-places every device and says it then if true.
        (d) => (d.code === 'bus-remote-responder-missing' ? this.emitWiring(d) : this.emit(d)),
        () => this.i2cMapChanged(boardId),
        () => this.uartMapChanged(boardId),
        (a, b) => this.resolver.joined?.(boardId, a, b) ?? false,
        (use) => this.firstUse(boardId, use),
        (pin) => this.heldBy(boardId, pin),
        () => this.controllerMoved(boardId),
      );
      const fab = f;
      const hooks = [
        f.onBind(() => {
          this.rewatch(fab);
          // A board that binds (Run) may be the slave or the master of a link.
          for (const port of [...fab.spiPeripherals, ...fab.i2cPeripherals]) port.onChange(() => this.relinkSlaves());
          this.relinkSlaves();
        }),
        f.onReset(() => this.rewatch(fab)),
        f.onBind(() => this.lines.restarted(boardId)),
        f.onReset((runsOn) => this.lines.restarted(boardId, runsOn)),
      ];
      this.fabricHooks.set(boardId, hooks);
      this.fabrics.set(boardId, f);
    }
    return f;
  }

  /** Whether a UART is writing a frame on this pad of a board, edge by edge. See BoardBusFabric.uartFrameDue. */
  uartFrameDue(boardId: string, pin: number): boolean {
    return this.fabrics.get(boardId)?.uartFrameDue(pin) ?? false;
  }

  /**
   * The hardware I2C or SPI line routed to a board's pin now, or null (also
   * for a board with no fabric yet). See BoardBusFabric.hardwareSignalOf.
   */
  hardwareSignalOf(boardId: string, pin: number): HardwareBusSignal | null {
    return this.fabrics.get(boardId)?.hardwareSignalOf(pin) ?? null;
  }

  /** Bind (or re-bind) a board's engine. `sim` may be any simulator object. */
  bindBoard(boardId: string, sim: unknown): void {
    const binding: EngineBinding | null = isBusCapable(sim) ? sim.getBusBinding() : null;
    this.fabric(boardId).bind(binding);
  }

  bindEngine(boardId: string, binding: EngineBinding | null): void {
    this.fabric(boardId).bind(binding);
  }

  /** The board is gone: its devices fall off their buses. */
  unbindBoard(boardId: string): void {
    const f = this.fabrics.get(boardId);
    if (!f) return;
    f.bind(null);
    if (!this.resolver.boards().includes(boardId)) this.dropFabric(boardId);
  }

  private dropFabric(boardId: string): void {
    const f = this.fabrics.get(boardId);
    if (!f) return;
    for (const e of this.spi.values()) if (e.fabric === f) this.unplace(e);
    // A target on this board and on another loses this board's bus only,
    // and the next recompute places it again where the circuit says.
    for (const e of this.i2c.values()) if (e.placements.some((p) => p.fabric === f)) this.unplaceI2c(e);
    for (const e of this.uart.values()) if (e.rx?.fabric === f || e.tx?.fabric === f) this.unplaceUart(e);
    for (const off of this.fabricHooks.get(boardId) ?? []) off();
    this.fabricHooks.delete(boardId);
    f.dispose();
    this.fabrics.delete(boardId);
    this.lines.forget(boardId);
    // The other boards' nets on a wire to this one still name its nets.
    this.relinkUart();
  }

  /** Whether the board has a guest clock, for a part that has to keep one. */
  hasClock(boardId: string): boolean {
    return (this.fabrics.get(boardId)?.clock ?? null) !== null;
  }

  // ── Digital lines between boards (boardLines.ts) ──────────────────────────

  /**
   * Install what carries them, or take it out (null). The parts that are there
   * attach again for it.
   */
  setBoardLines(make: MakeBoardLines | null): void {
    this.lines.clear();
    this.lines =
      make?.({
        resolver: () => this.resolver,
        fabric: (boardId) => this.fabrics.get(boardId),
        aheadOf: (from, to) => this.aheadOf(from, to),
        padDriver: (boardId, pin) => this.padDriver(boardId, pin),
      }) ?? NO_BOARD_LINES;
  }

  /**
   * Put the pins of a part on the lines its wires make, over every board they
   * reach. The pads the part then puts on an SPI, I2C or UART bus are the
   * bus's: the handle withholds them.
   */
  attachDigital(desc: DigitalPartDescriptor): DigitalPartHandle {
    const { componentId, label, drives } = desc;
    // Not started: until its setup has run it has not said which pads a bus takes.
    const noted = this.plain.note(
      { componentId, label, pads: desc.pins.map((p) => p.pad), drives, home: desc.boardId },
      false,
    );
    const handle = this.lines.attach(desc);
    return {
      withhold: (pads, onBus) => {
        noted.withhold(pads, onBus);
        handle.withhold(pads, onBus);
      },
      settle: (begin) => {
        handle.settle(begin);
        noted.started();
      },
      dispose: () => {
        noted.dispose();
        handle.dispose();
      },
    };
  }

  // ── What the buses leave out (leftOut.ts) ─────────────────────────────────

  /** The pads of the parts that no bus carries. */
  private readonly plain = new PlainPads(
    () => this.resolver,
    () => {
      for (const f of this.fabrics.values()) f.lookAgain();
    },
  );

  /**
   * A part that hears its pins itself and has none on a line between boards (a
   * logic gate): the buses carry none of its pads, and a board says so when
   * one of them is on a line of its bus. What comes back forgets the part.
   */
  notePlainPads(part: PlainPart): () => void {
    return this.plain.note(part).dispose;
  }

  private readonly around: Around = {
    boardName: (id) => this.boardName(id),
    plainPads: (id, pin) => this.plain.on(id, pin),
    reach: (componentId) => this.plain.reach(componentId),
    devices: (id, bus) => {
      const found = new Set<string>();
      const part = (desc: { owner: string; componentId?: string }) =>
        found.add(desc.componentId ?? desc.owner);
      if (bus === 'spi') {
        for (const e of this.spi.values()) if (e.bus?.boardId === id) part(e.desc);
      } else if (bus === 'i2c') {
        for (const e of this.i2c.values()) {
          if (e.placements.some((p) => p.bus.boardId === id)) part(e.desc);
        }
      } else {
        for (const e of this.uart.values()) {
          if (e.rx?.net.boardId === id || e.tx?.net.boardId === id) part(e.desc);
        }
      }
      return found;
    },
    i2cTargetWired: (id) => {
      // On its bus or not: one with no supply, or with one line on the board only, is on none.
      // Every pad, as in legOn(): the line may come past a second pad of another board.
      for (const { desc } of this.i2c.values()) {
        for (const pin of [desc.pins.sda, desc.pins.scl]) {
          const ref = this.ref(desc, pin);
          const reached = this.resolver.resolveAll?.(ref, true) ?? [this.resolver.resolve(ref)];
          if (reached.some((r) => r.kind === 'board' && r.boardId === id)) return true;
        }
      }
      return false;
    },
    beyond: (id, pin) => (this.resolver.resolveAll ? this.netBeyond(id, pin).pins : []),
    engine: (id) => {
      const f = this.fabrics.get(id);
      // A board that does not run has the engine of its last run, or none yet.
      if (!f?.bound || !this.runs(id)) return null;
      return {
        signalOf: (pin) => f.hardwareSignalOf(pin, true),
        i2cSlaves: f.i2cPeripherals.length,
        spiSlaves: f.spiPeripherals.length,
      };
    },
    spiDevices: (id, sck) => {
      const bus = this.fabrics.get(id)?.spiBuses.get(sck);
      const found: SpiOnBus[] = [];
      if (!bus) return found;
      for (const { desc, member, bus: on } of this.spi.values()) {
        if (on !== bus) continue;
        const link = this.slaveLinks.get(desc.owner);
        const data = link?.dataPins?.();
        const slave = link && data && { boardId: link.slave, mosi: data.mosi, miso: data.miso };
        const leg = desc.pins.mosi;
        // A slave board has its MOSI on its master's pin or elsewhere.
        let dataIn: SpiOnBus['dataIn'] = 'elsewhere';
        if (member.mosiPin !== undefined) dataIn = 'board';
        else if (!slave) dataIn = leg === undefined ? 'none' : this.legOn(this.ref(desc, leg), id);
        found.push({
          owner: desc.owner,
          name: nameOf(desc),
          ...(slave && { slave }),
          dataIn,
          answers: answersOnMiso(member),
        });
      }
      return found;
    },
    spiDevicesElsewhere: (id, sck) => {
      const found: Array<{ owner: string; name: string; boardId: string }> = [];
      for (const { desc, bus } of this.spi.values()) {
        // A board that is the slave of two masters is linked to each: it is no device that
        // one of them has.
        if (!bus || bus.boardId === id || this.slaveLinks.has(desc.owner)) continue;
        const ref = this.ref(desc, desc.pins.sck);
        const reached = this.resolver.resolveAll?.(ref, true) ?? [];
        if (reached.some((r) => r.kind === 'board' && r.boardId === id && r.pin === sck))
          found.push({ owner: desc.owner, name: nameOf(desc), boardId: bus.boardId });
      }
      return found;
    },
  };

  /**
   * A board has an SPI or I2C controller on other pins than it had: the other boards look at
   * their lines again, for what they were told of its pins was of the pins before. It looks at
   * that controller again by itself.
   */
  private controllerMoved(boardId: string): void {
    for (const [id, f] of this.fabrics) if (id !== boardId) f.lookAgain();
  }

  /**
   * Where a leg of a device is, as the board that clocks it sees it (SpiOnBus.dataIn). The net of
   * a leg may reach the pads of two boards, of which `resolve` names the first it meets, and the
   * walk goes on from the pads it names only: every pad that a wire joins to one it names is
   * asked for, or a leg that comes past the second pad of another board would be on no pin of
   * this one. Past a pin of another board the walk crosses no resistor, so a leg that a wire
   * joins to this board is always found, and one that is not may still reach it. A leg that no
   * resolver can say is unwired is taken to be on something.
   *
   * On a rail only when the walk names one and no pin of any board: then its pad is on the
   * leg's own node. `resolve` names a rail past a resistor too, and the walk names the one past
   * a resistor on a board pin it found: both are a pull, on a leg that takes what drives it.
   */
  private legOn(ref: PinRef, boardId: string): 'board' | 'gnd' | 'vcc' | 'elsewhere' | 'open' {
    const walked = this.resolver.resolveAll?.(ref, true);
    const reached = walked ?? [this.resolver.resolve(ref)];
    if (reached.some((r) => r.kind === 'board' && r.boardId === boardId)) return 'board';
    if (walked && !walked.some((r) => r.kind === 'board')) {
      for (const r of walked) if (r.kind === 'rail') return r.rail;
    }
    if (ref.kind === 'component' && this.resolver.wired?.(ref) === false) return 'open';
    return 'elsewhere';
  }

  /** The parts with a plain pad on the net of a board's pin that hold it now, or cannot say. */
  private heldBy(boardId: string, pin: number): readonly string[] {
    const held: string[] = [];
    try {
      for (const pad of this.plain.on(boardId, pin)) {
        if (pad.drives() !== false) held.push(pad.componentId);
      }
    } catch (err) {
      // Asked inside an edge of the pad: a part that cannot be asked must not break it.
      console.warn(`[busRegistry] ${boardId}: who holds pin ${pin} is not known`, err);
    }
    return held;
  }

  /** A controller of a board did the first thing on its lines since they were last looked at. */
  private firstUse(boardId: string, use: BusUse): void {
    let said: BusDiagnostic[];
    try {
      said = leftOut(boardId, use, this.around);
    } catch (err) {
      // This runs inside the transfer it is about: a note that fails must not break it.
      console.warn(`[busRegistry] ${boardId}: what its ${use.bus} leaves out is not known`, err);
      return;
    }
    for (const d of said) this.emitWiring(d);
  }

  /** Counts the runs: what says a thing once a run compares it (Interconnect). */
  run = 0;

  /**
   * A signal went over a wire between two boards that run (edges closer than
   * such a wire keeps apart), and the engine of one of them gives no clock to
   * time a wire by: what goes between the two has lost its time.
   */
  lineWithoutClock(from: string, to: string, closerThanS: number): void {
    // A board that does not run reads nothing, and has the engine of its last run.
    if (from === to || !this.runs(from) || !this.runs(to)) return;
    const clockless = [from, to].filter((id) => {
      const f = this.fabrics.get(id);
      return f?.bound === true && f.clock === null;
    });
    if (clockless.length === 0) return;
    const names = clockless.map((id) => this.boardName(id));
    const other = clockless.length === 1 ? this.boardName(clockless[0] === from ? to : from) : null;
    const message =
      (names.length > 1
        ? `The emulators of ${names.join(' and ')} give`
        : `The emulator of ${names[0]} gives`) +
      ` no clock to time a wire by. A level, and the bytes of a serial port, go ` +
      (other ? `between it and ${other}` : 'between them') +
      `. Edges less than ${Math.round(closerThanS * 1000)} ms apart, and anything that is read ` +
      `by its timing (a bus moved pin by pin, a pulse width, a PWM), do not arrive as they ` +
      `were sent.`;
    const owners = [from, to].sort();
    for (const boardId of [from, to]) {
      this.emitWiring({ code: 'line-no-clock', bus: 'line', boardId, owners, message });
    }
  }

  /** Whether two pads of boards are on one of those lines, which then carries what the first does to the second. */
  sharesLine(fromBoard: string, fromPin: number, toBoard: string, toPin: number): boolean {
    return this.lines.joins(fromBoard, fromPin, toBoard, toPin);
  }

  /** Whether a pin of a board, or the key of a chip's there, is on one of those lines. */
  onLine(boardId: string, pin: number): boolean {
    return this.lines.has(boardId, pin);
  }

  /** Whether a line has an edge on its way to this pin, which has not landed. */
  lineEdgesDue(boardId: string, pin: number): boolean {
    return this.lines.due(boardId, pin);
  }

  /** How many edges the lines have put on this pin so far. */
  lineLandings(boardId: string, pin: number): number {
    return this.lines.landings(boardId, pin);
  }

  /** The board pads on one line with this pin, which may be the key of a chip's. */
  linePads(boardId: string, pin: number): Array<{ boardId: string; pin: number }> {
    return this.lines.padsWith(boardId, pin);
  }

  // ── SPI devices ───────────────────────────────────────────────────────────

  /**
   * Put a device on the bus its wiring says it is on. Registering an owner
   * that already exists replaces it: a remount that skipped its cleanup can
   * never leave a stale twin listening.
   */
  attachSpi(desc: SpiDeviceDescriptor, device: SpiDevice): BusHandle {
    this.spi.get(desc.owner) && this.detachSpi(desc.owner);
    const entry: SpiEntry = {
      desc,
      device,
      member: {
        owner: desc.owner,
        desc,
        device,
        selected: false,
        reverse: false,
        checked: false,
      },
      fabric: null,
      bus: null,
      cs: { kind: 'const', active: false },
      key: '',
      unwatch: null,
    };
    this.spi.set(desc.owner, entry);
    this.place(entry);
    let disposed = false;
    return {
      dispose: () => {
        if (disposed) return;
        disposed = true;
        if (this.spi.get(desc.owner) === entry) this.detachSpi(desc.owner);
      },
      attrsChanged: () => {
        if (!disposed && this.spi.get(desc.owner) === entry) this.spiAttrsChanged(entry);
      },
    };
  }

  private detachSpi(owner: string): void {
    const e = this.spi.get(owner);
    if (!e) return;
    this.unplace(e);
    this.spi.delete(owner);
    this.sentAttrs.delete(owner);
  }

  /**
   * Tell the host of this device's portable model its inputs now. Only a
   * device that is on a bus and HAS a model is anywhere a host could run it;
   * the listener (the store) decides whether that bus's board is remote at
   * all, since only it knows which simulator holds the board.
   */
  private spiAttrsChanged(e: SpiEntry): void {
    if (!e.bus || !e.desc.remoteAttrs) return;
    if (!hasRemoteModel(e.desc)) return;
    const attrs = e.desc.remoteAttrs();
    const key = attrsKey(attrs);
    if (this.sentAttrs.get(e.desc.owner) === key) return;
    this.sentAttrs.set(e.desc.owner, key);
    for (const l of this.attrListeners) {
      try {
        l(e.bus.boardId, e.desc.owner, attrs);
      } catch {
        /* a broken listener must not break the bus */
      }
    }
  }

  /** Called with a device's new live inputs (see `BusHandle.attrsChanged`). */
  onSpiAttrsChange(listener: SpiAttrsListener): () => void {
    this.attrListeners.add(listener);
    return () => this.attrListeners.delete(listener);
  }

  private ref(desc: { componentId?: string; owner: string }, pin: DevicePin): PinRef {
    return typeof pin === 'string'
      ? { kind: 'component', componentId: desc.componentId ?? desc.owner, pinName: pin }
      : pin;
  }

  private resolve(desc: SpiDeviceDescriptor, pin: DevicePin | undefined): ResolvedPin {
    if (pin === undefined) return { kind: 'floating' };
    return this.resolver.resolve(this.ref(desc, pin));
  }

  /** Compute where a device belongs and move it there if that changed. */
  private place(e: SpiEntry): void {
    const { desc } = e;
    if (isDark(desc.componentId ?? desc.owner)) return void (e.key !== '' && this.unplace(e));
    const sck = this.resolve(desc, desc.pins.sck);
    if (sck.kind !== 'board') {
      if (e.key !== '') this.unplace(e);
      return;
    }
    const board = sck.boardId;
    const onBoard = (p: ResolvedPin): number | undefined =>
      p.kind === 'board' && p.boardId === board ? p.pin : undefined;
    const mosi = onBoard(this.resolve(desc, desc.pins.mosi));
    const miso = onBoard(this.resolve(desc, desc.pins.miso));
    if (desc.pins.miso !== undefined && miso === undefined && !e.device.writeOnly) {
      // The chip has a data-out leg and it reaches nothing on this board, so it
      // cannot answer. Silence here reads as a dead chip, which is exactly the
      // wiring mistake worth naming. Not for a write-only model: leaving its
      // SDO open is how most panels are wired, and "wire it or the chip never
      // answers" would be advice about an answer that does not exist.
      this.emitWiring({
        code: 'spi-wiring',
        bus: 'spi',
        boardId: board,
        owners: [desc.owner],
        message:
          `${nameOf(desc)}: its MISO is not wired to the board, so the chip can clock bytes in ` +
          `but never answers. Wire it to the controller's MISO pin.`,
      });
    }
    const cs = this.csSource(desc, board);
    const key = `${board}|${sck.pin}|${mosi ?? ''}|${miso ?? ''}|${JSON.stringify(cs)}`;
    if (key === e.key && e.bus) return;
    this.unplace(e);
    const fabric = this.fabric(board);
    const bus = fabric.busFor(sck.pin);
    e.member.mosiPin = mosi;
    e.member.misoPin = miso;
    e.fabric = fabric;
    e.bus = bus;
    e.cs = cs;
    e.key = key;
    bus.add(e.member);
    fabric.memberAdded(bus);
    this.watch(e);
    this.spiMapChanged(board);
  }

  private unplace(e: SpiEntry): void {
    e.unwatch?.();
    e.unwatch = null;
    if (e.bus) {
      e.bus.setSelected(e.member, false);
      e.bus.remove(e.member.owner);
      e.fabric?.releaseIfEmpty(e.bus);
    }
    const board = e.bus?.boardId ?? null;
    e.bus = null;
    e.fabric = null;
    e.key = '';
    if (board !== null) this.spiMapChanged(board);
  }

  private csSource(desc: SpiDeviceDescriptor, board: string): CsSource {
    if (desc.pins.cs === undefined) return { kind: 'none' };
    const activeLow = (desc.csActive ?? 'low') === 'low';
    const cs = this.resolve(desc, desc.pins.cs);
    switch (cs.kind) {
      case 'board':
        if (cs.boardId === board) return { kind: 'pin', pin: cs.pin };
        this.emitWiring({
          code: 'spi-cross-board',
          bus: 'spi',
          boardId: board,
          owners: [desc.owner],
          message:
            `${nameOf(desc)}: its clock comes from one board and its chip select from another; ` +
            `the chip select is treated as unconnected.`,
        });
        return this.floating(desc, board);
      case 'chip':
        return { kind: 'pin', pin: cs.pin, viaChip: true };
      case 'rail':
        return { kind: 'const', active: (cs.rail === 'gnd') === activeLow };
      default:
        return this.floating(desc, board);
    }
  }

  private floating(desc: SpiDeviceDescriptor, board: string): CsSource {
    if (desc.csWhenFloating === 'selected') return { kind: 'const', active: true };
    this.emitWiring({
      code: 'spi-cs-floating',
      bus: 'spi',
      boardId: board,
      owners: [desc.owner],
      message:
        `${nameOf(desc)}: its chip select is not connected, so the chip never answers. Wire CS to ` +
        `a GPIO, or to GND if it is the only device on the bus.`,
    });
    return { kind: 'const', active: false };
  }

  /** Start tracking the chip select of a placed device. */
  private watch(e: SpiEntry): void {
    e.unwatch?.();
    e.unwatch = null;
    const { fabric, bus } = e;
    if (!fabric || !bus) return;
    const cs = e.cs;
    // The select as a port whose engine runs on another thread follows it (setBusQuery).
    e.member.select =
      cs.kind !== 'pin'
        ? { active: cs.kind === 'none' || cs.active }
        : cs.viaChip
          ? null
          : { pin: cs.pin, activeHigh: (e.desc.csActive ?? 'low') === 'high' };
    if (cs.kind === 'none') {
      bus.setSelected(e.member, true);
      return;
    }
    if (cs.kind === 'const') {
      bus.setSelected(e.member, cs.active);
      return;
    }
    const activeHigh = (e.desc.csActive ?? 'low') === 'high';
    const update = () => {
      const lvl = fabric.level(cs.pin);
      // Never driven (or just reset): the line floats and the chip is not selected.
      bus.setSelected(e.member, lvl === undefined ? false : lvl === activeHigh);
    };
    e.unwatch = fabric.watchLevel(cs.pin, update);
    update();
  }

  /** A board was re-bound or reset: chip selects read from new pins. */
  private rewatch(f: BoardBusFabric): void {
    for (const e of this.spi.values()) if (e.fabric === f) this.watch(e);
  }

  // ── I2C targets ───────────────────────────────────────────────────────────

  /**
   * Put an I2C target on the bus its SDA net is. As with SPI, registering an
   * owner that already exists replaces it. A chip with several addresses
   * registers them all in ONE descriptor: they are one identity, and they
   * leave together when its handle is disposed.
   */
  attachI2c(desc: I2cTargetDescriptor, target: I2cTarget): BusHandle {
    this.i2c.get(desc.owner) && this.detachI2c(desc.owner);
    const addresses: number[] = [];
    for (const a of desc.addresses) {
      if (Number.isInteger(a) && a >= 0 && a <= 0x7f && !addresses.includes(a)) addresses.push(a);
    }
    const entry: I2cEntry = { desc, target, addresses, placements: [], key: '' };
    this.i2c.set(desc.owner, entry);
    this.placeI2c(entry);
    // A new owner is news to every board's map, not only the one it landed
    // on: to the others it is an owner they must keep silent (unplacedI2cOwners).
    this.i2cMapChangedEverywhere();
    let disposed = false;
    return {
      dispose: () => {
        if (disposed) return;
        disposed = true;
        // By identity: a stale handle never removes the owner's newer registration.
        if (this.i2c.get(desc.owner) === entry) this.detachI2c(desc.owner);
      },
      // I2C targets carry no portable model yet (F5-SPEC, out of scope).
      attrsChanged: () => {},
    };
  }

  private detachI2c(owner: string): void {
    const e = this.i2c.get(owner);
    if (!e) return;
    this.unplaceI2c(e);
    this.i2c.delete(owner);
    this.i2cMapChangedEverywhere();
  }

  private placeI2c(e: I2cEntry): void {
    const { desc } = e;
    if (isDark(desc.componentId ?? desc.owner)) return this.unplaceI2c(e);
    const ref = (pin: DevicePin): PinRef =>
      typeof pin === 'string'
        ? { kind: 'component', componentId: desc.componentId ?? desc.owner, pinName: pin }
        : pin;
    const sdaRef = ref(desc.pins.sda);
    const sclRef = ref(desc.pins.scl);
    const sda = this.resolver.resolve(sdaRef);
    const scl = this.resolver.resolve(sclRef);
    // Every board both lines reach: a net wired from one board's SDA to
    // another's carries the chip to both masters. The board `resolve` names
    // comes first, so `i2cPlacement` and the diagnostics speak of that one.
    const wanted: Array<{ boardId: string; sda: number; scl: number }> = [];
    if (sda.kind === 'board' && scl.kind === 'board' && sda.boardId === scl.boardId) {
      wanted.push({ boardId: sda.boardId, sda: sda.pin, scl: scl.pin });
    }
    if (this.resolver.resolveAll && desc.onlyOn === undefined) {
      const sclOn = new Map<string, number>();
      for (const p of this.resolver.resolveAll(sclRef)) if (p.kind === 'board') sclOn.set(p.boardId, p.pin);
      for (const p of this.resolver.resolveAll(sdaRef)) {
        if (p.kind !== 'board') continue;
        const c = sclOn.get(p.boardId);
        if (c === undefined || wanted.some((w) => w.boardId === p.boardId)) continue;
        wanted.push({ boardId: p.boardId, sda: p.pin, scl: c });
      }
    }
    if (wanted.length === 0) {
      if (e.key !== '') this.unplaceI2c(e);
      const board = sda.kind === 'board' ? sda.boardId : scl.kind === 'board' ? scl.boardId : null;
      // A chip neither of whose lines reaches a board is a part that is not
      // wired yet, which is every I2C part the moment it is dropped on the
      // canvas and, while a project loads, possibly every one of them. SPI
      // stays quiet about a device until its clock reaches a board, and so
      // does this: the silence is right (the chip is on no bus), and a note
      // about each part the user has not wired yet would bury the one that
      // is actually half wired.
      if (board === null) return;
      // A chip with one line on a board is half wired: on the bench it is
      // silent, and silence with no reason reads as a dead chip.
      this.emitWiring({
        code: 'i2c-wiring',
        bus: 'i2c',
        boardId: board,
        owners: [desc.owner],
        message:
          sda.kind === 'board' && scl.kind === 'board'
            ? `${nameOf(desc)}: its SDA goes to ${sda.boardId} and its SCL to ${scl.boardId}; ` +
              `a chip can only be on one board's bus, so it does not answer.`
            : `${nameOf(desc)}: its SDA ${describePin(sda)} and its SCL ${describePin(scl)}, so the ` +
              `chip does not answer. Wire both to the board's I2C pins (or to any two GPIOs for ` +
              `software I2C).`,
      });
      return;
    }
    const key = wanted.map((w) => `${w.boardId}|${w.sda}|${w.scl}`).join(';');
    if (key === e.key && e.placements.length === wanted.length) return;
    this.unplaceI2c(e);
    for (const w of wanted) {
      const fabric = this.fabric(w.boardId);
      const bus = fabric.i2cBusFor(w.sda);
      const member: I2cMember = {
        owner: desc.owner,
        desc,
        target: e.target,
        addresses: e.addresses,
        sclPin: w.scl,
        clocked: false,
      };
      e.placements.push({ member, fabric, bus });
      bus.add(member);
      fabric.i2cMembershipChanged(bus);
    }
    e.key = key;
    // A chip has one clock, as it has one crystal: on two boards' buses it
    // keeps the time of the board `resolve` names.
    e.target.setClock?.(e.placements[0].fabric.targetClock);
  }

  private unplaceI2c(e: I2cEntry): void {
    const gone = e.placements;
    e.placements = [];
    e.key = '';
    if (gone.length > 0) e.target.setClock?.(null);
    for (const { bus, fabric } of gone) {
      bus.remove(e.desc.owner);
      fabric.i2cMembershipChanged(bus);
    }
  }

  // ── UART endpoints ────────────────────────────────────────────────────────

  /**
   * Put a UART endpoint on the wires its legs reach. As with SPI and I2C,
   * registering an owner that already exists replaces it. The handle's
   * transmit() puts a byte on the TX leg's wire; dispose() takes both legs
   * off, by identity.
   */
  attachUart(desc: UartEndpointDescriptor, endpoint: UartEndpoint): UartHandle {
    this.uart.get(desc.owner) && this.detachUart(desc.owner);
    const entry: UartEntry = { desc, endpoint, rx: null, tx: null, key: '' };
    this.uart.set(desc.owner, entry);
    this.placeUart(entry);
    let disposed = false;
    return {
      dispose: () => {
        if (disposed) return;
        disposed = true;
        if (this.uart.get(desc.owner) === entry) this.detachUart(desc.owner);
      },
      transmit: (byte) => {
        if (disposed || this.uart.get(desc.owner) !== entry) return;
        // A TX leg on no wire transmits into the air.
        entry.tx?.net.fromEndpoint(entry.tx.member, byte);
      },
      // UART endpoints carry no portable model (F6-SPEC, out of scope).
      attrsChanged: () => {},
    };
  }

  private detachUart(owner: string): void {
    const e = this.uart.get(owner);
    if (!e) return;
    this.unplaceUart(e);
    this.uart.delete(owner);
  }

  private placeUart(e: UartEntry): void {
    const { desc } = e;
    if (isDark(desc.componentId ?? desc.owner)) return this.unplaceUart(e);
    const land = (pin: DevicePin | undefined): { boardId: string; pin: number } | null => {
      if (pin === undefined) return null;
      const ref: PinRef =
        typeof pin === 'string'
          ? { kind: 'component', componentId: desc.componentId ?? desc.owner, pinName: pin }
          : pin;
      const r = this.resolver.resolve(ref);
      // A leg on a rail, a chip net or nothing is on no wire of any board.
      return r.kind === 'board' ? { boardId: r.boardId, pin: r.pin } : null;
    };
    const rx = land(desc.pins.rx);
    const tx = land(desc.pins.tx);
    const key = `${rx ? `${rx.boardId}|${rx.pin}` : ''};${tx ? `${tx.boardId}|${tx.pin}` : ''}`;
    if (key === e.key) return;
    this.unplaceUart(e);
    const leg = (role: 'rx' | 'tx', at: { boardId: string; pin: number }): void => {
      const fabric = this.fabric(at.boardId);
      const net = fabric.uartNetFor(at.pin);
      const member = uartMember(desc, e.endpoint, role);
      net.add(member);
      e[role] = { member, fabric, net }; // before the wires are linked again, from the legs
      fabric.uartMembershipChanged(net);
    };
    if (rx) leg('rx', rx);
    if (tx) leg('tx', tx);
    e.key = key;
  }

  private unplaceUart(e: UartEntry): void {
    const legs = [e.rx, e.tx];
    e.rx = null;
    e.tx = null;
    e.key = '';
    for (const l of legs) {
      if (!l) continue;
      l.net.remove(l.member.owner, l.member.role);
      l.fabric.uartMembershipChanged(l.net);
    }
  }

  /**
   * Every endpoint with a leg on `boardId`, with the controller each leg is
   * wired to, for the map a remote worker is sent. Sorted by owner.
   */
  uartMap(boardId: string): RemoteUartMapEntry[] {
    const out: RemoteUartMapEntry[] = [];
    for (const [owner, e] of this.uart) {
      const rx = e.rx?.fabric.boardId === boardId ? e.rx : null;
      const tx = e.tx?.fabric.boardId === boardId ? e.tx : null;
      if (!rx && !tx) continue;
      const m = (rx ?? tx)!.member;
      out.push({
        owner,
        rx_uart: rx?.net.controllerTx?.unit ?? null,
        tx_uart: tx?.net.controllerRx?.unit ?? null,
        rx_pin: rx?.net.pin ?? null,
        tx_pin: tx?.net.pin ?? null,
        baud: m.baud ?? null,
        frame: `${m.spec.dataBits}${m.spec.parity}${m.spec.stopBits}`,
      });
    }
    return out.sort((a, b) => (a.owner < b.owner ? -1 : a.owner > b.owner ? 1 : 0));
  }

  /** Coalesced like onI2cMapChange: once per task, per board whose UART membership may have changed. */
  onUartMapChange(listener: UartMapListener): () => void {
    this.uartMapListeners.add(listener);
    return () => this.uartMapListeners.delete(listener);
  }

  private uartMapChanged(boardId: string): void {
    // Synchronous, before anyone is told: a fabric calls this when a net is
    // born, a leg lands or a controller is (re)routed, and the wiring checks
    // that follow in the fabric must already see the peer boards.
    this.relinkUart();
    if (this.uartMapListeners.size === 0) return;
    this.uartDirty.add(boardId);
    if (this.uartFlushQueued) return;
    this.uartFlushQueued = true;
    queueMicrotask(() => {
      this.uartFlushQueued = false;
      const boards = Array.from(this.uartDirty);
      this.uartDirty.clear();
      for (const id of boards) {
        for (const l of this.uartMapListeners) {
          try {
            l(id);
          } catch {
            /* a broken listener must not break the bus */
          }
        }
      }
    });
  }

  // ── UART between boards ───────────────────────────────────────────────────

  /**
   * Link the UART nets of every wire that reaches more than one board pin, on
   * two boards or on one. A wire is walked from each board pin a bound
   * controller is routed to and from each pin an endpoint's leg landed on
   * (`resolveAll`, which follows pad-to-pad wires, directly or through a
   * breadboard, a passive or a part); the nets of the pins it reaches become
   * peers of one another (see UartNet.peers). Recomputed as a whole, from
   * scratch, on every change that can move a link: the circuit, a controller's
   * routing, a board's engine, a leg. Re-entrant calls (a net this creates asks
   * the fabric, which calls back) are folded into the running one. A resolver
   * without `resolveAll` links nothing: every board is then alone on its wires,
   * as before F6's second part, and the Interconnect's byte fan-out still
   * serves it.
   */
  private relinkUart(): void {
    if (this.uartRelinking) return;
    this.uartRelinking = true;
    try {
      const touched = new Set<UartNet>();
      for (const f of this.fabrics.values()) {
        for (const net of f.uartNets.values()) {
          if (net.peers.size === 0) continue;
          net.peers.clear();
          touched.add(net);
        }
      }
      const resolveAll = this.resolver.resolveAll?.bind(this.resolver);
      if (resolveAll) {
        const seen = new Set<string>();
        const link = (boardId: string, pin: number): void => {
          const ends = resolveAll({ kind: 'board', boardId, pin }, true).filter(
            (p) => p.kind === 'board',
          );
          if (ends.length < 2) return;
          const key = ends
            .map((e) => `${e.boardId}|${e.pin}`)
            .sort()
            .join(';');
          if (seen.has(key)) return;
          seen.add(key);
          const nets = ends.map((e) => this.fabric(e.boardId).uartNetFor(e.pin));
          for (const n of nets) {
            for (const m of nets) if (m !== n) n.peers.add(m);
            touched.add(n);
          }
        };
        for (const [boardId, f] of this.fabrics) {
          if (!f.bound) continue;
          for (const pin of f.uartControllerPins()) link(boardId, pin);
        }
        for (const e of this.uart.values()) {
          for (const leg of [e.rx, e.tx]) if (leg) link(leg.fabric.boardId, leg.net.pin);
        }
      }
      // A net that lost its peers and has no leg of its own goes; every
      // other touched net gets its decoders, emitter and wiring checks again.
      for (const net of touched) this.fabrics.get(net.boardId)?.uartMembershipChanged(net);
    } finally {
      this.uartRelinking = false;
    }
  }

  /**
   * The other pins on the wire of `boardId`'s `pin`, as the fabric has linked
   * them (sorted by board, then pin). Empty for a pin the fabric holds no net
   * on, or one wired to no other.
   */
  uartPeers(boardId: string, pin: number): Array<{ boardId: string; pin: number }> {
    const net = this.fabrics.get(boardId)?.uartNets.get(pin);
    if (!net) return [];
    return Array.from(net.peers, (p) => ({ boardId: p.boardId, pin: p.pin })).sort((a, b) =>
      a.boardId < b.boardId ? -1 : a.boardId > b.boardId ? 1 : a.pin - b.pin,
    );
  }

  /**
   * Whether a byte a controller of `fromBoardId` transmits on `fromPin`
   * reaches a controller of `toBoardId` listening on `toPin` through the
   * fabric: the two nets are peers, a controller's TX is routed to the first
   * and a controller's RX to the second. The Interconnect asks per byte and
   * keeps its own fan-out for the wires this answers false for (a board
   * whose engine publishes no UART port), so a byte never arrives twice.
   */
  servesUartWire(fromBoardId: string, fromPin: number, toBoardId: string, toPin: number): boolean {
    const src = this.fabrics.get(fromBoardId)?.uartNets.get(fromPin);
    const dst = this.fabrics.get(toBoardId)?.uartNets.get(toPin);
    if (!src || !dst || !src.peers.has(dst)) return false;
    return src.controllerTx !== null && dst.controllerRx !== null;
  }

  /**
   * Whether a wire the Interconnect's fan-out would carry, from UART
   * `fromUnit` of `fromBoardId` on `fromPin` to UART `toUnit` of `toBoardId`
   * on `toPin`, misses a controller that is known to be elsewhere: its engine
   * reports the line on another pad, or on none. The silicon carries nothing
   * then. The fan-out picks its wires from the boards' static tables, where a
   * pad that CAN carry a UART line counts (an ESP32's GPIO16 is U2RXD), so
   * without this a Serial2.begin() that put RX2 on GPIO4 heard a wire on
   * GPIO16 too (velxio/velxio-prod#300). False when neither end can say.
   */
  uartWireOffRoute(
    fromBoardId: string,
    fromUnit: number,
    fromPin: number,
    toBoardId: string,
    toUnit: number,
    toPin: number,
  ): boolean {
    const tx = this.fabrics.get(fromBoardId)?.liveUartPad(fromUnit, 'tx');
    const rx = this.fabrics.get(toBoardId)?.liveUartPad(toUnit, 'rx');
    return (tx !== undefined && tx !== fromPin) || (rx !== undefined && rx !== toPin);
  }

  // ── The bus map a remote worker needs ─────────────────────────────────────

  /**
   * Every responder on `boardId` that carries a portable model, with the chip
   * select the circuit gives it.
   *
   * Only responders travel. A sink (a display, an e-paper panel) stays in the
   * tab: it never drives MISO, so nothing waits for it, and the worker
   * forwards it the bytes instead. A responder with no portable model is left
   * out here and reported by its bus (`bus-remote-responder-missing`) the
   * moment it is selected, rather than shipped as an entry the worker would
   * have to guess at.
   */
  remoteSpiMap(boardId: string): RemoteSpiMapEntry[] {
    const out: RemoteSpiMapEntry[] = [];
    for (const e of this.spi.values()) {
      if (!e.bus || e.bus.boardId !== boardId || !e.fabric) continue;
      const model = e.desc.remoteModel?.();
      if (!model) continue;
      const ctl = e.fabric.controllerOfBus(e.bus.sckPin);
      // The live inputs as they are NOW, so a host that builds the model from
      // this map starts from what the user sees, not from the defaults.
      const live = e.desc.remoteAttrs?.();
      const attrs = { ...(model.attrs ?? {}), ...(live ?? {}) };
      if (live) this.sentAttrs.set(e.desc.owner, attrsKey(live));
      out.push({
        owner: e.desc.owner,
        bus_id: ctl ? ctl.unit : null,
        cs: this.remoteCs(e),
        model: {
          wasm_b64: model.wasmB64,
          pin_map: { ...this.remotePinMap(e, model.chipPads), ...(model.pinMap ?? {}) },
          attrs,
          blobs: model.blobs ?? {},
          blob_ids: model.blobIds ?? {},
        },
      });
    }
    return out;
  }

  /**
   * What a remote worker is sent: the responders it hosts, then the sinks the
   * tab keeps (see RemoteSpiSinksEntry).
   */
  remoteSpiPublication(boardId: string): Array<RemoteSpiMapEntry | RemoteSpiSinksEntry> {
    const map = this.remoteSpiMap(boardId);
    return [...map, this.remoteSinks(boardId, map)];
  }

  /**
   * Every device on `boardId` the worker does NOT host, by the select it
   * would be clocked under.
   *
   * The rule is one-sided on purpose. A sink that misses a byte decodes the
   * wrong picture, while a byte relayed for nobody only costs time, so
   * anything the worker cannot read a level for turns the saving off rather
   * than guess: no select line, a select tied active, a select a chip on the
   * canvas drives. A select tied inactive is left out, because the fabric
   * never selects that device either. A hosted responder whose model carries
   * blobs but cannot take the written spans back (`remoteBlobWrite`) stays a
   * sink, since the relayed bytes are the only way its copy follows the guest,
   * and so does one whose descriptor says the tab decodes its writes
   * (`remoteKeepsTabCopy`).
   */
  private remoteSinks(boardId: string, hosted: RemoteSpiMapEntry[]): RemoteSpiSinksEntry {
    const hostedOwners = new Set<string>();
    for (const h of hosted) {
      const desc = this.spi.get(h.owner)?.desc;
      // A model that answers for a device the tab still decodes (a panel's id
      // beside its pixels) leaves that device a sink as well.
      if (desc?.remoteKeepsTabCopy) continue;
      const hasBlobs = Object.keys(h.model.blobs ?? {}).length > 0;
      if (!hasBlobs || desc?.remoteBlobWrite) hostedOwners.add(h.owner);
    }
    const cs: Array<RemoteSpiMapEntry['cs']> = [];
    const seen = new Set<string>();
    let all = false;
    for (const e of this.spi.values()) {
      if (!e.bus || e.bus.boardId !== boardId || !e.fabric) continue;
      if (hostedOwners.has(e.desc.owner)) continue;
      if (e.cs.kind === 'none' || (e.cs.kind === 'const' && e.cs.active)) all = true;
      else if (e.cs.kind === 'pin') {
        if (e.cs.viaChip) {
          all = true;
          continue;
        }
        const c = this.remoteCs(e);
        const key = JSON.stringify(c);
        if (!seen.has(key)) {
          seen.add(key);
          cs.push(c);
        }
      }
    }
    return { sinks: { all, cs: all ? [] : cs } };
  }

  /**
   * A hosted model wrote into a blob (`bus_blob` from the worker): hand the
   * span to the device the map was built from. False when nobody here takes
   * it, which the caller can only log: the owner left the board, or it is not
   * a device that ships blobs.
   */
  applyRemoteBlob(
    boardId: string,
    owner: string,
    name: string,
    offset: number,
    data: Uint8Array,
    blobId?: string,
  ): boolean {
    const e = this.spi.get(owner);
    if (!e || !e.bus || e.bus.boardId !== boardId || !e.desc.remoteBlobWrite) return false;
    try {
      e.desc.remoteBlobWrite(name, offset, data, blobId);
    } catch (err) {
      console.warn(`[busRegistry] ${owner}: a written span could not be applied`, err);
      return false;
    }
    return true;
  }

  /**
   * The bus pins the circuit gave this device, under the pad names the model
   * declares (the part registers with the chip's own pad names, so the two are
   * the same string). The worker needs them for the model's own pin watches:
   * the card ends its command frame on CS rising, and without a pin map that
   * watch is registered against a pad the host cannot move. A model's explicit
   * `pinMap` wins, so a leg the circuit does not name (an interrupt output)
   * still travels. A part whose pads are not the chip's (a card inside a
   * shield) names the chip's pads in `chipPads`, and those are used instead.
   */
  private remotePinMap(e: SpiEntry, chipPads?: RemoteSpiModel['chipPads']): Record<string, number> {
    const out: Record<string, number> = {};
    const put = (pin: DevicePin | undefined, gpio: number | undefined): void => {
      if (typeof pin !== 'string' || gpio === undefined) return;
      out[pin] = gpio;
    };
    put(chipPads?.sck ?? e.desc.pins.sck, e.bus?.sckPin);
    put(chipPads?.mosi ?? e.desc.pins.mosi, e.member.mosiPin);
    put(chipPads?.miso ?? e.desc.pins.miso, e.member.misoPin);
    put(chipPads?.cs ?? e.desc.pins.cs, e.cs.kind === 'pin' ? e.cs.pin : undefined);
    return out;
  }

  private remoteCs(e: SpiEntry): RemoteSpiMapEntry['cs'] {
    const activeLow = (e.desc.csActive ?? 'low') === 'low';
    if (e.cs.kind === 'none') return { kind: 'none' };
    if (e.cs.kind === 'const') return { kind: 'const', active: e.cs.active };
    // A pad the SPI peripheral drives itself never moves in the worker's GPIO
    // table, so it travels as the peripheral's own CS index instead.
    const hw = e.fabric?.hardwareCsIndex(e.cs.pin) ?? null;
    // The pad number travels with the index: the worker never sees a GPIO
    // edge for it, so it is the only way a model that watches its own select
    // line can be told the line moved.
    if (hw !== null) return { kind: 'hw', index: hw, gpio: e.cs.pin, active_low: activeLow };
    return { kind: 'pin', gpio: e.cs.pin, active_low: activeLow };
  }

  /**
   * A portable model that was not there when the maps were built has arrived
   * (the artifact is fetched, so the first map of a page is usually built
   * without it). Publish every board's map again: a device carries its model
   * only from `remoteModel()`, so this is the moment the worker can stop
   * reading an idle bus.
   */
  spiModelsChanged(): void {
    const boards = new Set<string>();
    for (const e of this.spi.values()) if (e.bus) boards.add(e.bus.boardId);
    for (const id of boards) this.spiMapChanged(id);
  }

  /** Called after the map of `boardId` could have changed. */
  onSpiMapChange(listener: SpiMapListener): () => void {
    this.mapListeners.add(listener);
    return () => this.mapListeners.delete(listener);
  }

  private spiMapChanged(boardId: string): void {
    for (const l of this.mapListeners) {
      try {
        l(boardId);
      } catch {
        /* a broken listener must not break the bus */
      }
    }
  }

  // ── Diagnostics ───────────────────────────────────────────────────────────

  onDiagnostic(listener: DiagnosticListener): () => void {
    this.diagListeners.add(listener);
    return () => this.diagListeners.delete(listener);
  }

  /** Forget reported diagnostics (a new Run reports them again, once). */
  resetDiagnostics(): void {
    this.run++;
    this.seenDiag.clear();
    for (const f of this.fabrics.values()) f.lookAgain();
  }

  /** Forget what was reported about one board, for its next run. */
  private forgetDiagnostics(boardId: string): void {
    this.run++;
    for (const key of Array.from(this.seenDiag)) {
      if (key.split('|')[1] === boardId) this.seenDiag.delete(key);
    }
  }

  /**
   * What an I2C chip has to say about its own state, to the monitor of the
   * board whose bus it is on: an MPU-6050 read while it still sleeps. It goes
   * to the listeners every bus diagnostic goes to. The chip says it when it
   * is due (once per power-on and per MCU reset), so it is not held back as
   * already said: that filter is for what the registry works out again on
   * every change of the circuit, and a second Run has to hear this again.
   * A chip on no bus is read by nobody and has nothing to report.
   */
  reportI2cTarget(owner: string, code: BusDiagnosticCode, message: string): void {
    const placed = this.i2c.get(owner)?.placements[0];
    if (!placed) return;
    this.tell({ code, bus: 'i2c', boardId: placed.bus.boardId, owners: [owner], message });
  }

  /**
   * A verdict read off the WIRING alone (a line that reaches no board, a chip
   * select left open), as opposed to one read off bus traffic. It is for a
   * board that is running its firmware against this circuit. While the board
   * is idle the circuit is still being built, one wire at a time when the
   * agent does it, and a chip with its SDA on the board and its SCL not yet
   * is on its way, not miswired: the note was written to the board's console
   * as a fact and read there at the next Run, after the wiring was long
   * complete (the Grove SHT31 on an Uno's A4/A5, reported as "SCL is not
   * connected" with both wired). The run itself re-places every device
   * (netlistChanged, when `running` flips) and says then what is still wrong.
   * A resolver that cannot say what runs gets the verdict at once.
   */
  private emitWiring(d: BusDiagnostic): void {
    if (d.boardId !== null && this.resolver.running && !this.resolver.running(d.boardId)) return;
    this.emit(d);
  }

  private emit(d: BusDiagnostic): void {
    const key = `${d.code}|${d.boardId ?? ''}|${d.owners.join(',')}|${d.owners.length ? '' : d.message}`;
    if (this.seenDiag.has(key)) return;
    this.seenDiag.add(key);
    this.tell(d);
  }

  private tell(d: BusDiagnostic): void {
    for (const l of this.diagListeners) {
      try {
        l(d);
      } catch {
        /* a broken listener must not break the bus */
      }
    }
  }

  // ── Introspection (tests, inspector) ──────────────────────────────────────

  /** Where each SPI device sits right now. */
  placement(owner: string): { boardId: string; sckPin: number; selected: boolean } | null {
    const e = this.spi.get(owner);
    if (!e || !e.bus) return null;
    return { boardId: e.bus.boardId, sckPin: e.bus.sckPin, selected: e.member.selected };
  }

  /** Where an I2C target sits right now: the board `resolve` names, or null
   *  when it is on no bus. A target on two boards' buses lists them all in
   *  {@link i2cPlacements}. */
  i2cPlacement(owner: string): { boardId: string; sdaPin: number; sclPin: number; clocked: boolean } | null {
    return this.i2cPlacements(owner)[0] ?? null;
  }

  /** Every bus an I2C target sits on, the board `resolve` names first. */
  i2cPlacements(owner: string): Array<{ boardId: string; sdaPin: number; sclPin: number; clocked: boolean }> {
    const e = this.i2c.get(owner);
    if (!e) return [];
    return e.placements.map(({ bus, member }) => ({
      boardId: bus.boardId,
      sdaPin: bus.sdaPin,
      sclPin: member.sclPin,
      clocked: member.clocked,
    }));
  }

  /**
   * Where a UART endpoint's legs sit right now: the board pin each one
   * reaches, the controller on that wire (the one transmitting to an RX leg,
   * the one listening to a TX leg) or null for a plain GPIO followed on the
   * guest's clock. Null when the owner is not registered; a leg on no wire
   * is null.
   */
  uartPlacement(owner: string): {
    rx: { boardId: string; pin: number; controller: string | null } | null;
    tx: { boardId: string; pin: number; controller: string | null } | null;
  } | null {
    const e = this.uart.get(owner);
    if (!e) return null;
    return {
      rx: e.rx ? { boardId: e.rx.fabric.boardId, pin: e.rx.net.pin, controller: e.rx.net.controllerTx?.name ?? null } : null,
      tx: e.tx ? { boardId: e.tx.fabric.boardId, pin: e.tx.net.pin, controller: e.tx.net.controllerRx?.name ?? null } : null,
    };
  }

  /**
   * The I2C owners a remote worker for `boardId` must keep silent: every
   * registered target that is not on a bus of that board (wired to nothing,
   * half wired, or wired to another board). Without `boardId`, the targets
   * that are on no bus at all. Sorted, so a map built from it never depends
   * on the order parts mounted in.
   *
   * The worker's sensor records do not come from the fabric: a part sends its
   * record to whichever simulator it was handed, so a worker can hold a record
   * for a chip whose wires go somewhere else entirely, and with no word about
   * it that record answers on every controller (i2c_bus_table.py, "otherwise
   * every controller"). The map's `{unplaced: [...]}` entry is that word.
   */
  unplacedI2cOwners(boardId?: string): string[] {
    const out: string[] = [];
    for (const [owner, e] of this.i2c) {
      const on = e.placements.map((p) => p.bus.boardId);
      if (boardId === undefined ? on.length === 0 : !on.includes(boardId)) out.push(owner);
    }
    return out.sort();
  }

  /**
   * Called (once per task, after the change settles) with each board whose
   * I2C membership may have changed: a target placed, moved or removed, a
   * wire edited mid-run, a controller bound or rerouted. A board whose master
   * is in a backend worker republishes its map from here, so a rewire reaches
   * the worker without waiting for the next sensor attach. It can fire when
   * nothing the map carries changed; the listener compares.
   */
  onI2cMapChange(listener: I2cMapListener): () => void {
    this.i2cMapListeners.add(listener);
    return () => this.i2cMapListeners.delete(listener);
  }

  /**
   * Coalesced to a microtask: one netlist recompute places every target, and
   * a drag recomputes dozens of times a task, while the listener's work (a
   * map built and compared, maybe sent) only needs the state they settle in.
   * It also keeps the listener out of the middle of a placement.
   */
  private i2cMapChanged(boardId: string): void {
    if (this.i2cMapListeners.size === 0) return;
    this.i2cDirty.add(boardId);
    if (this.i2cFlushQueued) return;
    this.i2cFlushQueued = true;
    queueMicrotask(() => {
      this.i2cFlushQueued = false;
      const boards = Array.from(this.i2cDirty);
      this.i2cDirty.clear();
      for (const id of boards) {
        for (const l of this.i2cMapListeners) {
          try {
            l(id);
          } catch {
            /* a broken listener must not break the bus */
          }
        }
      }
    });
  }

  private i2cMapChangedEverywhere(): void {
    const ids = new Set<string>(this.fabrics.keys());
    for (const id of this.resolver.boards()) ids.add(id);
    for (const id of ids) this.i2cMapChanged(id);
  }

  /** Drop everything. Tests only. */
  clear(): void {
    this.lines.clear();
    for (const owner of Array.from(this.spi.keys())) this.detachSpi(owner);
    for (const owner of Array.from(this.i2c.keys())) this.detachI2c(owner);
    for (const owner of Array.from(this.uart.keys())) this.detachUart(owner);
    for (const id of Array.from(this.fabrics.keys())) this.dropFabric(id);
    this.plain.clear();
    this.run++;
    this.seenDiag.clear();
    this.wasRunning.clear();
    this.mapListeners.clear();
    this.i2cMapListeners.clear();
    this.i2cDirty.clear();
    this.uartMapListeners.clear();
    this.uartDirty.clear();
    this.attrListeners.clear();
    this.sentAttrs.clear();
    this.resolver = NO_RESOLVER;
  }
}

/** Where a pin went, in words, for a wiring diagnostic. */
function describePin(p: ResolvedPin): string {
  switch (p.kind) {
    case 'board':
      return `is on pin ${p.pin} of ${p.boardId}`;
    case 'rail':
      return p.rail === 'gnd' ? 'is tied to GND' : 'is tied to a supply rail';
    case 'chip':
      return 'goes to another chip, not to a board';
    default:
      return 'is not connected';
  }
}

/** A stable identity for a set of attribute values, whatever order the part
 *  built them in. */
function attrsKey(attrs: Record<string, number>): string {
  return Object.keys(attrs)
    .sort()
    .map((k) => `${k}=${attrs[k]}`)
    .join('|');
}

/** The registry of the page. */
export const busRegistry = new BusRegistry();
