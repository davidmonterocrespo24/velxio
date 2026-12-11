/**
 * velxio/velxio-prod#300 through the Interconnect: an Uno's TX wired to an
 * ESP32's GPIO16 while the sketch's Serial2.begin(9600) put RX2 on GPIO4
 * (arduino-esp32 3.3.10). The wire is picked by the boards' static tables
 * (GPIO16 is U2RXD, a pad that CAN carry UART2's RX), so the byte fan-out is
 * installed on it; the ESP32's port reports the engine's live routing, RX on
 * GPIO4, and the byte must not reach UART2, as on the chip. With the wire on
 * GPIO4, or a port that only knows the board table's pins, it still does.
 */
import { describe, it, expect, afterEach } from 'vitest';
import {
  setInterconnectRuntime,
  bindBoard,
  updateWires,
  resetInterconnect,
} from '../simulation/Interconnect';
import { busRegistry } from '../simulation/buses';
import type { EngineBinding, UartConfig, UartControllerPort, UartRouting } from '../simulation/buses/types';
import type { Wire } from '../types/wire';

class Port implements UartControllerPort {
  readonly bus = 'uart' as const;
  readonly name = 'UART2';
  readonly unit = 2;
  constructor(public route: UartRouting | 'static') {}
  setTxHandler(): void {}
  setRoutingChangeHandler(): void {}
  receive(): void {}
  config(): UartConfig {
    return {};
  }
  routing(): UartRouting | 'static' {
    return this.route;
  }
}

function bench(route: UartRouting | 'static', espPin: string) {
  const uno: { onSerialData: ((ch: string, uart?: number) => void) | null } = { onSerialData: null };
  const received: Array<{ bytes: number[]; uart?: number }> = [];
  const esp = {
    onSerialData: null as ((ch: string, uart?: number) => void) | null,
    sendSerialBytes: (bytes: number[], uart?: number) => received.push({ bytes, uart }),
  };
  setInterconnectRuntime({
    getBoardSimulator: (id) => (id === 'uno' ? uno : undefined),
    getBoardPinManager: () => undefined,
    getBoardBridge: () => undefined,
    getEsp32Bridge: (id) => (id === 'esp' ? esp : undefined),
    getStm32Bridge: () => undefined,
  });
  bindBoard('uno', 'arduino-uno');
  bindBoard('esp', 'esp32');
  const binding: EngineBinding = {
    pins: { onPinChange: () => () => {}, peekPinState: () => undefined, driveInput: () => {} },
    spi: [],
    uart: [new Port(route)],
  };
  busRegistry.bindEngine('esp', binding);
  const wire = {
    id: 'w1',
    start: { componentId: 'uno', pinName: '1', x: 0, y: 0 },
    end: { componentId: 'esp', pinName: espPin, x: 0, y: 0 },
    waypoints: [],
    color: '#0f0',
  } as unknown as Wire;
  updateWires([wire]);
  const send = (text: string) => {
    for (const ch of text) uno.onSerialData?.(ch, 0);
  };
  return { send, received };
}

afterEach(() => {
  busRegistry.bindEngine('esp', null);
  busRegistry.unbindBoard('esp');
  resetInterconnect();
});

describe('a wire to a pad the ESP32 has not routed UART2 to (velxio/velxio-prod#300)', () => {
  it('Serial2 with RX2 on GPIO4: a wire on GPIO16 carries nothing', () => {
    const b = bench({ tx: 25, rx: 4 }, '16');
    b.send('Uno');
    expect(b.received).toEqual([]);
  });

  it('the wire on GPIO4 reaches UART2', () => {
    const b = bench({ tx: 25, rx: 4 }, '4');
    b.send('U');
    expect(b.received).toEqual([{ bytes: [0x55], uart: 2 }]);
  });

  it('Serial2.begin(9600, SERIAL_8N1, 16, 17): the wire on GPIO16 reaches UART2', () => {
    const b = bench({ tx: 17, rx: 16 }, '16');
    b.send('U');
    expect(b.received).toEqual([{ bytes: [0x55], uart: 2 }]);
  });

  it('a port that only knows the board table (a QEMU run) leaves the wire to the fan-out, as before', () => {
    const b = bench('static', '16');
    b.send('U');
    expect(b.received).toEqual([{ bytes: [0x55], uart: 2 }]);
  });
});
