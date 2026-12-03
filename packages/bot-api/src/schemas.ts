/**
 * What comes in through `/api/v10` (docs/07, the 0.0.25 plan, point 3), validated at the edge with
 * Zod and already turned into Klang's terms: ids to the internal ones (compatible
 * or internal accepted), the text's ids too, Discord's embeds to Klang's (`cleanRichEmbeds`) and
 * the flags to Klang's. The routes only add who's asking and call the services.
 */
import {
  type CreatePoll,
  allowedMentionsSchema,
  cleanRichEmbeds,
  discordEmbedsInputSchema,
  isComponentsV2,
  type InputComponent,
  MESSAGE_MAX_LENGTH,
  MESSAGE_PAGE_MAX_SIZE,
  MESSAGE_PAGE_SIZE,
  parseReactionEmoji,
  type RichEmbed,
} from '@klang/shared';
import { z } from 'zod';

import { componentsFromApi } from './components.js';
import { invalidFormBody, type ApiErrorResponse } from './errors.js';
import { internalIdString, textIdsToInternal } from './ids.js';
import { apiPollCreateSchema } from './polls.js';
import { fromApiMessageFlags } from './types.js';

/**
 * An id from a bot: a string of digits or (as some libraries send them) a JSON number, compatible
 * or internal → the internal one, as a string. Anything else is a 400.
 */
export const apiIdSchema = z.union([z.string(), z.number()]).transform((raw, context) => {
  const id = internalIdString(raw);
  if (id === null) {
    context.addIssue({ code: 'custom', message: 'Not a valid ID.' });
    return z.NEVER;
  }
  return id;
});

/** A route's `{id}`. */
export const idParamSchema = z.object({ id: apiIdSchema });

const textSchema = z.string().max(MESSAGE_MAX_LENGTH, {
  message: `Up to ${String(MESSAGE_MAX_LENGTH)} characters.`,
});

/**
 * `allowed_mentions` (docs/12, 12.5), with the ids to the internal ones. `parse: ['users']` and a
 * `users` list at once is a 400, as in Discord (the same for roles).
 */
export const apiAllowedMentionsSchema = allowedMentionsSchema
  .extend({
    users: z.array(apiIdSchema).max(100).optional(),
    roles: z.array(apiIdSchema).max(100).optional(),
  })
  .superRefine((mentions, context) => {
    for (const kind of ['users', 'roles'] as const) {
      if (mentions.parse?.includes(kind) === true && mentions[kind] !== undefined) {
        context.addIssue({
          code: 'custom',
          path: [kind],
          message: `“${kind}” can’t be in “parse” and listed at once.`,
        });
      }
    }
  });
export type ApiAllowedMentions = z.infer<typeof apiAllowedMentionsSchema>;

/**
 * `message_reference`: a reply. A forward (`type: 1`) doesn't exist in Klang: a 400. Without
 * `fail_if_not_exists: false`, replying to a message that isn't there fails.
 */
export const messageReferenceSchema = z.object({
  type: z.literal(0, { message: 'Only replies are supported.' }).optional(),
  message_id: apiIdSchema,
  channel_id: apiIdSchema.optional(),
  guild_id: apiIdSchema.optional(),
  fail_if_not_exists: z.boolean().default(true),
});

/** A `nonce`: an integer or a string of up to 25 characters, as Discord. Klang keeps it as text. */
const nonceSchema = z
  .union([z.string().max(25), z.number().int()])
  .transform((nonce) => String(nonce));

/** The reply of a message as Klang reads it. */
export interface MessageReplyInput {
  readonly messageId: string;
  readonly channelId: string | null;
  readonly guildId: string | null;
  readonly failIfNotExists: boolean;
}

