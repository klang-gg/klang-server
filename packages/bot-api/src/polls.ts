/**
 * Polls through `/api/v10` (Klang 0.0.27, U12; docs/12, 12.9, "El bloque 6"): Discord's poll
 * request turned into Klang's (`createPollSchema`, the same rules as a person's), the page of who
 * voted an answer, and the vote events.
 *
 * What maps and what doesn't:
 * - `question.text` → the question (300 characters), and each answer's `poll_media` → its text
 *   (55) and its emoji (a Unicode one by `name`, a server one by `id`: the API keeps it only if
 *   the bot can use it, as it does for a person);
 * - `duration` in hours, **only** the ones Klang offers (1, 4, 8, 24, 72 and 168; Discord takes up
 *   to 768): anything else is a `50035` that says which, never a silent change;
 * - from 2 to 10 answers (Discord takes 1): one alone is a `50035`;
 * - `allow_multiselect` as is, and `layout_type` only `1` (the only one Discord has).
 */
import { createPollSchema, EMOJI_NAME_PATTERN, type CreatePoll } from '@klang/shared';
import type {
  GatewayMessagePollVoteDispatchData,
  RESTGetAPIPollAnswerVotersResult,
} from 'discord-api-types/v10';
import { z } from 'zod';

import { compatId, internalIdString } from './ids.js';

/** An answer's emoji as Discord sends it: `{ name }` (Unicode) or `{ id, name?, animated? }`. */
const apiPollEmojiSchema = z.object({
  id: z.union([z.string(), z.number()]).nullish(),
  name: z.string().nullish(),
  animated: z.boolean().nullish(),
});

/**
 * An emoji in the text form Klang keeps (`😀`, `name:id`, `a:name:id`), with the id internal.
 * A server emoji without a usable name gets a placeholder: the API swaps it for the real one.
 */
function emojiText(emoji: z.output<typeof apiPollEmojiSchema> | null | undefined): string | null {
  if (emoji === null || emoji === undefined) return null;
  if (emoji.id !== null && emoji.id !== undefined) {
    const id = internalIdString(emoji.id);
    if (id === null) return '';
    const name =
      emoji.name !== null && emoji.name !== undefined && EMOJI_NAME_PATTERN.test(emoji.name)
        ? emoji.name
        : 'emoji';
    return `${emoji.animated === true ? 'a:' : ''}${name}:${id}`;
  }
  return emoji.name ?? null;
}

/** Where a problem of Klang's poll goes in Discord's body. */
function apiPath(path: readonly PropertyKey[]): (string | number)[] {
  const [first, index, field] = path;
  if (first === 'question') return ['question', 'text'];
  if (first === 'answers' && typeof index === 'number') {
    return ['answers', index, 'poll_media', field === 'emoji' ? 'emoji' : 'text'];
  }
  if (first === 'answers') return ['answers'];
  if (first === 'allowMultiselect') return ['allow_multiselect'];
  return [String(first ?? 'poll')];
}

/** `poll` when sending a message: Discord's request → Klang's `CreatePoll`. */
export const apiPollCreateSchema = z
  .object({
    question: z.object({ text: z.string() }),
    answers: z.array(
      z.object({
        answer_id: z.number().int().optional(),
        poll_media: z.object({ text: z.string().nullish(), emoji: apiPollEmojiSchema.nullish() }),
      }),
    ),
    duration: z.number().int().nullish(),
    allow_multiselect: z.boolean().nullish(),
    layout_type: z.literal(1, { message: 'Klang has only the default layout (1).' }).nullish(),
    // What a library may copy from a poll it read: ignored, as Discord does.
    expiry: z.unknown().optional(),
    results: z.unknown().optional(),
  })
  .transform((poll, context): CreatePoll => {
    const parsed = createPollSchema.safeParse({
      question: poll.question.text,
      answers: poll.answers.map((answer) => ({
        text: answer.poll_media.text ?? '',
        emoji: emojiText(answer.poll_media.emoji),
      })),
      allowMultiselect: poll.allow_multiselect ?? false,
      duration: poll.duration ?? 24,
    });
    if (parsed.success) return parsed.data;
    for (const issue of parsed.error.issues) {
      context.addIssue({ code: 'custom', message: issue.message, path: apiPath(issue.path) });
    }
    return z.NEVER;
  });

/** `GET /channels/{id}/polls/{message}/answers/{answer}`: `after` a user, 1-100 (25 by default). */
export const pollVotersQuerySchema = z.object({
  after: z
    .string()
    .transform((raw, context) => {
      const id = internalIdString(raw);
      if (id === null) {
        context.addIssue({ code: 'custom', message: 'Not a valid ID.' });
        return z.NEVER;
      }
      return id;
    })
    .optional(),
  limit: z.coerce.number().int().min(1).max(100).default(25),
});

/** The voters' page: `{ users }`, as Discord's. */
export function toApiPollVoters(
  users: RESTGetAPIPollAnswerVotersResult['users'],
): RESTGetAPIPollAnswerVotersResult {
  return { users: [...users] };
}

/** Klang's `MESSAGE_POLL_VOTE_UPDATE`, with what the vote added and took away. */
export interface PollVoteChange {
  readonly guildId: string;
  readonly channelId: string;
  readonly messageId: string;
  readonly userId: string;
  readonly added?: readonly number[] | undefined;
  readonly removed?: readonly number[] | undefined;
}

/**
 * The `MESSAGE_POLL_VOTE_REMOVE` and `MESSAGE_POLL_VOTE_ADD` a vote is for Discord, one per
 * answer, the removed ones first (changing a vote is taking one away and putting another). Without
 * `added` and `removed` (an 0.0.26 API) nothing: the change can't be told from the event.
 */
export function toApiPollVoteEvents(
  vote: PollVoteChange,
  options: { readonly private: boolean },
): {
  name: 'MESSAGE_POLL_VOTE_ADD' | 'MESSAGE_POLL_VOTE_REMOVE';
  data: GatewayMessagePollVoteDispatchData;
}[] {
  const base = {
    user_id: compatId(vote.userId),
    channel_id: compatId(vote.channelId),
    message_id: compatId(vote.messageId),
    ...(options.private ? {} : { guild_id: compatId(vote.guildId) }),
  };
  return [
    ...(vote.removed ?? []).map((answerId) => ({
      name: 'MESSAGE_POLL_VOTE_REMOVE' as const,
      data: { ...base, answer_id: answerId },
    })),
    ...(vote.added ?? []).map((answerId) => ({
      name: 'MESSAGE_POLL_VOTE_ADD' as const,
      data: { ...base, answer_id: answerId },
    })),
  ];
}
