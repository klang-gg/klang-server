/**
 * Incoming webhooks, compatible with Discord (Klang 0.0.23, docs/02, incoming webhooks).
 *
 * A webhook belongs to one text channel of a server and publishes without an account: its URL
 * carries its id and a secret token. What it publishes is a normal message of that channel,
 * with an author that isn't an account (the webhook's name and avatar, or the ones the message
 * asked for) and, optionally, rich embeds written by the service.
 *
 * Here lives what client and server share: the caps, the name rule, the management shapes,
 * the body of the Discord-compatible execute route and `RichEmbed`, with its Discord caps.
 * The token's cryptography is server only (`webhook-token.ts`).
 */
import { z } from 'zod';

import { MESSAGE_MAX_LENGTH } from './message.js';
import { discordEmbedsInputSchema } from './rich-embeds.js';
import { publicUserSchema, snowflakeSchema } from './user.js';

/** Per channel, like Discord (`30007`), and per server. The same in every plan (docs/06). */
export const MAX_WEBHOOKS_PER_CHANNEL = 15;
export const MAX_WEBHOOKS_PER_GUILD = 50;

export const WEBHOOK_NAME_MAX_LENGTH = 80;

// --- The name ---

/**
 * Letters that look like the ones in "klang", mapped to them. NFKC already folds the
 * full-width and mathematical forms (`ｋ`, `𝐤`); this is what it leaves: other alphabets
 * (Cyrillic, Greek, Armenian), IPA letters and the digits and symbols that pass for a letter.
 * A capital `I` reads as an `l` in most fonts (`KIang`): it's turned into one before
 * lower-casing.
 */
const LOOK_ALIKES: Readonly<Record<string, string>> = {
  // k
  к: 'k',
  κ: 'k',
  ĸ: 'k',
  ҝ: 'k',
  ҟ: 'k',
  ķ: 'k',
  // l
  ı: 'l',
  ǀ: 'l',
  ӏ: 'l',
  Ӏ: 'l',
  ɩ: 'l',
  ι: 'l',
  ℓ: 'l',
  '1': 'l',
  '|': 'l',
  '!': 'l',
  // a
  а: 'a',
  α: 'a',
  ɑ: 'a',
  '@': 'a',
  '4': 'a',
  // n
  ո: 'n',
  ռ: 'n',
  η: 'n',
  ɴ: 'n',
  п: 'n',
  // g
  ɡ: 'g',
  ց: 'g',
  ԍ: 'g',
  ɢ: 'g',
  '9': 'g',
};

/**
 * Invisible characters that would split a word unseen: the format ones (zero widths, joiners,
 * direction marks, the soft hyphen, the BOM) and the Hangul fillers, which are letters that
 * draw nothing. Variation selectors and the combining grapheme joiner are marks: `COMBINING`.
 */
const INVISIBLE = /\p{Cf}/gu;
const FILLERS: ReadonlySet<number> = new Set([0x115f, 0x1160, 0x3164, 0xffa0]);
/** Combining marks: `k̲l̲a̲n̲g̲` and `klāng` are still "klang". */
const COMBINING = /\p{M}/gu;

/** The name as it reads, for comparing: what looks like "klang" comes out as `klang`. */
export function webhookNameSkeleton(name: string): string {
  const folded = name
    .normalize('NFKC')
    .replace(INVISIBLE, '')
    .replace(/./gu, (char) => (FILLERS.has(char.codePointAt(0) ?? 0) ? '' : char))
    .replaceAll('I', 'l')
    .toLowerCase()
    .normalize('NFKD')
    .replace(COMBINING, '');
  return folded.replace(/./gu, (char) => LOOK_ALIKES[char] ?? char);
}

export type WebhookNameProblem = 'empty' | 'too_long' | 'reserved' | 'impersonation';

/**
 * Why a webhook name isn't valid, or `null` if it is (docs/02, incoming webhooks: the name): 1 to 80
 * characters once trimmed, not `everyone` or `here` (Discord's rule), and never containing
 * "klang" in any casing or with look-alike letters: a webhook can't pass for the team.
 */
export function webhookNameProblem(raw: string): WebhookNameProblem | null {
  const name = raw.trim();
  if (name.length === 0) return 'empty';
  if (name.length > WEBHOOK_NAME_MAX_LENGTH) return 'too_long';
  const lower = name.toLowerCase();
  if (lower === 'everyone' || lower === 'here') return 'reserved';
  if (webhookNameSkeleton(name).includes('klang')) return 'impersonation';
  return null;
}

