/**
 * What a bus leaves out, said the first time it matters.
 *
 * A hardware controller hands whole bytes to the devices and boards the
 * registry has put on its lines. Three things can be wired to those lines that
 * it does not serve, and each used to fail with a circuit that looked right and
 * a console that said nothing:
 *
 *  - a part that is no device of the bus (PlainPads): it sees nothing of the
 *    bus, and what takes its line through it is not on it;
 *  - an SPI device that is on the bus of another board;
 *  - a board whose emulator has no slave for the bus.
 *
 * Whether a line is a bus at all is the program's choice (an Uno's A4 is an
 * analog input until Wire is used), so nothing is read off the wiring alone: a
 * board's fabric tells the first use of each controller
 * (BoardBusFabric.lookAgain), and what is said here is said of that transfer.
 *
 * Every sentence is one that holds of any circuit it is said of, and a note is
 * said only where the bus does something else than the wires would: a pad gets
 * nothing of what goes by, or a device is handed bytes that did not come
 * through its leg. Whether the program depends on that the bus cannot know (a
 * buffer in a data line passes what an inverter would turn over), so the note
 * says what is handed and what a bench would give, and no more. A part is told
 * what it does not get, and that a pin the program moves itself would reach it
 * only when all of it is on this board; a part that is a device of a bus of
 * this kind on the board is left alone; what a part puts on a line is said of
 * a pad that drives, and what it misses of a pad that listens; of another
 * board only what the bus itself has of it is said (a slave it has linked,
 * with the lines that reach it straight); a bus with a target wired to it is
 * not told of the address that nothing answered, which a scan makes of any
 * bus; pins that are only the board table's are named as that; and a board is
 * judged by its emulator only while it runs, which is when it has the one it
 * runs on.
 */
import type { HardwareBusSignal } from './fabric';
import type { BusKind } from './pinFunctions';
import type { PlainPad, PlainReach } from './plainPads';
import type { BusDiagnostic } from './types';

/**
 * The first thing a controller did on its lines since they were last looked
 * at. `assumed`: its pins are the board table's, and its emulator does not say
 * whether the program left it there.
 */
export type BusUse =
  /** It sent a byte. */
  | { bus: 'uart'; controller: string; assumed: boolean; tx: number | undefined }
  /**
   * Something outside held its RX pad low for a frame's time, and the bus has no sender there.
   * `movers`: the parts that held the pad when it fell, or could not say (one that lets go of the
   * line to end the pulse holds it no more once it is over).
   */
  | { bus: 'uart'; controller: string; assumed: boolean; rx: number; movers: readonly string[] }
  /** It clocked a frame. */
  | {
      bus: 'spi';
      controller: string;
      assumed: boolean;
      sck: number | undefined;
      mosi: number | undefined;
      miso: number | undefined;
    }
  /** It addressed a target. `unanswered`: this is the first address that nothing answered. */
  | {
      bus: 'i2c';
      controller: string;
      assumed: boolean;
      sda: number | undefined;
      scl: number | undefined;
      unanswered?: number;
    };

/** What the registry knows of the circuit around a board. */
export interface Around {
  boardName(boardId: string): string;
  /** The pads of parts that no bus carries, on the net of a board's pin. */
  plainPads(boardId: string, pin: number): readonly PlainPad[];
  /** The pins of boards that the plain pads of a part are wired to. */
  reach(componentId: string): readonly PlainReach[];
  /**
   * The parts that are devices of a bus of this kind on a board: of any of its controllers, so a
   * part that is a device of one and has another pad on the lines of a second is not named there.
   */
  devices(boardId: string, bus: BusKind): ReadonlySet<string>;
  /**
   * Whether an I2C part is wired to a line of a board at all: one that is on its bus, and one
   * that is not because it has no supply or only one of its two lines there.
   */
  i2cTargetWired(boardId: string): boolean;
  /** The pads of other boards on the net of a board's pin. */
  beyond(boardId: string, pin: number): ReadonlyArray<{ boardId: string; pin: number }>;
  /** What the engine of a board offers while it runs; null for a board that does not run. */
  engine(boardId: string): {
    /** The line of a hardware controller on a pin, enabled or not. */
    signalOf(pin: number): HardwareBusSignal | null;
    i2cSlaves: number;
    spiSlaves: number;
  } | null;
  /** What is on a board's own SPI bus at this clock pin. */
  spiDevices(boardId: string, sck: number): readonly SpiOnBus[];
  /** The SPI devices on the bus of another board whose clock line is on this pin's net too. */
  spiDevicesElsewhere(
    boardId: string,
    sck: number,
  ): ReadonlyArray<{ owner: string; name: string; boardId: string }>;
}

