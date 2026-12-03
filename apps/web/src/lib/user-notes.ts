/**
 * Personal notes (docs/02, `user_notes`): what you jot down about someone, which only you
 * see.
 *
 * Each profile requests its own when opened (`GET /users/@me/notes/:userId`), once per
 * person and session, and from then on `USER_NOTE_UPDATE` keeps it (docs/03): changing it on
 * the laptop changes it on the phone without asking again and without polling.
 * A `READY` marks them as stale and they're requested again when each profile opens.
 *
 * Saving doesn't wait for the network: the note stays set at once and, if the API says no,
 * it goes back to the previous one and a notice is shown.
 */
import type { UserNoteUpdatePayload } from '@klang/protocol';
import { userNoteSchema, type UserNote } from '@klang/shared';
import { useQuery, type QueryClient } from '@tanstack/react-query';

import { api } from './api.js';

/** All notes hang from here: the `READY` invalidates them at once. */
export const USER_NOTES_KEY = ['user-notes'] as const;

export function userNoteKey(userId: string) {
  return [...USER_NOTES_KEY, userId] as const;
}

/** Your note about someone, or null if you have none. */
export function useUserNote(userId: string) {
  return useQuery({
    queryKey: userNoteKey(userId),
    queryFn: async () =>
      userNoteSchema.parse(await api.get<UserNote>(`/api/v1/users/@me/notes/${userId}`)).note,
    // What changes arrives through the gateway: no need to ask again.
    staleTime: Infinity,
    retry: false,
  });
}

/**
 * Saves in flight, per person. While there's one, what arrives through the gateway for that
 * note is ignored: otherwise, the echo of a previous save would overwrite for an instant what
 * was just written. When it ends, the save sets what ended up in the database.
 */
const inFlight = new Map<string, number>();

/**
 * `USER_NOTE_UPDATE`: your note about `userId` as it ended up (null, deleted), from this
 * session or another one. It's applied even if that profile hasn't been opened: it's what
 * there is.
 */
export function onUserNoteUpdate(queryClient: QueryClient, update: UserNoteUpdatePayload): void {
  if ((inFlight.get(update.userId) ?? 0) > 0) return;
  queryClient.setQueryData<string | null>(userNoteKey(update.userId), update.note);
}

/** What is saved of what was written: trimmed, and empty means "no note". */
export function noteToSave(text: string): string | null {
  const trimmed = text.trim();
  return trimmed === '' ? null : trimmed;
}

/**
 * Saves your note about someone. It's a function and not a `useMutation` because it's also
 * called when the field unmounts (closing the profile with the note half-written): it has to
 * finish even if there's no component anymore.
 *
 * Returns whether it went well. If not, the note goes back to the previous one.
 */
export async function saveUserNote(
  queryClient: QueryClient,
  userId: string,
  text: string,
): Promise<boolean> {
  const key = userNoteKey(userId);
  const before = queryClient.getQueryData<string | null>(key);
  const next = noteToSave(text);
  if (next === (before ?? null)) return true;

  // At once, without waiting for anything. There's no need to cancel the read: the field
  // can't be edited until the note has arrived.
  inFlight.set(userId, (inFlight.get(userId) ?? 0) + 1);
  queryClient.setQueryData<string | null>(key, next);
  try {
    const { note } = userNoteSchema.parse(
      await api.put<UserNote>(`/api/v1/users/@me/notes/${userId}`, { note: next ?? '' }),
    );
    // If another one was written meanwhile, that one wins: its save will set its own.
    if (queryClient.getQueryData<string | null>(key) === next) {
      queryClient.setQueryData<string | null>(key, note);
    }
    return true;
  } catch {
    if (queryClient.getQueryData<string | null>(key) === next) {
      queryClient.setQueryData<string | null>(key, before ?? null);
    }
    return false;
  } finally {
    const left = (inFlight.get(userId) ?? 1) - 1;
    if (left > 0) inFlight.set(userId, left);
    else inFlight.delete(userId);
  }
}
