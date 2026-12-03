/**
 * The set of welcome phrases (docs/02, welcome messages): as many as the API draws
 * from (`WELCOME_PHRASE_COUNT`), and all of them with the name of who joins. That the
 * other languages have the same ones is already checked by translations.test.ts.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { WELCOME_PHRASE_COUNT } from '@klang/shared';
import { describe, expect, it } from 'vitest';

const chat = JSON.parse(
  readFileSync(join(import.meta.dirname, 'locales', 'es', 'chat.json'), 'utf8'),
) as { welcome: { phrases: Record<string, string> } };

describe('welcome phrases', () => {
  it('there is one for each number that can come up, and all say who joined', () => {
    const phrases = chat.welcome.phrases;
    expect(Object.keys(phrases).sort((a, b) => Number(a) - Number(b))).toEqual(
      Array.from({ length: WELCOME_PHRASE_COUNT }, (_, i) => String(i)),
    );
    for (const phrase of Object.values(phrases)) {
      expect(phrase).toContain('<name>{{name}}</name>');
    }
  });
});
