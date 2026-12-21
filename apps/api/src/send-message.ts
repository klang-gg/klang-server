/**
 * Sending a message end to end: mentions, Postgres, the event and the counters.
 *
 * It's the path of a person's or a bot's message (`sendMessageAs`, services/messages.ts, which
 * checks the permission, the rate limit, AutoMod and slowmode first), that of sending an invite
 * to a friend (`POST /invites/:code/messages`) and, since 0.0.23, that of an incoming webhook
 * (`POST /api/webhooks/:id/:token`, docs/02): a message is a message wherever it comes from,
 * and if each route built its own, one would forget to add the unread count or write the
 * notification. The caller has already checked the permission and the rate limit; the
 * `direct_messages` feature limit is checked here (docs/02, limiting features), so no route
 * that sends to a DM or a group can forget it.
 *
 * The order (docs/01, a message's path): it's written to Postgres, published to
 * Valkey for the gateway, responded to, and **afterwards** the accessory bits (unreads and
 * mentions, notifications, the phone's notifications' queue, stats and link previews), in the
 * background and with retries.
 * None of the accessory bits makes the writer or the readers wait.
 */
import type { schema } from '@klang/db';
import { GatewayEvent } from '@klang/protocol';
import { MessageFlag, messagePlainText, textDisplayContents } from '@klang/shared';
import type {
  AllowedMentions,
  CreatePoll,
  Message,
  MessageWebhook,
  RichEmbed,
  StoredComponent,
} from '@klang/shared';
import type { FastifyBaseLogger } from 'fastify';

import type { NewAttachments } from './attachments.js';
import { prepareAccept, prepareReopen } from './conversation-events.js';
import { resolveAuthorEmojis } from './emojis.js';
import { publishToConversation } from './gateway.js';
import { scheduleLinkPreviews } from './link-previews/index.js';
import { countUnread, narrowMentions, resolveMentions, type Mentions } from './mentions.js';
import { createMessage, markRead, type MessageInteraction } from './messages.js';
import { notifyMessage } from './notifications.js';
import { preparePollAnswers } from './polls.js';
import { queueMessagePush } from './push/queue.js';
import { countMessage } from './stats/count.js';
import { sendableSticker } from './stickers.js';
import { announceRevival, followOnMessage, wasInactive } from './threads.js';
import { phase } from './timing.js';
import { assertNotLimited, type AccountState } from './validity.js';

/**
 * Who sends: a person (the usual), or an incoming webhook (docs/02, incoming webhooks). A
 * webhook isn't an account: its message has no author, carries `webhook` instead, its
 * mentions come already resolved with its own rules (`resolveWebhookMentions`), and nothing
 * of what's per person applies (custom emojis by membership, marking one's own as read, the
 * stats per member).
 */
type Sender =
  | {
      readonly authorId: bigint;
      readonly webhook?: undefined;
      readonly mentions?: undefined;
    }
  | {
      readonly authorId: null;
      readonly webhook: MessageWebhook;
      readonly mentions: Mentions;
    };

