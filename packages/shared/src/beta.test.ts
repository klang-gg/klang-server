import { describe, expect, it } from 'vitest';

import { BETA_ALPHABET, formatBetaCode, normalizeBetaCode, looksLikeBetaCode } from './beta.js';

describe('beta codes', () => {
  it('are typed any way and stored in upper case, without spaces or dashes', () => {
    expect(normalizeBetaCode(' 7k9qx-m2hpa ')).toBe('7K9QXM2HPA');
    expect(normalizeBetaCode('7K9QX M2HPA')).toBe('7K9QXM2HPA');
  });

  it('recognises the shape of a code and rejects what is not one', () => {
    expect(looksLikeBetaCode('7k9qx-m2hpa')).toBe(true);
    expect(looksLikeBetaCode('7K9QXM2HP')).toBe(false);
    // 0, O, 1, I and L get mixed up when dictated: they are not in the alphabet.
    expect(looksLikeBetaCode('0K9QXM2HPA')).toBe(false);
    expect(looksLikeBetaCode('IK9QXM2HPA')).toBe(false);
  });

  it('the alphabet has no letters that get mixed up', () => {
    for (const ambiguous of ['0', 'O', '1', 'I', 'L']) {
      expect(BETA_ALPHABET.includes(ambiguous)).toBe(false);
    }
  });

  it('is shown split in two to read it better', () => {
    expect(formatBetaCode('7K9QXM2HPA')).toBe('7K9QX-M2HPA');
  });
});
