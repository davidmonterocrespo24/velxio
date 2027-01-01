// @vitest-environment node
/**
 * A board's fabric tells the first thing each controller does on its lines
 * (BoardBusFabric.lookAgain), which is when the registry says what is wired
 * there and not served (buses/leftOut). This is that contract by itself, on an
 * engine that is a stand-in: told once, with the pins the controller is on,
 * and again only when what is on the lines may have changed.
 */
import { describe, expect, it, vi } from 'vitest';
// The pin tables of the boards: where a controller is by default, and whether it can move.
import '../../simulation/buses/boardPinTables';
import { BoardBusFabric } from '../../simulation/buses/fabric';
import type { BusUse } from '../../simulation/buses/leftOut';
import { BusRegistry } from '../../simulation/buses/registry';
import { createStoreNetResolver } from '../../simulation/buses/storeResolver';
import type {
  BusDiagnostic,
  EngineBinding,
  I2cRouting,
  I2cTransactionHandler,
  NetResolver,
  ResolvedPin,
  SpiRouting,
  UartRouting,
} from '../../simulation/buses/types';
import { uartMember, UartNet } from '../../simulation/buses/uartBus';
import type { TraceState } from '../../simulation/PinTrace';
import { setSupplyCuts } from '../../simulation/supplyCuts';

type PinCallback = (pin: number, level: boolean, source?: 'mcu' | 'external') => void;

/** An engine with one SPI, one I2C and one UART controller, which a test moves by hand. */
function standIn(baud?: number) {
  const pads = new Map<number, Set<PinCallback>>();
  const rerouted: Array<(() => void) | null> = [];
  const engine = {
    cycles: 0,
    baud,
    /** Whether the receiver of the UART is on; an engine that cannot say leaves it out. */
    receives: undefined as boolean | undefined,
    /** How often the UART was asked for its rate. */
    configs: 0,
    spiPins: { sck: 13, mosi: 11, miso: 12 } as SpiRouting | 'static',
    i2cPins: { sda: 18, scl: 19 } as I2cRouting | 'static',
    uartPins: { tx: 1, rx: 0 } as UartRouting | 'static',
    frame: null as ((mosi: number, bits: number) => number) | null,
    block: null as ((mosi: Uint8Array, miso: Uint8Array | null) => void) | null,
    i2c: null as I2cTransactionHandler | null,
    tx: null as ((byte: number) => void) | null,
    /** The program put its controllers somewhere, and the engine says so. */
    moved() {
      for (const told of rerouted) told?.();
    },
    /** Something moves a pad. */
    edge(pin: number, level: boolean, source?: 'mcu' | 'external') {
      for (const cb of pads.get(pin) ?? []) cb(pin, level, source);
    },
    /** The pad is low for so many microseconds, by something outside. */
    low(pin: number, us: number, source?: 'mcu' | 'external') {
      this.edge(pin, false, source);
      this.cycles += us;
      this.edge(pin, true, source);
      this.cycles += 1000;
    },
  };
  const binding: EngineBinding = {
    pins: {
      onPinChange(pin, cb) {
        if (!pads.has(pin)) pads.set(pin, new Set());
        pads.get(pin)!.add(cb);
        return () => pads.get(pin)!.delete(cb);
      },
      peekPinState: () => undefined,
    },
    spi: [
      {
        bus: 'spi',
        unit: 0,
        name: 'SPI0',
        setFrameHandler: (h) => (engine.frame = h),
        setBlockHandler: (h) => (engine.block = h),
        setRoutingChangeHandler: (h) => (rerouted[0] = h),
        config: () => ({ enabled: true }),
        routing: () => engine.spiPins,
      },
    ],
    i2c: [
      {
        bus: 'i2c',
        unit: 0,
        name: 'I2C0',
        setTransactionHandler: (h) => (engine.i2c = h),
        setRoutingChangeHandler: (h) => (rerouted[1] = h),
        routing: () => engine.i2cPins,
      },
    ],
    uart: [
      {
        bus: 'uart',
        unit: 0,
        name: 'UART0',
        setTxHandler: (h) => (engine.tx = h),
        setRoutingChangeHandler: (h) => (rerouted[2] = h),
        receive: () => {},
        config: () => {
          engine.configs++;
          return {
            baud: engine.baud,
            ...(engine.receives !== undefined && { receives: engine.receives }),
          };
        },
        routing: () => engine.uartPins,
      },
    ],
    // A cycle is a microsecond.
    clock: {
      now: () => engine.cycles,
      clockHz: () => 1_000_000,
      scheduleEdge: () => {},
      at: () => () => {},
    },
  };
  return { engine, binding, watched: (pin: number) => pads.get(pin)?.size ?? 0 };
}

/**
 * A fabric on that engine, and what it told of its controllers. `set` changes the engine before it
 * is bound. `holders.now` are the parts that hold a pin of the board when the fabric asks.
 */
function rig(
  baud?: number,
  kind = 'arduino-uno',
  set?: (stand: ReturnType<typeof standIn>) => void,
) {
  const uses: BusUse[] = [];
  const stand = standIn(baud);
  set?.(stand);
  const { engine, binding, watched } = stand;
  const holders = { now: [] as string[], asked: 0 };
  /** How often the fabric said that an SPI or I2C controller is on other pins than it was. */
  const moves = { n: 0 };
  const fabric = new BoardBusFabric(
    'b',
    () => kind,
    () => {},
    undefined,
    undefined,
    undefined,
    (use) => uses.push(use),
    () => (holders.asked++, holders.now),
    () => moves.n++,
  );
  fabric.bind(binding);
  /** What was told since the last call. */
  const told = () => uses.splice(0);
  return { fabric, engine, binding, told, watched, holders, moves };
}

const SPI = { bus: 'spi', controller: 'SPI0', assumed: false, sck: 13, mosi: 11, miso: 12 };
const TX = { bus: 'uart', controller: 'UART0', assumed: false, tx: 1 };
const RX = { bus: 'uart', controller: 'UART0', assumed: false, rx: 0, movers: [] as string[] };
/** An address on the I2C controller; `unanswered` when it is told as the first that nothing answered. */
const address = (unanswered?: number) => ({
  bus: 'i2c',
  controller: 'I2C0',
  assumed: false,
  sda: 18,
  scl: 19,
  unanswered,
});
/** A bit at 9600 baud, in microseconds. */
const BIT = 1e6 / 9600;

