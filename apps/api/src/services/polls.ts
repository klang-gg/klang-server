/**
 * A poll's actions, with an explicit actor (docs/12, 12.2; docs/02, polls): closing it early and
 * reading who voted an answer. Taken out of the `/api/v1` handlers (0.0.27, U12) so a bot
 * (`/api/v10`: `POST …/polls/{id}/expire` and `GET …/polls/{id}/answers/{answer}`) runs the same
 * checks. Creating one goes with its message (`sendMessageAs`), and voting stays a person's:
 * bots don't vote, in Discord either.
 */
import { ErrorCode, type PublicUser } from '@klang/shared';

import { ApiError } from '../errors.js';
import { requireMessage } from '../messages.js';
import { requireConversationAccess } from '../permissions.js';
import { endPoll, pollVoters } from '../polls.js';
import { BUCKETS } from '../rate-limit.js';

import type { Actor, ServiceContext } from './actor.js';

/**
 * Closes a poll early: only its creator (Discord too), seeing the channel, with the edit bucket.
 * Publishes the closing and its `poll_result` notice (docs/02, polls). `false` if it was already
 * closed (no event).
 */
export async function endPollAs(
  actor: Actor,
  channelId: bigint,
  messageId: bigint,
  ctx: ServiceContext,
): Promise<boolean> {
  await requireConversationAccess(channelId, actor.userId);
  await ctx.rateLimit(BUCKETS.messageEdit, actor.userId.toString());
  const message = await requireMessage(messageId, channelId);
  if (message.authorId !== actor.userId) {
    throw new ApiError(ErrorCode.MISSING_PERMISSIONS, 403);
  }
  return endPoll(messageId, channelId);
}

/** Who voted for an answer, by id with a cursor. Whoever sees the channel sees it. */
export async function pollVotersAs(
  actor: Actor,
  channelId: bigint,
  messageId: bigint,
  query: { readonly answerId: number; readonly after: bigint | undefined; readonly limit: number },
  ctx: ServiceContext,
): Promise<PublicUser[]> {
  await requireConversationAccess(channelId, actor.userId);
  await ctx.rateLimit(BUCKETS.pollVoters, actor.userId.toString());
  return pollVoters({ messageId, channelId, ...query });
}