/** What a create or an edit becomes, in Klang's terms. */
export interface MessageInput {
  /** The text, with its ids internal. `null`: not sent (an edit that doesn't touch it). */
  readonly content: string | null;
  /** The author's embeds, as Klang stores them. `null`: not sent. */
  readonly embeds: RichEmbed[] | null;
  readonly allowedMentions: ApiAllowedMentions | null;
  /** Klang's flags (`SUPPRESS_EMBEDS` and `IS_COMPONENTS_V2`). `null`: not sent. */
  readonly flags: number | null;
  /**
   * The components (0.0.27), in Klang's input form: validated, ids internal, each with its `id`,
   * files still `{ attachmentFilename }` (`resolveComponentAttachments`). `null`: not sent; `[]`:
   * sent empty (an edit removes them). On an edit without `flags`, the rules that depend on
   * `IS_COMPONENTS_V2` are the route's (`componentFlagIssues`, with the message's flag).
   */
  readonly components: InputComponent[] | null;
}

export interface CreateMessageInput extends MessageInput {
  readonly content: string;
  readonly embeds: RichEmbed[];
  readonly flags: number;
  /** `[]`: none. Already checked against the flag sent (`IS_COMPONENTS_V2` or not). */
  readonly components: InputComponent[];
  readonly nonce: string | null;
  /** With `true`, a repeated nonce returns the message already created (docs/12, 5.1). */
  readonly enforceNonce: boolean;
  readonly reply: MessageReplyInput | null;
  /** One, as in Klang. */
  readonly stickerId: string | null;
  /** Discord's `poll` in Klang's terms (0.0.27, U12): validated like a person's. */
  readonly poll: CreatePoll | null;
}

function embedsOf(
  embeds: z.infer<typeof discordEmbedsInputSchema> | null | undefined,
): RichEmbed[] | null {
  if (embeds === null || embeds === undefined) return null;
  // `attachment://` images stay: the message path resolves them to its files (0.0.27, U7).
  return cleanRichEmbeds(embeds, { attachments: true }).map(embedIdsToInternal);
}

/** The ids inside an embed's texts, to the internal ones (the same as the content's). */
function embedIdsToInternal(embed: RichEmbed): RichEmbed {
  const out: RichEmbed = { ...embed };
  if (embed.title !== undefined) out.title = textIdsToInternal(embed.title);
  if (embed.description !== undefined) out.description = textIdsToInternal(embed.description);
  if (embed.footer !== undefined)
    out.footer = { ...embed.footer, text: textIdsToInternal(embed.footer.text) };
  if (embed.fields !== undefined) {
    out.fields = embed.fields.map((field) => ({
      ...field,
      name: textIdsToInternal(field.name),
      value: textIdsToInternal(field.value),
    }));
  }
  return out;
}

/** A body's `components`: kept as sent, and read by the transform (`componentsFromApi`). */
const rawComponentsSchema = z.array(z.unknown()).nullish();

/**
 * A body's components in Klang's input form, or `null` if not sent; their problems go to
 * `context` with the bot's paths. `v2`: the flag the message will have, if known.
 */
function readComponents(
  raw: unknown[] | null | undefined,
  v2: boolean | undefined,
  context: z.RefinementCtx,
): InputComponent[] | null {
  if (raw === undefined || raw === null) return null;
  const result = componentsFromApi(raw, { v2 });
  if (result.ok) return result.components;
  for (const issue of result.issues) {
    context.addIssue({
      code: 'custom',
      message: issue.message,
      path: issue.path.map((key) => (typeof key === 'number' ? key : String(key))),
      input: issue.input,
    });
  }
  return null;
}

/**
 * A body's `poll` in Klang's terms, or `null` if not sent; its problems go to `context` under
 * `poll` (0.0.27, U12). Read only without `IS_COMPONENTS_V2`, where any poll is already refused.
 */
