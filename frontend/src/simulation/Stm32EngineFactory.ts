/**
 * Stm32EngineFactory: extension seam for running an STM32 board in this tab.
 *
 * By default an STM32 runs in a backend QEMU worker, reached through
 * `Stm32Bridge` (a WebSocket). An overlay can install a factory that returns
 * an in-tab engine for the board kinds it supports. That engine speaks the
 * surface of `Esp32Bridge` that in-tab ESP32 engines already speak (callbacks,
 * connect/disconnect/loadFirmware, bus ports, line contract, ADC by channel),
 * with the STM32's linear pin numbers (port * 16 + pin), so the store wires it
 * with the same code as an ESP32 engine.
 *
 * In the open-source build no factory is installed: `createStm32Engine`
 * always returns null and the store builds the stock `Stm32Bridge`. Same
 * install-impl and safe-dispatch shape as `Esp32BridgeFactory.ts`.
 */

import type { BoardKind } from '../types/board';
import type { Esp32Bridge } from './Esp32Bridge';

/** An in-tab engine bridge for an STM32 board, or null to run it on QEMU. */
export type Stm32EngineFactory = (boardId: string, boardKind: BoardKind) => Esp32Bridge | null;

let _factory: Stm32EngineFactory | null = null;

/** Install (or clear with null) the factory. Never called in OSS builds. */
export function installStm32EngineFactory(factory: Stm32EngineFactory | null): void {
  _factory = factory;
}

/** The overlay's in-tab engine for this board, or null: the board runs on the
 *  stock QEMU bridge. Never throws. */
export function createStm32Engine(boardId: string, boardKind: BoardKind): Esp32Bridge | null {
  if (!_factory) return null;
  try {
    return _factory(boardId, boardKind);
  } catch (e) {
    console.warn('[stm32-engine-factory] factory threw, falling back to QEMU:', e);
    return null;
  }
}
