/**
 * Personal notes (docs/02, `user_notes`; October 2026): what each person jots down about
 * another one, like in Discord. Only whoever writes it sees it.
 *
 * The same schema in the web and in the API: the route applies it at the
 * edge and the profile field cuts at the same length.
 */
import { z } from 'zod';

/** How long a note can be, like in Discord. */
export const NOTE_MAX_LENGTH = 256;

/**
 * Control characters except line breaks and tabs: a note can have several lines, but
 * nothing that doesn't get painted.
 */
const UNPAINTABLE_CONTROL = /(?![\n\t])\p{Cc}/u;

/**
 * A note's text, already trimmed. Empty means "no note": saving it like that deletes it.
 */
export const noteTextSchema = z
  .string()
  .trim()
  .max(NOTE_MAX_LENGTH, {
    message: `A note can’t be longer than ${String(NOTE_MAX_LENGTH)} characters.`,
  })
  .refine((text) => !UNPAINTABLE_CONTROL.test(text), {
    message: 'That note has characters that can’t be displayed.',
  });

/** `PUT /users/@me/notes/:userId`: the whole note (empty, delete it). */
export const saveNoteSchema = z.strictObject({ note: noteTextSchema });
export type SaveNote = z.infer<typeof saveNoteSchema>;

/** What `GET` and `PUT /users/@me/notes/:userId` return: the note, or null if there's none. */
export const userNoteSchema = z.object({ note: z.string().nullable() });
export type UserNote = z.infer<typeof userNoteSchema>;
