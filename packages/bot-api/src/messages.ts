/**
 * Messages in the bots' shape (docs/12, 5.6 and 11.2): the author (a person, a bot, a webhook or
 * a deleted account), the text with its ids translated, attachments, the author's embeds and the
 * link previews, reactions, the sticker, the poll as far as Discord's shape goes, mentions, the
 * referenced message and the thread. One function for the REST and one for the gateway, which
 * adds what Discord's events carry (`guild_id`, `member`, the mentions' members).
 */
import {
  type Attachment,
  type Embed,
  type Message,
  MessageFlag,
  parseReactionEmoji,
  type Poll,
  type ReactionSummary,
  type RichEmbed,
} from '@klang/shared';
import type {
  APIApplicationCommandInteractionMetadata,
  APIAttachment,
  APIEmbed,
  APIEmbedField,
  APIMessage,
  APIMessageReference,
  APIPartialEmoji,
  APIPoll,
  APIReaction,
  APIUser,
  EmbedType,
} from 'discord-api-types/v10';

import { toApiComponents } from './components.js';
import { toApiStickerItem, toApiThread } from './guilds.js';
import { compatId, textIdsToCompat, type GuildIdContext } from './ids.js';
import {
  toApiChannelType,
  toApiMessageFlags,
  toApiMessageType,
  type KlangChannelType,
} from './types.js';
import {
  deletedApiUser,
  toApiMemberWithoutUser,
  toApiUser,
  webhookApiUser,
  type ApiMemberWithoutUser,
  type MemberSource,
  type UserSource,
} from './users.js';

/**
 * Whether a message can go to a bot: never a tombstone (a deleted message) nor a removed one.
 * The routes and the gateway filter with it before converting.
 */
export function isVisibleToBots(message: Pick<Message, 'deletedAt' | 'flags'>): boolean {
  return message.deletedAt === null && (message.flags & MessageFlag.REMOVED) === 0;
}

// --- Emojis and reactions -------------------------------------------------------------------

/**
 * An emoji as Klang writes it in reactions and polls (`😀`, `name:id`, `a:name:id`) → a partial
 * emoji: a custom one with its compatible id, a Unicode one with `id: null`.
 */
export function toApiPartialEmoji(text: string): APIPartialEmoji {
  const parsed = parseReactionEmoji(text);
  if (parsed?.kind === 'custom') {
    return { id: compatId(parsed.id), name: parsed.name, animated: parsed.animated };
  }
  return { id: null, name: text };
}

/** A reaction: Klang has no super reactions, so all of them are normal ones. */
export function toApiReaction(reaction: ReactionSummary): APIReaction {
  return {
    emoji: toApiPartialEmoji(reaction.emoji),
    count: reaction.count,
    count_details: { burst: 0, normal: reaction.count },
    me: reaction.me,
    me_burst: false,
    burst_colors: [],
  };
}

// --- Embeds -------------------------------------------------------------------------------

/**
 * An author's embed (`richEmbeds`, the ones a webhook or a bot wrote), with its ids translated.
 * Its images and icons carry `proxy_url` and `proxy_icon_url` when the API handed the message out
 * through the image proxy (Klang 0.0.25, docs/09): Klang's address for the same image.
 */
export function toApiRichEmbed(embed: RichEmbed): APIEmbed {
  const out: APIEmbed = { type: 'rich' as EmbedType };
  if (embed.title !== undefined) out.title = textIdsToCompat(embed.title);
  if (embed.description !== undefined) out.description = textIdsToCompat(embed.description);
  if (embed.url !== undefined) out.url = embed.url;
  if (embed.color !== undefined) out.color = embed.color;
  if (embed.timestamp !== undefined) out.timestamp = embed.timestamp;
  if (embed.author !== undefined) {
    out.author = { name: embed.author.name };
    if (embed.author.url !== undefined) out.author.url = embed.author.url;
    if (embed.author.iconUrl !== undefined) out.author.icon_url = embed.author.iconUrl;
    if (embed.author.proxyIconUrl !== undefined) {
      out.author.proxy_icon_url = embed.author.proxyIconUrl;
    }
  }
  if (embed.footer !== undefined) {
    out.footer = { text: textIdsToCompat(embed.footer.text) };
    if (embed.footer.iconUrl !== undefined) out.footer.icon_url = embed.footer.iconUrl;
    if (embed.footer.proxyIconUrl !== undefined) {
      out.footer.proxy_icon_url = embed.footer.proxyIconUrl;
    }
  }
  if (embed.image !== undefined) out.image = withProxyUrl(embed.image);
  if (embed.thumbnail !== undefined) out.thumbnail = withProxyUrl(embed.thumbnail);
  if (embed.fields !== undefined) {
    out.fields = embed.fields.map((field) => ({
      name: textIdsToCompat(field.name),
      value: textIdsToCompat(field.value),
      inline: field.inline,
    }));
  }
  return out;
}

