/**
 * The address of a workspace that is no saved project: the editor's, in the
 * person's language.
 *
 * A new project and an imported file take the place of what was open. While
 * the address stays that of the project open before, a reload brings that
 * project back over the new work, which is then gone. replaceState and not
 * pushState: a back entry at the old address would open the old project too.
 */
import { getLocaleFromPath, localizedPath } from '../i18n/path';

export function showEditorAddress(): void {
  const editorPath = localizedPath('/editor', getLocaleFromPath(window.location.pathname));
  if (window.location.pathname !== editorPath) {
    window.history.replaceState(null, '', editorPath);
  }
}