export async function sendMessage(
  input: Sender & {
    readonly guildId: bigint;
    readonly channelId: bigint;
    /** The author's permissions in the channel: they decide whether `@everyone` really mentions. */
    readonly permissions: bigint;
    /** From the channel access: the mentions don't ask it again, and it decides the limit below. */
    readonly guildType: 'dm' | 'group' | 'server';
    /** The author's account state (the session has it): its `direct_messages` limit. */
    readonly account: Pick<AccountState, 'limits'>;
    /**
     * In a DM that either of the two has closed (it comes from the channel access, docs/02,
     * closing a DM), the other user: the message reopens it. Without it, nothing is checked.
     */
    readonly reopenDmWith?: bigint | null | undefined;
    /**
     * Klang 0.0.28 (R2): in a DM that is in the author's message requests (it comes from the
     * channel access, docs/02 `request_since`), the other user: replying accepts it. Without it,
     * nothing is checked.
     */
    readonly acceptRequestWith?: bigint | null | undefined;
    /**
     * In a thread (docs/02, threads): the thread's row and its channel's, from the access. Its
     * events go to whoever sees the channel (`visibleIn`), and whoever writes (or is mentioned)
     * follows it. Without them, a channel's message.
     */
    readonly thread?:
      | {
          readonly row: typeof schema.channels.$inferSelect;
          readonly parent: typeof schema.channels.$inferSelect;
        }
      | null
      | undefined;
    readonly content: string;
    readonly replyToId?: bigint | undefined;
    readonly attachmentIds?: bigint[] | undefined;
    /** Files the API has just stored for it (a bot's or a webhook's, 0.0.27, U7). */
    readonly newAttachments?: NewAttachments | undefined;
    readonly nonce?: string | undefined;
    /** A poll (docs/02, polls): the message goes without text or attachments. */
    readonly poll?: CreatePoll | undefined;
    /** A sticker from a server the writer is in (docs/02, server stickers). */
    readonly stickerId?: bigint | undefined;
    /** A webhook's rich embeds, already cleaned. */
    readonly richEmbeds?: readonly RichEmbed[] | undefined;
    /** A webhook's or a bot's `flags`: `SUPPRESS_EMBEDS` and, with components, `IS_COMPONENTS_V2`. */
    readonly flags?: number | undefined;
    /**
     * A bot's components (0.0.27), already checked and resolved. Their text displays mention
     * like the text (narrowed by `allowed_mentions` the same), and a v2 message's bell excerpt is
     * their text.
     */
    readonly components?: readonly StoredComponent[] | undefined;
    /**
     * A bot's `allowed_mentions` (docs/12, 12.5): narrows the mentions resolved with the
     * author's permissions (`narrowMentions`). A webhook's come already narrowed in `mentions`.
     */
    readonly allowedMentions?: AllowedMentions | null | undefined;
    /** A bot's answer to an interaction (0.0.26, U6): its type and what was used, by whom. */
    readonly interaction?: MessageInteraction | undefined;
    readonly log: FastifyBaseLogger;
  },
): Promise<Message> {
  const { guildId, channelId, authorId, log, poll } = input;
  // Without a query: the limits come with the session's account state.
  if (input.guildType !== 'server') assertNotLimited(input.account, 'direct_messages');
  /**
   * Who the accessory bits count against: the author or, for a webhook, its id (a snowflake
   * like a user's, never one): its link previews' bucket, and the "author" nobody notifies.
   */
  const senderId = authorId ?? BigInt(input.webhook.id);
  // Custom emojis from servers the writer isn't in, as `:name:`, and the mentions that
  // count, at the same time: swapping an emoji for its `:name:` neither creates nor removes
  // mentions. Without custom emojis or mentions, neither of the two asks anything. Those in
  // a poll's answers, the same (the ones they can't use are removed). And the sticker, if
  // there is one: it must be from a server the writer is in (otherwise it doesn't go out),
  // in the same batch, without adding a round trip (docs/02, server stickers).
  // A webhook's text goes as written: it isn't in any server, and its emojis are the
  // service's (Discord doesn't touch them either). Its mentions come already resolved.
  const [content, mentions, answers, sticker] = await phase('prepare', () =>
    Promise.all([
      authorId === null ? input.content : resolveAuthorEmojis(authorId, input.content),
      input.mentions ??
        resolveMentions({
          guildId,
          content: mentionText(input.content, input.components),
          authorPermissions: input.permissions,
          guildType: input.guildType,
        }).then((resolved) => narrowMentions(resolved, input.allowedMentions)),
      poll === undefined || authorId === null ? null : preparePollAnswers(authorId, poll),
      input.stickerId === undefined || authorId === null
        ? undefined
        : sendableSticker(authorId, input.stickerId),
    ]),
  );

  // Postgres first, then the event. If the DM is closed for someone, it's
  // reopened at the same time it's written: no extra round trip in a row.
  const reopenWith = input.reopenDmWith ?? null;
  // Replying to a DM in your message requests accepts it (R2), at the same time too.
  const acceptWith = input.acceptRequestWith ?? null;
  const [message, announceReopen, announceAccept] = await Promise.all([
    phase('insert', () =>
      createMessage({
        channelId,
        guildId,
        authorId,
        content,
        replyToId: input.replyToId,
        attachmentIds: input.attachmentIds,
        newAttachments: input.newAttachments,
        nonce: input.nonce,
        mentions,
        sticker,
        webhook: input.webhook,
        richEmbeds: input.richEmbeds,
        flags: input.flags,
        components: input.components,
        interaction: input.interaction,
        poll:
          poll === undefined || answers === null
            ? undefined
            : {
                question: poll.question,
                answers,
                allowMultiselect: poll.allowMultiselect,
                duration: poll.duration,
              },
      }),
    ),
    reopenWith === null || authorId === null
      ? null
      : phase('reopen', () => prepareReopen(guildId, channelId, [authorId, reopenWith])),
    acceptWith === null || authorId === null
      ? null
      : phase('accept', () => prepareAccept(guildId, channelId, [authorId, acceptWith], authorId)),
  ]);

  // Whoever had it closed gets the conversation before the message (docs/03, closing a DM): through
  // their channel and in this order, so their client already has it when it arrives.
  if (announceReopen) {
    await phase('reopen', () => announceReopen(BigInt(message.id)));
  }
  if (announceAccept) await phase('accept', announceAccept);
  const thread = input.thread ?? null;
  await phase('publish', () =>
    publishToConversation(thread?.parent ?? null, guildId, GatewayEvent.MESSAGE_CREATE, message),
  );

  // The accessory bits, on the next turn of the loop: the response goes out first.
  setImmediate(() => {
    // Its links' previews, in the background: they arrive with a MESSAGE_UPDATE. Not if the
    // sender asked for none (a webhook's `SUPPRESS_EMBEDS`).
    if ((message.flags & MessageFlag.SUPPRESS_EMBEDS) === 0) {
      scheduleLinkPreviews({
        id: BigInt(message.id),
        guildId,
        authorId: senderId,
        content: message.content,
        previous: null,
      });
    }
    // The server's stats (docs/02): one trip to Valkey, without waiting for it. A webhook's
    // counts for the channel, not for a member (0n, like a join without a channel).
    countMessage({
      guildId,
      channelId,
      authorId: authorId ?? 0n,
      hasAttachments: message.attachments.length > 0,
    });
    // The phone's notifications (docs/19, M2): queued once the counters are added (or their
    // first attempt failed), so the icon's number the consumer reads already counts this
    // message. One Valkey trip, only with push configured; nothing in Postgres.
    let pushQueued = false;
    const queuePush = (): void => {
      if (pushQueued) return;
      pushQueued = true;
      inBackground(
        log,
        'queue the phone notifications',
        () => queueMessagePush(message, thread?.parent.id ?? null),
        [],
      );
    };
    inBackground(log, 'add the unreads and the mentions', () =>
      countUnread({
        guildId,
        channelId,
        authorId: senderId,
        mentions,
        inThread: thread !== null,
      }).finally(queuePush),
    );
    // Your own is read for the database too, and not only in your sessions (which consider
    // it read when their `MESSAGE_CREATE` arrives, without another event): without this,
    // what you wrote without having the conversation open (an invite sent to a friend from
    // its dialog) came back unread on the next READY. And this way the client doesn't have
    // to mark as read what it has just written: one request less per message. A webhook
    // reads nothing.
    if (authorId !== null) {
      inBackground(log, 'mark your own message as read', () =>
        markRead(authorId, channelId, BigInt(message.id)),
      );
    }
    // In a thread, whoever writes and whoever is mentioned by name follow it (docs/02,
    // threads). Inserting the same follow twice changes nothing: it can be retried.
    if (thread !== null) {
      inBackground(log, 'follow the thread', () =>
        followOnMessage({ thread: thread.row, authorId, mentionedIds: mentions.userIds }),
      );
      // It was out of the active window: its followers get it back under its channel
      // (docs/03, `revived`). Its row is the access's, from before this message.
      if (wasInactive(thread.row.lastMessageId)) {
        inBackground(log, 'announce the revived thread', () => announceRevival(thread.row));
      }
    }
    // No retry: it writes the notifications and then announces them, and repeating it
    // after a half-failure would duplicate them. If it fails, it stays in the log.
    inBackground(
      log,
      'write the notifications',
      () =>
        notifyMessage({
          guildId,
          channelId,
          messageId: BigInt(message.id),
          authorId,
          webhook:
            input.webhook === undefined
              ? undefined
              : { name: input.webhook.name, avatarUrl: input.webhook.avatarUrl },
          // A v2 message says it in its components: the bell's excerpt is their text.
          content: messagePlainText(content, input.components),
          mentions,
          replyToId: input.replyToId ?? null,
        }),
      [],
    );
  });

  return message;
}

