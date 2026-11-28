/**
 * FlashBoardSettings: the "what gets written" box of the Flash dialog, ESP32
 * boards only.
 *
 * Until 2026-11 the build settings of an ESP32 (flash size, flash mode and
 * speed, PSRAM, partitions) lived only in the board's context menu, under
 * Board Options. Whoever flashed from the toolbar or from the agent's card
 * never saw them, and a module that differs from what Velxio assumes (an
 * ESP32-S3 N16R8: 16 MB of flash, octal PSRAM) ran a firmware built for
 * another one: psramFound() false, a camera without its frame buffer. The
 * box shows what the build will REALLY use (effectiveBoardOptions, the same
 * merge the server makes), with:
 *
 *  - "Change", which opens the same Board Options on top of the dialog.
 *    Applying saves them on the board as the context menu does; the source
 *    fingerprint includes them, so the flash rebuilds before writing.
 *  - a suggestion banner when whoever opened the dialog proposed settings
 *    (the agent, from the module the user named). Nothing changes until the
 *    user picks "Use these"; "Keep current" dismisses it.
 *  - "Erase the whole flash first", where the flasher can do it (Web Serial
 *    ESP32). Per flash, not saved: it starts from the board's own "Erase
 *    flash on upload" option and does not rebuild anything.
 */
import { useMemo, useRef, useState, type CSSProperties } from 'react';
import { useTranslation } from 'react-i18next';
import type { BoardInstance } from '../../types/board';
import { useSimulatorStore } from '../../store/useSimulatorStore';
import type { ESP32BoardOptions } from '../../types/boardOptions';
import {
  PARTITION_SCHEME_SHORT,
  boardSupportsPsram,
  effectiveBoardOptions,
  implicitBoardOptions,
  sanitizeSuggestedOptions,
} from '../../types/boardOptions';
import { BoardOptionsModal } from './BoardOptionsModal';

/** The keys a suggestion may change, in the order the banner lists them. */
const SUGGESTION_KEYS = [
  'flashSize',
  'flashMode',
  'flashFreqMHz',
  'psram',
  'partitionScheme',
  'cpuFreqMHz',
] as const;
type SuggestionKey = (typeof SUGGESTION_KEYS)[number];

type T = (key: string, values?: Record<string, unknown>) => string;

function formatPsram(t: T, psram: ESP32BoardOptions['psram']): string {
  if (psram === 'opi') return t('editor.flash.settings.psramOpi');
  if (psram === 'enabled') return t('editor.flash.settings.psramQuad');
  return t('editor.flash.settings.psramNone');
}

function formatValue(t: T, key: SuggestionKey, o: ESP32BoardOptions): string {
  switch (key) {
    case 'flashSize':
      return o.flashSize.replace('MB', ' MB');
    case 'flashMode':
      return o.flashMode.toUpperCase();
    case 'flashFreqMHz':
      return `${o.flashFreqMHz} MHz`;
    case 'psram':
      return formatPsram(t, o.psram);
    case 'partitionScheme':
      return PARTITION_SCHEME_SHORT[o.partitionScheme] ?? o.partitionScheme;
    case 'cpuFreqMHz':
      return `${o.cpuFreqMHz} MHz`;
  }
}

/** One line for the flash chip: "8 MB, QIO at 80 MHz". */
function formatFlash(t: T, o: ESP32BoardOptions): string {
  return t('editor.flash.settings.flashValue', {
    size: formatValue(t, 'flashSize', o),
    mode: formatValue(t, 'flashMode', o),
    freq: o.flashFreqMHz,
  });
}

interface Props {
  board: BoardInstance;
  /** The flasher of this route can erase the whole chip first (Web Serial ESP32). */
  canErase: boolean;
  eraseAll: boolean;
  onEraseChange: (next: boolean) => void;
  /** Settings proposed by whoever opened the dialog; null when nobody did. */
  suggestion: Partial<ESP32BoardOptions> | null;
  /** Who proposed them: 'agent' names the agent in the banner. */
  suggestionSource?: string;
  /** Layer of the Board Options dialog: above the Flash dialog. */
  optionsZIndex: number;
}

