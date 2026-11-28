// @vitest-environment jsdom
/**
 * The Flash dialog shows an ESP32's build settings and lets the user change
 * them before writing the board (2026-11).
 *
 * Until then flash size, flash mode and speed, PSRAM and partitions lived
 * only in the board's context menu, so whoever flashed from the toolbar or
 * from the agent's card wrote firmware built for whatever module Velxio
 * assumed. What is protected here:
 *
 * - effectiveBoardOptions says what the build REALLY uses: the saved options
 *   or (none saved) the module's, over the SERVER's defaults (Huge APP, not
 *   the modal's Minimal SPIFFS), with the server's per-chip rules;
 * - the dialog shows that, for an ESP32 only (not an Uno, not MicroPython);
 * - "Change" opens Board Options above the dialog, and what it applies is
 *   saved on the board and reaches the next build;
 * - a proposal from whoever opened the dialog (the agent) changes nothing
 *   until "Use these", which saves only the keys it proposed, and only the
 *   build keys a module dictates;
 * - "Erase the whole flash first" reaches the flasher, starts from the
 *   board's own option, and does not rebuild anything;
 * - the open-flash event carries a proposal.
 */
import { createElement, act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../simulation/AVRSimulator', () => ({
  AVRSimulator: vi.fn(function (this: any) {
    this.onSerialData = null;
    this.onBaudRateChange = null;
    this.onPinChangeWithTime = null;
    this.start = vi.fn();
    this.stop = vi.fn();
    this.reset = vi.fn();
    this.loadHex = vi.fn();
    this.addI2CDevice = vi.fn();
    this.setPinState = vi.fn();
  }),
}));

// The texts with what they were given, so a test can read the values.
vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, values?: Record<string, unknown>) =>
      values ? `${key} ${JSON.stringify(values)}` : key,
  }),
}));

vi.mock('../services/compilation', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../services/compilation')>()),
  compileCode: vi.fn(),
}));

import { compileCode, type CompileResult } from '../services/compilation';
import { FlashModal } from '../components/simulator/FlashModal';
import { installWebFlashImpl, type WebFlashImpl, type WebFlashRequest } from '../lib/proWebFlash';
import { OPEN_FLASH_EVENT, requestFlashDialog, type OpenFlashDetail } from '../lib/flashRequest';
import { registerProBoards, type ProBoardDef } from '../lib/proBoardRegistry';
import { useSimulatorStore } from '../store/useSimulatorStore';
import { BOARD_KIND_FQBN, type BoardKind, type LanguageMode } from '../types/board';
import {
  BUILD_DEFAULT_ESP32_OPTIONS,
  effectiveBoardOptions,
  sanitizeSuggestedOptions,
  type ESP32BoardOptions,
} from '../types/boardOptions';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const compile = vi.mocked(compileCode);
const boardOf = (id: string) => useSimulatorStore.getState().boards.find((b) => b.id === id)!;

const MODULE_KIND = 'test-overlay-s3-octal';

beforeEach(() => {
  useSimulatorStore.setState((useSimulatorStore as any).getInitialState?.() ?? {});
  compile.mockReset();
  compile.mockImplementation(async (_files, _fqbn, _project, _onProgress, extras) => ({
    success: true,
    binary_content: btoa(extras?.forHardware ? 'HARDWARE.bin' : 'SIMULATOR.bin'),
    stdout: '',
    stderr: '',
  }) as CompileResult);
  registerProBoards([
    {
      kind: MODULE_KIND,
      label: 'Overlay S3 with octal PSRAM',
      fqbn: 'esp32:esp32:esp32s3',
      description: 'test',
      tag: 'velxio-test-s3-octal',
      size: { w: 10, h: 10 },
      esp32Family: 'esp32-s3',
      defaultBoardOptions: { psram: 'opi', flashMode: 'qio', flashFreqMHz: '80', flashSize: '8MB' },
    } as ProBoardDef,
  ]);
});

