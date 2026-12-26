/**
 * The bus fabric (project board-buses-2026-09).
 *
 * Parts register their bus devices here, by their own pin names; engine
 * adapters expose their controller ports through getBusBinding(). Neither
 * side ever sees the other, so nothing depends on attach order, on which
 * simulator object a part was handed, or on how an engine answers MISO.
 */

export * from './types';
export * from './pinFunctions';
export {
  BusRegistry,
  busRegistry,
  type DiagnosticListener,
  type I2cMapListener,
  type RemoteSpiMapEntry,
  type RemoteSpiSinksEntry,
  type RemoteUartMapEntry,
  type SpiAttrsListener,
  type SpiMapListener,
  type UartMapListener,
} from './registry';
export {
  busChipB64,
  bytesToBase64,
  loadBusChip,
  primeBusChip,
  resetBusChipsForTest,
} from './busChips';
export type { BoardLines, DigitalPartDescriptor, DigitalPartHandle, LineBoards, MakeBoardLines } from './boardLines';
export { RemoteSpiPort, type RemoteSpiPortOptions } from './remotePort';
export { RemoteSpiLane } from './remoteLane';
export { WORKER_I2C_MODELS } from './workerI2cModels';
export { BoardBusFabric, type HardwareBusSignal } from './fabric';
export { SpiBus, reverseBits, type SpiMember } from './spiBus';
export { SoftSpiDecoder } from './softSpi';
export { I2cBus, type I2cMember } from './i2cBus';
export { SoftI2cDecoder } from './softI2c';
export { UartNet, uartMember, listenerKey, type UartMember, type UartControllerRef } from './uartBus';
export { SoftUartDecoder, SoftUartEmitter } from './softUart';
export {
  DEFAULT_UART_FRAME,
  UartBitDecoder,
  baudsMatch,
  frameBitCount,
  frameBits,
  frameName,
  frameTransitions,
  parseUartFrame,
  resampleUartFrame,
  sameFrame,
  validBaud,
  type FrameTransition,
  type UartByteSink,
  type UartFrameErrors,
  type UartFrameSpec,
  type UartParity,
} from './uartFrame';
export { createStoreNetResolver } from './storeResolver';
export { railOf } from './railOf';
export { boardPinsFromPinManager } from './boardPins';

// Every OSS board's pin function table registers on import (the overlay
// registers its own boards when it installs them).
import './boardPinTables';
import { setBusChipLoadListener } from './busChips';
import type { DigitalPartDescriptor, DigitalPartHandle } from './boardLines';
import { busRegistry } from './registry';
import type {
  BusHandle,
  I2cTarget,
  I2cTargetDescriptor,
  SpiDevice,
  SpiDeviceDescriptor,
  UartEndpoint,
  UartEndpointDescriptor,
  UartHandle,
} from './types';

// A model's artifact is fetched, so the map a remote board published on the
// first membership change was built before the bytes arrived. Wiring the two
// here keeps busChips.ts free of any import from the registry.
setBusChipLoadListener(() => busRegistry.spiModelsChanged());

/**
 * Put an SPI device on the bus its wiring says it is on. The handle's
 * dispose() takes it off again, by identity. Call it from a part's
 * attachEvents and return the dispose from its cleanup.
 */
export function attachSpiDevice(desc: SpiDeviceDescriptor, device: SpiDevice): BusHandle {
  return busRegistry.attachSpi(desc, device);
}

/**
 * Put an I2C target on the bus its SDA net is on. A target whose SDA or SCL
 * does not reach a board is not on any bus and says why (`i2c-wiring`). The
 * handle's dispose() takes it off, with every one of its addresses, by
 * identity: never by address, so it cannot evict another part that answers at
 * the same one.
 */
export function attachI2cTarget(desc: I2cTargetDescriptor, target: I2cTarget): BusHandle {
  return busRegistry.attachI2c(desc, target);
}

/**
 * Put the pins of a part on the digital lines its wires make over several
 * boards. A part keeps its pins on one board's PinManager, and a pin wired to
 * another board has a key of the part's own there: what carries the lines
 * (boardLines.ts), when it is installed, takes what either does to the other.
 * A part with every pin on its own board is on that board's pins alone, as ever.
 */
export function attachDigitalPins(desc: DigitalPartDescriptor): DigitalPartHandle {
  return busRegistry.attachDigital(desc);
}

/**
 * Put a UART endpoint on the wires its legs reach. Its RX leg hears whatever
 * transmits on the board pin it is wired to (a controller's TX, or the MCU
 * bit-banging that pin), and the handle's transmit() puts a byte on the
 * wire of its TX leg (into a controller's RX, or as edges on a GPIO the
 * sketch samples). No default UART: a leg wired to nothing is on no wire.
 * The handle's dispose() takes both legs off, by identity.
 */
export function attachUartEndpoint(desc: UartEndpointDescriptor, endpoint: UartEndpoint): UartHandle {
  return busRegistry.attachUart(desc, endpoint);
}
