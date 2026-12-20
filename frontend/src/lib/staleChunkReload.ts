/**
 * Every deploy renames the hashed chunks and the old ones are gone from the
 * image. A tab opened before the deploy fails its next lazy import with
 * "Failed to fetch dynamically imported module" (seen on the flash dialog's
 * Rp2WebFlasher chunk right after a deploy), and Vite raises
 * `vite:preloadError`. Loading the page again picks up the new index and its
 * chunk names.
 *
 * An import fails for two other reasons. The connection went for a moment: what
 * the chunk brings is missing until the page is loaded again. Or, in Safari and
 * Firefox, the person clicked on a link while the import was on its way: loading
 * this page again would take the place of the one they asked for. So the server is
 * asked first whether it has another build. If not, the page waits: one that was
 * being left is gone by then.
 */
const RELOADED_AT = 'velxio-chunk-reload-at';
const TIME_TO_LEAVE_MS = 5_000;

/** Whether the page was reloaded for this a moment ago. Once is enough: a chunk can be missing for good. */
function justReloaded(): boolean {
  try {
    return Date.now() - Number(sessionStorage.getItem(RELOADED_AT) || 0) < 60_000;
  } catch {
    return false; // storage blocked: no guard
  }
}

/** The files a page starts from, which each build names anew. Not a script some extension of the browser put there. */
const startFiles = (page: Document): Array<string | null> =>
  Array.from(page.querySelectorAll('script[type="module"][src^="/"]'), (s) => s.getAttribute('src'));

/**
 * The same for the page the server has at `path`, whatever its status is (a
 * project nobody else may see comes as a 404 with the app in it). None when the
 * server does not answer, or is restarting and answers something else.
 */
async function startFilesAt(path: string): Promise<Array<string | null>> {
  try {
    const answer = await fetch(path, { cache: 'no-store' });
    return startFiles(new DOMParser().parseFromString(await answer.text(), 'text/html'));
  } catch {
    return [];
  }
}

/** `path`: a page that starts from the same files as this one. */
export function reloadOnStaleChunk(path: string): void {
  let asking = false;
  window.addEventListener('vite:preloadError', async () => {
    if (asking || justReloaded()) return;
    asking = true;
    const here = startFiles(document);
    let there = await startFilesAt(path);
    const newer = there.length > 0 && here.some((src) => !there.includes(src));
    if (!newer) {
      await new Promise((done) => setTimeout(done, TIME_TO_LEAVE_MS));
      there = await startFilesAt(path);
    }
    asking = false;
    // With no answer the reload would put the browser's error in place of the page.
    if (there.length === 0) return;
    try {
      sessionStorage.setItem(RELOADED_AT, String(Date.now()));
    } catch {
      /* storage blocked */
    }
    window.location.reload();
  });
}