export function isValidWebhookName(name: string): boolean {
  return webhookNameProblem(name) === null;
}

export const webhookNameSchema = z
  .string()
  .trim()
  .min(1)
  .max(WEBHOOK_NAME_MAX_LENGTH)
  .refine((name) => webhookNameProblem(name) === null, {
    message: 'That name can’t be used for a webhook.',
  });

// --- Executing (Discord's body) ---

export const allowedMentionsSchema = z.object({
  parse: z
    .array(z.enum(['users', 'roles', 'everyone']))
    .max(3)
    .optional(),
  users: z.array(snowflakeSchema).max(100).optional(),
  roles: z.array(snowflakeSchema).max(100).optional(),
  replied_user: z.boolean().optional(),
});
export type AllowedMentions = z.infer<typeof allowedMentionsSchema>;

/**
 * The body of `POST /api/webhooks/:id/:token`, Discord's (snake_case, so a URL pasted from
 * Discord works). Only what Klang understands is read; the rest of Discord's fields are
 * ignored (`tts`, `components`, `poll`, `attachments`), so an integration doesn't break over
 * a field it doesn't need. `thread_name` is a 400, as Discord gives it outside a forum.
 */
export const webhookExecuteSchema = z.object({
  content: z.string().max(MESSAGE_MAX_LENGTH).nullish(),
  /** For this message only. If it isn't a valid name, the webhook's (no error). */
  username: z.string().max(1000).nullish(),
  /** For this message only. Only `https`; anything else, the webhook's. */
  avatar_url: z.string().max(4096).nullish(),
  embeds: discordEmbedsInputSchema.nullish(),
  allowed_mentions: allowedMentionsSchema.nullish(),
  flags: z.number().int().min(0).nullish(),
  thread_name: z.string().nullish(),
});
export type WebhookExecuteBody = z.infer<typeof webhookExecuteSchema>;

/** The body of `PATCH /api/webhooks/:id/:token/messages/:messageId`. */
export const webhookEditMessageSchema = z.object({
  content: z.string().max(MESSAGE_MAX_LENGTH).nullish(),
  embeds: discordEmbedsInputSchema.nullish(),
  allowed_mentions: allowedMentionsSchema.nullish(),
  flags: z.number().int().min(0).nullish(),
});
export type WebhookEditMessageBody = z.infer<typeof webhookEditMessageSchema>;

/**
 * `?thread_id=` (Klang 0.0.24, as in Discord): the thread of the webhook's channel to post in,
 * or the one the message to edit or delete is in. A malformed id is a 400, like Discord's
 * "not snowflake".
 */
export const webhookThreadQuerySchema = z.object({
  thread_id: snowflakeSchema.optional(),
});

/** `?wait=true` (Discord also takes `1`), and `thread_id`. */
export const webhookExecuteQuerySchema = webhookThreadQuerySchema.extend({
  wait: z
    .enum(['true', 'false', '1', '0'])
    .optional()
    .transform((value) => value === 'true' || value === '1'),
});

// --- Managing (Settings › Integrations) ---

/** A webhook as whoever has `MANAGE_WEBHOOKS` sees it: with its URL, never to anyone else. */
export const webhookSchema = z.object({
  id: snowflakeSchema,
  guildId: snowflakeSchema,
  channelId: snowflakeSchema,
  name: z.string(),
  avatarUrl: z.string().nullable(),
  canMentionEveryone: z.boolean(),
  /** Who created it; `null` if their account was deleted (the webhook keeps working). */
  creator: publicUserSchema.nullable(),
  createdAt: z.string(),
  /** The full URL, with the token: `https://api.klang.gg/api/webhooks/{id}/{token}`. */
  url: z.string(),
});
export type Webhook = z.infer<typeof webhookSchema>;

export const createWebhookSchema = z.object({ name: webhookNameSchema });
export type CreateWebhookInput = z.infer<typeof createWebhookSchema>;

export const updateWebhookSchema = z
  .object({
    name: webhookNameSchema.optional(),
    /** Moving it: `MANAGE_WEBHOOKS` in both channels. */
    channelId: snowflakeSchema.optional(),
    /** Turning it on needs `MENTION_EVERYONE` in the channel. */
    canMentionEveryone: z.boolean().optional(),
    /** `null` removes the avatar (back to the default one). Setting one goes through the upload. */
    avatar: z.null().optional(),
  })
  .refine((body) => Object.values(body).some((value) => value !== undefined), {
    message: 'Nothing to change.',
  });
export type UpdateWebhookInput = z.infer<typeof updateWebhookSchema>;
