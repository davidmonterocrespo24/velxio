/**
 * Every deploy renames the hashed chunks and the old ones are gone from the
 * image. A tab opened before the deploy fails its next lazy import with
 * "Failed to fetch dynamically imported module" (seen on the flash dialog's
 * Rp2WebFlasher chunk right after a deploy), and Vite raises
 * `vite:preloadError`. Loading the page again picks up the new index and its
 * chunk names.
 *
 * An import fails for other reasons too: the connection, and, in Safari and
 * Firefox, a click on a link while the import is on its way. A reload would then
 * take the place of the page the person asked for. So the server is asked first
 * whether it has another build.
 */
const RELOADED_AT = 'velxio-chunk-reload-at';

/** Whether the page was reloaded for this a moment ago. Once is enough: a chunk can be missing for good. */
function justReloaded(): boolean {
  try {
    return Date.now() - Number(sessionStorage.getItem(RELOADED_AT) || 0) < 60_000;
  } catch {
    return false; // storage blocked: no guard
  }
}

/**
 * Whether the server has another build than this page's: the file the page
 * starts from has another name there. Whatever the status is (a project nobody
 * else may see comes as a 404 with the app in it); an answer with no such file,
 * as while the server restarts, says nothing.
 */
async function hasNewerBuild(): Promise<boolean> {
  const here = Array.from(document.querySelectorAll('script[type="module"][src^="/"]'), (s) => s.getAttribute('src'));
  try {
    const answer = await fetch(window.location.pathname, { cache: 'no-store' });
    const page = new DOMParser().parseFromString(await answer.text(), 'text/html');
    const there = Array.from(page.querySelectorAll('script[type="module"][src^="/"]'), (s) => s.getAttribute('src'));
    return there.length > 0 && here.some((src) => !there.includes(src));
  } catch {
    return false;
  }
}

export function reloadOnStaleChunk(): void {
  let asking = false;
  window.addEventListener('vite:preloadError', async () => {
    if (asking || justReloaded()) return;
    asking = true;
    const newer = await hasNewerBuild();
    asking = false;
    if (!newer) return;
    try {
      sessionStorage.setItem(RELOADED_AT, String(Date.now()));
    } catch {
      /* storage blocked */
    }
    window.location.reload();
  });
}
