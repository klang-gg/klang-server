/**
 * Modified clients in the team panel (docs/02, modified clients; docs/07, phase 6):
 * the accounts whose app has been seen modified, from the most recent last sighting to the
 * oldest. They're account metadata, like the user list: the whole team sees it and it isn't
 * recorded in the audit log (each one's profile is, `user_view`).
 */
import { and, desc, eq, lt, or, schema } from '@klang/db';
import {
  modifiedClientCursor,
  modifiedClientsCursorSchema,
  type AdminModifiedClient,
  type AdminModifiedClientRow,
  type AdminPage,
  type ModifiedClientSignal,
} from '@klang/shared';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';

import { db } from '../db.js';
import { toAdminUser, requireStaff } from '../staff.js';

const PAGE_SIZE = 50;
const listQuery = z.object({ before: modifiedClientsCursorSchema.optional() });

/** The `modified_clients` row's data as the panel shows it. */
export function toModifiedClient(row: {
  readonly signals: readonly string[];
  readonly firstSeenAt: Date;
  readonly lastSeenAt: Date;
}): AdminModifiedClient {
  return {
    // Only those of the closed list get in (the route writing them validates it).
    signals: row.signals as readonly ModifiedClientSignal[],
    firstSeenAt: row.firstSeenAt.toISOString(),
    lastSeenAt: row.lastSeenAt.toISOString(),
  };
}

/** An account's one, or null: for their profile. By the PK. */
export async function modifiedClientOf(userId: bigint): Promise<AdminModifiedClient | null> {
  const [row] = await db
    .select()
    .from(schema.modifiedClients)
    .where(eq(schema.modifiedClients.userId, userId))
    .limit(1);
  return row ? toModifiedClient(row) : null;
}

export function registerAdminModifiedClientRoutes(app: FastifyInstance): void {
  app.get(
    '/api/admin/v1/modified-clients',
    async (request): Promise<AdminPage<AdminModifiedClientRow>> => {
      await requireStaff(request);
      const { before } = listQuery.parse(request.query);
      const { lastSeenAt, userId } = schema.modifiedClients;
      const rows = await db
        .select({
          client: schema.modifiedClients,
          user: {
            id: schema.users.id,
            username: schema.users.username,
            displayName: schema.users.displayName,
            avatarUrl: schema.users.avatarUrl,
          },
        })
        .from(schema.modifiedClients)
        .innerJoin(schema.users, eq(schema.users.id, userId))
        .where(
          before === undefined
            ? undefined
            : // What comes after the cursor in `(last_seen_at DESC, user_id DESC)`, by
              // `modified_clients_last_seen_idx`.
              or(
                lt(lastSeenAt, before.lastSeenAt),
                and(eq(lastSeenAt, before.lastSeenAt), lt(userId, before.userId)),
              ),
        )
        .orderBy(desc(lastSeenAt), desc(userId))
        .limit(PAGE_SIZE);

      const last = rows.at(-1);
      return {
        items: rows.map(({ client, user }) => ({
          ...toAdminUser(user),
          ...toModifiedClient(client),
        })),
        next:
          rows.length === PAGE_SIZE && last !== undefined
            ? modifiedClientCursor(last.client)
            : null,
      };
    },
  );
}
