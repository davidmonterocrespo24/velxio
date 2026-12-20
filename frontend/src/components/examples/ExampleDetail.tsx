/**
 * The page of one gallery example, drawn from what it says
 * (utils/exampleView.ts): what the example does, what it is made of, the button
 * that opens it in the simulator and the next ones.
 *
 * pages/ExampleDetailPage.tsx shows it in the app. The build renders every one
 * of these pages to a static file (scripts/prerender-seo.mjs), so nothing here
 * may touch the browser while rendering.
 *
 * Laid out on black whatever the reader's theme, like the site's landing
 * pages: the picture big at the top in a frame, then what the example is,
 * then what it is made of. An extension can fill the frame, add something
 * under the description and put a footer (lib/examplePageSlots.ts).
 */
import React from 'react';
import { Link } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import { useLocalizedHref } from '../../i18n/useLocalizedNavigate';
import { useExamplePageSlots } from '../../lib/examplePageSlots';
import type { ExampleCard, ExampleView } from '../../utils/exampleView';
import { AppHeader } from '../layout/AppHeader';
import { ExampleLink } from './ExampleLink';
import { ExamplePicture } from './ExamplePicture';
import './ExampleDetail.css';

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
export const ExamplePageFrame: React.FC<{ children?: React.ReactNode }> = ({ children }) => {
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

/** A play triangle, for the buttons that start something. */
const PlayIcon: React.FC = () => (
  <svg viewBox="0 0 24 24" width="16" height="16" aria-hidden="true" focusable="false">
    <path d="M8 5.5v13l10.5-6.5z" fill="currentColor" />
  </svg>
);

const FILLS_ITS_FRAME: React.CSSProperties = { display: 'block', width: '100%', height: '100%', objectFit: 'cover' };

interface Props {
  view: ExampleView;
  /** What stands in for an example's picture that does not load (ExamplePicture), drawn for that width. */
  drawing?: (id: string, width: number) => React.ReactNode;
}

export const ExampleDetail: React.FC<Props> = ({ view, drawing }) => {
  const { t } = useTranslation();
  const localize = useLocalizedHref();
  const { media: Media, about: About } = useExamplePageSlots();
  const { board, parts, wires, source, libraries, related, boardPages } = view;
  const drawingOf = (card: ExampleCard, width: number) => drawing && (() => drawing(card.id, width));

  // The first thing on the page and its largest picture: asked for at once.
  const picture = (
    <ExamplePicture
      src={view.picture}
      alt={view.title}
      loading="eager"
      priority
      style={FILLS_ITS_FRAME}
      drawing={drawingOf(view, 1200)}
    />
  );

  return (
    <ExamplePageFrame>
      <main className="exd-main">
        <nav className="exd-breadcrumb" aria-label="Breadcrumb">
          <Link to={localize('/')}>Velxio</Link>
          {' / '}
          <Link to={localize('/examples/')}>{t('examples.detail.examples')}</Link>
          {' / '}
          <span>{view.title}</span>
        </nav>

        <article className="exd-card">
          <div className="exd-media">
            {Media ? (
              <SlotBoundary key={view.id} fallback={picture}>
                <Media example={view} picture={picture} />
              </SlotBoundary>
            ) : (
              picture
            )}
          </div>

          <div className="exd-badges">
            <span className="exd-badge exd-badge--category">{t(`examples.filters.category.${view.category}`)}</span>
            <span className={`exd-badge exd-badge--${view.difficulty}`}>
              {t(`examples.filters.difficulty.${view.difficulty}`)}
            </span>
            {board && <span className="exd-badge">{board}</span>}
          </div>

          <h1>{view.title}</h1>
          <p className="exd-description">{view.description}</p>

          {About && (
            <SlotBoundary key={`about-${view.id}`} fallback={null}>
              <About example={view} />
            </SlotBoundary>
          )}

          <div className="exd-cta">
            <Link to={localize(`/example/${view.id}`)} className="exd-open">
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

          {libraries.length > 0 && (
            <section className="exd-section">
              <h2>{t('examples.detail.libraries')}</h2>
              <ul className="exd-chips">
                {libraries.map((lib) => (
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
                {related.map((e) => (
                  <li key={e.id}>
                    <ExampleLink id={e.id} className="exd-related-card">
                      <span className="exd-related-thumb">
                        <ExamplePicture src={e.picture} alt="" style={FILLS_ITS_FRAME} drawing={drawingOf(e, 300)} />
                      </span>
                      <span className="exd-related-name">{e.name}</span>
                      <span className="exd-related-meta">
                        {e.board && <span>{e.board}</span>}
                        <span>{t(`examples.filters.difficulty.${e.difficulty}`)}</span>
                      </span>
                    </ExampleLink>
                  </li>
                ))}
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
      </main>
    </ExamplePageFrame>
  );
};
