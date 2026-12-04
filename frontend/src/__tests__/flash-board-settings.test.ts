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
 * - the dialog shows that, for an ESP32 only (not an Uno, not MicroPython),
 *   with the partition sizes of the tables the server really builds;
 * - "Change" opens Board Options above the dialog; what it applies is saved
 *   on the board and the NEXT flash rebuilds with it (as does a SPIFFS file
 *   added there), while the erase checkbox follows its "Erase flash on
 *   upload";
 * - a proposal from whoever opened the dialog (the agent) changes nothing
 *   until "Use these", which saves only the keys it proposed, fitted to what
 *   the chip's build does; once answered it stays answered across a flash;
 * - "Erase the whole flash first" reaches the flasher, starts from the
 *   board's own option, and rebuilds nothing;
 * - keyboard: focus moves into the dialog and Tab stays there, Escape closes
 *   the top dialog only (never one under a message dialog, never a flash in
 *   flight);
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
import { useMessageDialogStore } from '../store/useMessageDialogStore';
import { useSimulatorStore } from '../store/useSimulatorStore';
import { BOARD_KIND_FQBN, type BoardKind, type LanguageMode } from '../types/board';
import {
  BUILD_DEFAULT_ESP32_OPTIONS,
  effectiveBoardOptions,
  formatFlashBytes,
  sanitizeSuggestedOptions,
  type ESP32BoardOptions,
} from '../types/boardOptions';
import { currentSourceFingerprint } from '../utils/boardCompile';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const compile = vi.mocked(compileCode);
const boardOf = (id: string) => useSimulatorStore.getState().boards.find((b) => b.id === id)!;

const MODULE_KIND = 'test-overlay-s3-octal';
const P4_KIND = 'test-overlay-p4';
const C5_KIND = 'test-overlay-c5';
const C6_KIND = 'test-overlay-c6';

const overlay = (kind: string, esp32Family: ProBoardDef['esp32Family'], extra: Partial<ProBoardDef> = {}) =>
  ({
    kind,
    label: kind,
    fqbn: 'esp32:esp32:esp32s3',
    description: 'test',
    tag: `velxio-${kind}`,
    size: { w: 10, h: 10 },
    esp32Family,
    ...extra,
  }) as ProBoardDef;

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
    overlay(MODULE_KIND, 'esp32-s3', {
      defaultBoardOptions: { psram: 'opi', flashMode: 'qio', flashFreqMHz: '80', flashSize: '8MB' },
    }),
    overlay(P4_KIND, 'esp32-p4'),
    overlay(C5_KIND, 'esp32-c5'),
    overlay(C6_KIND, 'esp32-c6'),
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
    const eff = (kind: string, saved?: Partial<ESP32BoardOptions>) =>
      effectiveBoardOptions(kind as BoardKind, saved as ESP32BoardOptions | undefined);
    expect(eff('esp32', { psram: 'opi' }).psram).toBe('enabled');
    expect(eff('esp32-s3', { psram: 'opi' }).psram).toBe('opi');
    const c3 = eff('esp32-c3', { psram: 'enabled', cpuFreqMHz: 240 });
    expect([c3.psram, c3.cpuFreqMHz]).toEqual(['disabled', 160]);
    const c6 = eff(C6_KIND, { psram: 'enabled', cpuFreqMHz: 240 });
    expect([c6.psram, c6.cpuFreqMHz]).toEqual(['disabled', 160]);
    // The C5 keeps its CPU but loses PSRAM; the P4 has PSRAM unless it says not.
    const c5 = eff(C5_KIND, { psram: 'enabled', cpuFreqMHz: 240 });
    expect([c5.psram, c5.cpuFreqMHz]).toEqual(['disabled', 240]);
    expect(eff(P4_KIND).psram).toBe('enabled');
    expect(eff(P4_KIND, { flashSize: '16MB' }).psram).toBe('enabled');
    expect(eff(P4_KIND, { psram: 'disabled' }).psram).toBe('disabled');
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

  it('proposes only what the chip\'s build really does', () => {
    expect(sanitizeSuggestedOptions('esp32' as BoardKind, { psram: 'opi' })).toEqual({ psram: 'enabled' });
    expect(sanitizeSuggestedOptions('esp32-c3' as BoardKind, { psram: 'enabled', flashSize: '8MB' })).toEqual({
      flashSize: '8MB',
    });
    // The frontend calls a C5's PSRAM supported; its build turns it off.
    expect(sanitizeSuggestedOptions(C5_KIND as BoardKind, { psram: 'enabled', flashSize: '8MB' })).toEqual({
      flashSize: '8MB',
    });
    expect(sanitizeSuggestedOptions('esp32-c3' as BoardKind, { cpuFreqMHz: 240 })).toEqual({ cpuFreqMHz: 160 });
    expect(sanitizeSuggestedOptions('arduino-uno' as BoardKind, { flashSize: '8MB' })).toEqual({});
    expect(sanitizeSuggestedOptions('esp32' as BoardKind, null)).toEqual({});
  });
});

