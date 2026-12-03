/**
 * The account and GDPR (phase 9): exporting the data and deleting the account. Shared by
 * the app (Settings) and the API. The full flow is in docs/02, GDPR.
 */
import { z } from 'zod';

import { PASSWORD_MAX_LENGTH, passwordSchema } from './user.js';
import { usernameSchema } from './username.js';

/**
 * Days between asking to delete a registered account and doing it. In that window, signing
 * in again recovers it. Anonymous ones are deleted on the spot: without a password, closing
 * their session is losing it, and they couldn't come back to cancel it.
 */
export const DELETION_GRACE_DAYS = 30;

/**
 * The confirmation for deleting the account. A registered one gives its password (and the
 * authenticator app code if it has two-step verification); an anonymous one, which has no
 * password, types its username.
 */
export const requestDeletionSchema = z.object({
  password: z.string().min(1).max(PASSWORD_MAX_LENGTH).optional(),
  code: z
    .string()
    .trim()
    .regex(/^\d{6}$/, { message: 'The code is 6 digits.' })
    .optional(),
  username: z.string().trim().min(1).max(64).optional(),
});
export type RequestDeletion = z.infer<typeof requestDeletionSchema>;

/** Whether the account has a deletion pending, and for when. */
export interface DeletionStatus {
  /** ISO; null if there's no deletion pending. */
  readonly scheduledFor: string | null;
}

/** What prevents deleting the account: servers of theirs with more people (docs/02). */
export interface DeletionBlockingServer {
  readonly id: string;
  readonly name: string;
  readonly memberCount: number;
}

/** What requesting the deletion answers. */
export interface DeletionRequested {
  /** ISO of when it will be deleted; null if it has already been deleted (anonymous accounts). */
  readonly scheduledFor: string | null;
}

/** File name of the export: `klang-data-<username>-<YYYY-MM-DD>.json`. */
export function exportFileName(username: string, date: Date): string {
  const clean = username.replace(/[^a-z0-9._-]/gi, '') || 'account';
  return `klang-data-${clean}-${date.toISOString().slice(0, 10)}.json`;
}

// --- The sign-in data: password, email and username ---

/** The six-digit code of the authenticator app (2FA). */
const twoFactorCodeSchema = z
  .string()
  .trim()
  .regex(/^\d{6}$/, { message: 'The code is 6 digits.' });

/**
 * What confirms it's you before touching your sign-in data: the current password and, if
 * you have two-step verification, your app's code. Sitting in front of an open session
 * isn't enough to take over the account.
 */
const confirmationSchema = z.object({
  password: z.string().min(1, { message: 'Enter your password.' }).max(PASSWORD_MAX_LENGTH),
  code: twoFactorCodeSchema.optional(),
});

export const changePasswordSchema = confirmationSchema.extend({
  newPassword: passwordSchema,
  /** Signs out of the other devices; this one stays signed in. */
  revokeOtherSessions: z.boolean().default(false),
});

export const changeEmailSchema = confirmationSchema.extend({
  email: z.email({ message: 'That email address doesn’t look right.' }).max(254),
});

export const changeUsernameSchema = confirmationSchema.extend({
  username: usernameSchema,
});

/**
 * Turning two-step verification off or getting new backup codes: only the password and the
 * app's code. Better Auth's own routes asked for the password alone (docs/09, 2FA).
 */
export const twoFactorConfirmationSchema = confirmationSchema;

/** The new backup codes: shown once, never again. */
export interface BackupCodes {
  readonly backupCodes: readonly string[];
}

export type ChangePassword = z.input<typeof changePasswordSchema>;
export type TwoFactorConfirmation = z.input<typeof twoFactorConfirmationSchema>;
export type ChangeEmail = z.input<typeof changeEmailSchema>;
export type ChangeUsername = z.input<typeof changeUsernameSchema>;