function readPoll(raw: unknown, context: z.RefinementCtx): CreatePoll | null {
  if (raw === undefined || raw === null) return null;
  const parsed = apiPollCreateSchema.safeParse(raw);
  if (parsed.success) return parsed.data;
  for (const issue of parsed.error.issues) {
    context.addIssue({
      code: 'custom',
      message: issue.message,
      path: ['poll', ...issue.path.map((key) => (typeof key === 'number' ? key : String(key)))],
    });
  }
  return null;
}

/**
 * With `IS_COMPONENTS_V2`, a message is only its components: `content`, `embeds`, `sticker_ids`
 * and `poll` must be empty (Discord's 400) and, on a create, there must be components.
 */
function checkComponentsV2(
  body: {
    readonly content?: string | null | undefined;
    readonly embeds?: readonly unknown[] | null | undefined;
    readonly sticker_ids?: readonly unknown[] | null | undefined;
    readonly poll?: unknown;
    readonly components?: readonly unknown[] | null | undefined;
  },
  creating: boolean,
  context: z.RefinementCtx,
): void {
  const refuse = (path: string, message: string): void => {
    context.addIssue({ code: 'custom', path: [path], message });
  };
  const notWith = 'Not allowed with the IS_COMPONENTS_V2 flag.';
  if (body.content !== undefined && body.content !== null && body.content !== '') {
    refuse('content', notWith);
  }
  if ((body.embeds?.length ?? 0) > 0) refuse('embeds', notWith);
  if ((body.sticker_ids?.length ?? 0) > 0) refuse('sticker_ids', notWith);
  if (body.poll !== undefined && body.poll !== null) refuse('poll', notWith);
  // Sent but invalid is already a problem of its own: this is only for none at all.
  if (creating && (body.components?.length ?? 0) === 0) {
    refuse('components', 'A message with the IS_COMPONENTS_V2 flag needs components.');
  }
}

/**
 * `POST /channels/{id}/messages` in JSON. `tts` is accepted and ignored (Klang has no messages
 * read aloud), and so are `attachments` (the files are U7's). A `poll` (0.0.27, U12) is read into
 * Klang's (`apiPollCreateSchema`; with `IS_COMPONENTS_V2` it's refused). `components` (0.0.27) are read and checked against the flag.
 * Whether there's anything to send is the route's (`50006`, `isEmptyMessage`).
 */
export const createMessageBodySchema = z
  .object({
    content: textSchema.nullish(),
    nonce: nonceSchema.nullish(),
    enforce_nonce: z.boolean().nullish(),
    tts: z.boolean().nullish(),
    embeds: discordEmbedsInputSchema.nullish(),
    allowed_mentions: apiAllowedMentionsSchema.nullish(),
    message_reference: messageReferenceSchema.nullish(),
    flags: z.number().int().min(0).nullish(),
    sticker_ids: z
      .array(apiIdSchema)
      .max(1, { message: 'Klang sends one sticker per message.' })
      .nullish(),
    components: rawComponentsSchema,
    attachments: z.array(z.unknown()).nullish(),
    poll: z.unknown().optional(),
  })
  .transform((body, context): CreateMessageInput => {
    const flags = fromApiMessageFlags(body.flags ?? 0);
    const v2 = isComponentsV2(flags);
    const components = readComponents(body.components, v2, context);
    if (v2) checkComponentsV2(body, true, context);
    return {
      content: textIdsToInternal(body.content ?? ''),
      embeds: embedsOf(body.embeds) ?? [],
      allowedMentions: body.allowed_mentions ?? null,
      flags,
      components: components ?? [],
      nonce: body.nonce ?? null,
      enforceNonce: body.enforce_nonce === true,
      reply:
        body.message_reference === null || body.message_reference === undefined
          ? null
          : {
              messageId: body.message_reference.message_id,
              channelId: body.message_reference.channel_id ?? null,
              guildId: body.message_reference.guild_id ?? null,
              failIfNotExists: body.message_reference.fail_if_not_exists,
            },
      stickerId: body.sticker_ids?.[0] ?? null,
      poll: v2 ? null : readPoll(body.poll, context),
    };
  });

