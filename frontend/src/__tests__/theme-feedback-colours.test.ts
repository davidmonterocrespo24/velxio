/**
 * A warning must not read as an error. In the light theme the warning token
 * was --amber-600 (#c93400), a red-orange 21 degrees of hue from the error
 * red (#d70015): the Output console's pin-current warning and error looked
 * the same, and only the counters told them apart (velxio/velxio-prod#278).
 */
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

const css = readFileSync(resolve(__dirname, '../tokens/colors.css'), 'utf8');

function primitive(name: string): string {
  const m = css.match(new RegExp(`--${name}:\\s*(#[0-9a-fA-F]{6})`));
  if (!m) throw new Error(`no primitive --${name}`);
  return m[1]!;
}

/** The value a token takes in the light theme's block. */
function light(token: string): string {
  const block = css.slice(css.indexOf(":root[data-theme='light'],"));
  const m = block.match(new RegExp(`--${token}:\\s*var\\(--([a-z0-9-]+)\\)`));
  if (!m) throw new Error(`no light --${token}`);
  return primitive(m[1]!);
}

function rgb(hex: string): [number, number, number] {
  return [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255) as [number, number, number];
}

function hue(hex: string): number {
  const [r, g, b] = rgb(hex);
  const max = Math.max(r, g, b);
  const min = Math.min(r, g, b);
  const d = max - min;
  if (d === 0) return 0;
  const h = max === r ? ((g - b) / d) % 6 : max === g ? (b - r) / d + 2 : (r - g) / d + 4;
  return (h * 60 + 360) % 360;
}

function contrastOnWhite(hex: string): number {
  const lin = (c: number) => (c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4);
  const [r, g, b] = rgb(hex).map(lin) as [number, number, number];
  const l = 0.2126 * r + 0.7152 * g + 0.0722 * b;
  return 1.05 / (l + 0.05);
}

describe('feedback colours in the light theme', () => {
  it('a warning is a different hue from an error', () => {
    const warning = light('color-feedback-warning');
    const error = light('color-feedback-error');
    const apart = Math.abs(hue(warning) - hue(error));
    expect(Math.min(apart, 360 - apart)).toBeGreaterThanOrEqual(30);
  });

  it('both stay readable on the white console', () => {
    expect(contrastOnWhite(light('color-feedback-warning'))).toBeGreaterThanOrEqual(4.5);
    expect(contrastOnWhite(light('color-feedback-error'))).toBeGreaterThanOrEqual(4.5);
  });
});