describe('the first use of a controller is told once', () => {
  it('an SPI frame, then nothing for the frames and the blocks after it', () => {
    const { engine, told } = rig();
    expect(told()).toEqual([]);
    engine.frame!(0xa5, 8);
    expect(told()).toEqual([SPI]);
    engine.frame!(0x3c, 8);
    engine.block!(new Uint8Array([1, 2, 3]), new Uint8Array(3));
    expect(told()).toEqual([]);
  });

  it('an SPI block, for an engine that clocks a whole transaction in one call', () => {
    const { engine, told } = rig();
    engine.block!(new Uint8Array([1, 2, 3]), null);
    expect(told()).toEqual([SPI]);
    engine.block!(new Uint8Array([4]), new Uint8Array(1));
    engine.frame!(0xa5, 8);
    expect(told()).toEqual([]);
  });

  it('an I2C address, and the first that nothing answers, with the address it was', () => {
    const { engine, told } = rig();
    engine.i2c!.start(0x3c, false);
    const [first, unanswered] = told();
    expect(first).toEqual(address());
    expect(first).not.toHaveProperty('unanswered', 0x3c);
    expect(unanswered).toEqual(address(0x3c));
    engine.i2c!.start(0x3d, false);
    engine.i2c!.write(0);
    engine.i2c!.stop();
    expect(told()).toEqual([]);
  });

  it('an I2C address that is answered is not told as one that nothing answers', () => {
    const { fabric, engine, told } = rig();
    const bus = fabric.i2cBusFor(18);
    vi.spyOn(bus, 'start').mockImplementation((a: number) => a === 0x3c);
    engine.i2c!.start(0x3c, false);
    expect(told()).toEqual([address()]);
    engine.i2c!.start(0x3c, true);
    expect(told()).toEqual([]);
    engine.i2c!.start(0x50, false);
    expect(told()).toEqual([address(0x50)]);
    engine.i2c!.start(0x51, false);
    expect(told()).toEqual([]);
  });

  it('a byte of a UART', () => {
    const { engine, told } = rig(9600);
    engine.tx!(0x55);
    expect(told()).toEqual([TX]);
    engine.tx!(0x56);
    expect(told()).toEqual([]);
  });

  /** One of everything a controller can do first. */
  const all = ({ engine, told }: ReturnType<typeof rig>) => {
    engine.frame!(1, 8);
    engine.i2c!.start(0x3c, false);
    engine.tx!(1);
    engine.low(0, BIT);
    return told();
  };
  const EACH = [SPI, address(), address(0x3c), TX, RX];

  it('each is told again once its lines are to be looked at again, and not because the circuit was told to the fabric', () => {
    const r = rig(9600);
    expect(all(r)).toEqual(EACH);
    expect(all(r)).toEqual([]);
    r.fabric.lookAgain();
    expect(all(r)).toEqual(EACH);
    // The registry says when: it knows a line that the board printed from a wire that was drawn.
    r.fabric.circuitChanged();
    expect(all(r)).toEqual([]);
  });

  it('a controller that the program moves to other pins is told again, on those', () => {
    const r = rig(9600);
    expect(all(r)).toEqual(EACH);
    r.engine.spiPins = { sck: 14, mosi: 15, miso: 16 };
    r.engine.moved();
    // The others are where they were, and have been told.
    expect(all(r)).toEqual([{ ...SPI, sck: 14, mosi: 15, miso: 16 }]);
    r.engine.i2cPins = { sda: 4, scl: 5 };
    r.engine.moved();
    expect(all(r)).toEqual([
      { ...address(), sda: 4, scl: 5 },
      { ...address(0x3c), sda: 4, scl: 5 },
    ]);
    r.engine.uartPins = { tx: 17, rx: 0 };
    r.engine.moved();
    expect(all(r)).toEqual([{ ...TX, tx: 17 }]);
    r.engine.uartPins = { tx: 17, rx: 16 };
    r.engine.moved();
    r.engine.low(16, BIT);
    expect(r.told()).toEqual([{ ...RX, rx: 16 }]);
    // A reroute that leaves every controller where it is tells nothing again.
    r.engine.moved();
    r.engine.low(16, BIT);
    expect(all(r)).toEqual([]);
  });

  it('an SPI or I2C controller is said to have moved when one of its lines is on another pin, and at no other reroute', () => {
    const r = rig(9600);
    /** The engine reroutes: how often a controller was said to have moved. */
    const moved = () => {
      r.moves.n = 0;
      r.engine.moved();
      return r.moves.n;
    };
    expect(moved()).toBe(0);
    // Each line by itself: the other boards were told of all of them, the clock as much as the data.
    for (const spiPins of [
      { sck: 14, mosi: 11, miso: 12 },
      { sck: 14, mosi: 15, miso: 12 },
      { sck: 14, mosi: 15, miso: 16 },
    ]) {
      r.engine.spiPins = spiPins;
      expect(moved()).toBe(1);
      expect(moved()).toBe(0);
    }
    for (const i2cPins of [
      { sda: 4, scl: 19 },
      { sda: 4, scl: 5 },
    ]) {
      r.engine.i2cPins = i2cPins;
      expect(moved()).toBe(1);
      expect(moved()).toBe(0);
    }
    // No board is told of the pins of another's UART: there is nothing to look at again.
    r.engine.uartPins = { tx: 17, rx: 16 };
    expect(moved()).toBe(0);
  });

  it('a frame before the controller has its pins does not spend the telling', () => {
    const r = rig(9600, 'arduino-uno', ({ engine }) => {
      engine.spiPins = { sck: undefined, mosi: undefined, miso: undefined };
    });
    r.engine.frame!(1, 8);
    expect(r.told()).toEqual([{ ...SPI, sck: undefined, mosi: undefined, miso: undefined }]);
    r.engine.spiPins = { sck: 13, mosi: 11, miso: 12 };
    r.engine.moved();
    r.engine.frame!(1, 8);
    expect(r.told()).toEqual([SPI]);
  });
});

describe('the pins of a controller whose engine does not say where the program put it', () => {
  const unsaid = ({ engine }: ReturnType<typeof standIn>) => {
    engine.spiPins = engine.i2cPins = engine.uartPins = 'static';
  };
  const guesses = (r: ReturnType<typeof rig>) => {
    r.engine.frame!(1, 8);
    r.engine.i2c!.start(0x3c, false);
    r.engine.tx!(1);
    return r.told().map((use) => [use.bus, use.assumed]);
  };

  it('are a guess on a board that routes any controller to any pin', () => {
    expect(guesses(rig(9600, 'esp32', unsaid))).toEqual([
      ['spi', true],
      ['i2c', true],
      ['i2c', true],
      ['uart', true],
    ]);
  });

  it('are the pins it is on, on a board whose controllers cannot move', () => {
    expect(guesses(rig(9600, 'arduino-uno', unsaid))).toEqual([
      ['spi', false],
      ['i2c', false],
      ['i2c', false],
      ['uart', false],
    ]);
  });

  it('are a guess for a guest on the server, which gives the pads of the table as its own', () => {
    const remote = (routing: 'table' | 'own') => (stand: ReturnType<typeof standIn>) => {
      if (routing === 'table') unsaid(stand);
      const { spi, i2c, uart } = stand.binding;
      for (const port of [spi[0], i2c![0], uart![0]]) (port as { remote?: boolean }).remote = true;
    };
    expect(guesses(rig(9600, 'arduino-uno', remote('table')))).toEqual([
      ['spi', true],
      ['i2c', true],
      ['i2c', true],
      ['uart', true],
    ]);
    // Pins that an SPI or an I2C port does give are the guest's; a UART's are the table's all the same.
    expect(guesses(rig(9600, 'arduino-uno', remote('own')))).toEqual([
      ['spi', false],
      ['i2c', false],
      ['i2c', false],
      ['uart', true],
    ]);
  });
});

