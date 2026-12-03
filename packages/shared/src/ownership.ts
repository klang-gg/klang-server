/**
 * Transferring a server's ownership (docs/02, ownership transfer; Klang 0.0.20), as in
 * Discord: only the owner, to another member, confirmed with the password (and the 2FA code).
 * Shared by the API, which decides, and the app, which only offers it to whom it would work.
 */
import { z } from 'zod';

import { PASSWORD_MAX_LENGTH, snowflakeSchema } from './user.js';

/**
 * `PUT /guilds/:guildId/owner`: to whom, and the confirmation that it's you, as when
 * deleting the account or changing the password (`confirmIdentity`). Closed: nothing else.
 */
export const transferOwnershipSchema = z.strictObject({
  userId: snowflakeSchema,
  password: z.string().min(1).max(PASSWORD_MAX_LENGTH),
  code: z
    .string()
    .trim()
    .regex(/^\d{6}$/, { message: 'The code is 6 digits.' })
    .optional(),
});
export type TransferOwnership = z.infer<typeof transferOwnershipSchema>;

/**
 * Why a server can't be handed to someone (`4070`, `details.reason`):
 * - `self`: it's already yours;
 * - `not_member`: they aren't in the server;
 * - `anonymous`: a guest account, which lives in a browser and can be lost with it (and
 *   can't create servers either, docs/00);
 * - `bot`: the user of an application (0.0.25, docs/12): a bot doesn’t own anything;
 * - `unavailable`: the account is deleted, has its deletion pending or a platform sanction in
 *   force, so it couldn't look after the server.
 */
export const OWNERSHIP_TRANSFER_REFUSALS = [
  'self',
  'not_member',
  'anonymous',
  'bot',
  'unavailable',
] as const;
export type OwnershipTransferRefusal = (typeof OWNERSHIP_TRANSFER_REFUSALS)[number];

/** What the API knows about whoever would receive the server. */
export interface OwnershipCandidate {
  readonly userId: string;
  readonly isMember: boolean;
  readonly isAnonymous: boolean;
  readonly isBot: boolean;
  /** Deleted, with the deletion pending or with a platform sanction in force. */
  readonly unavailable: boolean;
}

/** Why the server can't go to that person, or `null` if it can. In this order. */
export function ownershipTransferRefusal(
  ownerId: string,
  candidate: OwnershipCandidate,
): OwnershipTransferRefusal | null {
  if (candidate.userId === ownerId) return 'self';
  if (!candidate.isMember) return 'not_member';
  if (candidate.isBot) return 'bot';
  if (candidate.isAnonymous) return 'anonymous';
  if (candidate.unavailable) return 'unavailable';
  return null;
}
