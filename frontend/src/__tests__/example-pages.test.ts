// @vitest-environment node
/**
 * The page of each gallery example (/examples/<id>): what it says is made from
 * the example, and the build writes it to a static file from the same
 * component. Rendered here to a string, as the prerender does.
 */
import { describe, expect, it, vi } from 'vitest';
import { createElement as h, type ReactNode } from 'react';
import { renderToString } from 'react-dom/server';
import { JSDOM } from 'jsdom';
import { MemoryRouter, Route, Routes } from 'react-router-dom';

// The app fetches its part catalogue as it loads: answer with the file itself.
await vi.hoisted(async () => {
  const { readFileSync } = await import('node:fs');
  const catalogue = readFileSync(new URL('../../public/components-metadata.json', import.meta.url), 'utf-8');
  globalThis.fetch = async () => new Response(catalogue);
});

import '../i18n';
import { exampleProjects, type ExampleProject } from '../data/examples';
import registry from '../services/ComponentRegistry';
import { installBoardPages } from '../lib/boardPages';
import { ExampleDetail } from '../components/examples/ExampleDetail';
import { installExamplePageSlots, type ExampleMediaProps, type ExamplePlaceProps } from '../lib/examplePageSlots';
import { ExampleDetailPage } from '../pages/ExampleDetailPage';
import { ExamplesStaticIndex } from '../pages/ExamplesStaticIndex';
import {
  exampleBoardKinds,
  exampleBoardLabel,
  exampleConnections,
  exampleFiles,
  exampleParts,
  relatedExamples,
} from '../utils/exampleFacts';
import { exampleJsonLd, exampleName, exampleSeoDescription, exampleSeoTitle } from '../utils/exampleSeo';
import { exampleView } from '../utils/exampleView';

await registry.loadPromise;

const byId = (id: string): ExampleProject => {
  const e = exampleProjects.find((x) => x.id === id);
  if (!e) throw new Error(`no example ${id}`);
  return e;
};

const at = (id: string, ...page: ReactNode[]): string =>
  renderToString(h(MemoryRouter, { initialEntries: [`/examples/${id}`] }, ...page));

const htmlOf = (id: string): string =>
  at(id, h(Routes, null, h(Route, { path: '/examples/:exampleId', element: h(ExampleDetailPage) })));

const pageOf = (id: string): Document => new JSDOM(htmlOf(id)).window.document;

const sample: ExampleProject = {
  id: 'sample',
  title: 'Two lamps — one button',
  description: 'Press the button. Both lamps light.',
  category: 'basics',
  difficulty: 'beginner',
  boardType: 'arduino-uno',
  code: 'void setup() {}\nvoid loop() {}\n',
  components: [
    { type: 'wokwi-arduino-uno', id: 'uno', x: 0, y: 0, properties: {} },
    { type: 'wokwi-led', id: 'led1', x: 0, y: 0, properties: {} },
    { type: 'wokwi-led', id: 'led2', x: 0, y: 0, properties: {} },
    { type: 'wokwi-pushbutton', id: 'btn', x: 0, y: 0, properties: {} },
  ],
  wires: [
    { id: 'w1', start: { componentId: 'arduino-uno', pinName: '13' }, end: { componentId: 'led1', pinName: 'A' }, color: 'red' },
    { id: 'w2', start: { componentId: 'btn', pinName: '1.l' }, end: { componentId: 'led2', pinName: 'A' }, color: 'red' },
  ],
} as unknown as ExampleProject;

describe('what an example is made of', () => {
  it('counts its parts by name and leaves the board out', () => {
    expect(exampleBoardLabel(sample)).toBe('Arduino Uno');
    expect(exampleParts(sample)).toEqual([
      { name: 'LED', count: 2 },
      { name: 'Pushbutton', count: 1 },
    ]);
  });

  it('names both ends of every wire, numbering parts that are alike', () => {
    expect(exampleConnections(sample)).toEqual([
      { from: { part: 'Arduino Uno', pin: '13' }, to: { part: 'LED 1', pin: 'A' } },
      { from: { part: 'Pushbutton', pin: '1.l' }, to: { part: 'LED 2', pin: 'A' } },
    ]);
  });

  it('says a bare circuit has no board, and shows no code for one', () => {
    const circuit = { ...sample, boardType: undefined, boardFilter: 'analog', code: '', components: sample.components.slice(1) };
    expect(exampleBoardKinds(circuit)).toEqual([]);
    expect(exampleFiles(circuit)).toEqual([]);
  });
});