describe('effectiveBoardOptions', () => {
  it('is the server\'s defaults for a board that saved nothing: Huge APP, not the modal\'s Minimal SPIFFS', () => {
    expect(effectiveBoardOptions('esp32' as BoardKind, undefined)).toEqual(BUILD_DEFAULT_ESP32_OPTIONS);
    expect(BUILD_DEFAULT_ESP32_OPTIONS).toMatchObject({
      partitionScheme: 'huge_app', flashMode: 'dio', flashFreqMHz: '40', flashSize: '4MB', psram: 'disabled',
    });
  });

  it('takes the module\'s declared options when none are saved, and the saved ones alone otherwise', () => {
    expect(effectiveBoardOptions(MODULE_KIND as BoardKind, undefined)).toMatchObject({
      psram: 'opi', flashMode: 'qio', flashFreqMHz: '80', flashSize: '8MB', partitionScheme: 'huge_app',
    });
    // services/compilation.ts sends the saved set INSTEAD of the module's:
    // what the build does, so what the dialog says.
    expect(
      effectiveBoardOptions(MODULE_KIND as BoardKind, { partitionScheme: 'no_ota' } as ESP32BoardOptions),
    ).toMatchObject({ partitionScheme: 'no_ota', psram: 'disabled', flashMode: 'dio', flashSize: '4MB' });
  });

  it('applies the server\'s per-chip rules', () => {
    expect(effectiveBoardOptions('esp32' as BoardKind, { psram: 'opi' } as ESP32BoardOptions).psram).toBe('enabled');
    expect(effectiveBoardOptions('esp32-s3' as BoardKind, { psram: 'opi' } as ESP32BoardOptions).psram).toBe('opi');
    const c3 = effectiveBoardOptions('esp32-c3' as BoardKind, { psram: 'enabled', cpuFreqMHz: 240 } as ESP32BoardOptions);
    expect([c3.psram, c3.cpuFreqMHz]).toEqual(['disabled', 160]);
  });
});

describe('sanitizeSuggestedOptions', () => {
  it('keeps the build keys a module dictates, with valid values only', () => {
    expect(
      sanitizeSuggestedOptions('esp32-s3' as BoardKind, {
        flashSize: '16MB', psram: 'opi', flashMode: 'qio', flashFreqMHz: 80, cpuFreqMHz: '240',
        partitionScheme: 'huge_app', coreDebugLevel: 'verbose', eraseFlashOnUpload: true,
        arduinoRunsOnCore: 0, nonsense: 1,
      }),
    ).toEqual({
      flashSize: '16MB', psram: 'opi', flashMode: 'qio', flashFreqMHz: '80', cpuFreqMHz: 240,
      partitionScheme: 'huge_app',
    });
    expect(sanitizeSuggestedOptions('esp32-s3' as BoardKind, { flashSize: '32MB', psram: 'yes' })).toEqual({});
  });

  it('fits PSRAM to the chip, and offers nothing to a board that is not an ESP32', () => {
    expect(sanitizeSuggestedOptions('esp32' as BoardKind, { psram: 'opi' })).toEqual({ psram: 'enabled' });
    expect(sanitizeSuggestedOptions('esp32-c3' as BoardKind, { psram: 'enabled', flashSize: '8MB' })).toEqual({
      flashSize: '8MB',
    });
    expect(sanitizeSuggestedOptions('arduino-uno' as BoardKind, { flashSize: '8MB' })).toEqual({});
    expect(sanitizeSuggestedOptions('esp32' as BoardKind, null)).toEqual({});
  });
});

describe('requestFlashDialog', () => {
  it('carries a proposal in the open event, and leaves an empty one out', () => {
    const seen: OpenFlashDetail[] = [];
    const on = (e: Event) => seen.push((e as CustomEvent<OpenFlashDetail>).detail);
    window.addEventListener(OPEN_FLASH_EVENT, on);
    requestFlashDialog('b1', 'agent', { suggestedOptions: { flashSize: '16MB' } });
    requestFlashDialog('b1', 'agent', { suggestedOptions: {} });
    requestFlashDialog('b1', 'toolbar');
    window.removeEventListener(OPEN_FLASH_EVENT, on);
    expect(seen).toEqual([
      { boardId: 'b1', source: 'agent', suggestedOptions: { flashSize: '16MB' } },
      { boardId: 'b1', source: 'agent' },
      { boardId: 'b1', source: 'toolbar' },
    ]);
  });
});

