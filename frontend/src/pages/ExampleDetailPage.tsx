/**
 * ExampleDetailPage: the page of one gallery example.
 *
 * Route: /examples/:exampleId
 *
 * Says what the example does and shows what it is made of (parts, wiring and
 * code, all read from the example itself), with the button that opens it in
 * the simulator and links to the next ones. The build renders every one of
 * these pages to a static file (scripts/prerender-seo.mjs), so nothing here
 * may touch the browser while rendering.
 *
 * Laid out on black whatever the reader's theme, like the site's landing
 * pages: the picture big at the top in a frame, then what the example is,
 * then what it is made of. An extension can fill the frame and add a footer
 * (lib/examplePageSlots.ts).
 */

import React, { useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { useParams, Link } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import {
  areProExamplesSettled,
  exampleProjects,
  getProExamplesVersion,
  subscribeProExamples,
  type ExampleProject,
} from '../data/examples';
import { AppHeader } from '../components/layout/AppHeader';
import { ExampleLink } from '../components/examples/ExampleLink';
import { ExampleThumbnail } from '../components/examples/ExampleThumbnail';
import registry from '../services/ComponentRegistry';
import { useLocalizedHref } from '../i18n/useLocalizedNavigate';
import { boardPageFor } from '../lib/boardPages';
import { useExamplePageSlots } from '../lib/examplePageSlots';
import { galleryExamples } from '../lib/galleryExampleFilter';
import { isProBoardKind } from '../lib/proBoardGate';
import {
  exampleBoardKinds,
  exampleBoardLabel,
  exampleConnections,
  exampleFiles,
  exampleParts,
  relatedExamples,
  type ExampleFile,
} from '../utils/exampleFacts';
import { exampleName, exampleSeoDescription, exampleSeoTitle } from '../utils/exampleSeo';
import { exampleThumbUrl } from '../utils/exampleThumbUrl';
import { useSEO } from '../utils/useSEO';
import './ExampleDetailPage.css';

const DOMAIN = 'https://velxio.dev';

/** Lines of source the page shows; the simulator has the rest. */
const CODE_LINES_MAX = 320;

/** What a reader means by the code of a project: not its 3D scene, its pictures or its data. */
const PROGRAM_FILE = /\.(ino|pde|c|cc|cpp|h|hpp|py|s|asm|rs)$/i;

/** The files to show, cut to CODE_LINES_MAX lines in all, and what was left out. */
function shownSource(files: ExampleFile[]): { shown: ExampleFile[]; moreLines: number; moreFiles: string[] } {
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

/**
 * An extension's fault in one of the page's places leaves there what the page
 * shows by itself (the picture, or nothing at the end): never a blank page.
 */
class SlotBoundary extends React.Component<
  { fallback: React.ReactNode; children: React.ReactNode },
  { failed: boolean }
> {
  state = { failed: false };

  static getDerivedStateFromError(): { failed: boolean } {
    return { failed: true };
  }

  componentDidCatch(error: unknown): void {
    console.error('[examples] an extension of the example page failed:', error);
  }

  render(): React.ReactNode {
    return this.state.failed ? this.props.fallback : this.props.children;
  }
}

/**
 * The page's frame: the dark ground (whatever the reader's theme, as on the
 * site's landing pages), the colour behind the top, the header, and what an
 * extension puts at the end.
 *
 * `velxio-dark-surface` is the class of a pinned-dark subtree (App.css): it
 * hides the header's theme switch, which here would set a preference the
 * page does not show.
 */
const PageFrame: React.FC<{ children?: React.ReactNode }> = ({ children }) => {
  const { footer: Footer } = useExamplePageSlots();
  return (
    <div className="exd-page velxio-dark-surface" data-theme="dark">
      <div className="exd-wash" aria-hidden="true" />
      <AppHeader />
      {children}
      {Footer && (
        <SlotBoundary fallback={null}>
          <Footer />
        </SlotBoundary>
      )}
    </div>
  );
};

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
    <PageFrame>
      <div className="exd-missing">
        <div className="exd-missing-code">404</div>
        <p>{t('examples.notFound', { id })}</p>
        <Link to={localize('/examples/')} className="exd-link-button">
          {t('examples.browseAll')}
        </Link>
      </div>
    </PageFrame>
  );
};

