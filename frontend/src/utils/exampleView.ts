/**
 * What the page of an example says (/examples/<id>), worked out from the
 * example: every name looked up, the code cut to what the page shows. It is
 * plain data and all that the page is drawn from
 * (components/examples/ExampleDetail.tsx), so a page the build wrote can come
 * alive with it alone, without the gallery's sources or the part catalogue.
 */
import { exampleProjects, type ExampleProject } from '../data/examples';
import { boardPageFor, type BoardPage } from '../lib/boardPages';
import { exampleExtension } from '../lib/examplePageSlots';
import { galleryExamples } from '../lib/galleryExampleFilter';
import {
  exampleBoardKinds,
  exampleBoardLabel,
  exampleConnections,
  exampleFiles,
  exampleParts,
  relatedExamples,
  type ExampleConnection,
  type ExampleFile,
  type ExamplePart,
} from './exampleFacts';
import { exampleName } from './exampleSeo';
import { examplePicture } from './exampleThumbUrl';

/** An example as a card shows it. */
export interface ExampleCard {
  id: string;
  /** Its title and its board: what the links to it say. */
  name: string;
  /** Its board in words, or '' for a bare circuit. */
  board: string;
  difficulty: ExampleProject['difficulty'];
  picture: string;
}

export interface ExampleView extends ExampleCard {
  title: string;
  description: string;
  category: ExampleProject['category'];
  parts: ExamplePart[];
  wires: ExampleConnection[];
  source: ExampleSource;
  libraries: string[];
  related: ExampleCard[];
  /** The pages about its boards, where the build has them. */
  boardPages: BoardPage[];
  /** What an extension's places on the page need to know (lib/examplePageSlots.ts). */
  extension: unknown;
}

/** The code of an example, as much of it as its page shows, and what it leaves out. */
export interface ExampleSource {
  shown: ExampleFile[];
  moreLines: number;
  moreFiles: string[];
}

/** Lines of source the page shows; the simulator has the rest. */
const CODE_LINES_MAX = 320;

/** What a reader means by the code of a project: not its 3D scene, its pictures or its data. */
const PROGRAM_FILE = /\.(ino|pde|c|cc|cpp|h|hpp|py|s|asm|rs)$/i;

/** The files to show, cut to CODE_LINES_MAX lines in all, and what was left out. */
function shownSource(files: ExampleFile[]): ExampleSource {
  const shown: ExampleFile[] = [];
  const moreFiles: string[] = [];
  let left = CODE_LINES_MAX;
  let moreLines = 0;
  for (const f of files) {
    if (left <= 0 || !PROGRAM_FILE.test(f.name)) {
      moreFiles.push(f.name);
      continue;
    }
    const lines = f.content.replace(/\s+$/, '').split('\n');
    shown.push({ ...f, content: lines.slice(0, left).join('\n') });
    moreLines += Math.max(0, lines.length - left);
    left -= lines.length;
  }
  return { shown, moreLines, moreFiles };
}

const cardOf = (example: ExampleProject): ExampleCard => ({
  id: example.id,
  name: exampleName(example),
  board: exampleBoardLabel(example),
  difficulty: example.difficulty,
  picture: examplePicture(example),
});

export function exampleView(example: ExampleProject): ExampleView {
  return {
    ...cardOf(example),
    title: example.title,
    description: example.description,
    category: example.category,
    parts: exampleParts(example),
    wires: exampleConnections(example),
    source: shownSource(exampleFiles(example)),
    libraries: example.libraries ?? [],
    related: relatedExamples(example, galleryExamples(exampleProjects)).map(cardOf),
    boardPages: exampleBoardKinds(example)
      .map(boardPageFor)
      .filter((p): p is BoardPage => p !== null),
    extension: exampleExtension(example),
  };
}