/** A device on the SPI bus of a board, or another board that the bus has linked as its slave. */
export interface SpiOnBus {
  readonly owner: string;
  readonly name: string;
  /** For a slave board: which, and the pins of its own that its slave has for its data. */
  readonly slave?: { readonly boardId: string; readonly mosi: number; readonly miso: number };
  /**
   * Where its data-in leg is: on a GPIO of the board that clocks it (whatever else its net
   * reaches), on a ground or supply pad with no pin of a board on that node, on something else
   * (another part, a pin of another board, a pull resistor), on no wire at all, or it has no
   * such leg. Elsewhere is every leg that no wire joins to a GPIO of that board: the walk ends
   * at a pin of another board, and does not cross a resistor from there to this one. A slave
   * board: on its master's pin, or elsewhere.
   */
  readonly dataIn: 'board' | 'gnd' | 'vcc' | 'elsewhere' | 'open' | 'none';
  /** What it answers is read: its data-out leg is on the board, and its model ever answers. */
  readonly answers: boolean;
}

type Line = readonly [name: string, pin: number | undefined];

/** A part on the lines of a controller: where ("SCK (pin 13, its A)"), and its pad on each line. */
interface Found {
  readonly componentId: string;
  readonly label: string;
  readonly at: string[];
  readonly on: Map<string, PlainPad>;
}

const both = (items: readonly string[]): string =>
  items.length < 2
    ? items.join('')
    : `${items.slice(0, -1).join(', ')} and ${items[items.length - 1]}`;

const hex = (address: number): string => `0x${address.toString(16).toUpperCase().padStart(2, '0')}`;

