// @vitest-environment jsdom
/**
 * lib/staleChunkReload.ts: a chunk that did not come loads the page again, once
 * the server answers: it was a deploy, or the connection. Never in the place of
 * the page the person is on the way to, nor over what they are doing in this one.
 */
import { readFileSync } from 'node:fs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { reloadOnStaleChunk } from '../lib/staleChunkReload';

/** The script of the page that says when the person left. */
const LEAVES = [...readFileSync(`${process.cwd()}/index.html`, 'utf-8').matchAll(/<script>([\s\S]*?)<\/script>/g)]
  .map(([, code]) => code)
  .find((code) => code.includes('velxioLeftAt'))!;

const reload = vi.fn();
const here = window.location;
let ask = vi.fn();
let inUse = false;
let listeners: Array<[string, EventListener]> = [];
const stopListening = (only?: string) => {
  for (const [type, listener] of listeners) if (!only || type === only) window.removeEventListener(type, listener);
};

/** What Vite does when an import fails, and time for the server's answer. */
async function chunkFails(): Promise<void> {
  window.dispatchEvent(new Event('vite:preloadError', { cancelable: true }));
  await vi.advanceTimersByTimeAsync(0);
}

const serverIs = (status: number): void => {
  ask.mockImplementation(async () => new Response('', { status }));
};
const NO_CONNECTION = new TypeError('Failed to fetch');

beforeEach(() => {
  vi.useFakeTimers({ now: new Date('2026-12-20T12:00:00Z') });
  sessionStorage.clear();
  reload.mockClear();
  inUse = false;
  ask = vi.fn();
  serverIs(200);
  vi.stubGlobal('fetch', ask);
  document.body.innerHTML = '<a href="/docs/"><b>Docs</b></a><button>Flash</button>';
  Object.defineProperty(window, 'location', { configurable: true, value: { pathname: '/a/page/inside/the/app', reload } });
  const add = window.addEventListener.bind(window);
  listeners = [];
  vi.spyOn(window, 'addEventListener').mockImplementation((type, listener, options) => {
    listeners.push([type as string, listener as EventListener]);
    add(type as string, listener as EventListener, options);
  });
  new Function(LEAVES)();
  reloadOnStaleChunk('/editor/', () => inUse);
});

afterEach(() => {
  stopListening();
  delete (window as { velxioLeftAt?: number }).velxioLeftAt;
  Object.defineProperty(window, 'location', { configurable: true, value: here });
  document.body.innerHTML = '';
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe('a chunk that did not come', () => {
  it('loads the page again at once when the server answers', async () => {
    await chunkFails();
    expect(ask.mock.calls).toEqual([['/editor/', { cache: 'no-store' }]]);
    expect(reload).toHaveBeenCalledTimes(1);
  });

  it('asks once for several that fail together', async () => {
    window.dispatchEvent(new Event('vite:preloadError'));
    await chunkFails();
    expect(ask).toHaveBeenCalledTimes(1);
    expect(reload).toHaveBeenCalledTimes(1);
  });

  it('does it once a minute: the chunk can be missing for good', async () => {
    await chunkFails();
    for (const wait of [1_000, 28_000, 30_000]) {
      await vi.advanceTimersByTimeAsync(wait);
      await chunkFails();
    }
    expect(reload).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(2_000);
    await chunkFails();
    expect(reload).toHaveBeenCalledTimes(2);
  });

  it('does it once too where storage is blocked', async () => {
    vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => {
      throw new Error('denied');
    });
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new Error('denied');
    });
    const opened = (type: string) =>
      Object.assign(performance, { getEntriesByType: () => [{ type }] as unknown as PerformanceEntryList });
    opened('navigate');
    await chunkFails();
    expect(reload).toHaveBeenCalledTimes(1);
    opened('reload');
    await chunkFails();
    await vi.advanceTimersByTimeAsync(120_000);
    expect(reload).toHaveBeenCalledTimes(1);
    delete (performance as { getEntriesByType?: unknown }).getEntriesByType;
  });
});

describe('a server that does not answer', () => {
  it('is asked again until it does: the connection was gone for a moment', async () => {
    ask.mockRejectedValueOnce(NO_CONNECTION);
    await chunkFails();
    expect(reload).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(5_000);
    expect(reload).toHaveBeenCalledTimes(1);
  });

  it('is asked again while a deploy starts it', async () => {
    serverIs(502);
    await chunkFails();
    await vi.advanceTimersByTimeAsync(20_000);
    expect(reload).not.toHaveBeenCalled();
    serverIs(200);
    await vi.advanceTimersByTimeAsync(40_000);
    expect(reload).toHaveBeenCalledTimes(1);
  });

  it('leaves the page as it is, where a reload shows the error of the browser, until the next chunk', async () => {
    ask.mockRejectedValue(NO_CONNECTION);
    await chunkFails();
    await vi.advanceTimersByTimeAsync(600_000);
    expect(ask).toHaveBeenCalledTimes(4);
    expect(reload).not.toHaveBeenCalled();
    serverIs(200);
    await chunkFails();
    expect(reload).toHaveBeenCalledTimes(1);
  });
});

describe('a person on the way to another page', () => {
  const click = (selector: string) => {
    // The browser would go; here the click only passes through every listener.
    document.querySelector(selector)!.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
  };

  it('gets there: the browser stopped the chunk because they are leaving', async () => {
    window.dispatchEvent(new Event('beforeunload'));
    await chunkFails();
    await vi.advanceTimersByTimeAsync(25_000);
    expect(reload).not.toHaveBeenCalled();
  });

  it('gets there too in Safari on a phone, which only has the click', async () => {
    click('a b');
    await chunkFails();
    await vi.advanceTimersByTimeAsync(25_000);
    expect(reload).not.toHaveBeenCalled();
  });

  it('gets there when they left before any of the code was in', async () => {
    stopListening('vite:preloadError');
    click('a b');
    reloadOnStaleChunk('/editor/');
    await chunkFails();
    await vi.advanceTimersByTimeAsync(25_000);
    expect(reload).not.toHaveBeenCalled();
  });

  it('gets there when they leave while the server is asked', async () => {
    ask.mockRejectedValueOnce(NO_CONNECTION);
    await chunkFails();
    await vi.advanceTimersByTimeAsync(4_000);
    window.dispatchEvent(new Event('beforeunload'));
    await vi.advanceTimersByTimeAsync(20_000);
    expect(reload).not.toHaveBeenCalled();
  });

  it('is none for a click that stays here: a button, or a link the app opens itself', async () => {
    click('button');
    document.querySelector('a')!.addEventListener('click', (e) => e.preventDefault());
    click('a b');
    await chunkFails();
    expect(reload).toHaveBeenCalledTimes(1);
  });

  it('stayed, if half a minute later they are still here: "Leave site?" has a Cancel', async () => {
    window.dispatchEvent(new Event('beforeunload'));
    await vi.advanceTimersByTimeAsync(31_000);
    await chunkFails();
    expect(reload).toHaveBeenCalledTimes(1);
  });
});

describe('a person with something in this page', () => {
  it('keeps it: the chunk matters less', async () => {
    inUse = true;
    await chunkFails();
    await vi.advanceTimersByTimeAsync(120_000);
    expect(reload).not.toHaveBeenCalled();
  });

  it('keeps it when it comes while the server is asked', async () => {
    let answer = (_: Response) => {};
    ask.mockImplementation(() => new Promise<Response>((done) => (answer = done)));
    await chunkFails();
    inUse = true;
    answer(new Response(''));
    await vi.advanceTimersByTimeAsync(120_000);
    expect(reload).not.toHaveBeenCalled();
  });
});
