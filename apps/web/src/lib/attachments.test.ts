import { describe, expect, it } from 'vitest';

import { altTextOf } from './attachments.js';

describe('altTextOf', () => {
  it('the alt text a bot or a webhook gave (0.0.28), or the file name without one', () => {
    expect(altTextOf({ filename: 'red.png', description: 'A red square' })).toBe('A red square');
    expect(altTextOf({ filename: 'red.png', description: '  ' })).toBe('red.png');
    expect(altTextOf({ filename: 'red.png', description: null })).toBe('red.png');
    expect(altTextOf({ filename: 'red.png' })).toBe('red.png');
  });
});