export const FlashBoardSettings = ({
  board,
  canErase,
  eraseAll,
  onEraseChange,
  suggestion,
  suggestionSource,
  optionsZIndex,
}: Props) => {
  const { t } = useTranslation();
  const [optionsOpen, setOptionsOpen] = useState(false);
  // The proposal the user answered ("Use these" or "Keep current"). A new
  // one (the dialog asked again with other settings) is shown again.
  const [answered, setAnswered] = useState<Partial<ESP32BoardOptions> | null>(null);
  // Set once the user changed the settings from this dialog: says, next to
  // the box, that the flash rebuilds with them.
  const [changed, setChanged] = useState(false);
  const changeRef = useRef<HTMLButtonElement | null>(null);

  const effective = useMemo(
    () => effectiveBoardOptions(board.boardKind, board.boardOptions),
    [board.boardKind, board.boardOptions],
  );
  const saved = !!board.boardOptions;
  const showPsram = boardSupportsPsram(board.boardKind);

  // What the suggestion would change, key by key; empty = nothing to offer.
  const proposed = useMemo(
    () => sanitizeSuggestedOptions(board.boardKind, suggestion),
    [board.boardKind, suggestion],
  );
  const diff = useMemo(
    () =>
      SUGGESTION_KEYS.filter(
        (k) => proposed[k] !== undefined && String(proposed[k]) !== String(effective[k]),
      ),
    [proposed, effective],
  );
  const showSuggestion = answered !== suggestion && diff.length > 0;

  const save = (next: Partial<ESP32BoardOptions>) => {
    // Saved like the context menu's Board Options: on the board, with the
    // project. A partial set is fine (examples store one): the build fills
    // the rest from the server's defaults, as effectiveBoardOptions shows.
    useSimulatorStore
      .getState()
      .updateBoard(board.id, { boardOptions: next as ESP32BoardOptions });
    setChanged(true);
  };

  const applySuggestion = () => {
    const base = board.boardOptions ?? implicitBoardOptions(board.boardKind) ?? {};
    const picked: Partial<ESP32BoardOptions> = {};
    for (const k of diff) (picked as Record<string, unknown>)[k] = proposed[k];
    save({ ...base, ...picked });
    setAnswered(suggestion);
  };

  const closeOptions = () => {
    setOptionsOpen(false);
    // Back to where the user was, for the keyboard and screen readers.
    requestAnimationFrame(() => changeRef.current?.focus());
  };

  const fromAgent = suggestionSource === 'agent';

  return (
    <section aria-labelledby={`flash-settings-${board.id}`} style={boxStyle}>
      <div style={headStyle}>
        <div style={{ display: 'flex', flexDirection: 'column', gap: 2, minWidth: 0 }}>
          <span id={`flash-settings-${board.id}`} style={titleStyle}>
            {t('editor.flash.settings.title')}
          </span>
          <span style={sourceStyle}>
            {saved ? t('editor.flash.settings.sourceProject') : t('editor.flash.settings.sourceDefaults')}
          </span>
        </div>
        <button
          ref={changeRef}
          type="button"
          onClick={() => setOptionsOpen(true)}
          aria-haspopup="dialog"
          aria-label={t('editor.flash.settings.changeLabel')}
          style={changeBtnStyle}
        >
          {t('editor.flash.settings.change')}
        </button>
      </div>

      {showSuggestion && (
        <div role="status" style={suggestionStyle}>
          <div style={{ fontWeight: 600, color: 'var(--wb-13)' }}>
            {fromAgent
              ? t('editor.flash.settings.suggestionAgent')
              : t('editor.flash.settings.suggestion')}
          </div>
          <ul style={{ margin: '6px 0 0', paddingLeft: 18 }}>
            {diff.map((k) => (
              <li key={k}>
                {t(`editor.flash.settings.key.${k}`)}:{' '}
                <span style={{ color: 'var(--wb-10)' }}>{formatValue(t, k, effective)}</span>
                {' → '}
                <strong>{formatValue(t, k, { ...effective, ...proposed })}</strong>
              </li>
            ))}
          </ul>
          <div style={{ display: 'flex', gap: 10, marginTop: 8, alignItems: 'center', flexWrap: 'wrap' }}>
            <button type="button" onClick={applySuggestion} style={useBtnStyle}>
              {t('editor.flash.settings.useSuggestion')}
            </button>
            <button type="button" onClick={() => setAnswered(suggestion)} style={keepBtnStyle}>
              {t('editor.flash.settings.keepCurrent')}
            </button>
          </div>
        </div>
      )}

      <dl style={listStyle}>
        <dt style={dtStyle}>{t('editor.flash.settings.key.flash')}</dt>
        <dd style={ddStyle}>{formatFlash(t, effective)}</dd>
        {showPsram && (
          <>
            <dt style={dtStyle}>{t('editor.flash.settings.key.psram')}</dt>
            <dd style={ddStyle}>{formatPsram(t, effective.psram)}</dd>
          </>
        )}
        <dt style={dtStyle}>{t('editor.flash.settings.key.partitionScheme')}</dt>
        <dd style={ddStyle}>{formatValue(t, 'partitionScheme', effective)}</dd>
      </dl>

      {changed && (
        <p role="status" style={changedStyle}>
          {t('editor.flash.settings.rebuild')}
        </p>
      )}

      {canErase && (
        <div style={{ marginTop: 10 }}>
          <label style={eraseLabelStyle}>
            <input
              type="checkbox"
              checked={eraseAll}
              onChange={(e) => onEraseChange(e.target.checked)}
              aria-describedby={`flash-erase-hint-${board.id}`}
              style={{ margin: 0 }}
            />
            {t('editor.flash.settings.erase')}
          </label>
          <p id={`flash-erase-hint-${board.id}`} style={hintStyle}>
            {t('editor.flash.settings.eraseHint')}
          </p>
        </div>
      )}

      {optionsOpen && (
        <BoardOptionsModal
          isOpen={true}
          boardId={board.id}
          boardName={board.name}
          boardKind={board.boardKind}
          currentOptions={board.boardOptions}
          spiffsFiles={board.spiffsFiles ?? []}
          zIndex={optionsZIndex}
          onClose={closeOptions}
          onApply={(opts) => save(opts)}
          onSpiffsChange={(files) =>
            useSimulatorStore.getState().updateBoard(board.id, { spiffsFiles: files })
          }
        />
      )}
    </section>
  );
};

