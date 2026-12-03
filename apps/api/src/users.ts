/**
 * Operations on the user's own row.
 *
 * The important thing in this file is `claimAnonymousAccount`: it turns an anonymous
 * account into a registered one **on the same row**, without touching the `id`. That's
 * why the path the Better Auth `anonymous` plugin brings isn't used: it creates a new user
 * and deletes the old one.
 */
import { and, eq, schema } from '@klang/db';
import { ErrorCode, generate } from '@klang/shared';

import { auth } from './auth.js';
import { db } from './db.js';
import { ApiError } from './errors.js';

/** Unique constraint violation in Postgres. */
const UNIQUE_VIOLATION = '23505';

export interface ClaimInput {
  readonly userId: bigint;
  readonly email: string;
  readonly username: string;
  readonly password: string;
  readonly displayName: string;
}

export async function claimAnonymousAccount(input: ClaimInput): Promise<void> {
  const context = await auth.$context;
  const passwordHash = await context.password.hash(input.password);

  try {
    await db.transaction(async (tx) => {
      const updated = await tx
        .update(schema.users)
        .set({
          email: input.email,
          username: input.username,
          displayName: input.displayName,
          isAnonymous: false,
          emailVerified: false,
          updatedAt: new Date(),
        })
        // The WHERE's `is_anonymous = true` isn't decoration: it makes two simultaneous
        // requests unable to claim the same account twice.
        .where(and(eq(schema.users.id, input.userId), eq(schema.users.isAnonymous, true)))
        .returning({ id: schema.users.id });

      if (updated.length === 0) {
        throw new ApiError(ErrorCode.ACCOUNT_ALREADY_CLAIMED, 409);
      }

      await tx.insert(schema.accounts).values({
        id: generate(),
        userId: input.userId,
        // For the `credential` provider, Better Auth uses the user's id.
        accountId: input.userId.toString(),
        providerId: 'credential',
        password: passwordHash,
      });
    });
  } catch (error) {
    throw translateUniqueViolation(error);
  }
}

export interface UniqueViolation {
  // postgres.js calls it `constraint_name`; other clients, `constraint`.
  readonly constraint_name?: string;
  readonly constraint?: string;
}

/**
 * Looks for the unique index violation in the chain of causes.
 *
 * Drizzle doesn't let postgres.js's error through as is: it wraps it in a
 * `DrizzleQueryError` and hangs it from `cause`. Looking only at the top error made an
 * already taken username end in a 500 instead of an understandable message.
 */
export function findUniqueViolation(error: unknown): UniqueViolation | null {
  let current: unknown = error;

  // Depth cap: a circular chain of causes would hang the process.
  for (let depth = 0; depth < 5 && typeof current === 'object' && current !== null; depth++) {
    if ('code' in current && current.code === UNIQUE_VIOLATION) return current as UniqueViolation;
    current = (current as { cause?: unknown }).cause;
  }

  return null;
}

export function translateUniqueViolation(error: unknown): unknown {
  const violation = findUniqueViolation(error);
  if (!violation) return error;

  const constraint = violation.constraint_name ?? violation.constraint ?? '';
  if (constraint.includes('username')) return new ApiError(ErrorCode.USERNAME_TAKEN, 409);
  if (constraint.includes('email')) return new ApiError(ErrorCode.EMAIL_TAKEN, 409);
  return error;
}
