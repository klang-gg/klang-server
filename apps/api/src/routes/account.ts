/**
 * The account and the GDPR (phase 9; docs/02, GDPR): exporting the data and deleting the
 * account. And the sign-in data: password, email and username (credentials.ts), and the
 * open sessions (sesiones.ts).
 */
import { Readable } from 'node:stream';

import { eq, schema } from '@klang/db';
import {
  ErrorCode,
  changePasswordSchema,
  changeEmailSchema,
  changeUsernameSchema,
  exportFileName,
  requestDeletionSchema,
  sessionParamsSchema,
  twoFactorConfirmationSchema,
  type BackupCodes,
} from '@klang/shared';
import type { FastifyInstance } from 'fastify';

import {
  changePassword,
  changeUsername,
  disableTwoFactor,
  regenerateBackupCodes,
  requestEmailChange,
} from '../credentials.js';
import { db } from '../db.js';
import { cancelDeletion, deletionStatus, requestDeletion } from '../delete-account.js';
import { ApiError } from '../errors.js';
import { exportUserData } from '../export.js';
import { toWebHeaders } from '../http.js';
import { acceptLanguageOf } from '../locale.js';
import { BUCKETS, enforce } from '../rate-limit.js';
import { requireSession } from '../session.js';
import { closeOtherSessions, closeSession, openSessions } from '../sessions.js';

export function registerAccountRoutes(app: FastifyInstance): void {
  /**
   * All their data in a JSON, streamed: it's written as it's read, in batches, so it doesn't
   * matter how many messages they have. Two a day (the second, in case the first is cut off).
   */
  app.get('/api/v1/users/@me/export', async (request, reply) => {
    const session = await requireSession(request);
    await enforce(BUCKETS.export, session.userId.toString(), reply);

    const [user] = await db
      .select({ username: schema.users.username })
      .from(schema.users)
      .where(eq(schema.users.id, session.userId))
      .limit(1);
    if (!user) throw new ApiError(ErrorCode.UNKNOWN_USER, 404);

    const fileName = exportFileName(user.username, new Date());
    reply.header('content-type', 'application/json; charset=utf-8');
    reply.header('content-disposition', `attachment; filename="${fileName}"`);
    reply.header('cache-control', 'no-store');
    return reply.send(
      Readable.from(exportUserData(session.userId, acceptLanguageOf(request.headers))),
    );
  });

  /** Whether they have deletion requested and for when. It can be checked with deletion requested. */
  app.get('/api/v1/users/@me/deletion', async (request) => {
    const session = await requireSession(request);
    return deletionStatus(session.userId);
  });

  /**
   * Requesting the deletion, with the confirmation (password and 2FA, or the username if
   * it's a guest account). Rate-limited: it's a password that can be tried.
   */
  app.post('/api/v1/users/@me/deletion', async (request, reply) => {
    const session = await requireSession(request);
    await enforce(BUCKETS.deleteAccount, session.userId.toString(), reply);
    const input = requestDeletionSchema.parse(request.body);
    return requestDeletion(session.userId, input, toWebHeaders(request));
  });

  /** Recovering the account within the grace period. */
  app.delete('/api/v1/users/@me/deletion', async (request, reply) => {
    const session = await requireSession(request);
    await cancelDeletion(session.userId);
    return reply.status(204).send();
  });

  // --- The sign-in data (credentials.ts) ---
  //
  // All three require the password (and the 2FA code if they have it) and go with the
  // account bucket **per user**: each attempt is a test against their password, and the
  // session already says whose it is, whatever IP it comes from.

  /** Changing the password, and if asked, closing the other sessions. */
  app.post('/api/v1/users/@me/password', async (request, reply) => {
    const session = await requireSession(request);
    await enforce(BUCKETS.account, session.userId.toString(), reply);
    const input = changePasswordSchema.parse(request.body);
    await changePassword(session.userId, session.sessionId, input, toWebHeaders(request));
    return reply.status(204).send();
  });

  /** Requesting the email change: it happens when opening the link sent to the new one. */
  app.post('/api/v1/users/@me/email', async (request, reply) => {
    const session = await requireSession(request);
    await enforce(BUCKETS.account, session.userId.toString(), reply);
    const input = changeEmailSchema.parse(request.body);
    await requestEmailChange(session.userId, input, toWebHeaders(request));
    return reply.status(204).send();
  });

  /** Changing the username. Returns your user already changed. */
  app.put('/api/v1/users/@me/username', async (request, reply) => {
    const session = await requireSession(request);
    await enforce(BUCKETS.account, session.userId.toString(), reply);
    const input = changeUsernameSchema.parse(request.body);
    return changeUsername(session.userId, input, toWebHeaders(request));
  });

  // --- Two-step verification: turning it off and new backup codes ---
  //
  // With the password and the current code, the account bucket per user (docs/09, 2FA).
  // Turning it on is still Better Auth's (`/two-factor/enable` and the first code).

  app.post('/api/v1/users/@me/two-factor/disable', async (request, reply) => {
    const session = await requireSession(request);
    await enforce(BUCKETS.account, session.userId.toString(), reply);
    const input = twoFactorConfirmationSchema.parse(request.body);
    const cookies = await disableTwoFactor(session.userId, input, toWebHeaders(request));
    if (cookies.length > 0) reply.header('set-cookie', cookies);
    return reply.status(204).send();
  });

  app.post(
    '/api/v1/users/@me/two-factor/backup-codes',
    async (request, reply): Promise<BackupCodes> => {
      const session = await requireSession(request);
      await enforce(BUCKETS.account, session.userId.toString(), reply);
      const input = twoFactorConfirmationSchema.parse(request.body);
      return {
        backupCodes: await regenerateBackupCodes(session.userId, input, toWebHeaders(request)),
      };
    },
  );

  // --- The open sessions (sesiones.ts; Settings › Security) ---
  //
  // Only yours, without a token, and closing one cuts its gateway connections right away.

  /** Your live sessions, this device's first. */
  app.get('/api/v1/users/@me/sessions', async (request, reply) => {
    const session = await requireSession(request);
    await enforce(BUCKETS.sessions, session.userId.toString(), reply);
    reply.header('cache-control', 'no-store');
    return openSessions(session.userId, session.sessionId);
  });

  /** Closes all but this device's. */
  app.delete('/api/v1/users/@me/sessions', async (request, reply) => {
    const session = await requireSession(request);
    await enforce(BUCKETS.sessions, session.userId.toString(), reply);
    await closeOtherSessions(session.userId, session.sessionId);
    return reply.status(204).send();
  });

  /** Closes one. If it's this device's, it's signing out: the response deletes the cookie. */
  app.delete('/api/v1/users/@me/sessions/:sessionId', async (request, reply) => {
    const session = await requireSession(request);
    await enforce(BUCKETS.sessions, session.userId.toString(), reply);
    const { sessionId } = sessionParamsSchema.parse(request.params);
    const cookies = await closeSession(
      session.userId,
      session.sessionId,
      BigInt(sessionId),
      toWebHeaders(request),
    );
    if (cookies.length > 0) reply.header('set-cookie', cookies);
    return reply.status(204).send();
  });
}
