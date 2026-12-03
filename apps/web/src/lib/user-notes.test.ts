import { QueryClient } from '@tanstack/react-query';
import { afterEach, describe, expect, it, vi } from 'vitest';

/**
 * Personal notes on the client (docs/03, `USER_NOTE_UPDATE`): what arrives through the
 * gateway is set as is in that person's note, and saving doesn't wait for the network.
 */
const put = vi.fn<(route: string, body: unknown) => Promise<unknown>>();
vi.mock('./api.js', () => ({ api: { put: (route: string, body: unknown) => put(route, body) } }));

const { userNoteKey, saveUserNote, noteToSave, onUserNoteUpdate } = await import('./user-notes.js');

const ANA = '100';
const LUIS = '200';

function note(queryClient: QueryClient, userId: string): string | null | undefined {
  return queryClient.getQueryData<string | null>(userNoteKey(userId));
}

afterEach(() => {
  put.mockReset();
});

describe('onUserNoteUpdate', () => {
  it('sets that person’s note, and only theirs', () => {
    const queryClient = new QueryClient();
    queryClient.setQueryData(userNoteKey(LUIS), 'el de la bici');
    onUserNoteUpdate(queryClient, { userId: ANA, note: 'la del curro' });
    expect(note(queryClient, ANA)).toBe('la del curro');
    expect(note(queryClient, LUIS)).toBe('el de la bici');
  });

  it('null means it was deleted', () => {
    const queryClient = new QueryClient();
    queryClient.setQueryData(userNoteKey(ANA), 'la del curro');
    onUserNoteUpdate(queryClient, { userId: ANA, note: null });
    expect(note(queryClient, ANA)).toBeNull();
  });

  it('the one from another device changes the one that was there', () => {
    const queryClient = new QueryClient();
    onUserNoteUpdate(queryClient, { userId: ANA, note: 'uno' });
    onUserNoteUpdate(queryClient, { userId: ANA, note: 'dos' });
    expect(note(queryClient, ANA)).toBe('dos');
  });

  it('while one is being saved, its echo does not overwrite it', async () => {
    const queryClient = new QueryClient();
    queryClient.setQueryData(userNoteKey(ANA), null);
    let respond: (value: unknown) => void = () => undefined;
    put.mockReturnValueOnce(
      new Promise((resolve) => {
        respond = resolve;
      }),
    );
    const saving = saveUserNote(queryClient, ANA, 'nueva');
    // The echo of a previous save arrives meanwhile: it doesn't count.
    onUserNoteUpdate(queryClient, { userId: ANA, note: 'vieja' });
    expect(note(queryClient, ANA)).toBe('nueva');
    respond({ note: 'nueva' });
    await saving;
    // With no saves in flight anymore, what arrives counts.
    onUserNoteUpdate(queryClient, { userId: ANA, note: 'de otro sitio' });
    expect(note(queryClient, ANA)).toBe('de otro sitio');
  });
});

describe('saveUserNote', () => {
  it('sets the note at once, trimmed, and keeps the API’s', async () => {
    const queryClient = new QueryClient();
    queryClient.setQueryData(userNoteKey(ANA), null);
    put.mockResolvedValueOnce({ note: 'la del curro' });
    const saving = saveUserNote(queryClient, ANA, '  la del curro  ');
    await Promise.resolve();
    expect(note(queryClient, ANA)).toBe('la del curro');
    await expect(saving).resolves.toBe(true);
    expect(put).toHaveBeenCalledWith(`/api/v1/users/@me/notes/${ANA}`, { note: 'la del curro' });
  });

  it('empty deletes it', async () => {
    const queryClient = new QueryClient();
    queryClient.setQueryData(userNoteKey(ANA), 'algo');
    put.mockResolvedValueOnce({ note: null });
    await saveUserNote(queryClient, ANA, '   ');
    expect(put).toHaveBeenCalledWith(`/api/v1/users/@me/notes/${ANA}`, { note: '' });
    expect(note(queryClient, ANA)).toBeNull();
  });

  it('the same one that was there requests nothing', async () => {
    const queryClient = new QueryClient();
    queryClient.setQueryData(userNoteKey(ANA), 'igual');
    await expect(saveUserNote(queryClient, ANA, ' igual ')).resolves.toBe(true);
    queryClient.setQueryData(userNoteKey(LUIS), null);
    await expect(saveUserNote(queryClient, LUIS, '')).resolves.toBe(true);
    expect(put).not.toHaveBeenCalled();
  });

  it('if the API says no, it goes back to the previous one', async () => {
    const queryClient = new QueryClient();
    queryClient.setQueryData(userNoteKey(ANA), 'antes');
    put.mockRejectedValueOnce(new Error('no'));
    await expect(saveUserNote(queryClient, ANA, 'después')).resolves.toBe(false);
    expect(note(queryClient, ANA)).toBe('antes');
  });
});

describe('noteToSave', () => {
  it('trims, and empty means no note', () => {
    expect(noteToSave('  hola \n')).toBe('hola');
    expect(noteToSave(' \n\t ')).toBeNull();
  });
});