/** A play triangle, for the buttons that start something. */
const PlayIcon: React.FC = () => (
  <svg viewBox="0 0 24 24" width="16" height="16" aria-hidden="true" focusable="false">
    <path d="M8 5.5v13l10.5-6.5z" fill="currentColor" />
  </svg>
);

const Detail: React.FC<{ example: ExampleProject }> = ({ example }) => {
  const { t } = useTranslation();
  const localize = useLocalizedHref();
  const { media: Media } = useExamplePageSlots();

  // The catalogue that names the parts arrives after the first render on a
  // direct link, and an overlay adds its own later; the build has both from
  // the start.
  useSyncExternalStore(registry.subscribe, registry.getVersion, registry.getVersion);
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

  const kinds = exampleBoardKinds(example);
  const board = exampleBoardLabel(example);
  const free = !kinds.some(isProBoardKind);
  const description = exampleSeoDescription(example, free);
  useSEO({ title: exampleSeoTitle(example), description, url: `${DOMAIN}/examples/${example.id}` });

  const parts = exampleParts(example);
  const wires = exampleConnections(example);
  const source = useMemo(() => shownSource(exampleFiles(example)), [example]);
  const related = useMemo(() => relatedExamples(example, galleryExamples(exampleProjects)), [example]);
  const boardPages = kinds.map(boardPageFor).filter((p): p is NonNullable<typeof p> => p !== null);

  const name = exampleName(example);
  const jsonLd = [
    {
      '@context': 'https://schema.org',
      '@type': 'LearningResource',
      name,
      description,
      url: `${DOMAIN}/examples/${example.id}/`,
      image: `${DOMAIN}${example.thumbnail ?? exampleThumbUrl(example.id)}`,
      educationalLevel: example.difficulty,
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
        { '@type': 'ListItem', position: 3, name, item: `${DOMAIN}/examples/${example.id}/` },
      ],
    },
  ];

  // The first thing on the page and its largest picture: asked for at once.
  const picture = (
    <ExampleThumbnail
      example={example}
      width={1200}
      height={720}
      background="var(--wb-0)"
      loading="eager"
      priority
      style={{ display: 'block', width: '100%', height: '100%', objectFit: 'cover' }}
    />
  );

  return (
    <PageFrame>
      <main className="exd-main">
        <nav className="exd-breadcrumb" aria-label="Breadcrumb">
          <Link to={localize('/')}>Velxio</Link>
          {' / '}
          <Link to={localize('/examples/')}>{t('examples.detail.examples')}</Link>
          {' / '}
          <span>{example.title}</span>
        </nav>

        {/* An overlay may put its own section right after the description: keep
            the <h1> and the <p> that follows it as direct children. */}
        <article className="exd-card">
          <div className="exd-media">
            {Media ? (
              <SlotBoundary key={example.id} fallback={picture}>
                <Media example={example} picture={picture} />
              </SlotBoundary>
            ) : (
              picture
            )}
          </div>

          <div className="exd-badges">
            <span className="exd-badge exd-badge--category">{t(`examples.filters.category.${example.category}`)}</span>
            <span className={`exd-badge exd-badge--${example.difficulty}`}>
              {t(`examples.filters.difficulty.${example.difficulty}`)}
            </span>
            {board && <span className="exd-badge">{board}</span>}
          </div>

          <h1>{example.title}</h1>
          <p className="exd-description">{example.description}</p>

          <div className="exd-cta">
            <Link to={localize(`/example/${example.id}`)} className="exd-open">
              <PlayIcon />
              {t('examples.detail.open')}
            </Link>
            <span className="exd-note">{t('examples.detail.noInstall')}</span>
          </div>

          {parts.length > 0 && (
            <section className="exd-section">
              <h2>{t('examples.detail.parts')}</h2>
              <ul className="exd-chips exd-parts">
                {board && <li className="exd-chip exd-chip--board">{board}</li>}
                {parts.map((p) => (
                  <li key={p.name} className="exd-chip">
                    {p.name}
                    {p.count > 1 && <span className="exd-count"> x{p.count}</span>}
                  </li>
                ))}
              </ul>
            </section>
          )}

          {wires.length > 0 && (
            <section className="exd-section">
              <h2>{t('examples.detail.wiring')}</h2>
              <div className="exd-table-wrap">
                <table className="exd-wires">
                  <thead>
                    <tr>
                      <th>{t('examples.detail.from')}</th>
                      <th>{t('examples.detail.to')}</th>
                    </tr>
                  </thead>
                  <tbody>
                    {wires.map((w, i) => (
                      <tr key={i}>
                        <td>
                          {w.from.part} <code>{w.from.pin}</code>
                        </td>
                        <td>
                          {w.to.part} <code>{w.to.pin}</code>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </section>
          )}

          {source.shown.length > 0 && (
            <section className="exd-section">
              <h2>{t('examples.detail.code')}</h2>
              {source.shown.map((f, i) => (
                <div key={i} className="exd-source">
                  <h3 className="exd-file">
                    {f.name}
                    {f.board && <span className="exd-count"> ({f.board})</span>}
                  </h3>
                  <pre className="exd-code">
                    <code>{f.content}</code>
                  </pre>
                </div>
              ))}
              {source.moreLines > 0 && (
                <p className="exd-note">{t('examples.detail.moreLines', { count: source.moreLines })}</p>
              )}
              {source.moreFiles.length > 0 && (
                <p className="exd-note">
                  {t('examples.detail.moreFiles', { files: source.moreFiles.slice(0, 8).join(', ') })}
                </p>
              )}
            </section>
          )}

          {(example.libraries?.length ?? 0) > 0 && (
            <section className="exd-section">
              <h2>{t('examples.detail.libraries')}</h2>
              <ul className="exd-chips">
                {example.libraries!.map((lib) => (
                  <li key={lib} className="exd-chip exd-chip--mono">
                    {lib}
                  </li>
                ))}
              </ul>
              <p className="exd-note">{t('examples.detail.librariesNote')}</p>
            </section>
          )}

          {related.length > 0 && (
            <section className="exd-section">
              <h2>{t('examples.detail.related')}</h2>
              <ul className="exd-related">
                {related.map((e) => {
                  const relatedBoard = exampleBoardLabel(e);
                  return (
                    <li key={e.id}>
                      <ExampleLink id={e.id} className="exd-related-card">
                        <span className="exd-related-thumb">
                          <ExampleThumbnail
                            example={e}
                            alt=""
                            style={{ display: 'block', width: '100%', height: '100%', objectFit: 'cover' }}
                          />
                        </span>
                        <span className="exd-related-name">{exampleName(e)}</span>
                        <span className="exd-related-meta">
                          {relatedBoard && <span>{relatedBoard}</span>}
                          <span>{t(`examples.filters.difficulty.${e.difficulty}`)}</span>
                        </span>
                      </ExampleLink>
                    </li>
                  );
                })}
              </ul>
            </section>
          )}

          <p className="exd-more">
            {boardPages.map((p) => (
              <Link key={p.path} to={localize(p.path)}>
                {t('examples.detail.boardPage', { board: p.name })}
              </Link>
            ))}
            <Link to={localize('/examples/')}>{t('examples.browseAll')}</Link>
          </p>
        </article>

        <script
          type="application/ld+json"
          // "<" escaped: a title or description holding "</script>" would end the block.
          dangerouslySetInnerHTML={{ __html: JSON.stringify(jsonLd).replace(/</g, '\\u003c') }}
        />
      </main>
    </PageFrame>
  );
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
    <PageFrame>
      <main className="exd-main" />
    </PageFrame>
  );
};
