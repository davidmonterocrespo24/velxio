/**
 * The examples gallery as the build writes it to the static /examples page:
 * every example the gallery lists, by board, each a link to its own page.
 *
 * The live gallery (ExamplesPage) replaces it when the app starts. It is a
 * list and not the gallery's own cards because this is what a crawler without
 * JavaScript reads and what every visitor downloads first: the cards came to
 * some 600 KB of markup for a third of the examples, and had no links in them.
 */
import React from 'react';
import { useTranslation } from 'react-i18next';
import { AppHeader } from '../components/layout/AppHeader';
import { ExampleLink } from '../components/examples/ExampleLink';
import { exampleProjects, type ExampleProject } from '../data/examples';
import { galleryExamples } from '../lib/galleryExampleFilter';
import { exampleBoardLabel } from '../utils/exampleFacts';

export const ExamplesStaticIndex: React.FC = () => {
  const { t } = useTranslation();
  const groups = new Map<string, ExampleProject[]>();
  for (const e of galleryExamples(exampleProjects)) {
    const board = exampleBoardLabel(e) || t('examples.filters.category.circuits');
    groups.set(board, [...(groups.get(board) ?? []), e]);
  }
  return (
    <div>
      <AppHeader />
      <main>
        <h1>{t('examples.heading')}</h1>
        <p>{t('examples.subtitle')}</p>
        {[...groups].map(([board, examples]) => (
          <section key={board}>
            <h2>
              {board} ({examples.length})
            </h2>
            <ul>
              {examples.map((e) => (
                <li key={e.id}>
                  <ExampleLink id={e.id}>{e.title}</ExampleLink>
                </li>
              ))}
            </ul>
          </section>
        ))}
      </main>
    </div>
  );
};