describe('the flash dialog', () => {
  let host: HTMLDivElement;
  let root: Root;
  const flashed: WebFlashRequest[] = [];
  let closed = 0;

  beforeEach(() => {
    flashed.length = 0;
    closed = 0;
    installWebFlashImpl({
      available: () => true,
      flash: async (req: WebFlashRequest) => {
        flashed.push(req);
        return { chipName: 'chip', elapsedMs: 1 };
      },
    } as WebFlashImpl);
    host = document.createElement('div');
    document.body.appendChild(host);
    root = createRoot(host);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    host.remove();
    installWebFlashImpl(null);
  });

  async function open(
    kind: string,
    opts: {
      boardOptions?: Partial<ESP32BoardOptions>;
      languageMode?: LanguageMode;
      suggestedOptions?: Partial<ESP32BoardOptions>;
    } = {},
  ): Promise<string> {
    const id = useSimulatorStore.getState().addBoard(kind as BoardKind, 0, 0);
    if (opts.languageMode) useSimulatorStore.getState().updateBoard(id, { languageMode: opts.languageMode });
    if (opts.boardOptions) {
      useSimulatorStore.getState().updateBoard(id, { boardOptions: opts.boardOptions as ESP32BoardOptions });
    }
    useSimulatorStore.getState().compileBoardProgram(id, btoa('SIMULATOR.bin'), { wifiRewritten: false });
    const fqbn = (BOARD_KIND_FQBN as Record<string, string>)[kind] ?? 'esp32:esp32:esp32s3';
    await act(async () => {
      root.render(
        createElement(FlashModal, {
          board: boardOf(id),
          fqbn,
          onClose: () => {
            closed += 1;
          },
          suggestedOptions: opts.suggestedOptions ?? null,
          suggestionSource: opts.suggestedOptions ? 'agent' : undefined,
        }),
      );
    });
    return id;
  }

  const text = () => host.textContent ?? '';
  const settingsBox = () => host.querySelector('section[aria-labelledby^="flash-settings-"]');
  const buttonNamed = (name: RegExp) =>
    [...document.querySelectorAll('button')].find((b) => name.test(b.textContent ?? ''));
  const click = (name: RegExp) =>
    act(async () => {
      buttonNamed(name)!.click();
    });
  const flash = () =>
    act(async () => {
      const before = flashed.length;
      buttonNamed(/connect/i)!.click();
      for (let i = 0; i < 200 && flashed.length === before; i++) {
        await new Promise((r) => setTimeout(r, 10));
      }
      await new Promise((r) => setTimeout(r, 20));
    });
  const eraseBox = () =>
    settingsBox()?.querySelector<HTMLInputElement>('input[type="checkbox"]') ?? null;

  it('shows what an ESP32 build will use, and nothing for an Uno or a MicroPython board', async () => {
    await open('esp32');
    expect(settingsBox()).not.toBeNull();
    expect(text()).toContain('editor.flash.settings.flashValue {"size":"4 MB","mode":"DIO","freq":"40"}');
    expect(text()).toContain('3 MB app, 1 MB SPIFFS');
    expect(text()).toContain('editor.flash.settings.sourceDefaults');
    await act(async () => root.unmount());
    root = createRoot(host);

    await open('arduino-uno');
    expect(settingsBox()).toBeNull();
    await act(async () => root.unmount());
    root = createRoot(host);

    await open('esp32', { languageMode: 'micropython' });
    expect(settingsBox()).toBeNull();
  });

  it('shows a module\'s own options, PSRAM included', async () => {
    await open(MODULE_KIND);
    expect(text()).toContain('editor.flash.settings.flashValue {"size":"8 MB","mode":"QIO","freq":"80"}');
    expect(text()).toContain('editor.flash.settings.psramOpi');
  });

  it('opens Board Options above itself, and what it applies is saved and built with', async () => {
    const id = await open('esp32');
    await click(/^editor\.flash\.settings\.change$/);
    const dialog = [...document.querySelectorAll('[role="dialog"]')].find((d) =>
      (d.textContent ?? '').includes('Board Options'),
    );
    expect(dialog).toBeDefined();
    const overlay = document.querySelector<HTMLElement>('.bom-overlay')!;
    expect(Number(overlay.style.zIndex)).toBeGreaterThan(9600);

    // It opens on what the build uses (Huge APP), not the modal's own default.
    const selects = [...document.querySelectorAll<HTMLSelectElement>('.bom-modal select')];
    const partition = selects.find((s) => [...s.options].some((o) => o.value === 'huge_app'))!;
    expect(partition.value).toBe('huge_app');
    const size = selects.find((s) => [...s.options].some((o) => o.value === '16MB'))!;
    await act(async () => {
      const set = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value')!.set!;
      set.call(size, '16MB');
      size.dispatchEvent(new Event('change', { bubbles: true }));
    });
    await click(/^Apply$/);

    expect(document.querySelector('.bom-overlay')).toBeNull();
    expect(boardOf(id).boardOptions).toMatchObject({ flashSize: '16MB', partitionScheme: 'huge_app' });
    expect(text()).toContain('"size":"16 MB"');
    expect(text()).toContain('editor.flash.settings.rebuild');
    expect(text()).toContain('editor.flash.settings.sourceProject');

    await flash();
    const built = compile.mock.calls.at(-1)![4];
    expect(built?.forHardware).toBe(true);
    expect(built?.boardOptions).toMatchObject({ flashSize: '16MB' });
    expect(flashed).toHaveLength(1);
  });

  it('changes nothing on a proposal until "Use these", which saves only what it proposed', async () => {
    const id = await open('esp32-s3', {
      suggestedOptions: { flashSize: '16MB', psram: 'opi', coreDebugLevel: 'verbose' } as Partial<ESP32BoardOptions>,
    });
    expect(text()).toContain('editor.flash.settings.suggestionAgent');
    const items = [...host.querySelectorAll('[role="status"] li')].map((li) => li.textContent);
    expect(items).toHaveLength(2);
    expect(items[0]).toContain('editor.flash.settings.key.flashSize');
    expect(items[0]).toContain('4 MB');
    expect(items[0]).toContain('16 MB');
    expect(items[1]).toContain('editor.flash.settings.key.psram');
    expect(boardOf(id).boardOptions).toBeUndefined();

    await click(/^editor\.flash\.settings\.useSuggestion$/);
    expect(boardOf(id).boardOptions).toEqual({ flashSize: '16MB', psram: 'opi' });
    expect(text()).not.toContain('editor.flash.settings.suggestionAgent');

    await flash();
    expect(compile.mock.calls.at(-1)![4]?.boardOptions).toEqual({ flashSize: '16MB', psram: 'opi' });
  });

  it('keeps the board as it is on "Keep current", and offers nothing it already has', async () => {
    const kept = await open('esp32-s3', { suggestedOptions: { flashSize: '16MB' } });
    await click(/^editor\.flash\.settings\.keepCurrent$/);
    expect(text()).not.toContain('editor.flash.settings.suggestionAgent');
    expect(boardOf(kept).boardOptions).toBeUndefined();
    await act(async () => root.unmount());
    root = createRoot(host);

    await open('esp32-s3', {
      boardOptions: { flashSize: '16MB' },
      suggestedOptions: { flashSize: '16MB', psram: 'opi' },
    });
    const items = [...host.querySelectorAll('[role="status"] li')].map((li) => li.textContent);
    expect(items).toHaveLength(1);
    expect(items[0]).toContain('editor.flash.settings.key.psram');
    await act(async () => root.unmount());
    root = createRoot(host);

    await open('esp32-s3', { boardOptions: { flashSize: '16MB' }, suggestedOptions: { flashSize: '16MB' } });
    expect(text()).not.toContain('editor.flash.settings.suggestionAgent');
  });

  it('fits a proposal to the chip before offering it', async () => {
    // Octal PSRAM is an S3 mode: on a classic ESP32 the proposal becomes quad.
    const id = await open('esp32', { suggestedOptions: { psram: 'opi' } });
    const items = [...host.querySelectorAll('[role="status"] li')].map((li) => li.textContent);
    expect(items).toHaveLength(1);
    expect(items[0]).toContain('editor.flash.settings.psramQuad');
    await click(/^editor\.flash\.settings\.useSuggestion$/);
    expect(boardOf(id).boardOptions).toEqual({ psram: 'enabled' });
    await act(async () => root.unmount());
    root = createRoot(host);

    // A C3 has no PSRAM at all: nothing to offer.
    await open('esp32-c3', { suggestedOptions: { psram: 'enabled' } });
    expect(text()).not.toContain('editor.flash.settings.suggestionAgent');
  });

  it('erases the whole flash only when asked, from the board\'s own option, without a rebuild', async () => {
    await open('esp32');
    expect(eraseBox()!.checked).toBe(false);
    await flash();
    expect(flashed[0].eraseAll).toBe(false);
    await act(async () => root.unmount());
    root = createRoot(host);

    const id = await open('esp32');
    const before = boardOf(id).boardOptions;
    await act(async () => {
      eraseBox()!.click();
    });
    expect(eraseBox()!.checked).toBe(true);
    expect(boardOf(id).boardOptions).toBe(before);
    await flash();
    expect(flashed.at(-1)!.eraseAll).toBe(true);
    await act(async () => root.unmount());
    root = createRoot(host);

    await open('esp32', { boardOptions: { eraseFlashOnUpload: true } });
    expect(eraseBox()!.checked).toBe(true);
  });

  it('closes on Escape while it waits, and Escape in Board Options closes only Board Options', async () => {
    await open('esp32');
    await click(/^editor\.flash\.settings\.change$/);
    await act(async () => {
      document.body.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    });
    expect(document.querySelector('.bom-overlay')).toBeNull();
    expect(closed).toBe(0);
    await act(async () => {
      document.body.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    });
    expect(closed).toBe(1);
  });
});
