// @vitest-environment jsdom
/**
 * A custom chip's ROM goes with it to the ESP32 worker (velxio-prod #497).
 *
 * vx_rom_size and vx_rom_read read the ROM a part's `romBytes` property holds
 * as base64. The tab's runtime had it, but the record a chip in the worker is
 * sent did not, so there the chip read an empty ROM. The record now carries
 * `rom_b64`: the bytes this tab decoded, in canonical base64, which the
 * worker decodes strictly (rom_from_record), and only when there is a ROM.
 * The worker's side is test_chip_worker_rom.py.
 */
import { describe, it, expect, afterEach, vi } from 'vitest';
import { assembleWat } from './helpers/wat';
import { PartSimulationRegistry } from '../simulation/parts/PartSimulationRegistry';
import '../simulation/parts';
import { useSimulatorStore } from '../store/useSimulatorStore';

/** A chip that does nothing. */
const IDLE = assembleWat(
  '(module (import "env" "memory" (memory 1)) (func (export "chip_setup")))',
);

const ROM = Uint8Array.from({ length: 301 }, (_, i) => (i * 7 + 3) & 0xff);
const b64 = (b: Uint8Array) => Buffer.from(b).toString('base64');

const ID = 'rom-chip';

afterEach(() => {
  useSimulatorStore.setState(
    (s) => ({ components: s.components.filter((c) => c.id !== ID) }) as never,
  );
  vi.restoreAllMocks();
});

/** The record the part sends an ESP32 worker for a chip with these properties. */
async function workerRecord(props: Record<string, unknown>): Promise<Record<string, unknown>> {
  useSimulatorStore.setState(
    (s) =>
      ({
        components: [
          ...s.components.filter((c) => c.id !== ID),
          {
            id: ID,
            metadataId: 'custom-chip',
            x: 0,
            y: 0,
            properties: {
              chipName: ID,
              wasmBase64: b64(IDLE),
              chipJson: JSON.stringify({ name: ID, pins: [] }),
              ...props,
            },
          },
        ],
      }) as never,
  );
  const records: Array<Record<string, unknown>> = [];
  const off = PartSimulationRegistry.get('custom-chip')!.attachEvents!(
    document.createElement('div'),
    {
      sendPinEvent: () => {},
      registerSensor: (_type: string, _pin: number, record: Record<string, unknown>) => {
        records.push(record);
        return true;
      },
      unregisterSensor: () => {},
      hostsCustomChips: () => true,
    } as never,
    () => null,
    ID,
  );
  try {
    await vi.waitFor(() => expect(records).toHaveLength(1), { timeout: 5000, interval: 5 });
    return records[0];
  } finally {
    off?.();
  }
}

describe('the record a chip in the ESP32 worker is sent', () => {
  it('carries the ROM the tab decoded as canonical base64, and no rom_b64 when the tab has no ROM', async () => {
    vi.spyOn(console, 'info').mockImplementation(() => {});
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    // The saved text has line breaks and no padding: the browser's decoder
    // takes it, the worker's strict one would not.
    const saved = b64(ROM)
      .replace(/=+$/, '')
      .replace(/(.{76})/g, '$1\n');
    expect(saved).toContain('\n');
    expect(b64(ROM).endsWith('==')).toBe(true);
    const withRom = await workerRecord({ romBytes: saved });
    expect(withRom.rom_b64).toBe(b64(ROM));
    expect(Buffer.from(String(withRom.rom_b64), 'base64')).toEqual(Buffer.from(ROM));
    expect(withRom.wasm_b64).toBe(b64(IDLE));
    // No ROM to send: none, an empty one, one of whitespace only (atob
    // drops whitespace, so it decodes to zero bytes), or one the tab cannot
    // decode either (it warns, and runs the chip with no ROM).
    for (const props of [{}, { romBytes: '' }, { romBytes: ' \n' }, { romBytes: 'not*base64' }]) {
      const record = await workerRecord(props);
      expect(record, `romBytes ${JSON.stringify(props)}`).not.toHaveProperty('rom_b64');
      expect(record.wasm_b64).toBe(b64(IDLE));
    }
    expect(warn.mock.calls.some((c) => String(c[0]).includes('romBytes is not valid base64'))).toBe(
      true,
    );
  });
});
