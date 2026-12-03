/**
 * Personal notes (docs/02, `user_notes`; October 2026): what each user jots down about
 * another, as in Discord. Only the writer sees it.
 *
 * Both routes hang from `@me`: there's no way to ask for someone else's note, because the
 * key is always the session. The subject can be anyone who exists, oneself included (like
 * Discord): the note tells nobody anything, so nothing needs to be shared with that user.
 * Each change reaches your other sessions through your channel (`USER_NOTE_UPDATE`,
 * docs/03) and never the other user's.
 */
import { and, eq, schema, sql } from '@klang/db';
import { GatewayEvent, type UserNoteUpdatePayload } from '@klang/protocol';
import { ErrorCode, saveNoteSchema, snowflakeSchema, type UserNote } from '@klang/shared';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';

import { db } from '../db.js';
import { ApiError } from '../errors.js';
import { publishToUser } from '../gateway.js';
import { BUCKETS, enforce } from '../rate-limit.js';
import { requireSession } from '../session.js';

const noteParams = z.object({ userId: snowflakeSchema });

/** Whether that user exists (by `users`'s PK). A deleted account still exists. */
async function exists(userId: bigint): Promise<boolean> {
  const [row] = await db
    .select({ id: schema.users.id })
    .from(schema.users)
    .where(eq(schema.users.id, userId))
    .limit(1);
  return row !== undefined;
}

/** The row of `ownerId`'s note about `targetId`: always by the PK. */
function ofPair(ownerId: bigint, targetId: bigint) {
  return and(eq(schema.userNotes.ownerId, ownerId), eq(schema.userNotes.targetId, targetId));
}

export function registerNoteRoutes(app: FastifyInstance): void {
  /** Your note about someone, or `null` if you have none. 404 if that user doesn't exist. */
  app.get('/api/v1/users/@me/notes/:userId', async (request, reply): Promise<UserNote> => {
    const session = await requireSession(request);
    const { userId } = noteParams.parse(request.params);
    await enforce(BUCKETS.viewUserNotes, session.userId.toString(), reply);

    const targetId = BigInt(userId);
    const [userExists, [row]] = await Promise.all([
      exists(targetId),
      db
        .select({ note: schema.userNotes.note })
        .from(schema.userNotes)
        .where(ofPair(session.userId, targetId))
        .limit(1),
    ]);
    if (!userExists) throw new ApiError(ErrorCode.UNKNOWN_USER, 404);
    return { note: row?.note ?? null };
  });

  /**
   * Saves your note about someone, whole and already trimmed; empty deletes it. Returns how
   * it ended up. Saving the same one that was there doesn't write or notify anyone.
   */
  app.put('/api/v1/users/@me/notes/:userId', async (request, reply): Promise<UserNote> => {
    const session = await requireSession(request);
    const { userId } = noteParams.parse(request.params);
    const { note } = saveNoteSchema.parse(request.body);
    await enforce(BUCKETS.userNotes, session.userId.toString(), reply);

    const targetId = BigInt(userId);
    if (!(await exists(targetId))) throw new ApiError(ErrorCode.UNKNOWN_USER, 404);

    let changed: boolean;
    let stored: string | null;
    if (note === '') {
      const deleted = await db
        .delete(schema.userNotes)
        .where(ofPair(session.userId, targetId))
        .returning({ ownerId: schema.userNotes.ownerId });
      changed = deleted.length > 0;
      stored = null;
    } else {
      // A single round trip: it creates the note or changes it, and only if it's different
      // (`IS DISTINCT FROM`): the same one again returns no row, and then there's nothing to tell.
      const written = await db
        .insert(schema.userNotes)
        .values({ ownerId: session.userId, targetId, note })
        .onConflictDoUpdate({
          target: [schema.userNotes.ownerId, schema.userNotes.targetId],
          set: { note, updatedAt: sql`now()` },
          setWhere: sql`${schema.userNotes.note} IS DISTINCT FROM excluded.note`,
        })
        .returning({ note: schema.userNotes.note });
      changed = written.length > 0;
      stored = note;
    }

    // Postgres first, then the event: to your sessions, never to the other user.
    if (changed) {
      // The id as the database writes it (without leading zeros): it's the client's key.
      const update: UserNoteUpdatePayload = { userId: targetId.toString(), note: stored };
      await publishToUser(session.userId, GatewayEvent.USER_NOTE_UPDATE, update);
    }
    return { note: stored };
  });
}