/**
 * The text whose mentions count: the message's, and a bot's text displays (0.0.27), which read
 * like it. Without components, just the text (nothing else is built).
 */
export function mentionText(
  content: string,
  components: readonly StoredComponent[] | null | undefined,
): string {
  if (components === null || components === undefined || components.length === 0) return content;
  const texts = textDisplayContents(components);
  return texts.length === 0 ? content : [content, ...texts].join('\n');
}

/** The waits before each retry of the accessory bits. */
const RETRIES_MS = [500, 3_000];

/**
 * A message's accessory bits, in the background, with retries and to the log if it doesn't
 * work out: a one-off database failure (a PgBouncer cut, a restart) doesn't leave a message
 * without its unreads. Only what writes in a single final statement is retried (either it
 * was applied whole or not at all). No persistent queue, like email (docs/01): if the API
 * stops right then, that counter or that notification is lost, not the message (that one
 * is already in Postgres and delivered).
 */
export function inBackground(
  log: FastifyBaseLogger,
  what: string,
  work: () => Promise<unknown>,
  waits: readonly number[] = RETRIES_MS,
): void {
  const attempt = (n: number): void => {
    work().catch((error: unknown) => {
      const wait = waits[n];
      if (wait === undefined) {
        log.error({ err: error, attempts: n + 1 }, `could not ${what}`);
        return;
      }
      log.warn({ err: error, attempt: n + 1 }, `could not ${what}: retrying`);
      setTimeout(() => {
        attempt(n + 1);
      }, wait).unref();
    });
  };
  attempt(0);
}
