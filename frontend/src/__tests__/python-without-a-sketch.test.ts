/**
 * @vitest-environment jsdom
 *
 * Run on a board that builds C++ when the files on it are Python: a canvas whose
 * program is a main.py, and an Arduino Uno added to it, which keeps the program.
 * The build server writes an empty sketch for a project that has none, so the
 * answer was "Compilation successful" and the board did nothing.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import axios from 'axios';
import { compileCode } from '../services/compilation';
import { parseCompileResult } from '../utils/compilationLogger';

const PY = { name: 'main.py', content: 'from machine import Pin\n' };
const LIB = { name: 'lib/lamp.py', content: 'ON = 1\n' };

afterEach(() => vi.restoreAllMocks());

describe('Python for a compiler of C++', () => {
  it('is not sent when there is nothing else, and the person reads why', async () => {
    const post = vi.spyOn(axios, 'post').mockRejectedValue(new Error('sent'));
    const result = await compileCode([PY, LIB, { name: 'world.html', content: '<html></html>' }], 'arduino:avr:uno');
    expect(post).not.toHaveBeenCalled();
    expect(result.success).toBe(false);
    const last = parseCompileResult(result, 'Arduino Uno').at(-1)!;
    expect(last.type).toBe('error');
    expect(last.message).toContain('its files are Python (main.py, lib/lamp.py)');
  });

  it.each([
    ['a sketch', [PY, { name: 'sketch.ino', content: 'void setup() {}\nvoid loop() {}\n' }]],
    ['an ESP-IDF program', [PY, { name: 'main/main.c', content: 'void app_main(void) {}\n' }]],
    ['no Python', [{ name: 'world.html', content: '<html></html>' }]],
  ])('goes to the compiler with %s', async (_name, files) => {
    const post = vi.spyOn(axios, 'post').mockRejectedValue(new Error('sent'));
    await compileCode(files, 'arduino:avr:uno').catch(() => undefined);
    expect(post).toHaveBeenCalled();
  });
});
