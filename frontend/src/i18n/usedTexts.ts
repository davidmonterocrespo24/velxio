/**
 * The texts one page asks for while it is rendered on the server.
 *
 * A page with an entry of its own (scripts/prerender-seo.mjs) is live as soon
 * as its code is in: it carries the few texts it shows, in its own language,
 * and waits for no language file. What it carries is what t() looked up and
 * found, where it found it: a text that fell back to English is under English,
 * and the browser finds it the same way.
 */
import { i18n } from './index';

/** language -> namespace -> the texts, nested as their files are. */
export type Texts = Record<string, Record<string, Record<string, unknown>>>;

interface Store {
  getResource: (lng: string, ns: string, key?: unknown, options?: unknown) => unknown;
}

function put(into: Record<string, unknown>, key: string, value: unknown): void {
  const steps = key.split('.');
  const last = steps.pop()!;
  let at = into;
  for (const step of steps) {
    if (typeof at[step] !== 'object' || at[step] === null) at[step] = {};
    at = at[step] as Record<string, unknown>;
  }
  at[last] = value;
}

/** From here on, until the function it returns is called: that one gives what was used. */
export function recordTexts(): () => Texts {
  const store = (i18n as unknown as { services: { resourceStore: Store } }).services.resourceStore;
  const original = store.getResource;
  const used: Texts = {};
  store.getResource = function (lng, ns, key, options) {
    const found = original.call(store, lng, ns, key, options);
    if (found !== undefined && typeof key === 'string') {
      // A copy: a list is kept whole, and its items, asked for one by one, are written into it.
      put(((used[lng] ??= {})[ns] ??= {}), key, JSON.parse(JSON.stringify(found)));
    }
    return found;
  };
  return () => {
    store.getResource = original;
    return used;
  };
}
