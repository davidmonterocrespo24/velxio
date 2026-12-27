/**
 * What the fabric gives a controller for a frame in which no device drives
 * MISO: the level that the pad has at that moment (velxio/velxio-prod#637).
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  clearBusDriversForChip,
  resetBusNets,
  setBoardPinDrive,
  setBoardPinPull,
  setCircuitLevels,
} from '../../customChips/busNets';
import { HIGHZ_DRIVE, Strength } from '../../customChips/busLogic';
import { claimPartPin, clearPartPinOwnership } from '../../partPinOwnership';
import { PinManager } from '../../PinManager';
import { setPadsServed } from '../../readBack/servedPads';
import '../boardPinTables';
import { boardPinsFromPinManager } from '../boardPins';
import { BusRegistry } from '../registry';
import type { NetResolver, SpiControllerPort, SpiDevice, SpiRouting } from '../types';

const [MISO, MOSI, SCK, CS] = [12, 11, 13, 10];

/** A board with one SPI controller. `kind` is not known before the test sets it. */
function rig(routing: SpiRouting | 'static' = { miso: MISO, mosi: MOSI, sck: SCK }) {
  const wiring = { kind: undefined as string | undefined, jumper: false };
  let frame!: (mosi: number, bits: number) => number;
  let block!: (mosi: Uint8Array, miso: Uint8Array | null) => void;
  let idle!: () => boolean | null | undefined;
  const port: SpiControllerPort = {
    bus: 'spi',
    unit: 0,
    name: 'SPI',
    setFrameHandler: (h) => void (frame = h!),
    setBlockHandler: (h) => void (block = h!),
    setIdleMisoQuery: (q) => void (idle = q!),
    config: () => ({ enabled: true, mode: 0, bits: 8 }),
    routing: () => routing,
  };
  const pm = new PinManager();
  const registry = new BusRegistry();
  const resolver: NetResolver = {
    resolve: (ref) => (ref.kind === 'board' ? ref : { kind: 'floating' }),
    boardKind: () => wiring.kind,
    boards: () => ['b'],
    joined: (_board, a, b) => a === b || wiring.jumper,
  };
  registry.setResolver(resolver);
  registry.bindEngine('b', { pins: boardPinsFromPinManager(pm), spi: [port] });
  const pad = (pin: number) => ({ kind: 'board' as const, boardId: 'b', pin });
  return {
    pm,
    wiring,
    registry,
    send: (mosi: number, bits = 8) => frame(mosi, bits),
    sendBlock(...bytes: number[]) {
      const miso = new Uint8Array(bytes.length);
      block(Uint8Array.from(bytes), miso);
      return [...miso];
    },
    idle: () => idle(),
    circuit: (level: boolean | null) => {
      setCircuitLevels(pm, new Map([[MISO, level]]));
      if (level !== null) pm.triggerPinChange(MISO, level, 'external');
    },
    attach(device: SpiDevice) {
      registry.attachSpi(
        { owner: 'd', pins: { sck: pad(SCK), mosi: pad(MOSI), miso: pad(MISO), cs: pad(CS) } },
        device,
      );
    },
  };
}

beforeEach(resetBusNets);
afterEach(() => {
  clearPartPinOwnership();
  setPadsServed('b', [MISO], false);
});