describe('a signal on the RX pad of a UART', () => {
  it('a low of the length of a frame, by something outside, once the program has set a rate', () => {
    const { engine, told } = rig(9600);
    engine.low(0, BIT); // a start bit and a byte of ones
    expect(told()).toEqual([RX]);
    engine.low(0, 3 * BIT);
    expect(told()).toEqual([]);
  });

  it('the longest low of a frame is its start bit and nine more', () => {
    const { engine, told } = rig(9600);
    engine.low(0, 10 * BIT);
    expect(told()).toEqual([RX]);
  });

  it('the parts that held the pad when it fell are told: one that lets go to end the pulse holds it no more', () => {
    const { engine, told, holders } = rig(9600);
    // An open-drain part: it pulls the line low, and lets go of it for the line to rise.
    holders.now = ['od'];
    engine.edge(0, false);
    holders.now = [];
    engine.cycles += BIT;
    engine.edge(0, true);
    expect(told()).toEqual([{ ...RX, movers: ['od'] }]);
  });

  it('who holds the pad is asked once a fall, of a pad that something outside moves, and no more once told', () => {
    const { engine, told, holders } = rig(9600);
    engine.low(0, BIT, 'mcu');
    expect(holders.asked).toBe(0);
    engine.low(0, 100 * BIT);
    expect(holders.asked).toBe(1);
    engine.low(0, BIT);
    expect(told()).toEqual([RX]);
    expect(holders.asked).toBe(2);
    for (let n = 0; n < 50; n++) engine.low(0, BIT);
    expect(holders.asked).toBe(2);
  });

  it('a pad that the program reads as a pin asks nothing of the parts on it: no rate, or the receiver off', () => {
    // A fast signal into that pin, for as long as the program runs: no limit of glitches ends it.
    const plain = rig();
    for (let n = 0; n < 1000; n++) plain.engine.low(0, 0.1 * BIT);
    expect(plain.holders.asked).toBe(0);
    const sender = rig(9600);
    sender.engine.receives = false;
    for (let n = 0; n < 1000; n++) sender.engine.low(0, BIT);
    expect(sender.holders.asked).toBe(0);
    // Once it takes frames the parts are asked, at the fall that may start one.
    sender.engine.receives = true;
    sender.holders.now = ['od'];
    sender.engine.low(0, BIT);
    expect(sender.holders.asked).toBe(1);
    expect(sender.told()).toEqual([{ ...RX, movers: ['od'] }]);
  });

  it('a fall that is not taken forgets the one before it', () => {
    const { engine, told } = rig(9600);
    engine.edge(0, false);
    // The receiver goes off, and the pad falls again before anything saw it rise.
    engine.receives = false;
    engine.edge(0, false);
    engine.cycles += BIT;
    engine.edge(0, true);
    expect(told()).toEqual([]);
  });

  it('the rate is the one the port had as the pad fell', () => {
    const { engine, told } = rig(9600);
    engine.edge(0, false);
    engine.cycles += BIT;
    // The program sets another rate while the pad is low: the pulse is judged by the first.
    engine.baud = 300;
    engine.edge(0, true);
    expect(told()).toEqual([RX]);
  });

  it('a pad that is held low, or pulled low for good, is no frame', () => {
    const { engine, told } = rig(9600);
    engine.low(0, 12 * BIT);
    engine.low(0, 100_000); // a button
    engine.low(0, 0.2 * BIT); // a glitch
    engine.edge(0, false); // the board stops, and the pad stays low
    expect(told()).toEqual([]);
    // It goes on listening: the frame that comes later is told.
    engine.edge(0, true);
    engine.low(0, BIT);
    expect(told()).toEqual([RX]);
  });

  it('nothing before the program sets a rate, and nothing for what the program does to its own pad', () => {
    const { engine, told } = rig();
    engine.low(0, BIT);
    expect(told()).toEqual([]);
    engine.baud = 9600;
    engine.low(0, BIT, 'mcu');
    expect(told()).toEqual([]);
    engine.low(0, BIT, 'external');
    expect(told()).toEqual([RX]);
  });

  it('nothing while the receiver is off: a port that only sends takes no byte there on a bench either', () => {
    const { engine, told } = rig(9600);
    engine.receives = false;
    engine.low(0, BIT);
    expect(told()).toEqual([]);
    engine.receives = true;
    engine.low(0, BIT);
    expect(told()).toEqual([RX]);
  });

  it('a pad that rises with no fall before it is no frame', () => {
    const { engine, told } = rig(9600);
    engine.cycles = 500; // some bits into the run
    engine.edge(0, true);
    expect(told()).toEqual([]);
  });

  it('a pulse costs one read of the rate, as the pad falls, and nothing once it has been told', () => {
    const { engine, told } = rig(9600);
    engine.configs = 0;
    engine.edge(0, false);
    expect(engine.configs).toBe(1);
    engine.cycles += 100 * BIT;
    engine.edge(0, true); // a low that is no frame
    engine.edge(0, true);
    expect(engine.configs).toBe(1);
    engine.low(0, BIT);
    expect(told()).toEqual([RX]);
    expect(engine.configs).toBe(2);
    for (let n = 0; n < 50; n++) engine.low(0, BIT);
    expect(engine.configs).toBe(2);
  });

  it('a pad that is moved faster than any frame, again and again, is no serial line and is left alone', () => {
    const { engine, told } = rig(9600);
    engine.configs = 0;
    for (let n = 0; n < 255; n++) engine.low(0, 0.1 * BIT);
    expect(engine.configs).toBe(255);
    // Still listening: one more of them and it is not.
    engine.low(0, 0.1 * BIT);
    for (let n = 0; n < 50; n++) engine.low(0, 0.1 * BIT);
    expect(engine.configs).toBe(256);
    engine.low(0, BIT);
    expect(told()).toEqual([]);
  });

  it('it is listened to again, from the start, once the lines are to be looked at again', () => {
    const { fabric, engine, told } = rig(9600);
    for (let n = 0; n < 300; n++) engine.low(0, 0.1 * BIT);
    fabric.lookAgain();
    // One glitch more is the first of a new count, not the last of the old one.
    engine.low(0, 0.1 * BIT);
    engine.low(0, BIT);
    expect(told()).toEqual([RX]);
  });

  it('a UART whose engine has the wires of its board is told nothing of: it moves its pad and hears it', () => {
    const { engine, told } = rig(9600, 'arduino-uno', ({ binding }) => {
      (binding.uart![0] as { hasOwnWires?: boolean }).hasOwnWires = true;
    });
    engine.tx!(0x55);
    engine.low(0, BIT);
    expect(told()).toEqual([]);
  });

  it('a wire that has a sender of the bus says nothing: its bytes come as bytes, and these are its own edges', () => {
    const wires = {
      /** A serial part that sends on the wire of the RX pad. */
      part: (wire: UartNet) =>
        wire.add(uartMember({ owner: 'gps', pins: { tx: 'TX' } }, { receive: () => {} }, 'tx')),
      /** A pin of another board on that wire. */
      board: (wire: UartNet) => wire.peers.add(new UartNet('c', 1, () => {})),
    };
    for (const put of Object.values(wires)) {
      const { fabric, engine, told } = rig(9600);
      const wire = fabric.uartNetFor(0);
      put(wire);
      fabric.uartMembershipChanged(wire);
      engine.low(0, BIT);
      expect(told()).toEqual([]);
    }
  });

  it('the pad is let go of when the engine is, and when the board goes', () => {
    const { fabric, watched } = rig(9600);
    expect(watched(0)).toBe(1);
    fabric.bind(null);
    expect(watched(0)).toBe(0);
    const gone = rig(9600);
    gone.fabric.dispose();
    expect(gone.watched(0)).toBe(0);
  });
});

describe('a line of a controller that is not enabled', () => {
  it('is no line for the oscilloscope, and is one for what is wired to it', () => {
    const { fabric, binding } = rig();
    binding.spi[0].config = () => ({ enabled: false });
    expect(fabric.hardwareSignalOf(13)).toBeNull();
    expect(fabric.hardwareSignalOf(13, true)).toMatchObject({
      bus: 'spi',
      signal: 'sck',
      controller: 'SPI0',
    });
    expect(fabric.hardwareSignalOf(18)).toMatchObject({ bus: 'i2c', signal: 'sda' });
    expect(fabric.hardwareSignalOf(7, true)).toBeNull();
  });
});

