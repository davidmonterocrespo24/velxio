// @vitest-environment jsdom
/**
 * lib/staleChunkReload.ts: a chunk that a deploy took away loads the page again,
 * once. One that did not come for another reason does it too, but only after a
 * while: at once, it would stop somebody on the way to another page.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { reloadOnStaleChunk } from '../lib/staleChunkReload';

const reload = vi.fn();
const here = window.location;
const shell = (entry: string): string => `<html><head><script type="module" crossorigin src="${entry}"></script></head></html>`;
let ask = vi.fn();
let listeners: Array<[string, EventListener]> = [];

/** What Vite does when an import fails, and time for the server's answer. */
async function chunkFails(): Promise<void> {
  window.dispatchEvent(new Event('vite:preloadError', { cancelable: true }));
  await vi.advanceTimersByTimeAsync(0);
}

const serverHas = (html: string, status = 200): void => {
  ask.mockImplementation(async () => new Response(html, { status }));
};

beforeEach(() => {
  vi.useFakeTimers({ now: new Date('2026-12-20T12:00:00Z') });
  sessionStorage.clear();
  reload.mockClear();
  ask = vi.fn();
  vi.stubGlobal('fetch', ask);
  document.head.innerHTML = '<script type="module" crossorigin src="/assets/index-old.js"></script>';
  Object.defineProperty(window, 'location', { configurable: true, value: { pathname: '/a/page/inside/the/app', reload } });
  const add = window.addEventListener.bind(window);
  listeners = [];
  vi.spyOn(window, 'addEventListener').mockImplementation((type, listener, options) => {
    listeners.push([type as string, listener as EventListener]);
    add(type as string, listener as EventListener, options);
  });
  reloadOnStaleChunk('/editor/');
});

afterEach(() => {
  for (const [type, listener] of listeners) window.removeEventListener(type, listener);
  Object.defineProperty(window, 'location', { configurable: true, value: here });
  document.head.innerHTML = '';
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe('a chunk that a deploy took away', () => {
  it('loads the page again: the server has another build', async () => {
    serverHas(shell('/assets/index-new.js'));
    await chunkFails();
    expect(ask.mock.calls).toEqual([['/editor/', { cache: 'no-store' }]]);
    expect(reload).toHaveBeenCalledTimes(1);
  });

  it('loads it again too when the address is a 404 with the app in it: a project only its owner sees', async () => {
    serverHas(shell('/assets/index-new.js'), 404);
    await chunkFails();
    expect(reload).toHaveBeenCalledTimes(1);
  });

  it('asks once for several that fail together', async () => {
    serverHas(shell('/assets/index-new.js'));
    window.dispatchEvent(new Event('vite:preloadError'));
    window.dispatchEvent(new Event('vite:preloadError'));
    await chunkFails();
    expect(ask).toHaveBeenCalledTimes(1);
    expect(reload).toHaveBeenCalledTimes(1);
  });

  it('does it once a minute, whatever the server says', async () => {
    serverHas(shell('/assets/index-new.js'));
    await chunkFails();
    await vi.advanceTimersByTimeAsync(30_000);
    await chunkFails();
    expect(reload).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(31_000);
    await chunkFails();
    expect(reload).toHaveBeenCalledTimes(2);
  });
});

describe('a chunk that did not come for another reason', () => {
  it('leaves the page time to be left: the build is the same, the person may have clicked a link', async () => {
    serverHas(shell('/assets/index-old.js'));
    await chunkFails();
    await vi.advanceTimersByTimeAsync(4_900);
    expect(reload).not.toHaveBeenCalled();
  });

  it('loads it again if it is still there: it was the connection, and what the chunk brings is missing', async () => {
    serverHas(shell('/assets/index-old.js'));
    await chunkFails();
    await vi.advanceTimersByTimeAsync(5_000);
    expect(reload).toHaveBeenCalledTimes(1);
  });

  it('is no other build when all the server lacks is a script of a browser extension', async () => {
    document.head.insertAdjacentHTML('beforeend', '<script type="module" src="chrome-extension://abc/x.js"></script>');
    serverHas(shell('/assets/index-old.js'));
    await chunkFails();
    expect(reload).not.toHaveBeenCalled();
  });

  it('loads it again when the connection is back by then', async () => {
    ask.mockRejectedValueOnce(new TypeError('Failed to fetch'));
    ask.mockImplementation(async () => new Response(shell('/assets/index-old.js')));
    await chunkFails();
    expect(reload).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(5_000);
    expect(reload).toHaveBeenCalledTimes(1);
  });

  it('leaves the page alone with no connection, where a reload shows the error of the browser', async () => {
    ask.mockRejectedValue(new TypeError('Failed to fetch'));
    await chunkFails();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(reload).not.toHaveBeenCalled();
  });

  it('leaves it alone while the server is down, and tries again with the next chunk', async () => {
    serverHas('<h1>502 Bad Gateway</h1>', 502);
    await chunkFails();
    await vi.advanceTimersByTimeAsync(5_000);
    expect(reload).not.toHaveBeenCalled();
    serverHas(shell('/assets/index-new.js'));
    await chunkFails();
    expect(reload).toHaveBeenCalledTimes(1);
  });
});