describe('titles and descriptions', () => {
  it('names the board when the title does not, and says it is a simulator', () => {
    expect(exampleName(sample)).toBe('Two lamps: one button on Arduino Uno');
    expect(exampleSeoTitle(sample)).toBe('Two lamps: one button on Arduino Uno: simulator and code | Velxio');
  });

  it('does not repeat a board the title names already', () => {
    const named = { ...sample, title: 'Blink on an Arduino Uno' };
    expect(exampleName(named)).toBe('Blink on an Arduino Uno');
  });

  it('gives every example its own title, with no em dash and no cut word', () => {
    const titles = exampleProjects.map(exampleSeoTitle);
    const repeated = titles.filter((t, i) => titles.indexOf(t) !== i);
    expect(repeated).toEqual([]);
    expect(titles.filter((t) => /—|undefined|\s{2}/.test(t))).toEqual([]);
  });

  it('does not add a board whose words the title has', () => {
    const pico = { ...sample, boardType: 'pi-pico-w', title: 'Servo with a Raspberry Pi Pico 2 W' } as ExampleProject;
    expect(exampleName(pico)).toBe('Servo with a Raspberry Pi Pico 2 W');
    const two = { ...sample, title: '[Pi + Arduino] Serial LED', boards: [{ boardKind: 'raspberry-pi-3' }, { boardKind: 'arduino-uno' }] };
    expect(exampleName(two as unknown as ExampleProject)).toBe('Serial LED on Raspberry Pi 3B and Arduino Uno');
  });

  it('describes every example in what a result can show', () => {
    for (const e of exampleProjects) {
      const d = exampleSeoDescription(e);
      expect(d.length, e.id).toBeLessThanOrEqual(158);
      expect(d.length, e.id).toBeGreaterThan(50);
      expect(d, e.id).toMatch(/[.!?]$/);
      expect(d, e.id).not.toMatch(/—|\.\.\. Run it/);
    }
  });

  it('says what a visitor can do here when there is room, and promises no free run on a board that needs a plan', () => {
    expect(exampleSeoDescription(sample)).toBe('Press the button. Both lamps light. Run it free in your browser.');
    expect(exampleSeoDescription(sample, false)).toBe('Press the button. Both lamps light. Run it in your browser.');
    const first = `${'A lamp that fades '.repeat(8)}slowly.`;
    expect(first.length).toBeGreaterThan(130);
    expect(exampleSeoDescription({ ...sample, description: `${first} Another one.` })).toBe(first);
    const endless = exampleSeoDescription({ ...sample, description: 'A lamp that fades '.repeat(12) });
    expect(endless).toMatch(/^A lamp .* \w+\.\.\.$/);
    expect(endless.length).toBeLessThanOrEqual(158);
  });
});

describe('where to go next', () => {
  it('links every example from others, and never to itself', () => {
    const incoming = new Map(exampleProjects.map((e) => [e.id, 0]));
    for (const e of exampleProjects) {
      const related = relatedExamples(e, exampleProjects);
      expect(related.length, e.id).toBe(6);
      expect(new Set(related.map((r) => r.id)).size, e.id).toBe(6);
      expect(related.map((r) => r.id), e.id).not.toContain(e.id);
      for (const r of related) incoming.set(r.id, incoming.get(r.id)! + 1);
    }
    expect([...incoming].filter(([, n]) => n === 0).map(([id]) => id)).toEqual([]);
  });

  it('puts the same board and subject first', () => {
    const e = byId('esp32-oled-4pin-i2c');
    const first = relatedExamples(e, exampleProjects)[0];
    expect(exampleBoardKinds(first)).toEqual(['esp32']);
    expect(first.category).toBe(e.category);
  });
});