/** An image with Klang's proxy address (`proxy_url`), if the API gave one. */
function withProxyUrl(image: { readonly url: string; readonly proxyUrl?: string | undefined }): {
  url: string;
  proxy_url?: string;
} {
  return image.proxyUrl === undefined
    ? { url: image.url }
    : { url: image.url, proxy_url: image.proxyUrl };
}

const VIDEO_PROVIDERS = {
  youtube: {
    name: 'YouTube',
    url: 'https://www.youtube.com',
    player: 'https://www.youtube.com/embed/',
  },
  vimeo: { name: 'Vimeo', url: 'https://vimeo.com', player: 'https://player.vimeo.com/video/' },
} as const;

/**
 * A link preview Klang computed (`embeds`): a page is a `link`, an image an `image` (with the
 * picture as its thumbnail, as Discord does), and YouTube or Vimeo a `video` (its picture, the
 * thumbnail). The picture carries `proxy_url` like an author's embed.
 */
export function toApiPreviewEmbed(embed: Embed): APIEmbed {
  const out: APIEmbed = { type: embed.type as EmbedType, url: embed.url };
  if (embed.title !== null) out.title = embed.title;
  if (embed.description !== null) out.description = embed.description;
  if (embed.color !== null) out.color = embed.color;
  if (embed.siteName !== null) out.provider = { name: embed.siteName };
  if (embed.author !== null) {
    out.author = { name: embed.author.name };
    if (embed.author.url !== null) out.author.url = embed.author.url;
  }
  if (embed.image !== null) {
    const image = { ...withProxyUrl(embed.image), ...sizeOf(embed.image) };
    if (embed.image.large && embed.type === 'link') out.image = image;
    else out.thumbnail = image;
  }
  if (embed.video !== null) {
    const provider = VIDEO_PROVIDERS[embed.video.provider];
    out.provider = { name: provider.name, url: provider.url };
    out.video = { url: `${provider.player}${embed.video.id}` };
  }
  return out;
}

function sizeOf(image: { readonly width: number | null; readonly height: number | null }): {
  width?: number;
  height?: number;
} {
  return {
    ...(image.width === null ? {} : { width: image.width }),
    ...(image.height === null ? {} : { height: image.height }),
  };
}

/**
 * The embed of a `poll_result` notice: Discord tells the result with an embed of type
 * `poll_result` whose fields are named values (the question, the votes, the winner if there's
 * one). Klang keeps it in `pollEnd`.
 */
export function toApiPollResultEmbed(pollEnd: NonNullable<Message['pollEnd']>): APIEmbed {
  const fields: APIEmbedField[] = [
    { name: 'poll_question_text', value: pollEnd.question },
    { name: 'victor_answer_votes', value: String(pollEnd.winnerVotes) },
    { name: 'total_votes', value: String(pollEnd.voters) },
  ];
  // On a tie (or with no votes) there's no single winner, and its fields don't go.
  const [winner, ...others] = pollEnd.winners;
  if (winner !== undefined && others.length === 0) {
    fields.push(
      { name: 'victor_answer_id', value: String(winner.id) },
      { name: 'victor_answer_text', value: winner.text },
    );
    if (winner.emoji !== null) {
      const emoji = toApiPartialEmoji(winner.emoji);
      if (emoji.id !== null) {
        fields.push(
          { name: 'victor_answer_emoji_id', value: emoji.id },
          { name: 'victor_answer_emoji_animated', value: String(emoji.animated === true) },
        );
      }
      fields.push({ name: 'victor_answer_emoji_name', value: emoji.name ?? '' });
    }
  }
  return { type: 'poll_result' as EmbedType, fields };
}

