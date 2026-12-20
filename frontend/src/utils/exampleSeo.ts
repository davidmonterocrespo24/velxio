/**
 * The <title>, the meta description and the structured data of an example's
 * page, written once for the page itself (pages/ExampleDetailPage.tsx) and the
 * static file the build makes of it (entry-server.tsx).
 *
 * A title says what the example is and the board it runs on, in the words
 * people search with ("OLED display ... simulator"). What is repeated across
 * pages stays short, and goes first when the title is long: a search engine
 * cuts the end of a long title, and replaces one that reads like a template.
 */
import type { ExampleProject } from '../data/examples';
import { boardKindLabel, exampleBoardKinds, exampleBoardLabel } from './exampleFacts';
import type { ExampleCard } from './exampleView';

const DOMAIN = 'https://velxio.dev';
const SITE = ' | Velxio';
/** What fits in a result before it is cut, the site's name aside. */
const TITLE_MAX = 60;
const DESCRIPTION_MAX = 158;

/** "A — B" reads as "A: B" in a title, and only once. */
const tidy = (s: string): string => s.replace(/\s+—\s+/, ': ').replace(/\s+—\s+/g, ', ').replace(/\s+/g, ' ').trim();

const bare = (s: string): string => s.toLowerCase().replace(/[^a-z0-9]+/g, '');
const words = (s: string): string[] => s.toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);

/** Whether the title already names the board, by its full name or the words that tell it apart. */
function namesBoard(title: string, board: string): boolean {
  // "ESP32 DevKit V1" is the board an "ESP32 ..." title means; a "XIAO
  // ESP32C6" one names its board without the maker's spacing.
  const core = board.replace(/\b(devkit|dev kit|v\d|c v\d|arduino|raspberry pi|bbc|dfrobot|pimoroni|seeed)\b/gi, '');
  const t = bare(title);
  if (t.includes(bare(board)) || (bare(core).length >= 3 && t.includes(bare(core)))) return true;
  // "... with Raspberry Pi Pico 2 W": the same words, with others between.
  const inTitle = new Set(words(title));
  const coreWords = words(core);
  return coreWords.length > 1 && coreWords.every((w) => inTitle.has(w));
}

/** The example's name with its board: what its page's title and its links say. */
export function exampleName(example: ExampleProject): string {
  const title = tidy(example.title);
  const unnamed = exampleBoardKinds(example).map(boardKindLabel).filter((label) => !namesBoard(title, label));
  if (unnamed.length === 0) return title;
  // "micro:bit V2 on Maqueen Lite" is a board on a carrier: a title that names
  // the carrier needs only the board.
  const onCarrier = unnamed.length === 1 ? unnamed[0].split(' on ').filter((part) => !namesBoard(title, part)) : [];
  const board = onCarrier.length === 1 ? onCarrier[0] : exampleBoardLabel(example);
  // "[Pi + Arduino] Serial LED": the tag says in short what follows in full.
  return `${title.replace(/^\[[^\]]*\]\s*/, '')} on ${board}`;
}

export function exampleSeoTitle(example: ExampleProject): string {
  const name = exampleName(example);
  const kinds = exampleBoardLabel(example) ? [': simulator and code', ': simulator', ''] : [': circuit simulation', ''];
  const tail = kinds.find((k) => name.length + k.length <= TITLE_MAX) ?? '';
  return `${name}${/simulat/i.test(name) ? '' : tail}${SITE}`;
}

/** The first sentences of `s` that fit in `max` characters, or '' when not even a useful one does. */
function sentences(s: string, max: number): string {
  if (s.length <= max) return s;
  const head = s.slice(0, max + 1);
  const stop = Math.max(head.lastIndexOf('. '), head.lastIndexOf('! '), head.lastIndexOf('? '));
  return stop >= 40 ? head.slice(0, stop + 1) : '';
}

/**
 * What the example does, then what a visitor can do with it here. `free`: no
 * plan is needed to run it. A first sentence too long to leave room for the
 * invitation goes without it, and one too long for a result is cut at a word.
 */
export function exampleSeoDescription(example: ExampleProject, free = true): string {
  const text = example.description.replace(/\s+—\s+/g, ', ').replace(/\s+/g, ' ').trim();
  const s = /[.!?]$/.test(text) ? text : `${text}.`;
  const call = free ? ' Run it free in your browser.' : ' Run it in your browser.';
  const short = sentences(s, DESCRIPTION_MAX - call.length);
  if (short) return short + call;
  const alone = sentences(s, DESCRIPTION_MAX);
  if (alone) return alone;
  const head = s.slice(0, DESCRIPTION_MAX - 3);
  return `${head.slice(0, head.lastIndexOf(' ')).replace(/[,;:(]+$/, '')}...`;
}

/** The structured data of an example's page, which says what `description` says. */
export function exampleJsonLd({ id, name, board, difficulty, picture }: ExampleCard, description: string): object[] {
  const url = `${DOMAIN}/examples/${id}/`;
  return [
    {
      '@context': 'https://schema.org',
      '@type': 'LearningResource',
      name,
      description,
      url,
      image: `${DOMAIN}${picture}`,
      educationalLevel: difficulty,
      learningResourceType: 'Simulation',
      inLanguage: 'en',
      provider: { '@type': 'Organization', name: 'Velxio', url: `${DOMAIN}/` },
      ...(board ? { about: { '@type': 'Thing', name: board } } : {}),
    },
    {
      '@context': 'https://schema.org',
      '@type': 'BreadcrumbList',
      itemListElement: [
        { '@type': 'ListItem', position: 1, name: 'Velxio', item: `${DOMAIN}/` },
        { '@type': 'ListItem', position: 2, name: 'Examples', item: `${DOMAIN}/examples/` },
        { '@type': 'ListItem', position: 3, name, item: url },
      ],
    },
  ];
}