describe('the page', () => {
  it('shows the example, its parts, its wiring and its code', () => {
    const e = byId('esp32-oled-4pin-i2c');
    const doc = pageOf(e.id);
    expect(doc.querySelectorAll('h1').length).toBe(1);
    expect(doc.querySelector('h1')!.textContent).toBe(e.title);
    // An overlay puts its own section after this paragraph.
    expect(doc.querySelector('main > article > h1 + p')!.textContent).toBe(e.description);
    const text = doc.querySelector('article')!.textContent!;
    for (const part of exampleParts(e)) expect(text).toContain(part.name);
    expect(doc.querySelectorAll('tbody tr').length).toBe(e.wires.length);
    expect(doc.querySelector('pre')!.textContent).toBe(exampleFiles(e)[0].content.trimEnd());
    const links = [...doc.querySelectorAll('a')].map((a) => a.getAttribute('href'));
    expect(links).toContain(`/example/${e.id}`);
    expect(links).toContain('/examples/');
    expect(links.filter((h) => /^\/examples\/[^/]+\/$/.test(h!)).length).toBe(6);
  });

  it('cuts a long program and says how much is left', () => {
    const long = exampleProjects.find((e) => exampleFiles(e).some((f) => f.content.trimEnd().split('\n').length > 320));
    expect(long, 'an example with a long program').toBeDefined();
    const doc = pageOf(long!.id);
    const lines = [...doc.querySelectorAll('pre')].reduce((n, p) => n + p.textContent!.split('\n').length, 0);
    expect(lines).toBe(320);
    expect(doc.querySelector('article')!.textContent).toMatch(/more line|More files in this project/);
  });

  it('names the files that are not code instead of printing them', () => {
    const robot = {
      ...sample,
      id: 'robot-with-a-scene',
      boards: [
        {
          boardKind: 'arduino-uno',
          files: [
            { name: 'main.py', content: 'print("go")' },
            { name: 'world.html', content: '<html>a long scene</html>' },
          ],
        },
      ],
    } as unknown as ExampleProject;
    exampleProjects.push(robot);
    try {
      const doc = pageOf(robot.id);
      expect([...doc.querySelectorAll('pre')].map((p) => p.textContent)).toEqual(['print("go")']);
      expect(doc.querySelector('article')!.textContent).toContain('More files in this project: world.html');
    } finally {
      exampleProjects.pop();
    }
  });

  it('has structured data that names the page, its picture and its path', () => {
    const [resource, path] = exampleJsonLd(exampleView(byId('blink-led')), 'What it does.') as Array<Record<string, any>>;
    expect(resource).toMatchObject({
      '@type': 'LearningResource',
      name: 'Blink LED on Arduino Uno',
      description: 'What it does.',
      url: 'https://velxio.dev/examples/blink-led/',
      about: { name: 'Arduino Uno' },
    });
    expect(resource.image).toMatch(/^https:\/\/velxio\.dev\/examples-thumbs\/blink-led\.webp/);
    expect(path['@type']).toBe('BreadcrumbList');
    expect(path.itemListElement.map((i: { item: string }) => i.item)).toEqual([
      'https://velxio.dev/',
      'https://velxio.dev/examples/',
      'https://velxio.dev/examples/blink-led/',
    ]);
  });

  it('is drawn from plain data alone: what the build writes next to a page brings the same page', () => {
    for (const { id } of exampleProjects) {
      const view = JSON.parse(JSON.stringify(exampleView(byId(id))));
      // Not toBe(): the two pages printed whole would hide which example it is.
      expect(at(id, h(ExampleDetail, { view })) === htmlOf(id), id).toBe(true);
    }
  });

  it('links to the page about its board when the build has one', () => {
    const link = () => [...pageOf('blink-led').querySelectorAll('a')].find((a) => a.getAttribute('href') === '/uno-page/');
    expect(link()).toBeUndefined();
    installBoardPages((kind) => (kind === 'arduino-uno' ? { path: '/uno-page/', name: 'Arduino Uno' } : null));
    try {
      expect(link()?.textContent).toContain('Arduino Uno');
    } finally {
      installBoardPages(null);
    }
  });
});

describe('the layout', () => {
  it('is drawn on the dark ground whatever the theme, the picture first and big', () => {
    const e = byId('esp32-oled-4pin-i2c');
    const doc = pageOf(e.id);
    expect(doc.querySelector('.exd-page')!.getAttribute('data-theme')).toBe('dark');
    // A pinned-dark subtree: App.css hides the header's theme switch in it,
    // which here would only change the scrollbar.
    expect(doc.querySelector('.exd-page')!.classList.contains('velxio-dark-surface')).toBe(true);
    expect(doc.querySelector('.velxio-dark-surface .header-theme-toggle'), 'the switch the rule hides').not.toBeNull();
    // The frame is the article's first child, ahead of the title.
    const article = doc.querySelector('main > article')!;
    expect(article.firstElementChild!.className).toBe('exd-media');
    const img = article.querySelector('.exd-media > img')!;
    expect(img.getAttribute('alt')).toBe(e.title);
    expect(img.getAttribute('src')).toMatch(new RegExp(`^/examples-thumbs/${e.id}\\.webp`));
    expect(img.getAttribute('loading')).toBe('eager');
    expect(img.getAttribute('fetchpriority') ?? img.getAttribute('fetchPriority')).toBe('high');
  });

  it('lists the parts as chips, the board first', () => {
    const e = byId('esp32-oled-4pin-i2c');
    const chips = [...pageOf(e.id).querySelectorAll('ul.exd-parts > li')].map((li) => li.textContent);
    expect(chips[0]).toBe(exampleBoardLabel(e));
    expect(chips.length).toBe(exampleParts(e).length + 1);
  });

  it('shows the examples to look at next as cards with their picture', () => {
    const e = byId('esp32-oled-4pin-i2c');
    const cards = [...pageOf(e.id).querySelectorAll('.exd-related a')];
    const related = relatedExamples(e, exampleProjects);
    expect(cards.length).toBe(related.length);
    cards.forEach((card, i) => {
      expect(card.getAttribute('href')).toBe(`/examples/${related[i].id}/`);
      expect(card.textContent).toContain(exampleName(related[i]));
      // The card's text names it: the picture is not read out twice.
      const img = card.querySelector('img')!;
      expect(img.getAttribute('alt')).toBe('');
      expect(img.getAttribute('loading')).toBe('lazy');
    });
  });
});