/**
 * The embed of an `automod_alert`: Discord's AutoMod notice carries an embed of type
 * `auto_moderation_message` with the rule's name and the channel (and what matched).
 */
export function toApiAutomodEmbed(alert: NonNullable<Message['automod']>): APIEmbed {
  const fields: APIEmbedField[] = [
    { name: 'rule_name', value: alert.ruleName },
    { name: 'channel_id', value: compatId(alert.channelId) },
  ];
  if (alert.match !== null) fields.push({ name: 'keyword_matched_content', value: alert.match });
  return { type: 'auto_moderation_message' as EmbedType, fields };
}

/**
 * A message's embeds, in Discord's single list: the author's first, then the system notices'
 * own, then the link previews (unless `SUPPRESS_EMBEDS`, which only hides the previews in
 * Klang; the author's stay, as in Discord).
 */
export function toApiEmbeds(message: Message): APIEmbed[] {
  const out = (message.richEmbeds ?? []).map(toApiRichEmbed);
  if (message.type === 'poll_result' && message.pollEnd !== undefined) {
    out.push(toApiPollResultEmbed(message.pollEnd));
  }
  if (message.type === 'automod_alert' && message.automod !== null) {
    out.push(toApiAutomodEmbed(message.automod));
  }
  if ((message.flags & MessageFlag.SUPPRESS_EMBEDS) === 0) {
    for (const embed of message.embeds ?? []) out.push(toApiPreviewEmbed(embed));
  }
  return out;
}

// --- Attachments and polls ----------------------------------------------------------------

/**
 * An attachment. Klang's URL is already public and doesn't expire, so it's also the proxy one.
 * Its alt text (`description`, 0.0.28) only when it has one, as Discord.
 */
export function toApiAttachment(attachment: Attachment): APIAttachment {
  const out: APIAttachment = {
    id: compatId(attachment.id),
    filename: attachment.filename,
    content_type: attachment.contentType,
    size: attachment.sizeBytes,
    url: attachment.url,
    proxy_url: attachment.url,
  };
  if (attachment.width !== null) out.width = attachment.width;
  if (attachment.height !== null) out.height = attachment.height;
  if (attachment.durationMs !== null) out.duration_secs = attachment.durationMs / 1000;
  if (attachment.description != null && attachment.description !== '') {
    out.description = attachment.description;
  }
  return out;
}

/**
 * A poll as far as Discord's shape goes: the question and the answers (with their emoji), when it
 * closes, whether several answers can be chosen, and the counts (with the reader's votes).
 * `is_finalized` once it closed.
 */
export function toApiPoll(poll: Poll): APIPoll {
  return {
    question: { text: poll.question },
    answers: poll.answers.map((answer) => ({
      answer_id: answer.id,
      poll_media:
        answer.emoji === null
          ? { text: answer.text }
          : { text: answer.text, emoji: toApiPartialEmoji(answer.emoji) },
    })),
    expiry: poll.expiresAt,
    allow_multiselect: poll.allowMultiselect,
    layout_type: 1,
    results: {
      is_finalized: poll.endedAt !== null,
      answer_counts: poll.results.map((result) => ({
        id: result.answerId,
        count: result.count,
        me_voted: poll.me.includes(result.answerId),
      })),
    },
  };
}

// --- The message --------------------------------------------------------------------------

export interface ApiMessageOptions {
  /** The message is in a DM (or a group): no `guild_id`, as in Discord (docs/12, 11.1). */
  readonly private?: boolean | undefined;
  /**
   * The mentioned users the caller resolved (`mentionUserIds` are only ids). The ones not found
   * are left out, as Discord only lists the users it resolved.
   */
  readonly mentions?: readonly UserSource[] | undefined;
  /**
   * Only for a `reply`: the message it answers, or `null` if it was deleted or can't be read
   * (Discord's `referenced_message: null`).
   */
  readonly referencedMessage?: Message | null | undefined;
  /** Whether the author's application is verified (its `VERIFIED_BOT` flag). */
  readonly authorVerifiedBot?: boolean | undefined;
  /**
   * In a server: its ids, for the members' roles (the gateway) and a role select's `@everyone`
   * default value (the components). Without it, that value goes out as its own id.
   */
  readonly context?: GuildIdContext | undefined;
}