describe('a frame in which nobody drives MISO', () => {
  it('reads the level of the pad then, for a frame of any width and for a block', () => {
    const r = rig();
    expect([r.send(0x53), r.send(0x5353, 16), r.idle()]).toEqual([0xff, 0xffff, undefined]);
    r.circuit(false);
    expect([r.send(0x53), r.send(0x5353, 16), r.idle()]).toEqual([0, 0, false]);
    expect(r.sendBlock(1, 2)).toEqual([0, 0]);
    r.circuit(true);
    expect([r.send(0x53), r.send(0x5353, 16), r.idle()]).toEqual([0xff, 0xffff, true]);
    expect(r.sendBlock(1, 2)).toEqual([0xff, 0xff]);
  });

  it('reads a pad behind an open contact as one in the air', () => {
    const r = rig();
    r.circuit(false);
    r.circuit(null);
    expect(r.send(0x53)).toBe(0xff);
  });

  it('reads the pull of the pad, unless the circuit has the wire', () => {
    const r = rig();
    r.pm.setPinPull(MISO, 2);
    expect(r.send(0x53)).toBe(0);
    r.pm.setPinPull(MISO, 1);
    expect(r.send(0x53)).toBe(0xff);
    r.circuit(false);
    expect(r.send(0x53)).toBe(0);
  });

  it('reads the resistor of a module, and an output of a chip before the circuit', () => {
    const r = rig();
    setBoardPinPull(r.pm, MISO, 'm::DO~pull', 'down', () => {});
    expect(r.send(0x53)).toBe(0);
    r.circuit(true);
    const drive = (value: 0 | 1) => ({ value, strength: Strength.STRONG });
    setBoardPinDrive(r.pm, MISO, 'chip::Q', drive(0), () => {});
    expect(r.send(0x53)).toBe(0);
    setBoardPinDrive(r.pm, MISO, 'chip::Q', drive(1), () => {});
    expect(r.send(0x53)).toBe(0xff);
    setBoardPinDrive(r.pm, MISO, 'chip::Q', HIGHZ_DRIVE, () => {});
    r.circuit(false);
    expect(r.send(0x53)).toBe(0);
    setBoardPinDrive(r.pm, MISO, 'chip::Q', drive(1), () => {});
    expect(r.send(0x53)).toBe(0xff);
    clearBusDriversForChip(r.pm, 'chip');
    expect(r.send(0x53)).toBe(0);
  });

  it('reads nothing of what the program itself had on the pad before', () => {
    const r = rig();
    r.circuit(false);
    r.pm.triggerPinChange(MISO, true, 'mcu');
    expect(r.send(0x53)).toBe(0);
    r.pm.hardResetPinStates();
    r.circuit(null);
    expect(r.send(0x53)).toBe(0xff);
  });

  it.each([
    ['the read-back', () => setPadsServed('b', [MISO], true)],
    ['a part', () => claimPartPin('b', MISO, 'sensor')],
  ])('reads what %s has put on the pad since the last solve', (_who, take) => {
    const r = rig();
    r.pm.triggerPinChange(MISO, false, 'external');
    expect(r.send(0x53)).toBe(0xff); // a level from before, on a pad that nobody holds
    take();
    expect(r.send(0x53)).toBe(0);
    r.pm.triggerPinChange(MISO, true, 'external');
    expect(r.send(0x53)).toBe(0xff);
  });

  it('reads the one line of a half-duplex controller too, which it does not drive to listen', () => {
    const r = rig({ miso: MISO, mosi: MISO, sck: SCK });
    r.circuit(false);
    expect(r.send(0xff)).toBe(0);
  });

  it('knows the pins of a controller that is always on the same ones as soon as the board has a kind', () => {
    const r = rig('static');
    r.circuit(false);
    r.wiring.kind = 'arduino-uno';
    r.registry.netlistChanged();
    expect(r.send(0x53)).toBe(0);
    r.wiring.jumper = true;
    r.registry.netlistChanged();
    expect([r.send(0x53), r.idle()]).toEqual([0x53, null]);
  });
});

describe('a device on the bus', () => {
  it('has the line while it is selected and answers', () => {
    const r = rig();
    const said: number[] = [];
    r.attach({ transfer: (mosi) => (said.push(mosi), mosi === 0x01 ? 0x9f : null) });
    r.circuit(false);
    r.pm.triggerPinChange(CS, false, 'mcu');
    expect([r.send(0x01), r.send(0x02)]).toEqual([0x9f, 0]);
    expect(r.sendBlock(0x01, 0x02)).toEqual([0x9f, 0]);
    r.wiring.jumper = true;
    r.registry.netlistChanged();
    expect([r.send(0x01), r.send(0x02)]).toEqual([0x9f, 0x02]);
    r.wiring.jumper = false;
    r.registry.netlistChanged();
    r.pm.triggerPinChange(CS, true, 'mcu');
    expect([r.send(0x01), r.idle()]).toEqual([0, false]);
    expect(said).toEqual([1, 2, 1, 2, 1, 2]);
  });
});