describe('what an extension adds to the page', () => {
  const Media = ({ example, picture }: ExampleMediaProps) =>
    h('div', { className: 'ext-media', 'data-for': example.id }, picture, h('button', { type: 'button' }, 'Run it here'));
  const About = ({ example }: ExamplePlaceProps) =>
    h('section', { className: 'ext-about' }, (example.extension as { video: string }).video);
  const Footer = () => h('footer', { className: 'ext-footer' }, 'The site footer');

  it('shows only the picture and ends after its links when nothing is installed', () => {
    const doc = pageOf('blink-led');
    expect(doc.querySelector('.exd-media > img') !== null).toBe(true);
    expect(doc.querySelector('footer') === null).toBe(true);
  });

  it('puts the media in the frame and the footer under the page, in the static page too', () => {
    installExamplePageSlots({ media: Media, footer: Footer });
    try {
      const doc = pageOf('blink-led');
      const media = doc.querySelector('.exd-media > .ext-media')!;
      expect(media.getAttribute('data-for')).toBe('blink-led');
      // It was given the page's own picture to keep.
      expect(media.querySelector('img')!.getAttribute('alt')).toBe(byId('blink-led').title);
      expect(media.textContent).toBe('Run it here');
      // The footer closes the page, after the main content.
      const footer = doc.querySelector('.exd-page > footer.ext-footer')!;
      expect(footer.textContent).toBe('The site footer');
      expect(footer.previousElementSibling!.tagName).toBe('MAIN');
      // Everything else is where it was: an overlay still finds the description.
      expect(doc.querySelector('main > article > h1 + p')!.textContent).toBe(byId('blink-led').description);
      // A page that does not exist (yet) ends the same way.
      expect(pageOf('no-such-example').querySelector('.exd-page > footer.ext-footer') !== null).toBe(true);
    } finally {
      installExamplePageSlots(null);
    }
    expect(pageOf('blink-led').querySelector('.ext-media') === null).toBe(true);
  });

  it('puts what it has to say between the description and the button, and knows the project for it', () => {
    installExamplePageSlots({
      describe: (example) => ({ video: `A video of ${example.id}, ${example.components.length} parts` }),
      about: About,
    });
    try {
      const about = pageOf('blink-led').querySelector('.ext-about')!;
      expect(about.textContent).toBe(`A video of blink-led, ${byId('blink-led').components.length} parts`);
      expect(about.previousElementSibling!.className).toBe('exd-description');
      expect(about.nextElementSibling!.className).toBe('exd-cta');
    } finally {
      installExamplePageSlots(null);
    }
  });

  it('keeps the page when it cannot say anything about the example', () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    installExamplePageSlots({
      describe: () => {
        throw new Error('no such thing');
      },
      media: Media,
    });
    try {
      const doc = pageOf('blink-led');
      expect(doc.querySelector('h1')!.textContent).toBe(byId('blink-led').title);
      expect(doc.querySelector('.ext-media') !== null).toBe(true);
      expect(error).toHaveBeenCalled();
    } finally {
      installExamplePageSlots(null);
      error.mockRestore();
    }
  });
});

describe('the static gallery', () => {
  it('links to the page of every example, under its board', () => {
    const doc = new JSDOM(
      renderToString(
        h(MemoryRouter, { initialEntries: ['/examples'] }, h(ExamplesStaticIndex)),
      ),
    ).window.document;
    expect(doc.querySelectorAll('h1').length).toBe(1);
    const links = [...doc.querySelectorAll('main li a')].map((a) => a.getAttribute('href'));
    expect(new Set(links)).toEqual(new Set(exampleProjects.map((e) => `/examples/${e.id}/`)));
    expect(links.length).toBe(exampleProjects.length);
    expect([...doc.querySelectorAll('h2')].map((h) => h.textContent!.replace(/ \(\d+\)$/, ''))).toContain('Arduino Uno');
  });
});