/** The message a notice or a reply points to, or nothing. */
function referenceOf(
  message: Message,
  guildId: string | undefined,
): APIMessageReference | undefined {
  if (message.replyToId === null) return undefined;
  const reference: APIMessageReference =
    message.type === 'thread_created'
      ? // The notice of a new thread points to the thread itself (its channel).
        { type: 0, channel_id: compatId(message.replyToId) }
      : {
          type: 0,
          message_id: compatId(message.replyToId),
          channel_id: compatId(message.channelId),
        };
  if (guildId !== undefined) reference.guild_id = guildId;
  return reference;
}

function authorOf(message: Message, verifiedBot: boolean | undefined): APIUser {
  if (message.author !== null) return toApiUser(message.author, { verifiedBot });
  return message.webhook === undefined ? deletedApiUser() : webhookApiUser(message.webhook);
}

/**
 * A bot's answer to an interaction (0.0.26, U6): `interaction_metadata` (what was used, by whom)
 * and the older `interaction` that discord.js and discord.py still read. Both need the user: the
 * API puts it in `interactionMetadata.user` when it sends or reads the message; without it (the
 * account was deleted) neither goes, which the libraries take as a plain message. Klang only has
 * server installs: the owner is the server (`"0"`), or `"0"` in the DM with the bot. A user
 * command's `target_user` doesn't go (only its id is kept); a message command's
 * `target_message_id` does.
 */
function interactionFieldsOf(
  message: Message,
  guildId: string | undefined,
): Pick<APIMessage, 'interaction_metadata' | 'interaction'> {
  const metadata = message.interactionMetadata;
  if (metadata?.user === undefined) return {};
  const user = toApiUser(metadata.user);
  const id = compatId(metadata.id);
  const type = metadata.type;
  const interactionMetadata: APIApplicationCommandInteractionMetadata = {
    id,
    type,
    user,
    authorizing_integration_owners: { '0': guildId ?? '0' },
  };
  if (metadata.targetMessageId !== undefined) {
    interactionMetadata.target_message_id = compatId(metadata.targetMessageId);
  }
  // A component's answer (0.0.27): the message it was pressed on.
  if (metadata.type === 3 && metadata.interactedMessageId !== undefined) {
    Object.assign(interactionMetadata, {
      interacted_message_id: compatId(metadata.interactedMessageId),
    });
  }
  return {
    interaction_metadata: interactionMetadata,
    interaction: { id, type, name: metadata.name, user },
  };
}

/**
 * A message as bots read it from the REST (`GET`/`POST …/messages`). The text and the embeds'
 * texts carry compatible ids. Klang-only fields (role and ticket panels, the welcome's phrase)
 * don't go: their messages go out as `DEFAULT` with their text.
 */