export function leftOut(boardId: string, use: BusUse, around: Around): BusDiagnostic[] {
  const said: BusDiagnostic[] = [];
  const ctl = use.controller;
  /** Said after a note that names pins, when they are the table's and may not be the program's. */
  const ifThere = use.assumed
    ? ` The emulator of this board does not tell where the program put ${ctl}: this is so if ` +
      `${ctl} is on its default pins.`
    : '';

  /**
   * Whether the part hears the pins of this board and of no other: every board pin its pads are
   * on is one of this board, and so is the board it keeps its pins on, when it was told which. A
   * part with a pad on another board sees the pins of one of the two only (NO_BOARD_LINES, and a
   * part that is no chip is on one board), so nothing is promised of what a pin of this one
   * would do to it.
   */
  const allHere = ({ componentId, on }: Found): boolean =>
    [...on.values()].every((pad) => (pad.home ?? boardId) === boardId) &&
    around.reach(componentId).every((r) => r.boardId === boardId);

  /**
   * The parts on these lines that are no device of a bus of this kind on the
   * board, each with what `text` says of it, if anything.
   */
  const plain = (lines: readonly Line[], text: (part: Found) => string | null): void => {
    /** Asked for once a part is found: most boards have none on their lines. */
    let devices: ReadonlySet<string> | undefined;
    const parts = new Map<string, Found>();
    for (const [name, pin] of lines) {
      if (pin === undefined) continue;
      for (const pad of around.plainPads(boardId, pin)) {
        const { componentId } = pad;
        devices ??= around.devices(boardId, use.bus);
        // A device of the bus gets its bytes from it: another pad of it on a line is its own.
        if (devices.has(componentId)) continue;
        let part = parts.get(componentId);
        if (!part) {
          part = { componentId, label: pad.label, at: [], on: new Map() };
          parts.set(componentId, part);
        }
        part.at.push(`${name} (pin ${pin}, its ${pad.pad})`);
        if (!part.on.has(name)) part.on.set(name, pad);
      }
    }
    for (const part of parts.values()) {
      const message = text(part);
      if (message === null) continue;
      said.push({
        code: 'bus-plain-part',
        bus: use.bus,
        boardId,
        owners: [part.componentId, ctl, ...part.on.keys()],
        message: message + ifThere,
      });
    }
  };

  if (use.bus === 'uart' && 'rx' in use) {
    plain([['RX', use.rx]], ({ componentId, label, at }) =>
      // A pad that only listened there when the pin fell is not what moved it.
      !use.movers.includes(componentId)
        ? null
        : `${label} is on ${both(at)} of ${ctl} and is no serial device, and something moves ` +
          `that pin. ${ctl} takes its bytes from the serial parts and the boards on its wire, ` +
          `and does not read a signal on the pin, so it receives none of it. A program that ` +
          `reads the pin itself, bit by bit, does see that signal.`,
    );
    return said;
  }

  if (use.bus === 'uart') {
    plain(
      [['TX', use.tx]],
      (part) =>
        `${part.label} is on ${both(part.at)} of ${ctl} and is no serial device. ${ctl} hands ` +
        `its bytes to the serial parts and the boards on its wire, and does not move the pin, ` +
        `so ${part.label} sees nothing of what is sent, and neither does what is wired behind ` +
        `it.` +
        (allHere(part)
          ? ` A pin that the program moves itself, bit by bit, is a signal that a part sees.`
          : ''),
    );
    return said;
  }

  if (use.bus === 'i2c') {
    if (use.unanswered === undefined) {
      plain(
        [
          ['SDA', use.sda],
          ['SCL', use.scl],
        ],
        ({ label, at, on }) =>
          `${label} is on ${both(at)} of ${ctl} and is no I2C device. ${ctl} hands its bytes to ` +
          `the I2C devices on those lines, and does not move the pins, so ${label} sees nothing ` +
          `of the bus there, and a device wired behind it is not on the bus.` +
          (on.has('SDA')
            ? ` On a bench SDA goes both ways: a part that passes it one way cannot carry the ` +
              `bus there either.`
            : ''),
      );
      return said;
    }
    if (use.sda === undefined || use.scl === undefined) return said;
    // A scan, or a driver that tries two addresses, leaves some unanswered on a bus that works:
    // with a target wired to it, nothing says that another board was meant to answer this one.
    // One that has no supply is the likelier cause, and has its own note.
    if (around.i2cTargetWired(boardId)) return said;
    const address = hex(use.unanswered);
    const clocks = around.beyond(boardId, use.scl);
    for (const sda of around.beyond(boardId, use.sda)) {
      const engine = around.engine(sda.boardId);
      if (!engine || engine.i2cSlaves > 0) continue;
      const data = engine.signalOf(sda.pin);
      if (data?.bus !== 'i2c' || data.signal !== 'sda') continue;
      const clocked = clocks.some((scl) => {
        if (scl.boardId !== sda.boardId) return false;
        const clock = engine.signalOf(scl.pin);
        return (
          clock?.bus === 'i2c' && clock.signal === 'scl' && clock.controller === data.controller
        );
      });
      if (!clocked) continue;
      const other = around.boardName(sda.boardId);
      const owners = [boardId, sda.boardId, 'i2c'];
      said.push({
        code: 'bus-slave-unmodelled',
        bus: 'i2c',
        boardId,
        owners,
        message:
          `Nothing answered address ${address} on ${ctl}. ${other} is wired to these lines and ` +
          `cannot answer as an I2C slave: its emulator models the I2C master only, so a ` +
          `program there that waits for an address is not heard.` +
          ifThere,
      });
      said.push({
        code: 'bus-slave-unmodelled',
        bus: 'i2c',
        boardId: sda.boardId,
        owners,
        message:
          `${around.boardName(boardId)} addressed ${address} on the pins of ${data.controller} ` +
          `and nothing answered. This board cannot answer as an I2C slave: its emulator models ` +
          `the I2C master only.`,
      });
    }
    return said;
  }

  const { sck, mosi, miso } = use;
  const devices = sck === undefined ? [] : around.spiDevices(boardId, sck);
  /**
   * The slave board of this bus that has its MOSI, or its MISO, on another pad of the part than
   * `front` and not on this board's own line.
   */
  const slaveOn = (componentId: string, front: string, signal: 'mosi' | 'miso'): string | null => {
    for (const r of around.reach(componentId)) {
      if (r.boardId === boardId || r.pad === front) continue;
      for (const { slave, dataIn, answers } of devices) {
        if (slave?.boardId !== r.boardId || slave[signal] !== r.pin) continue;
        if (signal === 'mosi' ? dataIn === 'elsewhere' : !answers) return r.boardId;
      }
    }
    return null;
  };
  plain(
    [
      ['SCK', sck],
      ['MOSI', mosi],
      ['MISO', miso],
    ],
    (part) => {
      const { componentId, label, at, on } = part;
      const head = `${label} is on ${both(at)} of ${ctl} and is no SPI device. `;
      if (on.has('SCK') || on.has('MOSI')) {
        // What is behind the part depends on the line. A device and a slave board are on the
        // bus of the board that their clock leg reaches, whatever their data legs are on; and a
        // slave board that its master's MOSI does not reach reads ones (SpiSlaveLink).
        let behind = '';
        if (on.has('SCK')) {
          behind = ` A device or a board that takes its clock through ${label} is not on the bus.`;
        } else {
          const slave = slaveOn(componentId, on.get('MOSI')!.pad, 'mosi');
          if (slave !== null) {
            behind =
              ` MOSI of ${around.boardName(slave)}, a slave of this bus, is on ${label} and not ` +
              `on MOSI of ${ctl}: it reads every bit as 1.`;
          }
        }
        return (
          head +
          `${ctl} hands its bytes to the SPI devices on those lines, and does not move the pins ` +
          `bit by bit, so ${label} sees nothing of a transfer there.${behind}` +
          (allHere(part)
            ? ` Pins that the program moves one by one (shiftOut) are a signal that a part sees.`
            : '')
        );
      }
      // On MISO alone. A level that a part holds there is read as it would be on a bench, and
      // is no fault: what is said is what the bus itself loses.
      const front = on.get('MISO')!;
      const slave = slaveOn(componentId, front.pad, 'miso');
      if (slave !== null) {
        const name = around.boardName(slave);
        return (
          head +
          `MISO of ${name}, a slave of this bus, is on ${label} and not on MISO of ${ctl}. ` +
          `${ctl} takes what it reads from the SPI devices and the slave boards on its lines as ` +
          `bytes, and reads no pin bit by bit, so what ${name} answers is not read.`
        );
      }
      // A pad that listens misses what the devices of the bus answer, when one of them does.
      if (front.drives() !== false || !devices.some((d) => d.answers)) return null;
      return (
        head +
        `${ctl} takes what it reads from the SPI devices on its lines as bytes, and no pin ` +
        `is moved for it, so ${label} sees nothing of what they answer.`
      );
    },
  );
  // A device whose data-in leg is not on the board is handed the bytes as if it were: what the
  // bus has of a device is the board of its clock, and the controller that selects it.
  const toMosi = mosi === undefined ? `MOSI of ${ctl}` : `MOSI of ${ctl} (pin ${mosi})`;
  const handed =
    `The bus gives it the bytes that ${ctl} clocks into it as if that leg were on ` + toMosi;
  for (const device of devices) {
    if (device.slave !== undefined) continue;
    let told: string;
    if (device.dataIn === 'open') {
      told =
        `its MOSI is not wired. ${handed}, and a real chip gets none of them through a leg ` +
        `that is wired to nothing. Wire it to ${toMosi}.`;
    } else if (device.dataIn === 'gnd') {
      told = `its MOSI is wired to ground. ${handed}, where a real chip reads every bit as 0.`;
    } else if (device.dataIn === 'vcc') {
      told =
        `its MOSI is wired to a supply pin. ${handed}, where a real chip reads the level of ` +
        `that pin at every bit, whatever is sent.`;
    } else if (device.dataIn === 'elsewhere') {
      told =
        `its MOSI is not wired directly to a GPIO of this board. ${handed}, where a real chip ` +
        `takes what comes through the leg (in a chain of chips, what the one before it shifts ` +
        `out).`;
    } else {
      continue;
    }
    said.push({
      code: 'spi-wiring',
      bus: 'spi',
      boardId,
      owners: [device.owner, 'mosi'],
      message: `${device.name}: ${told}${ifThere}`,
    });
  }
  if (sck === undefined) return said;
  const elsewhere = around.spiDevicesElsewhere(boardId, sck);
  for (const device of elsewhere) {
    said.push({
      code: 'spi-device-shared',
      bus: 'spi',
      boardId,
      owners: [device.owner, ctl],
      message:
        `${device.name} is on the SPI bus of ${around.boardName(device.boardId)}, and its ` +
        `clock line reaches SCK of ${ctl} (pin ${sck}) on this board as well. A device is ` +
        `on the bus of one board: what this board clocks does not reach it, and this board ` +
        `reads nothing from it.` +
        ifThere,
    });
  }
  // Two boards that share devices are two masters, and neither is wired as the slave of the other.
  if (elsewhere.length > 0 || devices.length > 0) return said;
  for (const far of around.beyond(boardId, sck)) {
    const engine = around.engine(far.boardId);
    if (!engine || engine.spiSlaves > 0) continue;
    const clock = engine.signalOf(far.pin);
    if (clock?.bus !== 'spi' || clock.signal !== 'sck') continue;
    const other = around.boardName(far.boardId);
    const owners = [boardId, far.boardId, 'spi'];
    said.push({
      code: 'bus-slave-unmodelled',
      bus: 'spi',
      boardId,
      owners,
      message:
        `SCK of ${ctl} is wired to the SPI clock pin of ${other}. ${other} cannot be an SPI ` +
        `slave: its emulator models the SPI master only, so what is clocked to it is not ` +
        `received.` +
        ifThere,
    });
    said.push({
      code: 'bus-slave-unmodelled',
      bus: 'spi',
      boardId: far.boardId,
      owners,
      message:
        `${around.boardName(boardId)} clocks this board over SPI, on the pins of ` +
        `${clock.controller}, and this board cannot be an SPI slave: its emulator models the ` +
        `SPI master only.`,
    });
  }
  return said;
}
