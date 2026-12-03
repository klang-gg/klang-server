import { describe, expect, it } from 'vitest';

import { NOTE_MAX_LENGTH, saveNoteSchema } from './user-notes.js';

describe('saveNoteSchema', () => {
  it('trims the note', () => {
    expect(saveNoteSchema.parse({ note: '  la del curro \n' })).toEqual({
      note: 'la del curro',
    });
  });

  it('empty (or only spaces) is valid: it means deleting it', () => {
    expect(saveNoteSchema.parse({ note: '   ' })).toEqual({ note: '' });
  });

  it('allows several lines and tabs', () => {
    expect(saveNoteSchema.parse({ note: 'uno\n\tdos' }).note).toBe('uno\n\tdos');
  });

  it('cuts at 256, counting after trimming', () => {
    const exact = 'a'.repeat(NOTE_MAX_LENGTH);
    expect(saveNoteSchema.parse({ note: ` ${exact} ` }).note).toBe(exact);
    expect(saveNoteSchema.safeParse({ note: `${exact}a` }).success).toBe(false);
  });

  it('rejects control characters that are not painted', () => {
    expect(saveNoteSchema.safeParse({ note: 'hola\u0000' }).success).toBe(false);
    expect(saveNoteSchema.safeParse({ note: 'ho\u001bla' }).success).toBe(false);
  });

  it('rejects extra keys and what is not text', () => {
    expect(saveNoteSchema.safeParse({ note: 'x', userId: '1' }).success).toBe(false);
    expect(saveNoteSchema.safeParse({ note: null }).success).toBe(false);
    expect(saveNoteSchema.safeParse({}).success).toBe(false);
  });
});