export function toApiMessage(message: Message, options: ApiMessageOptions = {}): APIMessage {
  const guildId = options.private === true ? undefined : compatId(message.guildId);
  const mentioned = new Map((options.mentions ?? []).map((user) => [user.id, user]));
  const out: APIMessage = {
    id: compatId(message.id),
    channel_id: compatId(message.channelId),
    type: toApiMessageType(message.type),
    author: authorOf(message, options.authorVerifiedBot),
    content: textIdsToCompat(message.content),
    timestamp: message.createdAt,
    edited_timestamp: message.editedAt,
    tts: false,
    mention_everyone: message.mentionsEveryone,
    mentions: message.mentionUserIds.flatMap((id) => {
      const user = mentioned.get(id);
      return user === undefined ? [] : [toApiUser(user)];
    }),
    mention_roles: message.mentionRoleIds.map((id) => compatId(id)),
    attachments: message.attachments.map(toApiAttachment),
    embeds: toApiEmbeds(message),
    pinned: message.pinnedAt !== null,
    flags: toApiMessageFlags(message.flags),
    // A bot's components (0.0.27), with compatible ids; `[]` on every other message, as Discord.
    components:
      message.components === undefined
        ? []
        : toApiComponents(message.components, {
            attachments: message.attachments,
            context: options.private === true ? undefined : options.context,
          }),
  };
  if (message.reactions.length > 0) out.reactions = message.reactions.map(toApiReaction);
  if (message.nonce != null) out.nonce = message.nonce;
  if (message.webhook !== undefined) out.webhook_id = compatId(message.webhook.id);
  if (message.applicationId !== undefined) {
    out.application_id = compatId(message.applicationId);
    // Discord's answers to interactions come from the application's own webhook: its id.
    out.webhook_id = compatId(message.applicationId);
    Object.assign(out, interactionFieldsOf(message, guildId));
  }
  const reference = referenceOf(message, guildId);
  if (reference !== undefined) out.message_reference = reference;
  if (message.type === 'reply') {
    const replied = options.referencedMessage;
    out.referenced_message =
      replied === null || replied === undefined || !isVisibleToBots(replied)
        ? null
        : referencedOf(replied, options.private);
  }
  if (message.sticker != null) out.sticker_items = [toApiStickerItem(message.sticker)];
  if (message.poll != null) out.poll = toApiPoll(message.poll);
  if (message.call !== null) {
    out.call = {
      participants: message.call.participantIds.map((id) => compatId(id)),
      ended_timestamp: message.call.endedAt,
    };
  }
  if (message.thread !== undefined) {
    out.thread = toApiThread({
      id: message.thread.id,
      guildId: message.guildId,
      parentId: message.channelId,
      name: message.thread.name,
      ownerId: null,
      locked: message.thread.locked,
      messageCount: message.thread.messageCount,
      lastMessageId: message.thread.lastMessageId,
    });
  }
  return out;
}

/**
 * The message a reply answers, one level only: if it's a reply itself, its own
 * `referenced_message` doesn't go (it would say "deleted" when it's only not loaded).
 */
function referencedOf(replied: Message, isPrivate: boolean | undefined): APIMessage {
  const { referenced_message: _nested, ...rest } = toApiMessage(replied, { private: isPrivate });
  return rest;
}

/** A mentioned user in a gateway event: with its member, in a server. */
export type ApiMentionWithMember = APIUser & { member?: ApiMemberWithoutUser };

/** `MESSAGE_CREATE` and `MESSAGE_UPDATE`: the message and what Discord's events add. */
export type ApiMessageEvent = Omit<APIMessage, 'mentions'> & {
  guild_id?: string;
  member?: ApiMemberWithoutUser;
  mentions: ApiMentionWithMember[];
  channel_type: number;
};

export interface ApiMessageEventOptions extends ApiMessageOptions {
  /** The channel's type in Klang (a thread is `thread`; a DM's channel, `dm`). */
  readonly channelType: KlangChannelType;
  /**
   * In a server: the members the bot gateway has in its cache (the author's and the mentioned
   * ones'), never queried in the fanout (docs/12, 12.3). Missing ones go without `member`.
   */
  readonly members?: ReadonlyMap<string, MemberSource> | undefined;
}

/**
 * A message as the bot gateway sends it: the REST shape plus `guild_id`, the author's `member`
 * and each mention's `member` (in a server), and `channel_type`. Converted **once** per event;
 * the `MESSAGE_CONTENT` variant is applied after (`filterMessageContent`, intents.ts).
 */
export function toApiMessageEvent(
  message: Message,
  options: ApiMessageEventOptions,
): ApiMessageEvent {
  const base = toApiMessage(message, options);
  const context = options.private === true ? undefined : options.context;
  const memberOf = (userId: string): ApiMemberWithoutUser | undefined => {
    const member = options.members?.get(userId);
    return context === undefined || member === undefined
      ? undefined
      : toApiMemberWithoutUser(context, member);
  };
  const users = new Map((options.mentions ?? []).map((user) => [user.id, user]));
  const event: ApiMessageEvent = {
    ...base,
    mentions: message.mentionUserIds.flatMap((id) => {
      const user = users.get(id);
      if (user === undefined) return [];
      const member = memberOf(id);
      return [member === undefined ? toApiUser(user) : { ...toApiUser(user), member }];
    }),
    channel_type: toApiChannelType(options.channelType),
  };
  if (options.private !== true) event.guild_id = compatId(message.guildId);
  const authorMember = message.author === null ? undefined : memberOf(message.author.id);
  if (authorMember !== undefined) event.member = authorMember;
  return event;
}