/**
 * Whether a message to create has nothing to show: Discord's `50006`. Components count (a v2
 * message has no `content`; 0.0.27), and so do files (`attachments`, U7: how many it carries)
 * and a poll (U12).
 */
export function isEmptyMessage(
  input: Pick<CreateMessageInput, 'content' | 'embeds' | 'stickerId'> & {
    readonly components?: readonly unknown[] | null | undefined;
    readonly attachments?: number | undefined;
    readonly poll?: CreatePoll | null | undefined;
  },
): boolean {
  return (
    (input.poll ?? null) === null &&
    input.content.trim() === '' &&
    input.embeds.length === 0 &&
    input.stickerId === null &&
    (input.components?.length ?? 0) === 0 &&
    (input.attachments ?? 0) === 0
  );
}

/** A bot's answer to an interaction in Klang's terms (0.0.26, U6). */
export interface InteractionMessageInput {
  readonly content: string;
  readonly embeds: RichEmbed[];
  readonly allowedMentions: ApiAllowedMentions | null;
  /** Klang's flags (`SUPPRESS_EMBEDS` and `IS_COMPONENTS_V2`). */
  readonly flags: number;
  /**
   * The components (0.0.27), as in `CreateMessageInput`, checked against the flag sent. `null`:
   * not sent (a callback 7 keeps the message's); `[]`: sent empty.
   */
  readonly components: InputComponent[] | null;
  /** Discord's `EPHEMERAL` (64): only the person who used the command sees it. */
  readonly ephemeral: boolean;
}

/** Discord's `EPHEMERAL` flag, the one an answer may carry besides `SUPPRESS_EMBEDS`. */
const EPHEMERAL_FLAG = 1 << 6;

/**
 * An answer to an interaction as a message: the callback's `data` (types 4 and 5) and a
 * follow-up's body (`POST /webhooks/{app}/{token}`). Like a bot's message (up to 4000
 * characters, Discord's embeds, `allowed_mentions`, `SUPPRESS_EMBEDS`, and from 0.0.27 the
 * `components` with `IS_COMPONENTS_V2`) plus `EPHEMERAL`. `tts` and `attachments` are accepted and
 * ignored (the files are U7's), and so are a webhook's
 * `username`, `avatar_url` and `thread_name`, which an application's webhook can't use.
 */
export const interactionMessageBodySchema = z
  .object({
    content: textSchema.nullish(),
    tts: z.boolean().nullish(),
    embeds: discordEmbedsInputSchema.nullish(),
    allowed_mentions: apiAllowedMentionsSchema.nullish(),
    flags: z.number().int().min(0).nullish(),
    components: rawComponentsSchema,
    attachments: z.array(z.unknown()).nullish(),
    poll: z.unknown().optional(),
  })
  .transform((body, context): InteractionMessageInput => {
    const flags = fromApiMessageFlags(body.flags ?? 0);
    const v2 = isComponentsV2(flags);
    const components = readComponents(body.components, v2, context);
    if (v2) checkComponentsV2(body, false, context);
    return {
      content: textIdsToInternal(body.content ?? ''),
      embeds: embedsOf(body.embeds) ?? [],
      allowedMentions: body.allowed_mentions ?? null,
      flags,
      components,
      ephemeral: ((body.flags ?? 0) & EPHEMERAL_FLAG) !== 0,
    };
  });

