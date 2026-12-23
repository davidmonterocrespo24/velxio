/**
 * "Start something new": a page that sends the person to the editor to begin a
 * project asks here, and the editor opens the New project window as it comes
 * up (EditorPage). By itself the editor does so once per page load and only on
 * the starter circuit, so whoever had opened a project before came to an empty
 * canvas with no board and no window to choose one.
 */
let asked = false;

export function requestNewProject(): void {
  asked = true;
}

/** Whether it was asked for since the last time: an editor opened later is not for that. */
export function takeNewProjectRequest(): boolean {
  const was = asked;
  asked = false;
  return was;
}
