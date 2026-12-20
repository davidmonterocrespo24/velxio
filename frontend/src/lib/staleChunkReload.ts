/**
 * Every deploy renames the hashed chunks and the old ones are gone from the
 * image. A tab opened before the deploy fails its next lazy import with
 * "Failed to fetch dynamically imported module" (seen on the flash dialog's
 * Rp2WebFlasher chunk right after a deploy), and Vite raises
 * `vite:preloadError`. An import fails too when the connection goes for a
 * moment, and some browsers do not ask for that file again while the page is
 * open. Loading the page again heals both, once the server answers.
 *
 * Not while the person is on the way to another page: Safari and Firefox stop
 * what is coming at the click on a link, its import fails, and loading this page
 * again would take the place of the one they asked for.
 */
const RELOADED_AT = 'velxio-chunk-reload-at';
/** When the server is asked: a connection is back in seconds, the server of a deploy in less than a minute. */
const ASK_AFTER_MS = [0, 5_000, 15_000, 40_000];
/** How long the next page is given to come. The person can also have stayed: "Leave site?" has a Cancel. */
const ON_THE_WAY_MS = 30_000;

/** Whether the page was loaded again for this a moment ago. Once is enough: a chunk can be missing for good. */
function justReloaded(): boolean {
  try {
    return Date.now() - Number(sessionStorage.getItem(RELOADED_AT) || 0) < 60_000;
  } catch {
    // Storage blocked: any reload counts.
    const [opened] = performance.getEntriesByType('navigation') as PerformanceNavigationTiming[];
    return opened?.type === 'reload';
  }
}

/** With no server the reload would put the browser's error in place of the page. */
const answers = (path: string): Promise<boolean> =>
  fetch(path, { cache: 'no-store' }).then(
    (answer) => answer.ok,
    () => false,
  );

declare global {
  interface Window {
    /** When the person set off for another page. A script of index.html writes it too, before any code is in. */
    velxioLeftAt?: number;
  }
}

const onTheWay = (): boolean => performance.now() - (window.velxioLeftAt ?? -Infinity) < ON_THE_WAY_MS;

/** Opens another page from the code: Safari on a phone tells nobody when it leaves. */
export function leaveFor(url: string): void {
  window.velxioLeftAt = performance.now();
  window.location.assign(url);
}

/**
 * `path`: a page of this build that everybody may see.
 * `inUse`: whether a reload would take something from the person by now.
 * `failedAt` is when the chunk did not come, as performance.now() has it.
 */
export function reloadOnStaleChunk(path: string, inUse: (failedAt: number) => boolean): void {
  let asking = false;
  window.addEventListener('vite:preloadError', async () => {
    if (asking || justReloaded()) return;
    asking = true;
    const failedAt = performance.now();
    for (const wait of ASK_AFTER_MS) {
      await new Promise((done) => setTimeout(done, wait));
      if (inUse(failedAt)) break;
      // On the way to another page they may be here still, the next time.
      const ready = !onTheWay() && (await answers(path)) && !onTheWay();
      if (!ready) continue;
      if (inUse(failedAt)) break;
      try {
        sessionStorage.setItem(RELOADED_AT, String(Date.now()));
      } catch {
        /* storage blocked */
      }
      window.location.reload();
      break;
    }
    asking = false;
  });
}

/**
 * `inUse` for the app. It is loaded again only for something the person has just
 * opened. Not while they write: the editor fetches its help for each module as
 * they go, and works without it. Nor ten seconds later, when they are on to
 * something else: what they open next asks for its chunk again.
 */
export function workingInTheApp(): (failedAt: number) => boolean {
  let writing = false;
  window.addEventListener('keydown', () => void (writing = true), true);
  window.addEventListener('click', () => void (writing = false), true);
  return (failedAt) => writing || performance.now() - failedAt > 10_000;
}