const boxStyle: CSSProperties = {
  background: 'var(--wb-3)',
  border: '1px solid var(--wb-6)',
  borderRadius: 4,
  padding: 12,
  marginBottom: 12,
  fontSize: 12,
};

const headStyle: CSSProperties = {
  display: 'flex',
  justifyContent: 'space-between',
  alignItems: 'flex-start',
  gap: 12,
};

const titleStyle: CSSProperties = { color: 'var(--wb-12)', fontSize: 12, fontWeight: 600 };

const sourceStyle: CSSProperties = { color: 'var(--wb-9)', fontSize: 11 };

const changeBtnStyle: CSSProperties = {
  background: 'transparent',
  border: '1px solid var(--wb-7)',
  color: 'var(--wb-12)',
  borderRadius: 4,
  padding: '4px 10px',
  fontSize: 12,
  cursor: 'pointer',
  flexShrink: 0,
  fontFamily: 'inherit',
};

const listStyle: CSSProperties = {
  display: 'grid',
  gridTemplateColumns: 'max-content 1fr',
  columnGap: 14,
  rowGap: 4,
  margin: '10px 0 0',
};

const dtStyle: CSSProperties = { color: 'var(--wb-9)', margin: 0 };

const ddStyle: CSSProperties = {
  color: 'var(--wb-12)',
  margin: 0,
  fontVariantNumeric: 'tabular-nums',
};

const suggestionStyle: CSSProperties = {
  marginTop: 10,
  padding: 10,
  borderRadius: 4,
  background: 'var(--color-accent-soft)',
  border: '1px solid var(--color-accent-border)',
  color: 'var(--wb-12)',
  lineHeight: 1.5,
};

const useBtnStyle: CSSProperties = {
  background: 'var(--color-action-primary)',
  border: 'none',
  color: 'var(--color-action-primary-fg)',
  borderRadius: 4,
  padding: '5px 12px',
  fontSize: 12,
  fontWeight: 600,
  cursor: 'pointer',
  fontFamily: 'inherit',
};

const keepBtnStyle: CSSProperties = {
  background: 'transparent',
  border: 'none',
  color: 'var(--wb-11)',
  padding: 0,
  fontSize: 12,
  textDecoration: 'underline',
  cursor: 'pointer',
  fontFamily: 'inherit',
};

const changedStyle: CSSProperties = {
  margin: '10px 0 0',
  color: 'var(--color-feedback-success)',
  lineHeight: 1.45,
};

const eraseLabelStyle: CSSProperties = {
  display: 'flex',
  alignItems: 'center',
  gap: 8,
  color: 'var(--wb-12)',
  cursor: 'pointer',
};

const hintStyle: CSSProperties = {
  margin: '4px 0 0 22px',
  color: 'var(--wb-9)',
  lineHeight: 1.45,
};