/** `PATCH /channels/{id}/messages/{id}`: what's sent is changed; what isn't, stays. */
export const editMessageBodySchema = z
  .object({
    content: textSchema.nullish(),
    embeds: discordEmbedsInputSchema.nullish(),
    flags: z.number().int().min(0).nullish(),
    allowed_mentions: apiAllowedMentionsSchema.nullish(),
    components: rawComponentsSchema,
    attachments: z.array(z.unknown()).nullish(),
  })
  .transform((body, context): MessageInput => {
    const flags =
      body.flags === undefined || body.flags === null ? null : fromApiMessageFlags(body.flags);
    // Without `flags`, the message's own flag decides v1 or v2: the route checks that part.
    const v2 = flags === null ? undefined : isComponentsV2(flags);
    const components = readComponents(body.components, v2, context);
    if (v2 === true) checkComponentsV2(body, false, context);
    return {
      // `null` clears it in Discord; in Klang a message always has text, so it's empty text.
      content: body.content === undefined ? null : textIdsToInternal(body.content ?? ''),
      embeds: body.embeds === undefined ? null : (embedsOf(body.embeds) ?? []),
      allowedMentions: body.allowed_mentions ?? null,
      flags,
      components,
    };
  });

/**
 * `GET /channels/{id}/messages`: one cursor at most (`around`, `before` or `after`) and up to
 * 100, 50 by default, as in Discord.
 */
export const listMessagesQuerySchema = z
  .object({
    around: apiIdSchema.optional(),
    before: apiIdSchema.optional(),
    after: apiIdSchema.optional(),
    limit: z.coerce.number().int().min(1).max(MESSAGE_PAGE_MAX_SIZE).default(MESSAGE_PAGE_SIZE),
  })
  .refine(
    (query) =>
      [query.around, query.before, query.after].filter((id) => id !== undefined).length <= 1,
    { message: 'Only one of around, before and after.' },
  );

/** `GET /users/@me/guilds`: by id with a cursor, up to 200, as in Discord. */
export const listGuildsQuerySchema = z.object({
  before: apiIdSchema.optional(),
  after: apiIdSchema.optional(),
  limit: z.coerce.number().int().min(1).max(200).default(200),
  with_counts: z
    .enum(['true', 'false'])
    .optional()
    .transform((value) => value === 'true'),
});

/** `GET /guilds/{id}`: `with_counts` adds the approximate counts. */
export const getGuildQuerySchema = z.object({
  with_counts: z
    .enum(['true', 'false'])
    .optional()
    .transform((value) => value === 'true'),
});

/** `POST /users/@me/channels`: open (or get) the DM with someone (the bots' policy: docs/12, 11.4). */
export const createDmBodySchema = z.object({ recipient_id: apiIdSchema });

/**
 * The `{emoji}` of the reaction routes, already URL-decoded: a Unicode emoji, or a custom one as
 * `name:id` (Discord's form; `a:name:id` is accepted too). The id goes to the internal one; whether
 * it moves is Klang's to say (the API looks the emoji up).
 */
export function parseReactionParam(
  raw: string,
):
  | { readonly kind: 'unicode'; readonly emoji: string }
  | { readonly kind: 'custom'; readonly id: string; readonly name: string }
  | null {
  const custom = /^(?:a:)?([A-Za-z0-9_]{2,32}):(\d{1,20})$/.exec(raw);
  if (custom?.[1] !== undefined && custom[2] !== undefined) {
    const id = internalIdString(custom[2]);
    return id === null ? null : { kind: 'custom', id, name: custom[1] };
  }
  const parsed = parseReactionEmoji(raw);
  return parsed?.kind === 'unicode' ? { kind: 'unicode', emoji: parsed.emoji } : null;
}

/**
 * Validates what came in with one of these schemas, the way `/api/v10` answers: the data in
 * Klang's terms, or a `50035` with Discord's nested `errors`. It asks Zod for the inputs only to
 * tell a missing field (`BASE_TYPE_REQUIRED`) from a wrong one; they never go in the answer.
 */
export function parseApiInput<S extends z.ZodType>(
  schema: S,
  data: unknown,
): { ok: true; data: z.output<S> } | { ok: false; error: ApiErrorResponse } {
  const result = schema.safeParse(data, { reportInput: true });
  return result.success
    ? { ok: true, data: result.data }
    : { ok: false, error: invalidFormBody(result.error.issues) };
}
