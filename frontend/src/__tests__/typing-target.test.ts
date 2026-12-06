// @vitest-environment jsdom
/**
 * Issue #439: "Cannot type the letter R in the code editor panel".
 *
 * The canvas shortcuts (R turns the selected part, Delete/Backspace removes
 * it, digits recolour the selected wire, Ctrl+Z undoes a circuit edit) listen
 * on window and stand back while the user types. Their guard looked only at
 * the tag (INPUT/TEXTAREA/SELECT) and isContentEditable, but Monaco on Chromium
 * types into a plain <div class="native-edit-context">: with a part selected,
 * every "r" turned the part and never reached the code, and Backspace in the
 * code deleted the part.
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { isTypingTarget } from '../utils/isTypingTarget';

afterEach(() => {
  document.body.innerHTML = '';
});

describe('isTypingTarget', () => {
  it("treats Monaco's EditContext focus sink as typing", () => {
    document.body.innerHTML =
      '<div class="monaco-editor"><div class="overflow-guard"><div class="native-edit-context" tabindex="0"></div></div></div>';
    const sink = document.querySelector('.native-edit-context')!;
    expect(sink.tagName).toBe('DIV');
    expect(isTypingTarget(sink)).toBe(true);
  });

  it("treats Monaco's textarea focus sink as typing", () => {
    document.body.innerHTML = '<div class="monaco-editor"><textarea class="inputarea"></textarea></div>';
    expect(isTypingTarget(document.querySelector('.inputarea'))).toBe(true);
  });

  it('treats form fields as typing', () => {
    document.body.innerHTML = '<input id="a"><textarea id="b"></textarea><select id="c"></select>';
    for (const id of ['a', 'b', 'c']) expect(isTypingTarget(document.getElementById(id))).toBe(true);
  });

  it('treats custom dropdown triggers and open option lists as typing', () => {
    document.body.innerHTML =
      '<button id="t" class="dropdown-select dropdown-select-trigger">Red</button>' +
      '<div class="dropdown-select-options"><button id="o" role="option">Green</button></div>';
    expect(isTypingTarget(document.getElementById('t'))).toBe(true);
    expect(isTypingTarget(document.getElementById('o'))).toBe(true);
  });

  it('leaves the canvas, a part and non-elements to the shortcuts', () => {
    document.body.innerHTML = '<div class="canvas-content" tabindex="0"><div data-component-id="led1"></div></div>';
    expect(isTypingTarget(document.querySelector('.canvas-content'))).toBe(false);
    expect(isTypingTarget(document.querySelector('[data-component-id]'))).toBe(false);
    expect(isTypingTarget(document.body)).toBe(false);
    expect(isTypingTarget(window)).toBe(false);
    expect(isTypingTarget(null)).toBe(false);
  });
});

describe('window shortcut handlers use the shared guard', () => {
  // A handler with its own tag-only check is how #439 happened; the helper
  // is the one place that knows about the code editor.
  const files = [
    'components/simulator/SimulatorCanvas.tsx',
    'pages/EditorPage.tsx',
    'hooks/useButtonKeyBindings.ts',
  ];
  for (const rel of files) {
    it(`${rel} has no tag-only typing guard of its own`, () => {
      const src = readFileSync(resolve(__dirname, '..', rel), 'utf8');
      expect(src).not.toMatch(/tag === 'TEXTAREA'/);
      expect(src).toMatch(/isTypingTarget\(e\.target\)/);
    });
  }
});
