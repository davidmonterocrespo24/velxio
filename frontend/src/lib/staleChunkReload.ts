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

/**
 * `path`: a page of this build that everybody may see.
 * `inUse`: whether the person has something in this page that a reload takes away.
 */
export function reloadOnStaleChunk(path: string, inUse: () => boolean = () => false): void {
  // Written by a script of index.html, which is there before this code.
  const leftAt = () => (window as { velxioLeftAt?: number }).velxioLeftAt ?? -Infinity;
  const stays = () => performance.now() - leftAt() > ON_THE_WAY_MS && !inUse();

  let asking = false;
  window.addEventListener('vite:preloadError', async () => {
    if (asking || justReloaded()) return;
    asking = true;
    for (const wait of ASK_AFTER_MS) {
      await new Promise((done) => setTimeout(done, wait));
      if (!stays()) break;
      if (!(await answers(path))) continue;
      if (!stays()) break;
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
