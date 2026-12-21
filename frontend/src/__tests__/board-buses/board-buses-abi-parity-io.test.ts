/**
 * The UART handles and the external ROM of the chip ABI in the BROWSER host
 * (ChipRuntime.ts), against the cross-host io table (velxio-prod #497).
 *
 * This suite and the worker's (test/backend/unit/test_wasm_chip_abi_parity_io.py)
 * replay the SAME table (fixtures/chips-abi-parity/io-expectations.json)
 * against the SAME module (io-probe.wat): each assembles it where it runs,
 * this one with helpers/wat.ts and the worker's with wasmtime, and both check
 * the bytes against assembled-sha256.json. A row the worker answers
 * differently carries a `hosts.worker` variant that says why: a UART attached
 * after chip_setup is wired here at once and is on no wire there.
 *
 * The chip is driven the way the canvas drives one: through the bus fabric
 * (the real BusRegistry and BoardBusFabric, a fake engine binding with three
 * UART controllers on the pins the board's table names) and a real
 * PinManager. An error in a callback is what the chip's part hears
 * (onError) in the words the Output panel gives it (chipErrorText); a chip
 * that does not start, the error start() throws, in the same words; and the
 * table's warnings are the lines the runtime writes to the chip's log, as
 * the probe prints nothing of its own.
 */
