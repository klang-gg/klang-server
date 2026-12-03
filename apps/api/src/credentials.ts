/**
 * The sign-in credentials: the password, the email and the username.
 *
 * All three are changed through our routes (`/users/@me/password`, `/email` and
 * `/username`) and not Better Auth's, which ask for the password but not the two-factor
 * code: with them, whoever sat in front of an open session and knew the password could
 * take over the account even if its owner had 2FA on. That's why `change-password`,
 * `change-email` and `update-user` are closed over HTTP in `auth.ts` (`disabledPaths`);
 * from here they're still called.
 *
 * An anonymous account has no password or email: it can't change any of this, it's
 * invited to sign up (which already lets it choose its username).
 */
import { and, eq, ne, schema } from '@klang/db';
import { GatewayEvent } from '@klang/protocol';
import {
  ErrorCode,
  type ChangePassword,
  type ChangeEmail,
  type ChangeUsername,
  type PublicUser,
  type TwoFactorConfirmation,
} from '@klang/shared';
import { APIError } from 'better-auth/api';

import { auth } from './auth.js';
import { db } from './db.js';
import { env } from './env.js';
import { ApiError } from './errors.js';
import { publishToUser, revokeGatewayTickets } from './gateway.js';
import { announceProfile } from './profile.js';
import { toOwnUser } from './serializers.js';
import { translateUniqueViolation } from './users.js';

type UserRow = typeof schema.users.$inferSelect;

/** Where whoever opens the link to confirm their new email lands. */
const EMAIL_CALLBACK = `${env.WEB_ORIGIN}/messages`;

async function rowOf(userId: bigint): Promise<UserRow> {
  const [row] = await db.select().from(schema.users).where(eq(schema.users.id, userId)).limit(1);
  if (row?.deletedAt !== null) throw new ApiError(ErrorCode.UNKNOWN_USER, 404);
  return row;
}

/**
 * That it's really them: their current password and, if they have two-factor
 * verification, their app's code. Without the code, `INVALID_TWO_FACTOR_CODE`, which is
 * what tells the client to ask for it (same as when deleting the account).
 *
 * The hash is read from `accounts` with Drizzle and checked with Better Auth's own
 * verifier: it's the one that wrote it.
 */
export async function confirmIdentity(
  row: UserRow,
  input: { readonly password?: string | undefined; readonly code?: string | undefined },
  headers: Headers,
): Promise<void> {
  const [credential] = await db
    .select({ password: schema.accounts.password })
    .from(schema.accounts)
    .where(and(eq(schema.accounts.userId, row.id), eq(schema.accounts.providerId, 'credential')))
    .limit(1);
  const context = await auth.$context;
  const valid =
    credential?.password != null &&
    input.password !== undefined &&
    (await context.password.verify({ hash: credential.password, password: input.password }));
  if (!valid) {
    throw new ApiError(ErrorCode.INVALID_CREDENTIALS, 403, {
      password: 'That isn’t your password.',
    });
  }

  if (row.twoFactorEnabled) {
    if (input.code === undefined) throw new ApiError(ErrorCode.INVALID_TWO_FACTOR_CODE, 403);
    // Better Auth checks the code with the caller's session, like when enabling it.
    try {
      await auth.api.verifyTOTP({ headers, body: { code: input.code } });
    } catch (error) {
      if (error instanceof APIError) throw new ApiError(ErrorCode.INVALID_TWO_FACTOR_CODE, 403);
      throw error;
    }
  }
}

/** Only a registered account has sign-in credentials to change. */
async function registeredAndConfirmed(
  userId: bigint,
  input: { readonly password?: string | undefined; readonly code?: string | undefined },
  headers: Headers,
): Promise<UserRow> {
  const row = await rowOf(userId);
  if (row.isAnonymous) throw new ApiError(ErrorCode.ACCOUNT_NOT_CLAIMED, 403);
  await confirmIdentity(row, input, headers);
  return row;
}

/**
 * Turns two-step verification off, with the password **and** the current code. Better
 * Auth's `/two-factor/disable` asked for the password alone, so whoever had it and an open
 * session took the second factor off (docs/09, 2FA); it's closed over HTTP and called from
 * here. Better Auth replaces the session when doing it: the new cookie is returned for the
 * response.
 */
