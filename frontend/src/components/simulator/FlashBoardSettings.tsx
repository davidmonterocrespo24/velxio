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
 *    fingerprint includes them (and the SPIFFS files), so the flash rebuilds
 *    before writing.
 *  - a proposal banner when whoever opened the dialog proposed settings (the
 *    agent, from the module the user named). Nothing changes until the user
 *    picks "Use these"; "Keep current" dismisses it.
 *  - "Erase the whole flash first", where the flasher can do it (Web Serial
 *    ESP32). Per flash, not saved: it starts from the board's own "Erase
 *    flash on upload" option, follows it when Board Options changes it, and
 *    does not rebuild anything.
 *
 * The box unmounts while the dialog compiles and flashes, so what must
 * outlive that (the proposal answered, the settings changed) is the
 * dialog's state, handed in.
 */
import { useMemo, useRef, useState, type CSSProperties } from 'react';
import { useTranslation } from 'react-i18next';
import type { BoardInstance } from '../../types/board';
import { useSimulatorStore } from '../../store/useSimulatorStore';
import type { ESP32BoardOptions } from '../../types/boardOptions';
import {
  PARTITION_SCHEME_LAYOUT,
  boardSupportsPsram,
  effectiveBoardOptions,
  formatFlashBytes,
  implicitBoardOptions,
  sanitizeSuggestedOptions,
} from '../../types/boardOptions';
import { BoardOptionsModal } from './BoardOptionsModal';

/** The keys a proposal may change, in the order the banner lists them. */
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

/** "3 MB for the program, 896 KB SPIFFS for files", from the real table. */
function formatPartitions(t: T, scheme: ESP32BoardOptions['partitionScheme']): string {
  const layout = PARTITION_SCHEME_LAYOUT[scheme];
  if (!layout) return scheme;
  const app = t(layout.ota ? 'editor.flash.settings.partition.appOta' : 'editor.flash.settings.partition.app', {
    size: formatFlashBytes(layout.appBytes),
  });
  const files = layout.fsType
    ? t('editor.flash.settings.partition.files', {
        size: formatFlashBytes(layout.fsBytes),
        type: layout.fsType,
      })
    : t('editor.flash.settings.partition.noFiles');
  return `${app}, ${files}`;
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
      return formatPartitions(t, o.partitionScheme);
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
  /** The proposal the user already answered (the dialog's state). */
  answered: Partial<ESP32BoardOptions> | null;
  onAnswer: (proposal: Partial<ESP32BoardOptions> | null) => void;
  /** The settings were changed from this dialog (the dialog's state). */
  changed: boolean;
  onChanged: () => void;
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
  answered,
  onAnswer,
  changed,
  onChanged,
  optionsZIndex,
}: Props) => {
  const { t } = useTranslation();
  const [optionsOpen, setOptionsOpen] = useState(false);
  const changeRef = useRef<HTMLButtonElement | null>(null);

  // Shown for the ESP32 family alone (FlashModal).
  const options = board.boardOptions as ESP32BoardOptions | undefined;
  const effective = useMemo(
    () => effectiveBoardOptions(board.boardKind, options),
    [board.boardKind, options],
  );
  const saved = !!options;
  const showPsram = boardSupportsPsram(board.boardKind);

  // What the proposal would change, key by key; empty = nothing to offer.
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
    onChanged();
  };

  // Answering removes the buttons that had focus: give it to "Change".
  const answer = () => {
    onAnswer(suggestion);
    requestAnimationFrame(() => changeRef.current?.focus());
  };

  const applySuggestion = () => {
    const base = board.boardOptions ?? implicitBoardOptions(board.boardKind) ?? {};
    const picked: Partial<ESP32BoardOptions> = {};
    for (const k of diff) (picked as Record<string, unknown>)[k] = proposed[k];
    save({ ...base, ...picked });
    answer();
  };

  const fromAgent = suggestionSource === 'agent';
  const titleId = `flash-settings-${board.id}`;
  const proposalId = `flash-proposal-${board.id}`;
  const eraseHintId = `flash-erase-hint-${board.id}`;

  return (
    <section aria-labelledby={titleId} style={boxStyle}>
      <div style={headStyle}>
        <div style={{ display: 'flex', flexDirection: 'column', gap: 2, minWidth: 0 }}>
          <span id={titleId} style={titleStyle}>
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
        <div role="group" aria-labelledby={proposalId} style={suggestionStyle}>
          <div id={proposalId} style={{ fontWeight: 600, color: 'var(--wb-13)' }}>
            {fromAgent
              ? t('editor.flash.settings.suggestionAgent')
              : t('editor.flash.settings.suggestion')}
          </div>
          <ul style={{ margin: '6px 0 0', paddingLeft: 18 }}>
            {diff.map((k) => (
              <li key={k}>
                {t(`editor.flash.settings.key.${k}`)}:{' '}
                <span style={{ color: 'var(--wb-11)' }}>{formatValue(t, k, effective)}</span>
                {' → '}
                <strong>{formatValue(t, k, { ...effective, ...proposed })}</strong>
              </li>
            ))}
          </ul>
          <div style={{ display: 'flex', gap: 10, marginTop: 8, alignItems: 'center', flexWrap: 'wrap' }}>
            <button type="button" onClick={applySuggestion} style={useBtnStyle}>
              {t('editor.flash.settings.useSuggestion')}
            </button>
            <button type="button" onClick={answer} style={keepBtnStyle}>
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
        <dd style={ddStyle}>{formatPartitions(t, effective.partitionScheme)}</dd>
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
              aria-describedby={eraseHintId}
              style={{ margin: 0 }}
            />
            {t('editor.flash.settings.erase')}
          </label>
          <p id={eraseHintId} style={hintStyle}>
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
          currentOptions={options}
          spiffsFiles={board.spiffsFiles ?? []}
          zIndex={optionsZIndex}
          onClose={() => setOptionsOpen(false)}
          onApply={(opts) => {
            save(opts);
            // Its "Erase flash on upload" is this dialog's checkbox too.
            onEraseChange(opts.eraseFlashOnUpload === true);
          }}
          onSpiffsChange={(files) => {
            useSimulatorStore.getState().updateBoard(board.id, { spiffsFiles: files });
            onChanged();
          }}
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

// --wb-11 on --wb-3 is about 5.6:1 in both themes (--wb-9 was under 3:1).
const sourceStyle: CSSProperties = { color: 'var(--wb-11)', fontSize: 11 };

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

const dtStyle: CSSProperties = { color: 'var(--wb-11)', margin: 0 };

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
  color: 'var(--wb-11)',
  lineHeight: 1.45,
};