describe('what the registry says when a controller is first used', () => {
  type Walk = NonNullable<NetResolver['resolveAll']>;
  /**
   * The boards of `names`, each on a stand-in engine, in a registry that walks
   * the circuit with `resolveAll`. `more` is the rest of what its resolver can say.
   */
  function bench(resolveAll: Walk, names: string[] = ['b'], more: Partial<NetResolver> = {}) {
    const registry = new BusRegistry();
    const said: BusDiagnostic[] = [];
    registry.onDiagnostic((d) => said.push(d));
    registry.setResolver({
      resolve: () => ({ kind: 'floating' }),
      resolveAll,
      boardKind: () => 'arduino-uno',
      boardName: (id) => `Board ${id}`,
      boards: () => names,
      ...more,
    });
    const engines = names.map((name) => {
      const stand = standIn(9600);
      registry.bindEngine(name, stand.binding);
      return stand;
    });
    /**
     * The codes of what was said since the last call. What was said may be said again after it.
     * Not through resetDiagnostics(), which makes every board look at its lines again: what
     * makes a board look again is what these cases hold.
     */
    const codes = () => {
      const all = said.splice(0).map((d) => d.code);
      (registry as unknown as { seenDiag: Set<string> }).seenDiag.clear();
      return all;
    };
    return { registry, engine: engines[0].engine, engines, said, codes };
  }
  /** Pad IN of part `u` is on the net of pin 1 of board `b`, the TX of its UART. */
  const onTx: Walk = (ref) =>
    ref.kind === 'component' && ref.componentId === 'u' && ref.pinName === 'IN'
      ? [{ kind: 'board', boardId: 'b', pin: 1 }]
      : [];
  const U1 = { componentId: 'u', label: 'U1', pads: ['IN'] };

  it('a part on the TX line is named at the first byte, once', () => {
    const { registry, engine, said } = bench(onTx);
    registry.notePlainPads(U1);
    expect(said).toEqual([]);
    engine.tx!(0x55);
    engine.tx!(0x56);
    expect(said.map((d) => [d.code, d.bus, d.boardId, d.owners])).toEqual([
      ['bus-plain-part', 'uart', 'b', ['u', 'UART0', 'TX']],
    ]);
    expect(said[0].message).toBe(
      'U1 is on TX (pin 1, its IN) of UART0 and is no serial device. UART0 hands its bytes to ' +
        'the serial parts and the boards on its wire, and does not move the pin, so U1 sees ' +
        'nothing of what is sent, and neither does what is wired behind it. A pin that the ' +
        'program moves itself, bit by bit, is a signal that a part sees.',
    );
  });

  it('what was said is said again once the diagnostics are forgotten, as on a new run', () => {
    const { registry, engine, said } = bench(onTx);
    registry.notePlainPads(U1);
    engine.tx!(1);
    engine.tx!(2);
    expect(said).toHaveLength(1);
    registry.resetDiagnostics();
    engine.tx!(3);
    expect(said).toHaveLength(2);
  });

  it('a part that comes after the first byte is named at the next one, and no more once it is gone', () => {
    const { registry, engine, codes } = bench(onTx);
    engine.tx!(1);
    expect(codes()).toEqual([]);
    const forget = registry.notePlainPads(U1);
    engine.tx!(2);
    expect(codes()).toEqual(['bus-plain-part']);
    forget();
    registry.netlistChanged();
    engine.tx!(3);
    expect(codes()).toEqual([]);
  });

  it('a chip is noted once it has started, with the pads it keeps on its lines, less those a bus has, until it goes', () => {
    const { registry, engine, codes } = bench(onTx);
    const chip = registry.attachDigital({
      componentId: 'u',
      label: 'U1',
      boardId: 'b',
      pins: [{ pad: 'IN', key: 100 }],
    });
    // Still being built: it has not said which of its pads a bus will have.
    engine.tx!(0);
    expect(codes()).toEqual([]);
    let begun = false;
    chip.settle(() => (begun = true));
    expect(begun).toBe(true);
    engine.tx!(1);
    expect(codes()).toEqual(['bus-plain-part']);
    chip.withhold(['IN'], true);
    engine.tx!(2);
    expect(codes()).toEqual([]);
    chip.withhold(['IN'], false);
    engine.tx!(3);
    expect(codes()).toEqual(['bus-plain-part']);
    chip.dispose();
    registry.netlistChanged();
    engine.tx!(4);
    expect(codes()).toEqual([]);
  });

  it('a chip that takes a pad for its bus while it starts is never said to have it on the line', () => {
    const { registry, engine, codes } = bench(onTx);
    const chip = registry.attachDigital({
      componentId: 'u',
      boardId: 'b',
      pins: [{ pad: 'IN', key: 100 }],
    });
    chip.settle(() => chip.withhold(['IN'], true));
    engine.tx!(1);
    expect(codes()).toEqual([]);
  });

  it('a circuit that changes is walked again', () => {
    let wired = false;
    const { registry, engine, codes } = bench((ref, all) => (wired ? onTx(ref, all) : []));
    registry.notePlainPads(U1);
    engine.tx!(1);
    expect(codes()).toEqual([]);
    wired = true;
    registry.netlistChanged();
    engine.tx!(2);
    expect(codes()).toEqual(['bus-plain-part']);
  });

  it('a change that is told while no wire, no part and no board has changed is none: nothing is looked for again', () => {
    // The store tells of a change at every line a board prints.
    const circuit = { wires: [] as unknown[], parts: 'u:chip:0:0', boards: 'b:uno:0:0' };
    const runs = new Set(['b']);
    let walks = 0;
    const { registry, engine, said } = bench(
      (ref, all) => {
        if (ref.kind === 'component') walks++;
        return onTx(ref, all);
      },
      ['b'],
      { drawn: () => circuit, running: (id) => runs.has(id) },
    );
    const looks = vi.spyOn(BoardBusFabric.prototype, 'lookAgain');
    registry.notePlainPads(U1);
    engine.tx!(0);
    expect(said.map((d) => d.code)).toEqual(['bus-plain-part']);
    expect(walks).toBe(1);
    looks.mockClear();
    for (let line = 1; line <= 20; line++) {
      registry.netlistChanged();
      engine.tx!(line);
    }
    expect(looks).not.toHaveBeenCalled();
    expect(walks).toBe(1);
    // A wire that is drawn is one, and so is a part, a part or a board that is moved (a board
    // is on a socket by where the two are), and a board that stops or starts.
    const changes = [
      () => (circuit.wires = []),
      () => (circuit.parts = 'u:chip:0:0|v:chip:0:0'),
      () => (circuit.parts = 'u:chip:8:0|v:chip:0:0'),
      () => (circuit.boards = 'b:uno:8:0'),
      () => runs.delete('b'),
      () => runs.add('b'),
    ];
    for (const [n, change] of changes.entries()) {
      change();
      registry.netlistChanged();
      expect(looks).toHaveBeenCalledTimes(n + 1);
    }
    // And each is one once: told again with nothing changed, it is none.
    registry.netlistChanged();
    expect(looks).toHaveBeenCalledTimes(changes.length);
    engine.tx!(21);
    expect(walks).toBe(2);
    // Another resolver is another circuit, whatever it is made of.
    looks.mockClear();
    registry.setResolver({
      resolve: () => ({ kind: 'floating' }),
      resolveAll: onTx,
      boardKind: () => 'arduino-uno',
      boards: () => ['b'],
      drawn: () => circuit,
      running: (id) => runs.has(id),
    });
    expect(looks).toHaveBeenCalledTimes(1);
    looks.mockRestore();
  });

  describe('a pad that only listens on MISO, with a device on the bus', () => {
    /**
     * Chip `u`: SCK, SI, SO and CS are its SPI, on pins 13, 11, 12 and 10. Pad Q of `part` is on
     * MISO too, pin 12. `answers` false: the chip is a display, which never answers.
     */
    const spiAnd = (part: string, answers = true, miso: string | null = 'SO') => {
      const pins: Record<string, number> = { SCK: 13, SI: 11, SO: 12, CS: 10 };
      const at = (ref: Parameters<Walk>[0]): ResolvedPin => {
        if (ref.kind !== 'component') return { kind: 'floating' };
        if (ref.componentId === 'u' && ref.pinName in pins)
          return { kind: 'board', boardId: 'b', pin: pins[ref.pinName] };
        if (ref.componentId === part && ref.pinName === 'Q')
          return { kind: 'board', boardId: 'b', pin: 12 };
        return { kind: 'floating' };
      };
      const made = bench(
        (ref) => {
          const pin = at(ref);
          return pin.kind === 'board' ? [pin] : [];
        },
        ['b'],
        { resolve: at },
      );
      made.registry.notePlainPads({
        componentId: part,
        label: 'Q1',
        pads: ['Q'],
        drives: () => false,
      });
      made.registry.attachSpi(
        {
          owner: 'u:spi0',
          componentId: 'u',
          pins: { sck: 'SCK', mosi: 'SI', cs: 'CS', ...(miso && { miso }) },
        },
        { transfer: () => null, ...(!answers && { writeOnly: true }) },
      );
      made.engine.frame!(0xa5, 8);
      return made.said.map((d) => d.message);
    };

    it('of another part: it misses what the device answers, and is told so', () => {
      expect(spiAnd('w')).toEqual([
        'Q1 is on MISO (pin 12, its Q) of SPI0 and is no SPI device. SPI0 takes what it reads ' +
          'from the SPI devices on its lines as bytes, and no pin is moved for it, so Q1 sees ' +
          'nothing of what they answer.',
      ]);
    });

    it('next to a device that never answers, or that has no leg on MISO: it misses nothing, and is told nothing', () => {
      expect(spiAnd('w', false)).toEqual([]);
      expect(spiAnd('w', true, null)).toEqual([]);
    });

    it('of the device itself: a part that is a device of the bus is not told that it is none', () => {
      expect(spiAnd('u')).toEqual([]);
    });
  });

  describe('an SPI device whose data-in leg is on no GPIO of the board that clocks it', () => {
    const MOSI = { sck: 'SCK', mosi: 'SI' };
    const B11: ResolvedPin = { kind: 'board', boardId: 'b', pin: 11 };
    const C11: ResolvedPin = { kind: 'board', boardId: 'c', pin: 11 };
    const NOTHING: ResolvedPin = { kind: 'floating' };
    /**
     * Chip `u` on SCK (pin 13) of board `b`, with no select. `si`: what the net of its SI reaches,
     * the pad that `resolve` names first; none for a leg that reaches no pad and no rail. `wired`:
     * what the resolver says of a wire on that leg; undefined for a resolver that cannot say.
     */
    const device = (
      si: ResolvedPin[],
      wired?: boolean,
      pins: { sck: string; mosi?: string; miso?: string } = MOSI,
      walks = true,
    ) => {
      const on: Record<string, ResolvedPin[]> = {
        SCK: [{ kind: 'board', boardId: 'b', pin: 13 }],
        SI: si,
      };
      const all: Walk = (ref) =>
        ref.kind === 'component' && ref.componentId === 'u' ? (on[ref.pinName] ?? []) : [];
      const asked: string[] = [];
      const made = bench(all, ['b', 'c'], {
        resolve: (ref) => all(ref)[0] ?? NOTHING,
        // A resolver that reaches one board only: the one `resolve` names.
        ...(!walks && { resolveAll: undefined }),
        ...(wired !== undefined && {
          wired: (ref) => (asked.push(`${ref.componentId}.${ref.pinName}`), wired),
        }),
      });
      let got: number | undefined;
      made.registry.attachSpi(
        { owner: 'u:spi0', componentId: 'u', pins },
        { transfer: (byte) => ((got = byte), null) },
      );
      /** What the wiring alone made the registry say: a circuit that is only drawn. */
      const drawn = made.said.splice(0).map((d) => d.message);
      made.engine.frame!(0xa5, 8);
      const said = made.said.map((d) => ({ code: d.code, boardId: d.boardId, text: d.message }));
      return { drawn, said, got, asked, texts: said.map((d) => d.text) };
    };
    const HANDED =
      'The bus gives it the bytes that SPI0 clocks into it as if that leg were on MOSI of SPI0 ' +
      '(pin 11)';
    const OPEN =
      `u:spi0: its MOSI is not wired. ${HANDED}, and a real chip gets none of them through a ` +
      'leg that is wired to nothing. Wire it to MOSI of SPI0 (pin 11).';
    const ELSEWHERE =
      `u:spi0: its MOSI is not wired directly to a GPIO of this board. ${HANDED}, where a real ` +
      'chip takes what comes through the leg (in a chain of chips, what the one before it shifts ' +
      'out).';
    const GROUND = `u:spi0: its MOSI is wired to ground. ${HANDED}, where a real chip reads every bit as 0.`;
    const SUPPLY =
      `u:spi0: its MOSI is wired to a supply pin. ${HANDED}, where a real chip reads the level ` +
      'of that pin at every bit, whatever is sent.';

    it('with no wire on that leg: it is told at the first frame, what it is handed and where to wire it', () => {
      const { drawn, said, got, asked } = device([], false);
      // Nothing of it from the wiring alone: a program that moves the pins itself is read from them.
      expect(drawn).toEqual([]);
      expect(said).toEqual([{ code: 'spi-wiring', boardId: 'b', text: OPEN }]);
      expect(asked).toEqual(['u.SI']);
      // What the notice says is so: the byte was handed to it.
      expect(got).toBe(0xa5);
    });

    it('with that leg on another part (a chain of chips): it is told what it is handed, and not to wire it away', () => {
      const { drawn, said } = device([], true);
      expect(drawn).toEqual([]);
      expect(said).toEqual([{ code: 'spi-wiring', boardId: 'b', text: ELSEWHERE }]);
    });

    it('and so is one whose MOSI is on a pin of another board only, or whose resolver cannot say what is on the leg', () => {
      expect(device([C11], true).texts).toEqual([ELSEWHERE]);
      expect(device([]).texts).toEqual([ELSEWHERE]);
    });

    it('a leg whose net reaches the MOSI of this board and a pin of another is on this board, whichever is met first', () => {
      // The first is the one `resolve` names, and what the bus keeps of the leg (its member).
      for (const reached of [
        [B11, C11],
        [C11, B11],
      ]) {
        const { said, got } = device(reached, true);
        expect(said).toEqual([]);
        expect(got).toBe(0xa5);
      }
      // A resolver that reaches one board only cannot say that of the second: it is told.
      expect(device([C11, B11], true, MOSI, false).texts).toEqual([ELSEWHERE]);
    });

    it('a leg on a ground or supply pad is told what a real chip reads there, and is on no wire to look for', () => {
      const gnd = device([{ kind: 'rail', rail: 'gnd' }], true);
      expect(gnd.texts).toEqual([GROUND]);
      expect(gnd.asked).toEqual([]);
      // What the notice says is so: the byte was handed to it, where a bench gives it zeros.
      expect(gnd.got).toBe(0xa5);
      expect(device([{ kind: 'rail', rail: 'vcc' }], true).texts).toEqual([SUPPLY]);
      // With the MOSI of the board on that net as well (a pull-up), it is on the board.
      expect(device([{ kind: 'rail', rail: 'vcc' }, B11], true).said).toEqual([]);
    });

    it('a rail next to a pin of another board is a pull on that pin, and one that only `resolve` names may be past a resistor', () => {
      // The walk names the rail past a resistor on a board pin it found: the leg takes that pin.
      expect(device([C11, { kind: 'rail', rail: 'gnd' }], true).texts).toEqual([ELSEWHERE]);
      // A resolver that does not walk says the rail that a pull resistor goes to.
      expect(device([{ kind: 'rail', rail: 'gnd' }], true, MOSI, false).texts).toEqual([ELSEWHERE]);
    });

    describe('on the wires of a canvas, with the resolver of the store', () => {
      const part = (id: string, metadataId: string) => ({ id, metadataId, x: 0, y: 0 });
      /** Chip `u` with its clock on pin 13 of board `b`, next to board `c`, on these wires. */
      const wired = (wires: Array<[string, string]>) => {
        const state = {
          // Both run: nothing is said of the wiring of a board that does not.
          boards: ['b', 'c'].map((id) => ({
            id,
            boardKind: 'arduino-uno',
            x: 0,
            y: 0,
            running: true,
          })),
          components: [part('u', '74hc595'), part('v', '74hc595'), part('r', 'resistor')],
          wires: [['u.SHCP', 'b.13'] as [string, string], ...wires].map(([from, to], i) => {
            const [start, end] = [from, to].map((at) => {
              const [componentId, pinName] = at.split('.');
              return { componentId, pinName, x: 0, y: 0 };
            });
            return { id: `w${i}`, start, end, waypoints: [], color: '#000' };
          }),
        };
        const resolver = createStoreNetResolver(() => state as unknown as TraceState);
        const made = bench(() => [], ['b', 'c'], {
          ...resolver,
          boardName: (id) => `Board ${id}`,
        });
        made.registry.attachSpi(
          { owner: 'u:spi0', componentId: 'u', pins: { sck: 'SHCP', mosi: 'DS' } },
          { transfer: () => null },
        );
        made.engine.frame!(0xa5, 8);
        return made.said.map((d) => d.message);
      };

      it('a pad of ground or of a supply on the leg itself', () => {
        expect(wired([['u.DS', 'b.GND']])).toEqual([GROUND]);
        expect(wired([['u.DS', 'b.5V']])).toEqual([SUPPLY]);
        // Ground is ground on whichever board.
        expect(wired([['u.DS', 'c.GND']])).toEqual([GROUND]);
      });

      it('a pull resistor to a rail is no rail: the leg takes what drives it', () => {
        const pullDown: Array<[string, string]> = [
          ['u.DS', 'r.1'],
          ['r.2', 'b.GND'],
        ];
        // Alone, on the link of a chain, and on the pin of another board.
        expect(wired(pullDown)).toEqual([ELSEWHERE]);
        expect(wired([['u.DS', 'v.Q7S'], ...pullDown])).toEqual([ELSEWHERE]);
        expect(
          wired([
            ['u.DS', 'c.11'],
            ['c.11', 'r.1'],
            ['r.2', 'c.GND'],
          ]),
        ).toEqual([ELSEWHERE]);
      });

      it('on the MOSI of its board through a resistor, with a pull on it, or past another board: nothing', () => {
        expect(
          wired([
            ['u.DS', 'r.1'],
            ['r.2', 'b.11'],
          ]),
        ).toEqual([]);
        expect(
          wired([
            ['u.DS', 'b.11'],
            ['u.DS', 'r.1'],
            ['r.2', 'b.5V'],
          ]),
        ).toEqual([]);
        expect(
          wired([
            ['u.DS', 'c.11'],
            ['c.11', 'b.11'],
          ]),
        ).toEqual([]);
      });

      it('past a second pad of another board, whichever of its two was drawn first: nothing', () => {
        // The walk goes on from the pads of a board that it names: from each, not from the first.
        const star = (first: string, second: string): Array<[string, string]> => [
          [first, 'u.DS'],
          [second, 'u.DS'],
          ['b.11', 'c.11'],
        ];
        expect(wired(star('c.2', 'c.11'))).toEqual([]);
        expect(wired(star('c.11', 'c.2'))).toEqual([]);
        // In a row, through both.
        expect(
          wired([
            ['u.DS', 'c.2'],
            ['c.2', 'c.11'],
            ['c.11', 'b.11'],
          ]),
        ).toEqual([]);
        // And two pads of the other board with no way to this one are none of this one's.
        expect(
          wired([
            ['c.2', 'u.DS'],
            ['c.11', 'u.DS'],
          ]),
        ).toEqual([ELSEWHERE]);
      });

      it('through a resistor, with a pin of another board on the leg itself: no wire joins it to this board, which is all that is said', () => {
        // The walk ends at the pin of the other board. What the note says holds all the same: the
        // leg is not wired directly to this board, and a real chip takes what comes through it.
        expect(
          wired([
            ['b.11', 'r.1'],
            ['r.2', 'u.DS'],
            ['c.11', 'u.DS'],
          ]),
        ).toEqual([ELSEWHERE]);
        expect(ELSEWHERE).toContain('is not wired directly to a GPIO of this board');
      });

      it('no wire, and a wire to another part', () => {
        expect(wired([])).toEqual([OPEN]);
        expect(wired([['u.DS', 'v.Q7S']])).toEqual([ELSEWHERE]);
      });
    });

    it('a device on other pins of the board is on a bus of its own, and is told nothing of what this one clocks', () => {
      const on: Record<string, ResolvedPin> = {
        'dac.SCK': { kind: 'board', boardId: 'b', pin: 13 },
        'dac.SI': B11,
        // On pins that the program moves itself, with its data leg on nothing.
        'flash.SCK': { kind: 'board', boardId: 'b', pin: 7 },
      };
      const at = (ref: Parameters<Walk>[0]) =>
        ref.kind === 'component' ? on[`${ref.componentId}.${ref.pinName}`] : undefined;
      const made = bench((ref) => [at(ref)].filter((r) => r !== undefined), ['b'], {
        resolve: (ref) => at(ref) ?? NOTHING,
        wired: (ref) => at(ref) !== undefined,
      });
      for (const id of ['dac', 'flash']) {
        made.registry.attachSpi(
          { owner: `${id}:spi0`, componentId: id, pins: MOSI },
          { transfer: () => null },
        );
      }
      // What the wiring said as they were placed is not what the frame says.
      made.said.length = 0;
      made.engine.frame!(0xa5, 8);
      expect(made.said.map((d) => d.message)).toEqual([]);
    });

    it('a leg that is a pin of another board by its description is on that pin: no wire is asked of', () => {
      const pin = (boardId: string, n: number) => ({ kind: 'board' as const, boardId, pin: n });
      const made = bench((ref) => (ref.kind === 'board' ? [ref] : []), ['b', 'c'], {
        resolve: (ref) => (ref.kind === 'board' ? ref : NOTHING),
        // What a resolver says of a leg of a part, which a pin of a board is not.
        wired: () => false,
      });
      made.registry.attachSpi(
        { owner: 'u:spi0', pins: { sck: pin('b', 13), mosi: pin('c', 11) } },
        { transfer: () => null },
      );
      made.said.length = 0;
      made.engine.frame!(0xa5, 8);
      expect(made.said.map((d) => d.message)).toEqual([ELSEWHERE]);
    });

    it('with its MISO unwired as well, each is told: one does not stand for the other', () => {
      const { drawn, said } = device([], false, { ...MOSI, miso: 'SO' });
      const leg = (text: string) => /its (\w+) is not wired/.exec(text)?.[1];
      // MISO as before, from the wiring; MOSI at the frame.
      expect(drawn.map(leg)).toEqual(['MISO']);
      expect(said.map((d) => leg(d.text))).toEqual(['MOSI']);
    });

    it('a device with its MOSI on the board, and one that has no MOSI, are told nothing', () => {
      expect(device([B11], true).said).toEqual([]);
      expect(device([], false, { sck: 'SCK' }).said).toEqual([]);
    });
  });

  it('a board that starts is a new run, and a change with no board started is none', () => {
    const runs = new Set<string>();
    const circuit = { wires: [], parts: [] };
    const { registry } = bench(() => [], ['b'], {
      drawn: () => circuit,
      running: (id) => runs.has(id),
    });
    registry.netlistChanged();
    const before = registry.run;
    runs.add('b');
    registry.netlistChanged();
    expect(registry.run).toBe(before + 1);
    registry.netlistChanged();
    expect(registry.run).toBe(before + 1);
  });

  /** The SPI clock and the I2C lines of board `m` go to the same pins of board `s`. */
  const joined: Walk = (ref) =>
    ref.kind === 'board' && [13, 18, 19].includes(ref.pin)
      ? ['m', 's'].map((boardId) => ({ kind: 'board' as const, boardId, pin: ref.pin }))
      : [];

  it('a board wired to the bus pins of one with no slave is told, and so is that one, whether its controller is on or not', () => {
    const { engines, said } = bench(joined, ['m', 's']);
    // The program of the one that would be the slave never turns its SPI master on.
    engines[1].binding.spi[0].config = () => ({ enabled: false });
    engines[0].engine.frame!(0xa5, 8);
    engines[0].engine.i2c!.start(0x3c, false);
    expect(said.map((d) => [d.code, d.bus, d.boardId])).toEqual([
      ['bus-slave-unmodelled', 'spi', 'm'],
      ['bus-slave-unmodelled', 'spi', 's'],
      ['bus-slave-unmodelled', 'i2c', 'm'],
      ['bus-slave-unmodelled', 'i2c', 's'],
    ]);
    // Not that no device is on the lines: one that the server hosts is not the registry's to see.
    expect(said[0].message).toBe(
      'SCK of SPI0 is wired to the SPI clock pin of Board s. Board s cannot be an SPI slave: ' +
        'its emulator models the SPI master only, so what is clocked to it is not received.',
    );
    expect(said[3].message).toBe(
      'Board m addressed 0x3C on the pins of I2C0 and nothing answered. This board cannot ' +
        'answer as an I2C slave: its emulator models the I2C master only.',
    );
  });

  it('a board that puts its controllers on those pins after its master first spoke: the master is told at its next transfer', () => {
    const { engines, said } = bench(joined, ['m', 's']);
    const [m, s] = engines.map((e) => e.engine);
    const told = () => said.splice(0).map((d) => [d.code, d.bus, d.boardId]);
    // Its program has set neither bus up yet: they are on no pin, as on an ESP32 that boots.
    s.i2cPins = { sda: undefined, scl: undefined };
    s.spiPins = { sck: undefined, mosi: undefined, miso: undefined };
    s.moved();
    expect(m.i2c!.start(0x08, false)).toBe(false);
    m.frame!(0xa5, 8);
    expect(told()).toEqual([]);
    // It puts its I2C there, which its master cannot know: the next address is looked at again.
    s.i2cPins = { sda: 18, scl: 19 };
    s.moved();
    m.frame!(0xa5, 8);
    expect(m.i2c!.start(0x08, false)).toBe(false);
    expect(told()).toEqual([
      ['bus-slave-unmodelled', 'i2c', 'm'],
      ['bus-slave-unmodelled', 'i2c', 's'],
    ]);
    // And its SPI.
    s.spiPins = { sck: 13, mosi: 11, miso: 12 };
    s.moved();
    m.frame!(0xa5, 8);
    expect(told()).toEqual([
      ['bus-slave-unmodelled', 'spi', 'm'],
      ['bus-slave-unmodelled', 'spi', 's'],
    ]);
  });

  it('a board whose I2C gets its clock line last is told of then: one line on the pins is no bus yet', () => {
    const { engines, said } = bench(joined, ['m', 's']);
    const [m, s] = engines.map((e) => e.engine);
    const told = () => said.splice(0).map((d) => [d.code, d.bus, d.boardId]);
    s.i2cPins = { sda: 18, scl: undefined };
    s.moved();
    expect(m.i2c!.start(0x08, false)).toBe(false);
    expect(told()).toEqual([]);
    s.i2cPins = { sda: 18, scl: 19 };
    s.moved();
    expect(m.i2c!.start(0x08, false)).toBe(false);
    expect(told()).toEqual([
      ['bus-slave-unmodelled', 'i2c', 'm'],
      ['bus-slave-unmodelled', 'i2c', 's'],
    ]);
  });

  it('a board that reroutes with every controller where it was makes no other board look again', () => {
    let walks = 0;
    const counted: Walk = (ref, everyPad) => (walks++, joined(ref, everyPad));
    const { engines } = bench(counted, ['m', 's']);
    const [m, s] = engines.map((e) => e.engine);
    const transfers = () => {
      walks = 0;
      m.frame!(0xa5, 8);
      m.i2c!.start(0x08, false);
      return walks;
    };
    // The first of each is looked at, which walks the wires.
    expect(transfers()).toBeGreaterThan(0);
    expect(transfers()).toBe(0);
    // An engine says that its pins were set at every write of the register they are in.
    s.moved();
    expect(transfers()).toBe(0);
    // And it does once a controller of that board is elsewhere.
    s.i2cPins = { sda: 4, scl: 5 };
    s.moved();
    expect(transfers()).toBeGreaterThan(0);
  });

  it('a board that moves one controller is not told again of its others', () => {
    const { registry, engine, codes } = bench(onTx);
    registry.notePlainPads(U1);
    engine.tx!(0x55);
    expect(codes()).toEqual(['bus-plain-part']);
    engine.spiPins = { sck: 14, mosi: 15, miso: 16 };
    engine.i2cPins = { sda: 4, scl: 5 };
    engine.moved();
    engine.tx!(0x56);
    expect(codes()).toEqual([]);
  });

  it('an address that nothing answers on a bus with a target says nothing of the other board: a scan leaves some on any bus', () => {
    const { registry, engines, said } = bench(joined, ['m', 's']);
    const pin = (n: number) => ({ kind: 'board' as const, boardId: 'm', pin: n });
    const sensor = registry.attachI2c(
      { owner: 'sensor', addresses: [0x44], pins: { sda: pin(18), scl: pin(19) } },
      { start: () => true, write: () => true, read: () => 0x5a, stop: () => {} },
    );
    const bus = engines[0].engine.i2c!;
    expect(bus.start(0x08, false)).toBe(false);
    expect(bus.start(0x44, false)).toBe(true);
    expect(said).toEqual([]);
    // With the sensor gone, which is a change of the circuit, the next one is told: the board on
    // the lines is all there is.
    sensor.dispose();
    registry.netlistChanged();
    expect(bus.start(0x09, false)).toBe(false);
    expect(said.map((d) => [d.code, d.boardId])).toEqual([
      ['bus-slave-unmodelled', 'm'],
      ['bus-slave-unmodelled', 's'],
    ]);
  });

  it('nor with a target that is wired to the lines and is not on the bus: one with no supply, one with one line only', () => {
    const pin = (n: number) => ({ kind: 'board' as const, boardId: 'm', pin: n });
    const target = { start: () => true, write: () => true, read: () => 0x5a, stop: () => {} };
    const others = (said: BusDiagnostic[]) =>
      said.filter((d) => d.code === 'bus-slave-unmodelled').map((d) => d.boardId);

    // Its supply is off: the likelier cause of the silence, and the other board is not named.
    const dark = bench(joined, ['m', 's']);
    dark.registry.attachI2c(
      { owner: 'sensor', addresses: [0x44], pins: { sda: pin(18), scl: pin(19) } },
      target,
    );
    setSupplyCuts({ deadPads: () => [], isDark: (id) => id === 'sensor' });
    try {
      dark.registry.netlistChanged();
      expect(dark.engines[0].engine.i2c!.start(0x44, false)).toBe(false);
      expect(others(dark.said)).toEqual([]);
    } finally {
      setSupplyCuts(null);
    }

    // One of its two lines is on nothing: the other board is not named either.
    for (const pins of [
      { sda: pin(18), scl: 'SCL' },
      { sda: 'SDA', scl: pin(19) },
    ]) {
      const half = bench(joined, ['m', 's']);
      half.registry.attachI2c({ owner: 'sensor', addresses: [0x44], pins }, target);
      expect(half.engines[0].engine.i2c!.start(0x44, false)).toBe(false);
      expect(others(half.said)).toEqual([]);
    }

    // A target on other pins of the other board, which reach none of this one, is none of its.
    const apart: Walk = (ref) =>
      ref.kind === 'board' && ref.boardId === 's' && [4, 5].includes(ref.pin)
        ? [{ kind: 'board', boardId: 's', pin: ref.pin }]
        : joined(ref);
    const far = bench(apart, ['m', 's']);
    far.registry.attachI2c(
      {
        owner: 'sensor',
        addresses: [0x44],
        pins: {
          sda: { kind: 'board', boardId: 's', pin: 4 },
          scl: { kind: 'board', boardId: 's', pin: 5 },
        },
      },
      target,
    );
    expect(far.engines[0].engine.i2c!.start(0x44, false)).toBe(false);
    expect(others(far.said)).toEqual(['m', 's']);
  });

  it('a target whose line comes past a second pad of the other board is wired to the lines all the same', () => {
    const at = (end: string) => {
      const [componentId, pinName] = end.split('.');
      return { componentId, pinName, x: 0, y: 0 };
    };
    /** Boards `b` and `c` with their I2C lines joined and a sensor on these wires: who is told. */
    const asked = (wires: Array<[string, string]>) => {
      const state = {
        boards: ['b', 'c'].map((id) => ({
          id,
          boardKind: 'arduino-uno',
          x: 0,
          y: 0,
          running: true,
        })),
        components: [{ id: 'x', metadataId: 'sensor', x: 0, y: 0 }],
        wires: [['b.A4', 'c.A4'], ['b.A5', 'c.A5'], ...wires].map(([from, to], i) => ({
          id: `w${i}`,
          start: at(from),
          end: at(to),
          waypoints: [],
          color: '#000',
        })),
      };
      const made = bench(() => [], ['b', 'c'], {
        ...createStoreNetResolver(() => state as unknown as TraceState),
        boardName: (id) => `Board ${id}`,
      });
      made.registry.attachI2c(
        { owner: 'x:i2c', componentId: 'x', addresses: [0x44], pins: { sda: 'SDA', scl: 'SCL' } },
        { start: () => true, write: () => true, read: () => 0x5a, stop: () => {} },
      );
      expect(made.engine.i2c!.start(0x44, false)).toBe(false);
      return made.said.filter((d) => d.code === 'bus-slave-unmodelled').map((d) => d.boardId);
    };
    // With no wire on the sensor the other board is all there is on the lines.
    expect(asked([])).toEqual(['b', 'c']);
    // Its SDA on a pin of the other board and on that board's SDA, whichever was drawn first.
    const two = (first: string, second: string): Array<[string, string]> => [
      ['x.SDA', first],
      ['x.SDA', second],
    ];
    expect(asked(two('c.2', 'c.A4'))).toEqual([]);
    expect(asked(two('c.A4', 'c.2'))).toEqual([]);
  });

  describe('a part that moves the RX pad', () => {
    /** Pad OUT of part `u` is on the net of pin 0 of board `b`, the RX of its UART. */
    const onRx: Walk = (ref) =>
      ref.kind === 'component' && ref.componentId === 'u' && ref.pinName === 'OUT'
        ? [{ kind: 'board', boardId: 'b', pin: 0 }]
        : [];
    /** A frame on the pad, with the part holding it as `held` says at its fall and at its rise. */
    const frame = (held: ReadonlyArray<boolean | undefined | Error>) => {
      const { registry, engine, said } = bench(onRx);
      let at = 0;
      registry.notePlainPads({
        componentId: 'u',
        label: 'U1',
        pads: ['OUT'],
        drives: () => {
          const now = held[at];
          if (now instanceof Error) throw now;
          return now;
        },
      });
      engine.edge(0, false);
      at = 1;
      engine.cycles += BIT;
      engine.edge(0, true);
      return said.map((d) => d.message);
    };
    const NAMED = [
      'U1 is on RX (pin 0, its OUT) of UART0 and is no serial device, and something moves that ' +
        'pin. UART0 takes its bytes from the serial parts and the boards on its wire, and does ' +
        'not read a signal on the pin, so it receives none of it. A program that reads the pin ' +
        'itself, bit by bit, does see that signal.',
    ];

    it('is named by what it did when the pad fell: one that pulls it low and lets go of it is the one', () => {
      expect(frame([true, false])).toEqual(NAMED);
    });

    it('one that only listened when the pad fell is not, whatever it does when the pad rises', () => {
      expect(frame([false, true])).toEqual([]);
    });

    it('one that cannot say is named: it may be what moved it', () => {
      expect(frame([undefined, false])).toEqual(NAMED);
    });

    it('a part that cannot be asked does not break the edge it is asked at', () => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      expect(() => frame([new Error('the part is gone'), false])).not.toThrow();
      expect(warn.mock.calls.map((c) => String(c[0]))).toEqual([
        expect.stringContaining('who holds pin 0'),
      ]);
      warn.mockRestore();
    });
  });

  it('a board that does not run is judged by no engine: it is told of once it runs, at the next use', () => {
    const runs = new Set(['m']);
    const circuit = { wires: [], parts: [] };
    const { registry, engines, codes } = bench(joined, ['m', 's'], {
      drawn: () => circuit,
      running: (id) => runs.has(id),
    });
    const use = () => {
      engines[0].engine.frame!(0xa5, 8);
      engines[0].engine.i2c!.start(0x3c, false);
    };
    use();
    expect(codes()).toEqual([]);
    runs.add('s');
    registry.netlistChanged();
    use();
    expect(codes()).toEqual(Array(4).fill('bus-slave-unmodelled'));
    // And no more once it has stopped.
    runs.delete('s');
    registry.netlistChanged();
    use();
    expect(codes()).toEqual([]);
  });

  it('a signal between two boards that run, one with no clock to time a wire by, is told to both', () => {
    const runs = new Set(['p', 'q', 'b']);
    const { registry, engines, said } = bench(() => [], ['p', 'q', 'b'], {
      running: (id) => runs.has(id),
    });
    // The engines of p and q give no clock.
    for (const stand of engines.slice(0, 2)) stand.binding.clock = undefined;
    registry.bindEngine('p', engines[0].binding);
    registry.bindEngine('q', engines[1].binding);
    // A board wired to itself is told nothing.
    registry.lineWithoutClock('b', 'b', 0.02);
    registry.lineWithoutClock('p', 'p', 0.02);
    expect(said).toEqual([]);
    registry.lineWithoutClock('b', 'p', 0.02);
    expect(said.map((d) => [d.code, d.bus, d.boardId, d.owners])).toEqual([
      ['line-no-clock', 'line', 'b', ['b', 'p']],
      ['line-no-clock', 'line', 'p', ['b', 'p']],
    ]);
    expect(said[0].message).toBe(
      'The emulator of Board p gives no clock to time a wire by. A level, and the bytes of a ' +
        'serial port, go between it and Board b. Edges less than 20 ms apart, and anything ' +
        'that is read by its timing (a bus moved pin by pin, a pulse width, a PWM), do not ' +
        'arrive as they were sent.',
    );
    said.length = 0;
    registry.lineWithoutClock('q', 'p', 0.005);
    expect(said[0].message).toMatch(
      /^The emulators of Board q and Board p give no clock to time a wire by\. A level, and the bytes of a serial port, go between them\. Edges less than 5 ms apart/,
    );
    // A board that does not run reads nothing of the wire, and the one that sends is not told.
    said.length = 0;
    registry.resetDiagnostics();
    runs.delete('p');
    registry.lineWithoutClock('b', 'p', 0.02);
    registry.lineWithoutClock('p', 'b', 0.02);
    expect(said).toEqual([]);
  });

  it('a registry that is emptied keeps no part', () => {
    const first = bench(onTx);
    first.registry.notePlainPads(U1);
    first.registry.clear();
    const said: BusDiagnostic[] = [];
    first.registry.onDiagnostic((d) => said.push(d));
    first.registry.setResolver({
      resolve: () => ({ kind: 'floating' }),
      resolveAll: onTx,
      boardKind: () => 'arduino-uno',
      boards: () => ['b'],
    });
    const stand = standIn(9600);
    first.registry.bindEngine('b', stand.binding);
    stand.engine.tx!(1);
    expect(said).toEqual([]);
  });

  it('a note that cannot be worked out does not break the transfer it is about', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { registry, engine, said } = bench((ref) => {
      if (ref.kind === 'component' && ref.componentId === 'u')
        throw new Error('the circuit cannot be walked');
      return [];
    });
    registry.notePlainPads(U1);
    // Each transfer gives what it gives on a bus with nothing on it.
    expect(() => engine.tx!(0x55)).not.toThrow();
    expect(engine.frame!(0xa5, 8)).toBe(0xff);
    expect(engine.i2c!.start(0x3c, false)).toBe(false);
    expect(said).toEqual([]);
    // Once for each controller, and not again at every byte.
    engine.tx!(0x56);
    expect(warn.mock.calls.map((c) => String(c[0]))).toEqual([
      expect.stringContaining('uart'),
      expect.stringContaining('spi'),
      expect.stringContaining('i2c'),
    ]);
    warn.mockRestore();
  });
});

