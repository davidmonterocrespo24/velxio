// @vitest-environment jsdom
/**
 * Another language of the page somebody is on: the same address under the other
 * language's prefix, query and fragment too. The query is the one in the address
 * bar. A page takes out of it what it has used (the plans page, the return from a
 * payment), the router does not see that, and the old one would have it used again.
 */
import { act, createElement as h } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { BrowserRouter } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import '../i18n';
import { LanguageSwitcher } from '../components/layout/LanguageSwitcher';

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

let host: HTMLDivElement;
let root: Root;

async function open(address: string): Promise<void> {
  window.history.replaceState(null, '', address);
  await act(async () => root.render(h(BrowserRouter, null, h(LanguageSwitcher))));
}
async function choose(language: string): Promise<void> {
  await act(async () => host.querySelector<HTMLElement>('.velxio-language-btn')!.click());
  await act(async () => host.querySelector<HTMLElement>(`.velxio-language-item[lang="${language}"]`)!.click());
}
const address = () => window.location.pathname + window.location.search + window.location.hash;

beforeEach(() => {
  host = document.body.appendChild(document.createElement('div'));
  root = createRoot(host);
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
});

describe('another language', () => {
  it('is the same address under its prefix, and back', async () => {
    await open('/examples?board=uno#list');
    await choose('es');
    expect(address()).toBe('/es/examples?board=uno#list');
    await choose('en');
    expect(address()).toBe('/examples?board=uno#list');
  });

  it('does not bring back what the page took out of its address', async () => {
    await open('/pricing?stripe=success&from=ci');
    window.history.replaceState(null, '', '/pricing?from=ci');
    await choose('de');
    expect(address()).toBe('/de/pricing?from=ci');
  });
});