import { describe, it, expect, afterEach } from 'vitest';
import { readFileSync, readdirSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { PinManager } from '../../simulation/PinManager';
import { ChipInstance, chipUartOwner } from '../../simulation/customChips/ChipRuntime';
import { chipErrorText } from '../../simulation/customChips/chipOutput';
import {
  busRegistry,
  boardPinsFromPinManager,
  registerBoardPinFunctions,
} from '../../simulation/buses';
import { useElectricalStore } from '../../store/useElectricalStore';
import { assembleWat } from '../helpers/wat';
import type {
  EngineBinding,
  NetResolver,
  PinRef,
  ResolvedPin,
  UartConfig,
  UartControllerPort,
  UartRouting,
} from '../../simulation/buses/types';

const FIXTURES = fileURLToPath(new URL('./fixtures/chips-abi-parity/', import.meta.url));
const fixture = (p: string) => `${FIXTURES}${p}`;

interface Step {
  op: string;
  fn?: string;
  args?: number[];
  ret?: number;
  heard?: Record<string, number[]>;
  uart?: string;
  bytes?: number[];
  expect?: unknown[];
  hex?: string;
  why?: string;
  /** A host that answers this row differently, and how (the shared fields overridden). */
  hosts?: Record<string, Record<string, unknown>>;
}
interface Scenario {
  name: string;
  /** null: the chip runs with no ROM; absent: with romHex. */
  rom?: null;
  /** [handle, n]: the write chip_setup makes once its two UARTs are attached. */
  setup_uart_write?: [number, number];
  /** [offset, dst, len]: the ROM read chip_setup ends with. */
  setup_rom_read?: [number, number, number];
  /** The chip must fail to start, for this reason. */
  start_error?: string;
  steps: Step[];
}
interface Table {
  pins: Record<string, number>;
  controllers: Record<string, { unit: number; rx: number; tx: number }>;
  uart_map: Array<Record<string, unknown>>;
  uart_owners: Array<[string, number, string]>;
  romHex: string;
  scenarios: Scenario[];
}

const TABLE = JSON.parse(readFileSync(fixture('io-expectations.json'), 'utf-8')) as Table;
const ASSEMBLED = JSON.parse(readFileSync(fixture('assembled-sha256.json'), 'utf-8'))
  .sha256 as Record<string, string>;
const WASM = assembleWat(readFileSync(fixture('io-probe.wat'), 'utf-8'));

const HOST = 'browser';
const BOARD = 'brd';
const KIND = 'abi-parity-io-board';
const CHIP = 'io';
const SCRATCH = 1024;

const hex = (b: Uint8Array) => Buffer.from(b).toString('hex');
const bytes = (h: string) => new Uint8Array(Buffer.from(h, 'hex'));

/** One trace record as the table spells it: the same words as the Python decoder. */
function decodeRecord(kind: number, a: number, b: number): string {
  const h2 = (v: number) => v.toString(16).padStart(2, '0');
  if (kind === 1) return `uart_rx ud=${h2(a)} ${h2(b)}`;
  if (kind === 2) return `uart_tx_done ud=${h2(a)}`;
  return `kind${kind} ${a} ${b}`;
}

// ── The fake engine: three UART controllers ────────────────────────────────

class FakeUartPort implements UartControllerPort {
  readonly bus = 'uart' as const;
  readonly unit: number;
  readonly name: string;
  handler: ((byte: number) => void) | null = null;
  rx: number[] = [];
  constructor(unit: number, name: string) {
    this.unit = unit;
    this.name = name;
  }
  setTxHandler(h: ((byte: number) => void) | null): void {
    this.handler = h;
  }
  receive(byte: number): void {
    this.rx.push(byte);
  }
  config(): UartConfig {
    return { baud: 9600 };
  }
  routing(): UartRouting | 'static' {
    return 'static';
  }
  /** Serial.write. */
  tx(byte: number): void {
    this.handler?.(byte);
  }
}

/** A circuit: the chip's pads land on the board pins the table names. */
class Circuit implements NetResolver {
  resolve(ref: PinRef): ResolvedPin {
    if (ref.kind === 'board') return { kind: 'board', boardId: ref.boardId, pin: ref.pin };
    const pin = ref.componentId === CHIP ? TABLE.pins[ref.pinName] : undefined;
    return pin === undefined ? { kind: 'floating' } : { kind: 'board', boardId: BOARD, pin };
  }
  boardKind(id: string): string | undefined {
    return id === BOARD ? KIND : undefined;
  }
  boards(): string[] {
    return [BOARD];
  }
}

registerBoardPinFunctions([KIND], {
  routing: 'fixed',
  source: 'test',
  controllers: Object.entries(TABLE.controllers).map(([name, c]) => ({
    bus: 'uart' as const,
    unit: c.unit,
    name,
    arduino: [name],
    defaultPins: { rx: c.rx, tx: c.tx },
  })),
  pins: Object.fromEntries(
    Object.values(TABLE.controllers).flatMap((c) => [
      [c.rx, [{ bus: 'uart' as const, unit: c.unit, signal: 'rx' as const }]],
      [c.tx, [{ bus: 'uart' as const, unit: c.unit, signal: 'tx' as const }]],
    ]),
  ),
});

// ── The host ─────────────────────────────────────────────────────────────

class BrowserHost {
  readonly pm = new PinManager();
  readonly uarts = new Map(
    Object.entries(TABLE.controllers).map(([name, c]) => [name, new FakeUartPort(c.unit, name)]),
  );
  readonly errors: Array<[string, string]> = [];
  /** What the runtime wrote to the chip's log ('vx_uart_attach names no RX/TX
   *  pin...'): the tab has no other channel to tell a chip something, and the
   *  probe writes nothing there itself. */
  readonly warnings: string[] = [];
  startError: string | null = null;
  chip!: ChipInstance;

  async create(scenario: Scenario): Promise<void> {
    busRegistry.setResolver(new Circuit());
    const binding: EngineBinding = {
      pins: boardPinsFromPinManager(this.pm, (pin, level) => this.pm.setPinState(pin, level)),
      spi: [],
      uart: [...this.uarts.values()],
    };
    busRegistry.bindEngine(BOARD, binding);
    this.chip = await ChipInstance.create({
      wasm: WASM,
      componentId: CHIP,
      pinManager: this.pm,
      wires: new Map(Object.entries(TABLE.pins)),
      romBytes: scenario.rom === null ? null : bytes(TABLE.romHex),
      log: (s) => this.warnings.push(s.replace(/\n$/, '')),
      // What CustomChipPart's onError says in the Output panel, in its words.
      onError: (where, e) => this.errors.push([where, chipErrorText(e)]),
    });
    const globals = this.chip.exports as unknown as Record<string, WebAssembly.Global>;
    const setup: Array<[string[], number[]]> = [
      [['setup_write_h', 'setup_write_n'], scenario.setup_uart_write ?? []],
      [['setup_off', 'setup_dst', 'setup_len'], scenario.setup_rom_read ?? []],
    ];
    for (const [names, values] of setup) {
      names.forEach((name, i) => {
        if (values[i] !== undefined) globals[name].value = values[i] | 0;
      });
    }
    try {
      this.chip.start();
    } catch (e) {
      // What CustomChipPart reports as the reason the chip did not start.
      this.startError = chipErrorText(e);
    }
  }

  dispose(): void {
    this.chip?.dispose();
    busRegistry.clear();
    useElectricalStore.getState().reset();
  }

  private get e() {
    return this.chip.exports as unknown as Record<string, (...a: number[]) => number>;
  }

  call(fn: string, ...args: number[]): number {
    const r = this.e[fn](...args.map((a) => a | 0));
    this.chip.wasi.flush();
    return r === undefined ? 0 : r >>> 0;
  }

  trace(): string[] {
    const start = this.e.trace_ptr() >>> 0;
    const end = this.e.trace_end() >>> 0;
    const dv = new DataView(this.chip.memory!.buffer);
    const out: string[] = [];
    for (let at = start; at < end; at += 12) {
      out.push(
        decodeRecord(
          dv.getUint32(at, true),
          dv.getUint32(at + 4, true),
          dv.getUint32(at + 8, true),
        ),
      );
    }
    this.e.trace_clear();
    return out;
  }

  scratch(n: number): Uint8Array {
    return new Uint8Array(this.chip.memory!.buffer, SCRATCH, n).slice();
  }

  poke(data: Uint8Array): void {
    new Uint8Array(this.chip.memory!.buffer, SCRATCH, data.length).set(data);
  }

  uartRx(uart: string, data: number[]): void {
    for (const b of data) this.uarts.get(uart)!.tx(b);
  }

  takeHeard(): Record<string, number[]> {
    return Object.fromEntries([...this.uarts].map(([name, port]) => [name, port.rx.splice(0)]));
  }
}

/** The row as this host must answer it: the shared fields, with the host's
 *  own variant laid over them when the table names one. */
function expected(step: Step): Step {
  const row: Step = { ...step };
  delete row.hosts;
  const mine = step.hosts?.[HOST];
  if (mine) {
    for (const [k, v] of Object.entries(mine))
      if (k !== 'why') (row as unknown as Record<string, unknown>)[k] = v;
  }
  return row;
}

/** Walk one scenario; one line per row that answered differently. */
function replay(host: BrowserHost, scenario: Scenario): string[] {
  const wantError = scenario.start_error ?? null;
  if (host.startError !== wantError) {
    return [
      `the start: failed with ${JSON.stringify(host.startError)}, table says ${JSON.stringify(wantError)}`,
    ];
  }
  if (wantError !== null) return [];
  const bad: string[] = [];
  scenario.steps.forEach((raw, i) => {
    const st = expected(raw);
    const shown = { ...raw } as Record<string, unknown>;
    delete shown.why;
    delete shown.hosts;
    const label = `step ${i} ${JSON.stringify(shown)}`;
    switch (st.op) {
      case 'call': {
        const got = host.call(st.fn!, ...(st.args ?? []));
        if (st.ret !== undefined && got !== st.ret)
          bad.push(`${label}: returned ${got}, table says ${st.ret}`);
        if (st.heard !== undefined) {
          const heard = host.takeHeard();
          const want = Object.fromEntries(
            Object.keys(heard).map((name) => [name, st.heard![name] ?? []]),
          );
          if (JSON.stringify(heard) !== JSON.stringify(want)) {
            bad.push(
              `${label}: the board heard ${JSON.stringify(heard)}, table says ${JSON.stringify(want)}`,
            );
          }
        }
        break;
      }
      case 'uart_rx':
        host.uartRx(st.uart!, st.bytes!);
        break;
      case 'trace': {
        const got = host.trace();
        if (JSON.stringify(got) !== JSON.stringify(st.expect))
          bad.push(
            `${label}: trace ${JSON.stringify(got)}, table says ${JSON.stringify(st.expect)}`,
          );
        break;
      }
      case 'poke':
        host.poke(bytes(st.hex!));
        break;
      case 'scratch': {
        const seen = hex(host.scratch(st.hex!.length / 2));
        if (seen !== st.hex) bad.push(`${label}: scratch ${seen}, table says ${st.hex}`);
        break;
      }
      case 'warnings': {
        const got = host.warnings.splice(0);
        if (JSON.stringify(got) !== JSON.stringify(st.expect))
          bad.push(
            `${label}: warnings ${JSON.stringify(got)}, table says ${JSON.stringify(st.expect)}`,
          );
        break;
      }
      case 'errors': {
        const got = host.errors.splice(0);
        if (JSON.stringify(got) !== JSON.stringify(st.expect))
          bad.push(
            `${label}: errors ${JSON.stringify(got)}, table says ${JSON.stringify(st.expect)}`,
          );
        break;
      }
      default:
        throw new Error(`unknown op ${st.op} in ${label}`);
    }
  });
  return bad;
}

// ── The suite ────────────────────────────────────────────────────────────

let host: BrowserHost | null = null;

afterEach(() => {
  host?.dispose();
  host = null;
});

async function makeHost(scenario: Scenario): Promise<BrowserHost> {
  host = new BrowserHost();
  await host.create(scenario);
  return host;
}

describe('the UART handles and the ROM in the browser runtime', () => {
  it('runs the module whose hash both suites check', () => {
    // No compiled module is committed: each suite assembles io-probe.wat,
    // and both must get these bytes (the worker's with wasmtime).
    expect(Object.keys(ASSEMBLED).sort()).toEqual(
      readdirSync(FIXTURES)
        .filter((f) => f.endsWith('.wat'))
        .sort(),
    );
    for (const [name, sha] of Object.entries(ASSEMBLED)) {
      const got = createHash('sha256')
        .update(assembleWat(readFileSync(fixture(name), 'utf-8')))
        .digest('hex');
      expect(got, `${name} assembles to ${got}: write that in assembled-sha256.json`).toBe(sha);
    }
  });

  it("owns each handle on the bus as the worker's table names it", () => {
    for (const [base, handle, owner] of TABLE.uart_owners)
      expect(chipUartOwner(base, handle)).toBe(owner);
  });

  it("places the handles chip_setup attached where the table's uart_map says", async () => {
    // The browser-hosted chip's own placement (ChipRuntime's _joinUartBus).
    // The worker suite applies this map. The map the tab sends for a
    // worker-hosted chip, built by CustomChipPart from a setup-time copy
    // (chipUartPads.ts), is checked for this probe in
    // board-buses-f6-chip-uart-attach.test.ts.
    await makeHost({ name: 'map', steps: [] });
    expect(busRegistry.uartMap(BOARD)).toEqual(TABLE.uart_map);
  });

  for (const scenario of TABLE.scenarios) {
    it(`answers every row: ${scenario.name}`, async () => {
      const h = await makeHost(scenario);
      expect(replay(h, scenario)).toEqual([]);
    });
  }

  it('answers every row as the table says for both hosts, and the worker differs only where it says why', () => {
    const split = TABLE.scenarios.flatMap((s) =>
      s.steps
        .filter((st) => st.hosts)
        .map((st) => `${s.name.split(':')[0]}:${st.op}:${Object.keys(st.hosts!).join('+')}`),
    );
    expect(split.filter((x) => x.endsWith(':browser'))).toEqual([]);
    expect(split).toEqual([
      'uart late attach:warnings:worker',
      'uart late attach:call:worker',
      'uart late attach:trace:worker',
    ]);
    for (const s of TABLE.scenarios) {
      for (const st of s.steps)
        for (const v of Object.values(st.hosts ?? {})) expect(typeof v.why).toBe('string');
    }
  });
});
