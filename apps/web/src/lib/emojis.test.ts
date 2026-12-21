import { describe, expect, it } from 'vitest';

import { emojiNameFromFile } from './emojis.js';

describe('server emojis on the client', () => {
  it('the name proposed for a file', () => {
    expect(emojiNameFromFile('Gato feliz.png')).toBe('Gato_feliz');
    expect(emojiNameFromFile('ñandú.gif')).toBe('nandu');
    expect(emojiNameFromFile('a.png')).toBe('emoji');
    expect(emojiNameFromFile(`${'x'.repeat(40)}.webp`)).toHaveLength(32);
  });
});
