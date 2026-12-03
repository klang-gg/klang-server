import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import { describe, expect, it } from 'vitest';

import { contrastRatio } from './contrast.js';

/** Quality floor from docs/08-diseno.md. */
const BODY_TEXT_MINIMUM = 4.5;
const UI_ELEMENT_MINIMUM = 3;

const css = readFileSync(fileURLToPath(new URL('./tokens.css', import.meta.url)), 'utf8');

function themeTokens(selector: string): Record<string, string> {
  const start = css.indexOf(selector);
  if (start === -1) throw new Error(`Block ${selector} does not exist`);

  const block = css.slice(start, css.indexOf('}', start));
  const tokens: Record<string, string> = {};

  for (const match of block.matchAll(/--([\w-]+):\s*(#[0-9a-fA-F]{3,6});/g)) {
    const [, name, value] = match;
    if (name && value) tokens[name] = value;
  }

  return tokens;
}

const themes = {
  dark: themeTokens(":root,\n[data-theme='dark']"),
  light: themeTokens("[data-theme='light']"),
};

/** [foreground, background, required minimum, why] */
const PAIRS: [string, string, number, string][] = [
  ['text-primary', 'surface-base', BODY_TEXT_MINIMUM, 'content on the panel'],
  ['text-primary', 'surface-ground', BODY_TEXT_MINIMUM, 'content on the frame'],
  ['text-primary', 'surface-raised', BODY_TEXT_MINIMUM, 'content on a card or the composer'],
  ['text-primary', 'surface-overlay', BODY_TEXT_MINIMUM, 'content on a modal'],
  ['text-primary', 'surface-selected', BODY_TEXT_MINIMUM, 'selected row'],
  ['text-primary', 'surface-hover', BODY_TEXT_MINIMUM, 'row under the pointer'],
  ['text-secondary', 'surface-base', BODY_TEXT_MINIMUM, 'metadata and timestamps'],
  ['text-secondary', 'surface-ground', BODY_TEXT_MINIMUM, 'side list rows'],
  ['text-secondary', 'surface-raised', BODY_TEXT_MINIMUM, 'metadata on a card'],
  ['text-secondary', 'surface-overlay', BODY_TEXT_MINIMUM, 'supporting text in a modal'],
  ['text-secondary', 'surface-hover', BODY_TEXT_MINIMUM, 'highlighted menu option'],
  ['text-muted', 'surface-base', BODY_TEXT_MINIMUM, 'times and labels on the panel'],
  ['text-muted', 'surface-ground', BODY_TEXT_MINIMUM, 'frame section labels'],
  ['text-muted', 'surface-raised', BODY_TEXT_MINIMUM, 'composer placeholder'],
  ['text-muted', 'surface-overlay', BODY_TEXT_MINIMUM, 'hints in a modal'],
  ['danger-text', 'surface-base', BODY_TEXT_MINIMUM, 'error text'],
  ['danger-text', 'surface-overlay', BODY_TEXT_MINIMUM, 'error text in a modal'],
  ['danger', 'surface-base', UI_ELEMENT_MINIMUM, 'border of a field with an error'],
  ['accent', 'surface-base', UI_ELEMENT_MINIMUM, 'primary button fill'],
  ['accent', 'surface-ground', UI_ELEMENT_MINIMUM, 'accent on the frame'],
  ['accent', 'surface-overlay', UI_ELEMENT_MINIMUM, 'accent in a modal'],
  ['accent-hover', 'surface-base', UI_ELEMENT_MINIMUM, 'focus ring'],
  ['accent-hover', 'surface-ground', UI_ELEMENT_MINIMUM, 'focus ring on the frame'],
  ['accent-text', 'surface-base', BODY_TEXT_MINIMUM, 'accent-coloured text'],
  ['accent-text', 'surface-ground', BODY_TEXT_MINIMUM, 'accent text on the frame'],
  ['accent-text', 'accent-soft', BODY_TEXT_MINIMUM, 'text on a mention'],
  ['text-primary', 'accent-soft', BODY_TEXT_MINIMUM, 'content on a mention'],
  ['online', 'surface-base', UI_ELEMENT_MINIMUM, 'online dot'],
  ['online', 'surface-ground', UI_ELEMENT_MINIMUM, 'online dot on the frame'],
  ['idle', 'surface-base', UI_ELEMENT_MINIMUM, 'idle dot'],
  ['dnd', 'surface-base', UI_ELEMENT_MINIMUM, 'do not disturb dot'],
  ['success', 'surface-base', UI_ELEMENT_MINIMUM, 'confirmation'],
  ['border-strong', 'surface-ground', UI_ELEMENT_MINIMUM, 'form field border'],
  ['border-strong', 'surface-overlay', UI_ELEMENT_MINIMUM, 'field border in a modal'],
  ['on-accent', 'accent', BODY_TEXT_MINIMUM, 'primary button text'],
  ['on-accent', 'accent-hover', BODY_TEXT_MINIMUM, 'primary button text under the pointer'],
  ['on-danger', 'danger', BODY_TEXT_MINIMUM, 'destructive button text'],
  ['on-success', 'success-fill', BODY_TEXT_MINIMUM, 'the update button text'],
  ['success-fill', 'surface-ground', UI_ELEMENT_MINIMUM, 'the update button on the frame'],
];

describe.each(Object.entries(themes))('%s theme', (_name, tokens) => {
  it.each(PAIRS)('%s on %s reaches %f:1 (%s)', (foreground, background, minimum) => {
    const front = tokens[foreground];
    const back = tokens[background];
    expect(front, `missing --${foreground}`).toBeDefined();
    expect(back, `missing --${background}`).toBeDefined();

    const ratio = contrastRatio(front ?? '#000000', back ?? '#ffffff');
    expect(Number(ratio.toFixed(2))).toBeGreaterThanOrEqual(minimum);
  });
});

describe('counters (docs/08, counters)', () => {
  it('are the destructive red with its white, whose contrast is checked above', () => {
    expect(css).toMatch(/--counter:\s*var\(--danger\);/);
    expect(css).toMatch(/--on-counter:\s*var\(--on-danger\);/);
  });
});