export async function disableTwoFactor(
  userId: bigint,
  input: TwoFactorConfirmation,
  headers: Headers,
): Promise<string[]> {
  const row = await registeredAndConfirmed(userId, input, headers);
  if (!row.twoFactorEnabled) throw new ApiError(ErrorCode.INVALID_BODY, 400);
  const { headers: out } = await auth.api.disableTwoFactor({
    headers,
    body: { password: input.password },
    returnHeaders: true,
  });
  return out.getSetCookie();
}

/**
 * New backup codes (the old ones stop working), with the password and the current code:
 * the same reason as turning it off. Better Auth's route is closed over HTTP.
 */
export async function regenerateBackupCodes(
  userId: bigint,
  input: TwoFactorConfirmation,
  headers: Headers,
): Promise<readonly string[]> {
  const row = await registeredAndConfirmed(userId, input, headers);
  if (!row.twoFactorEnabled) throw new ApiError(ErrorCode.INVALID_BODY, 400);
  const { backupCodes } = await auth.api.generateBackupCodes({
    headers,
    body: { password: input.password },
  });
  return backupCodes;
}

/**
 * Changes the password. With `revokeOtherSessions`, it closes all their sessions except
 * this one (`currentSession`): the others stop being valid in the API right away, and the
 * gateway closes their connections with 4012 (`SESSIONS_REVOKED`). On this device one
 * stays signed in.
 */
export async function changePassword(
  userId: bigint,
  currentSession: string,
  input: ChangePassword,
  headers: Headers,
): Promise<void> {
  await registeredAndConfirmed(userId, input, headers);
  if (input.newPassword === input.password) {
    throw new ApiError(ErrorCode.INVALID_BODY, 400, {
      newPassword: 'The new password is the same as the current one.',
    });
  }

  const context = await auth.$context;
  const hash = await context.password.hash(input.newPassword);
  await db
    .update(schema.accounts)
    .set({ password: hash, updatedAt: new Date() })
    .where(and(eq(schema.accounts.userId, userId), eq(schema.accounts.providerId, 'credential')));

  if (input.revokeOtherSessions === true) {
    await db
      .delete(schema.sessions)
      .where(
        and(eq(schema.sessions.userId, userId), ne(schema.sessions.id, BigInt(currentSession))),
      );
    await revokeGatewayTickets(userId, { keepSessionId: currentSession });
    await publishToUser(userId, GatewayEvent.SESSIONS_REVOKED, { keepSessionId: currentSession });
  }
}

/**
 * Requests changing the email. It doesn't change yet: Better Auth sends a link to the
 * **new** email and the change happens when it's opened (`auth.ts`). That way nobody ends
 * up with an email that isn't theirs, nor mistypes it and loses the way to recover the
 * account.
 *
 * If the email already belongs to another account, Better Auth answers the same and sends
 * nothing: saying "that email is already taken" would serve to find out who has an
 * account.
 */
export async function requestEmailChange(
  userId: bigint,
  input: ChangeEmail,
  headers: Headers,
): Promise<void> {
  const row = await registeredAndConfirmed(userId, input, headers);
  const newEmail = input.email.trim().toLowerCase();
  if (newEmail === row.email.toLowerCase()) {
    throw new ApiError(ErrorCode.INVALID_BODY, 400, {
      email: 'That’s already your email address.',
    });
  }
  await auth.api.changeEmail({
    headers,
    body: { newEmail, callbackURL: EMAIL_CALLBACK },
  });
}

/** Changes the username, with the same rules as when signing up. */
export async function changeUsername(
  userId: bigint,
  input: ChangeUsername,
  headers: Headers,
): Promise<PublicUser> {
  const row = await registeredAndConfirmed(userId, input, headers);
  // The schema has already lowercased it.
  if (input.username === row.username.toLowerCase()) return toOwnUser(row);

  let changed: UserRow | undefined;
  try {
    [changed] = await db
      .update(schema.users)
      .set({ username: input.username, updatedAt: new Date() })
      .where(eq(schema.users.id, userId))
      .returning();
  } catch (error) {
    throw translateUniqueViolation(error);
  }
  if (!changed) throw new ApiError(ErrorCode.UNKNOWN_USER, 404);

  // The username is seen on their profile and in lists: whoever sees it is told.
  return announceProfile(changed);
}
