/**
 * The simulator's store turns the parts of a project another program saved into
 * ours with the names of utils/wokwiZip.ts (savedProject.ts). The zip library
 * that file uses for Export and Import stays out of the store: every page that
 * simulates would load it, and it puts a setImmediate of its own where there is
 * none, which posts a message to whatever `self` is.
 */
import { expect, it, vi } from 'vitest';

const zip = vi.hoisted(() => ({ loaded: false }));
vi.mock('jszip', (original) => {
  zip.loaded = true;
  return original();
});

it('comes with a .zip, not with the store', async () => {
  await import('../store/useSimulatorStore');
  expect(zip.loaded).toBe(false);

  const { importFromWokwiZip } = await import('../utils/wokwiZip');
  await expect(importFromWokwiZip(new File(['no zip'], 'a.zip'))).rejects.toThrow();
  expect(zip.loaded).toBe(true);
});
