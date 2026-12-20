/**
 * ExampleDetailPage: the page of one gallery example in the app.
 *
 * Route: /examples/:exampleId
 *
 * Finds the example, works out what its page says (utils/exampleView.ts) and
 * keeps that current while the rest of the app arrives. The page itself is
 * components/examples/ExampleDetail.tsx.
 */

import React, { useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { useParams, Link } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import {
  areProExamplesSettled,
  exampleProjects,
  getProExamplesVersion,
  subscribeProExamples,
  type ExampleProject,
} from '../data/examples';
import { CircuitPreview } from '../components/examples/CircuitPreview';
import { ExampleDetail, ExamplePageFrame } from '../components/examples/ExampleDetail';
import registry from '../services/ComponentRegistry';
import { useLocalizedHref } from '../i18n/useLocalizedNavigate';
import { useExamplePageSlots } from '../lib/examplePageSlots';
import { isProBoardKind } from '../lib/proBoardGate';
import { getProBoardsVersion, subscribeProBoards } from '../lib/proBoardRegistry';
import { exampleBoardKinds } from '../utils/exampleFacts';
import { exampleJsonLd, exampleSeoDescription, exampleSeoTitle } from '../utils/exampleSeo';
import { exampleView } from '../utils/exampleView';
import { useSEO } from '../utils/useSEO';

const DOMAIN = 'https://velxio.dev';

const NotFound: React.FC<{ id: string }> = ({ id }) => {
  const { t } = useTranslation();
  const localize = useLocalizedHref();
  useSEO({
    title: 'Example not found | Velxio',
    description: 'This example was not found.',
    url: `${DOMAIN}/examples/${id}`,
    noindex: true,
  });
  return (
    <ExamplePageFrame>
      <div className="exd-missing">
        <div className="exd-missing-code">404</div>
        <p>{t('examples.notFound', { id })}</p>
        <Link to={localize('/examples/')} className="exd-link-button">
          {t('examples.browseAll')}
        </Link>
      </div>
    </ExamplePageFrame>
  );
};

/** The circuit of an example, for a picture that did not load. One the example names itself has none. */
function drawingOf(id: string, width: number): React.ReactNode {
  const example = exampleProjects.find((e) => e.id === id);
  if (!example || example.thumbnail) return null;
  return (
    <CircuitPreview
      example={example}
      width={width}
      height={width * 0.6}
      background="var(--wb-0)"
      style={{ display: 'block', width: '100%', height: '100%' }}
    />
  );
}

const Detail: React.FC<{ example: ExampleProject }> = ({ example }) => {
  // The catalogue that names the parts arrives after the first render on a
  // direct link, and an overlay adds its own later, with its boards and what
  // it has to say of the example; the build has all of it from the start.
  useSyncExternalStore(registry.subscribe, registry.getVersion, registry.getVersion);
  useSyncExternalStore(subscribeProBoards, getProBoardsVersion, getProBoardsVersion);
  useExamplePageSlots();
  const [, setCatalogueReady] = useState(registry.isLoaded);
  useEffect(() => {
    let live = true;
    void registry.loadPromise.then(() => live && setCatalogueReady(true));
    return () => {
      live = false;
    };
  }, []);

  // A related example opens in the same page: from its top, not from where
  // the reader was in the last one.
  const shownId = useRef(example.id);
  useEffect(() => {
    if (shownId.current === example.id) return;
    shownId.current = example.id;
    window.scrollTo(0, 0);
  }, [example.id]);

  const view = exampleView(example);
  const free = !exampleBoardKinds(example).some(isProBoardKind);
  const description = exampleSeoDescription(example, free);
  useSEO({
    title: exampleSeoTitle(example),
    description,
    url: `${DOMAIN}/examples/${example.id}`,
    jsonLd: exampleJsonLd(view, description),
  });

  return <ExampleDetail view={view} drawing={drawingOf} />;
};

export const ExampleDetailPage: React.FC = () => {
  // Re-render when the pro overlay registers late examples (dynamic import).
  useSyncExternalStore(subscribeProExamples, getProExamplesVersion, getProExamplesVersion);
  const settled = useSyncExternalStore(subscribeProExamples, areProExamplesSettled, areProExamplesSettled);
  const { exampleId } = useParams<{ exampleId: string }>();

  const example = exampleId ? exampleProjects.find((e) => e.id === exampleId) : undefined;
  if (example) return <Detail example={example} />;
  if (settled) return <NotFound id={exampleId ?? ''} />;
  // "Not in the gallery" and "not in the gallery yet" are different answers
  // while the overlay is still loading (ExampleEditorPage does the same).
  return (
    <ExamplePageFrame>
      <main className="exd-main" />
    </ExamplePageFrame>
  );
};