describe('the partition sizes', () => {
  it('are the ones the server\'s tables lay out, in units people read', () => {
    expect(formatFlashBytes(0x300000)).toBe('3 MB');
    expect(formatFlashBytes(0x1e0000)).toBe('1.88 MB');
    expect(formatFlashBytes(0xe0000)).toBe('896 KB');
    expect(formatFlashBytes(0x20000)).toBe('128 KB');
  });
});

describe('the source fingerprint', () => {
  it('counts the SPIFFS files a board flashes, and nothing for a board without', () => {
    const id = useSimulatorStore.getState().addBoard('esp32' as BoardKind, 0, 0);
    const bare = currentSourceFingerprint(boardOf(id));
    useSimulatorStore.getState().updateBoard(id, { spiffsFiles: [] });
    expect(currentSourceFingerprint(boardOf(id))).toBe(bare);
    useSimulatorStore.getState().updateBoard(id, {
      spiffsFiles: [{ name: 'index.html', contentB64: btoa('<h1>hi</h1>'), size: 11 }],
    });
    const one = currentSourceFingerprint(boardOf(id));
    expect(one).not.toBe(bare);
    useSimulatorStore.getState().updateBoard(id, {
      spiffsFiles: [{ name: 'index.html', contentB64: btoa('<h1>ho</h1>'), size: 11 }],
    });
    expect(currentSourceFingerprint(boardOf(id))).not.toBe(one);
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
  // What the next flash does: write, fail, or hang until released.
  let behaviour: 'ok' | 'fail' | 'hang' = 'ok';
  let release: (() => void) | null = null;

  beforeEach(() => {
    flashed.length = 0;
    closed = 0;
    behaviour = 'ok';
    release = null;
    installWebFlashImpl({
      available: () => true,
      flash: async (req: WebFlashRequest) => {
        flashed.push(req);
        if (behaviour === 'fail') throw new Error('The chip did not answer.');
        if (behaviour === 'hang') {
          await new Promise<void>((r) => {
            release = r;
            req.signal.addEventListener('abort', () => r());
          });
        }
        return { chipName: 'chip', elapsedMs: 1 };
      },
    } as WebFlashImpl);
    host = document.createElement('div');
    document.body.appendChild(host);
    root = createRoot(host);
  });

  afterEach(async () => {
    release?.();
    await act(async () => root.unmount());
    host.remove();
    installWebFlashImpl(null);
    useMessageDialogStore.setState({ open: false });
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

  const fresh = async () => {
    await act(async () => root.unmount());
    root = createRoot(host);
  };
  const text = () => host.textContent ?? '';
  const settingsBox = () => host.querySelector('section[aria-labelledby^="flash-settings-"]');
  const proposalItems = () => [...host.querySelectorAll('[aria-labelledby^="flash-proposal-"] li')].map((li) => li.textContent);
  const buttonNamed = (name: RegExp) =>
    [...document.querySelectorAll('button')].find((b) => name.test(b.textContent ?? ''));
  const click = (name: RegExp) =>
    act(async () => {
      buttonNamed(name)!.click();
    });
  /** Presses Connect and waits for the flasher to be called. */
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
  const key = (k: string, target: EventTarget = document.activeElement ?? document.body, shift = false) =>
    act(async () => {
      target.dispatchEvent(new KeyboardEvent('keydown', { key: k, shiftKey: shift, bubbles: true }));
    });
  /** Board Options: pick a value in the select that offers it, then Apply. */
  const applyOptions = async (value: string, checkbox?: 'eraseFlashOnUpload') => {
    await click(/^editor\.flash\.settings\.change$/);
    if (value) {
      const select = [...document.querySelectorAll<HTMLSelectElement>('.bom-modal select')].find((s) =>
        [...s.options].some((o) => o.value === value),
      )!;
      await act(async () => {
        Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value')!.set!.call(select, value);
        select.dispatchEvent(new Event('change', { bubbles: true }));
      });
    }
    if (checkbox) {
      const box = [...document.querySelectorAll<HTMLInputElement>('.bom-modal input[type="checkbox"]')][0];
      await act(async () => {
        box.click();
      });
    }
    await click(/^Apply$/);
  };

  it('shows what an ESP32 build will use, and nothing for an Uno or a MicroPython board', async () => {
    await open('esp32');
    expect(settingsBox()).not.toBeNull();
    expect(text()).toContain('editor.flash.settings.flashValue {"size":"4 MB","mode":"DIO","freq":"40"}');
    // Huge APP as the server lays it out: 3 MB of program, 896 KB of SPIFFS.
    expect(text()).toContain('editor.flash.settings.partition.app {"size":"3 MB"}');
    expect(text()).toContain('editor.flash.settings.partition.files {"size":"896 KB","type":"SPIFFS"}');
    expect(text()).toContain('editor.flash.settings.sourceDefaults');
    await fresh();

    await open('arduino-uno');
    expect(settingsBox()).toBeNull();
    await fresh();

    await open('esp32', { languageMode: 'micropython' });
    expect(settingsBox()).toBeNull();
  });

  it('shows a module\'s own options, PSRAM included', async () => {
    await open(MODULE_KIND);
    expect(text()).toContain('editor.flash.settings.flashValue {"size":"8 MB","mode":"QIO","freq":"80"}');
    expect(text()).toContain('editor.flash.settings.psramOpi');
  });

  it('opens Board Options above itself, on what the build uses', async () => {
    await open('esp32');
    await click(/^editor\.flash\.settings\.change$/);
    const dialog = document.querySelector('.bom-modal[role="dialog"]');
    expect(dialog).not.toBeNull();
    expect(Number(document.querySelector<HTMLElement>('.bom-overlay')!.style.zIndex)).toBeGreaterThan(9600);
    const selects = [...document.querySelectorAll<HTMLSelectElement>('.bom-modal select')];
    const partition = selects.find((s) => [...s.options].some((o) => o.value === 'huge_app'))!;
    expect(partition.value).toBe('huge_app');
  });

  it('rebuilds the next flash with what Board Options applied', async () => {
    const id = await open('esp32');
    await flash();
    expect(compile).toHaveBeenCalledTimes(1);
    expect(compile.mock.calls[0][4]?.boardOptions).toBeUndefined();

    await click(/^editor\.flash\.startOver$/);
    await applyOptions('16MB');
    expect(document.querySelector('.bom-overlay')).toBeNull();
    expect(boardOf(id).boardOptions).toMatchObject({ flashSize: '16MB', partitionScheme: 'huge_app' });
    expect(text()).toContain('"size":"16 MB"');
    expect(text()).toContain('editor.flash.settings.rebuild');
    expect(text()).toContain('editor.flash.settings.sourceProject');

    await flash();
    expect(compile).toHaveBeenCalledTimes(2);
    expect(compile.mock.calls[1][4]).toMatchObject({ forHardware: true, boardOptions: { flashSize: '16MB' } });
    expect(flashed).toHaveLength(2);
  });

  it('rebuilds the next flash after a SPIFFS file is added from the dialog', async () => {
    const id = await open('esp32');
    await flash();
    await click(/^editor\.flash\.startOver$/);
    await act(async () => {
      useSimulatorStore.getState().updateBoard(id, {
        spiffsFiles: [{ name: 'a.txt', contentB64: btoa('a'), size: 1 }],
      });
    });
    await flash();
    expect(compile).toHaveBeenCalledTimes(2);
  });

  it('follows Board Options\' "Erase flash on upload" in its own checkbox', async () => {
    await open('esp32');
    expect(eraseBox()!.checked).toBe(false);
    await applyOptions('', 'eraseFlashOnUpload');
    expect(eraseBox()!.checked).toBe(true);
    await flash();
    expect(flashed.at(-1)!.eraseAll).toBe(true);
  });

  it('changes nothing on a proposal until "Use these", which saves only what it proposed', async () => {
    const id = await open('esp32-s3', {
      suggestedOptions: { flashSize: '16MB', psram: 'opi', coreDebugLevel: 'verbose' } as Partial<ESP32BoardOptions>,
    });
    expect(text()).toContain('editor.flash.settings.suggestionAgent');
    const items = proposalItems();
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
    await fresh();

    await open('esp32-s3', {
      boardOptions: { flashSize: '16MB' },
      suggestedOptions: { flashSize: '16MB', psram: 'opi' },
    });
    const items = proposalItems();
    expect(items).toHaveLength(1);
    expect(items[0]).toContain('editor.flash.settings.key.psram');
    await fresh();

    await open('esp32-s3', { boardOptions: { flashSize: '16MB' }, suggestedOptions: { flashSize: '16MB' } });
    expect(text()).not.toContain('editor.flash.settings.suggestionAgent');
  });

  it('keeps a proposal answered across a flash that failed', async () => {
    behaviour = 'fail';
    await open('esp32-s3', { suggestedOptions: { flashSize: '16MB' } });
    await click(/^editor\.flash\.settings\.keepCurrent$/);
    await flash();
    expect(text()).toContain('The chip did not answer.');
    await click(/^editor\.flash\.startOver$/);
    expect(settingsBox()).not.toBeNull();
    expect(text()).not.toContain('editor.flash.settings.suggestionAgent');
  });

  it('fits a proposal to the chip before offering it', async () => {
    // Octal PSRAM is an S3 mode: on a classic ESP32 the proposal becomes quad.
    const id = await open('esp32', { suggestedOptions: { psram: 'opi' } });
    const items = proposalItems();
    expect(items).toHaveLength(1);
    expect(items[0]).toContain('editor.flash.settings.psramQuad');
    await click(/^editor\.flash\.settings\.useSuggestion$/);
    expect(boardOf(id).boardOptions).toEqual({ psram: 'enabled' });
    await fresh();

    // A C3 has no PSRAM at all, and a C5's build turns it off: nothing to offer.
    await open('esp32-c3', { suggestedOptions: { psram: 'enabled' } });
    expect(text()).not.toContain('editor.flash.settings.suggestionAgent');
    await fresh();
    await open(C5_KIND, { suggestedOptions: { psram: 'enabled' } });
    expect(text()).not.toContain('editor.flash.settings.suggestionAgent');
  });

  it('erases the whole flash only when asked, from the board\'s own option, and rebuilds nothing for it', async () => {
    await open('esp32');
    expect(eraseBox()!.checked).toBe(false);
    await flash();
    expect(flashed[0].eraseAll).toBe(false);
    await fresh();

    const id = await open('esp32');
    const before = currentSourceFingerprint(boardOf(id));
    await flash();
    expect(compile).toHaveBeenCalledTimes(2); // this dialog's own first build
    await click(/^editor\.flash\.startOver$/);
    await act(async () => {
      eraseBox()!.click();
    });
    expect(eraseBox()!.checked).toBe(true);
    expect(currentSourceFingerprint(boardOf(id))).toBe(before);
    await flash();
    expect(compile).toHaveBeenCalledTimes(2); // the same image, written again
    expect(flashed.at(-1)!.eraseAll).toBe(true);
    await fresh();

    await open('esp32', { boardOptions: { eraseFlashOnUpload: true } });
    expect(eraseBox()!.checked).toBe(true);
  });

  it('moves focus into the dialog and keeps Tab there', async () => {
    await open('esp32');
    const panel = host.querySelector<HTMLElement>('[role="dialog"] > div')!;
    expect(panel.contains(document.activeElement)).toBe(true);
    const buttons = [...panel.querySelectorAll<HTMLElement>('button:not([disabled]), input:not([disabled])')];
    buttons.at(-1)!.focus();
    await key('Tab');
    expect(document.activeElement).toBe(buttons[0]);
    await key('Tab', document.activeElement!, true);
    expect(document.activeElement).toBe(buttons.at(-1));
  });

  it('gives Board Options the focus while it is open, and gives it back to "Change"', async () => {
    await open('esp32');
    const change = buttonNamed(/^editor\.flash\.settings\.change$/)!;
    change.focus();
    await click(/^editor\.flash\.settings\.change$/);
    const modal = document.querySelector<HTMLElement>('.bom-modal')!;
    expect(modal.contains(document.activeElement)).toBe(true);
    await key('Tab');
    expect(modal.contains(document.activeElement)).toBe(true);
    await click(/^Cancel$/);
    expect(document.activeElement).toBe(change);
  });

  it('closes on Escape while it waits; Escape in Board Options closes only Board Options', async () => {
    await open('esp32');
    await click(/^editor\.flash\.settings\.change$/);
    await key('Escape');
    expect(document.querySelector('.bom-overlay')).toBeNull();
    expect(closed).toBe(0);
    await key('Escape');
    expect(closed).toBe(1);
  });

  it('leaves Escape to a message dialog on top', async () => {
    await open('esp32');
    await click(/^editor\.flash\.settings\.change$/);
    await act(async () => {
      useMessageDialogStore.setState({ open: true });
    });
    await key('Escape');
    expect(document.querySelector('.bom-overlay')).not.toBeNull();
    expect(closed).toBe(0);
    await act(async () => {
      useMessageDialogStore.setState({ open: false });
    });
    await key('Escape');
    await key('Escape');
    expect(closed).toBe(1);
  });

  it('does not close on Escape while it flashes, and cancels the flash when it goes away', async () => {
    behaviour = 'hang';
    await open('esp32');
    await flash();
    expect(flashed).toHaveLength(1);
    await key('Escape');
    expect(closed).toBe(0);
    expect(flashed[0].signal.aborted).toBe(false);
    await fresh();
    expect(flashed[0].signal.aborted).toBe(true);
  });

  it('scrolls rather than hide its button in a short window', async () => {
    await open('esp32');
    const panel = host.querySelector<HTMLElement>('[role="dialog"] > div')!;
    expect(panel.style.overflowY).toBe('auto');
    expect(panel.style.maxHeight).toBe('calc(100vh - 64px)');
  });
});