describe('what the resolver of the store says the nets are made of', () => {
  const part = (id: string, metadataId: string, properties: Record<string, unknown> = {}) => ({
    id,
    metadataId,
    x: 0,
    y: 0,
    properties,
  });
  const wire = (from: string, to: string) => {
    const [a, b] = [from, to].map((end) => {
      const [componentId, pinName] = end.split('.');
      return { componentId, pinName, x: 0, y: 0 };
    });
    return { id: `${from}-${to}`, start: a, end: b, waypoints: [], color: '#000' };
  };

  it('the same while the wires are the same list and the parts and boards are the same ones where they were, whatever else of them moves', () => {
    const wires = [wire('u.SI', 'v.Q7S')];
    const board = (over: Record<string, unknown> = {}) => ({
      id: 'b',
      boardKind: 'arduino-uno',
      x: 10,
      y: 20,
      serialOutput: '',
      ...over,
    });
    let components = [part('u', '74hc595'), part('v', '74hc595')];
    let boards = [board()];
    const resolver = createStoreNetResolver(
      () => ({ wires, components, boards }) as unknown as TraceState,
    );
    const first = resolver.drawn!();
    expect(first.wires).toBe(wires);
    // A level that a part shows, a slider that moves, a line that a board prints: the store has
    // new lists of the same parts and boards.
    components = [part('u', '74hc595', { value: 1 }), part('v', '74hc595')];
    boards = [board({ serialOutput: 'a line', running: true })];
    expect(resolver.drawn!()).toEqual(first);
    // Another kind of part under the same id, a part more, a part less, one that is moved or
    // turned: other nets, or they may be (a board is on a socket by where the two are).
    const others = [
      [part('u', 'logic-gate-not'), part('v', '74hc595')],
      [part('u', '74hc595'), part('v', '74hc595'), part('w', '74hc595')],
      [part('u', '74hc595')],
      [{ ...part('u', '74hc595'), x: 5 }, part('v', '74hc595')],
      [{ ...part('u', '74hc595'), y: 5 }, part('v', '74hc595')],
      [part('u', '74hc595', { rotation: 90 }), part('v', '74hc595')],
    ];
    const seen = new Set([first.parts]);
    for (const list of others) {
      components = list;
      const { parts, boards: placed } = resolver.drawn!();
      expect(seen.has(parts)).toBe(false);
      seen.add(parts);
      expect(placed).toBe(first.boards);
    }
    // And so of the boards.
    components = [part('u', '74hc595'), part('v', '74hc595')];
    const moved = [
      [board({ x: 11 })],
      [board({ y: 21 })],
      [board({ rotation: 90 })],
      [board({ scale: 0.75 })],
      [board({ boardKind: 'arduino-nano' })],
      [board({ id: 'c' })],
      [board(), board({ id: 'c' })],
      [],
    ];
    const places = new Set([first.boards]);
    for (const list of moved) {
      boards = list;
      const { parts, boards: placed } = resolver.drawn!();
      expect(places.has(placed)).toBe(false);
      places.add(placed);
      expect(parts).toBe(first.parts);
    }
  });

  it('whether a pin of a part has a wire at all, at either end of one', () => {
    const resolver = createStoreNetResolver(
      () =>
        ({
          wires: [wire('u.SI', 'v.Q7S')],
          components: [part('u', '74hc595'), part('v', '74hc595')],
          boards: [],
        }) as unknown as TraceState,
    );
    const wired = (componentId: string, pinName: string) =>
      resolver.wired!({ kind: 'component', componentId, pinName });
    expect([wired('u', 'SI'), wired('v', 'Q7S')]).toEqual([true, true]);
    expect([wired('u', 'Q7S'), wired('v', 'SI'), wired('w', 'SI')]).toEqual([false, false, false]);
  });

  it('a store that lists no parts yet is an empty circuit', () => {
    const resolver = createStoreNetResolver(() => ({}) as unknown as TraceState);
    expect(resolver.drawn!()).toEqual({ wires: undefined, parts: '', boards: '' });
    expect(resolver.wired!({ kind: 'component', componentId: 'u', pinName: 'SI' })).toBe(false);
  });
});
