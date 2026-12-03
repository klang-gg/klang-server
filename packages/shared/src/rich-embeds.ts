/**
 * Rich embeds (Klang 0.0.23, docs/02, `RichEmbed`): what an incoming webhook's service writes
 * under its message (a colour bar, an author, a title with a link, a markdown description,
 * fields, an image, a thumbnail, a footer and a date), with Discord's caps; and who a webhook
 * message says it's from. Separate from `webhooks.ts` because the message schema needs them,
 * and the webhook module needs the message's length.
 */
import { z } from 'zod';

import { isBrowserImageUrl } from './image-proxy.js';
import { snowflakeSchema } from './user.js';

// --- Rich embeds (what the service writes) ---

/** Discord's caps (docs/02, `RichEmbed`). */
export const RICH_EMBED_LIMITS = {
  embeds: 10,
  total: 6000,
  title: 256,
  description: 4096,
  fields: 25,
  fieldName: 256,
  fieldValue: 1024,
  footer: 2048,
  author: 256,
  url: 2048,
} as const;

const embedUrl = z.string().max(RICH_EMBED_LIMITS.url);

/**
 * An embed's image or thumbnail: the URL the service wrote and, when the API serves it,
 * `proxyUrl`, the same image through the image proxy (`image-proxy.ts`, docs/09), which is what
 * the app loads. `proxyUrl` is never stored: the API adds it when it hands the message out, with
 * the key it has then (Discord's `proxy_url`).
 */
const embedImage = z.object({ url: embedUrl, proxyUrl: z.string().optional() });

/**
 * A rich embed as stored and as it travels in `Message.richEmbeds`: Discord's fields, in
 * camelCase like the rest of the database. Every field is optional, but a stored embed always
 * has something to show (`cleanRichEmbeds`).
 */
export const richEmbedSchema = z.object({
  title: z.string().max(RICH_EMBED_LIMITS.title).optional(),
  description: z.string().max(RICH_EMBED_LIMITS.description).optional(),
  /** The title's link: `http` or `https`, through the external link warning. */
  url: embedUrl.optional(),
  /** RGB as an integer, like Discord. */
  color: z.number().int().min(0).max(0xffffff).optional(),
  /** ISO 8601, already normalised. */
  timestamp: z.string().optional(),
  author: z
    .object({
      name: z.string().max(RICH_EMBED_LIMITS.author),
      url: embedUrl.optional(),
      iconUrl: embedUrl.optional(),
      /** The icon through the image proxy (`image-proxy.ts`). Never stored: the API adds it. */
      proxyIconUrl: z.string().optional(),
    })
    .optional(),
  footer: z
    .object({
      text: z.string().max(RICH_EMBED_LIMITS.footer),
      iconUrl: embedUrl.optional(),
      /** The same as the author's. */
      proxyIconUrl: z.string().optional(),
    })
    .optional(),
  image: embedImage.optional(),
  thumbnail: embedImage.optional(),
  fields: z
    .array(
      z.object({
        name: z.string().max(RICH_EMBED_LIMITS.fieldName),
        value: z.string().max(RICH_EMBED_LIMITS.fieldValue),
        inline: z.boolean(),
      }),
    )
    .max(RICH_EMBED_LIMITS.fields)
    .optional(),
});
export type RichEmbed = z.infer<typeof richEmbedSchema>;

/**
 * A rich embed as Discord's body sends it (snake_case). Unknown fields are ignored, and so are
 * `video`, `provider` and any `type` that isn't `rich`. The caps are Discord's: going over
 * them is a 400, as there.
 */
const discordEmbedInputSchema = z.object({
  type: z.string().optional(),
  title: z.string().max(RICH_EMBED_LIMITS.title).nullish(),
  description: z.string().max(RICH_EMBED_LIMITS.description).nullish(),
  url: z.string().nullish(),
  color: z.number().int().min(0).max(0xffffff).nullish(),
  timestamp: z.string().nullish(),
  author: z
    .object({
      name: z.string().max(RICH_EMBED_LIMITS.author),
      url: z.string().nullish(),
      icon_url: z.string().nullish(),
    })
    .nullish(),
  footer: z
    .object({ text: z.string().max(RICH_EMBED_LIMITS.footer), icon_url: z.string().nullish() })
    .nullish(),
  image: z.object({ url: z.string() }).nullish(),
  thumbnail: z.object({ url: z.string() }).nullish(),
  fields: z
    .array(
      z.object({
        name: z.string().min(1).max(RICH_EMBED_LIMITS.fieldName),
        value: z.string().min(1).max(RICH_EMBED_LIMITS.fieldValue),
        inline: z.boolean().nullish(),
      }),
    )
    .max(RICH_EMBED_LIMITS.fields)
    .nullish(),
});
export type DiscordEmbedInput = z.infer<typeof discordEmbedInputSchema>;

export const discordEmbedsInputSchema = z
  .array(discordEmbedInputSchema)
  .max(RICH_EMBED_LIMITS.embeds)
  .refine((embeds) => richEmbedsLength(embeds) <= RICH_EMBED_LIMITS.total, {
    message: `Embeds can’t have more than ${String(RICH_EMBED_LIMITS.total)} characters in total.`,
  });

/** The characters Discord counts towards the 6000: titles, descriptions, fields, footers, authors. */
export function richEmbedsLength(
  embeds: readonly {
    readonly title?: string | null | undefined;
    readonly description?: string | null | undefined;
    readonly author?: { readonly name: string } | null | undefined;
    readonly footer?: { readonly text: string } | null | undefined;
    readonly fields?:
      readonly { readonly name: string; readonly value: string }[] | null | undefined;
  }[],
): number {
  let total = 0;
  for (const embed of embeds) {
    total += (embed.title ?? '').length + (embed.description ?? '').length;
    total += (embed.author?.name ?? '').length + (embed.footer?.text ?? '').length;
    for (const field of embed.fields ?? []) total += field.name.length + field.value.length;
  }
  return total;
}

function urlWith(value: string | null | undefined, protocols: readonly string[]): string | null {
  if (value === null || value === undefined) return null;
  const trimmed = value.trim();
  if (trimmed.length === 0 || trimmed.length > RICH_EMBED_LIMITS.url) return null;
  try {
    const url = new URL(trimmed);
    return protocols.includes(url.protocol) ? url.toString() : null;
  } catch {
    return null;
  }
}

/**
 * An image or an icon (an embed's, or a webhook's avatar for one message): only what Klang
 * shows (`isBrowserImageUrl`; docs/02): an Internet host, never one of Discord's CDNs. Anything
 * else is dropped and the embed stays. Until the 0.0.25 security review only the `https` was
 * checked, so a webhook or a bot could make every reader's browser request a URL of their own
 * network.
 */
export function httpsImageUrl(value: string | null | undefined): string | null {
  const url = urlWith(value, ['https:']);
  return url !== null && isBrowserImageUrl(url) ? url : null;
}

/** A link: `http` or `https`. `javascript:`, `data:` and the rest are dropped. */
export function linkUrl(value: string | null | undefined): string | null {
  return urlWith(value, ['http:', 'https:']);
}

/** A timestamp as ISO, or nothing if it can't be read (Discord gives a 400; here it's dropped). */
function isoTimestamp(value: string | null | undefined): string | null {
  if (value === null || value === undefined || value.trim() === '') return null;
  const time = Date.parse(value);
  return Number.isNaN(time) ? null : new Date(time).toISOString();
}

function nonEmpty(value: string | null | undefined): string | null {
  return value === null || value === undefined || value.trim() === '' ? null : value;
}

/** Discord's reference to a file of the same request: `attachment://filename` (0.0.27, U7). */
export const ATTACHMENT_REFERENCE_PREFIX = 'attachment://';

/** The file name an `attachment://` reference points at, or null if it isn't one. */
export function attachmentReference(value: string | null | undefined): string | null {
  if (value === null || value === undefined) return null;
  const trimmed = value.trim();
  if (!trimmed.startsWith(ATTACHMENT_REFERENCE_PREFIX)) return null;
  const name = trimmed.slice(ATTACHMENT_REFERENCE_PREFIX.length);
  // eslint-disable-next-line no-control-regex -- control characters are never part of a file name
  return name.length > 0 && trimmed.length <= RICH_EMBED_LIMITS.url && !/[\u0000-\u001f]/.test(name)
    ? name
    : null;
}

export interface CleanRichEmbedsOptions {
  /**
   * Keep `attachment://filename` images and icons as they are (a bot's or a webhook's, which may
   * send files with the message): they're resolved to the stored file's URL, or dropped, when the
   * message is written (`resolveEmbedAttachments`). Without it they're dropped like any URL that
   * isn't an image Klang shows.
   */
  readonly attachments?: boolean | undefined;
}

/**
 * Discord's embeds as Klang stores them: camelCase, only `rich` ones, image and icon URLs only
 * by `https`, links only `http`/`https`, timestamps as ISO, and without the ones left with
 * nothing to show. The caps were already checked by the schema.
 */
export function cleanRichEmbeds(
  input: readonly DiscordEmbedInput[],
  options: CleanRichEmbedsOptions = {},
): RichEmbed[] {
  const imageUrl = (value: string | null | undefined): string | null => {
    const reference = options.attachments === true ? attachmentReference(value) : null;
    return reference === null ? httpsImageUrl(value) : `${ATTACHMENT_REFERENCE_PREFIX}${reference}`;
  };
  const out: RichEmbed[] = [];
  for (const embed of input) {
    if (embed.type !== undefined && embed.type !== 'rich') continue;
    const clean: RichEmbed = {};
    const title = nonEmpty(embed.title);
    if (title !== null) clean.title = title;
    const description = nonEmpty(embed.description);
    if (description !== null) clean.description = description;
    const url = linkUrl(embed.url);
    if (url !== null && title !== null) clean.url = url;
    if (embed.color !== null && embed.color !== undefined) clean.color = embed.color;
    const timestamp = isoTimestamp(embed.timestamp);
    if (timestamp !== null) clean.timestamp = timestamp;
    const authorName = nonEmpty(embed.author?.name);
    if (embed.author && authorName !== null) {
      const authorUrl = linkUrl(embed.author.url);
      const iconUrl = imageUrl(embed.author.icon_url);
      clean.author = {
        name: authorName,
        ...(authorUrl === null ? {} : { url: authorUrl }),
        ...(iconUrl === null ? {} : { iconUrl }),
      };
    }
    const footerText = nonEmpty(embed.footer?.text);
    if (embed.footer && footerText !== null) {
      const iconUrl = imageUrl(embed.footer.icon_url);
      clean.footer = { text: footerText, ...(iconUrl === null ? {} : { iconUrl }) };
    }
    const image = imageUrl(embed.image?.url);
    if (image !== null) clean.image = { url: image };
    const thumbnail = imageUrl(embed.thumbnail?.url);
    if (thumbnail !== null) clean.thumbnail = { url: thumbnail };
    if (embed.fields && embed.fields.length > 0) {
      clean.fields = embed.fields.map((field) => ({
        name: field.name,
        value: field.value,
        inline: field.inline === true,
      }));
    }
    if (hasSomethingToShow(clean)) out.push(clean);
  }
  return out;
}

/** Whether any image or icon of these embeds is still an `attachment://` reference. */
export function hasEmbedAttachmentReferences(embeds: readonly RichEmbed[]): boolean {
  return embeds.some(
    (embed) =>
      attachmentReference(embed.image?.url) !== null ||
      attachmentReference(embed.thumbnail?.url) !== null ||
      attachmentReference(embed.author?.iconUrl) !== null ||
      attachmentReference(embed.footer?.iconUrl) !== null,
  );
}

/**
 * The embeds with every `attachment://filename` image and icon turned into the URL of that file of
 * the message (`urlOf`, by the name it was stored with, Discord's rule), and the ones that point
 * at no file dropped, like any image Klang doesn't show; an embed left with nothing to show goes
 * too. Without references, the same embeds.
 */
export function resolveEmbedAttachments(
  embeds: readonly RichEmbed[],
  urlOf: (filename: string) => string | null,
): RichEmbed[] {
  if (!hasEmbedAttachmentReferences(embeds)) return [...embeds];
  const resolve = (value: string | undefined): string | null | undefined => {
    const name = attachmentReference(value);
    return name === null ? value : urlOf(name);
  };
  const out: RichEmbed[] = [];
  for (const embed of embeds) {
    const { image, thumbnail, author, footer, ...rest } = embed;
    const clean: RichEmbed = rest;
    const imageUrl = resolve(image?.url);
    if (image !== undefined && imageUrl) clean.image = { ...image, url: imageUrl };
    const thumbnailUrl = resolve(thumbnail?.url);
    if (thumbnail !== undefined && thumbnailUrl)
      clean.thumbnail = { ...thumbnail, url: thumbnailUrl };
    if (author !== undefined) {
      const { iconUrl, ...authorRest } = author;
      const icon = resolve(iconUrl);
      clean.author = icon ? { ...authorRest, iconUrl: icon } : authorRest;
    }
    if (footer !== undefined) {
      const { iconUrl, ...footerRest } = footer;
      const icon = resolve(iconUrl);
      clean.footer = icon ? { ...footerRest, iconUrl: icon } : footerRest;
    }
    if (hasSomethingToShow(clean)) out.push(clean);
  }
  return out;
}

function hasSomethingToShow(embed: RichEmbed): boolean {
  return (
    embed.title !== undefined ||
    embed.description !== undefined ||
    embed.author !== undefined ||
    embed.footer !== undefined ||
    embed.image !== undefined ||
    embed.thumbnail !== undefined ||
    (embed.fields?.length ?? 0) > 0
  );
}

function discordImage(image: { readonly url: string; readonly proxyUrl?: string | undefined }): {
  url: string;
  proxy_url?: string;
} {
  return image.proxyUrl === undefined
    ? { url: image.url }
    : { url: image.url, proxy_url: image.proxyUrl };
}

/**
 * A stored embed back in Discord's shape, for the `?wait=true` response: with `proxy_url` and
 * `proxy_icon_url` when the message was handed out through the image proxy.
 */
export function toDiscordEmbed(embed: RichEmbed): Record<string, unknown> {
  return {
    type: 'rich',
    ...(embed.title === undefined ? {} : { title: embed.title }),
    ...(embed.description === undefined ? {} : { description: embed.description }),
    ...(embed.url === undefined ? {} : { url: embed.url }),
    ...(embed.color === undefined ? {} : { color: embed.color }),
    ...(embed.timestamp === undefined ? {} : { timestamp: embed.timestamp }),
    ...(embed.author === undefined
      ? {}
      : {
          author: {
            name: embed.author.name,
            ...(embed.author.url === undefined ? {} : { url: embed.author.url }),
            ...(embed.author.iconUrl === undefined ? {} : { icon_url: embed.author.iconUrl }),
            ...(embed.author.proxyIconUrl === undefined
              ? {}
              : { proxy_icon_url: embed.author.proxyIconUrl }),
          },
        }),
    ...(embed.footer === undefined
      ? {}
      : {
          footer: {
            text: embed.footer.text,
            ...(embed.footer.iconUrl === undefined ? {} : { icon_url: embed.footer.iconUrl }),
            ...(embed.footer.proxyIconUrl === undefined
              ? {}
              : { proxy_icon_url: embed.footer.proxyIconUrl }),
          },
        }),
    ...(embed.image === undefined ? {} : { image: discordImage(embed.image) }),
    ...(embed.thumbnail === undefined ? {} : { thumbnail: discordImage(embed.thumbnail) }),
    ...(embed.fields === undefined ? {} : { fields: embed.fields }),
  };
}

// --- The message's author ---

/**
 * Who a webhook message says it's from, as published (`messages.webhook_author` plus the
 * webhook's id): kept in the message so it paints the same even if the webhook changes or is
 * deleted. `avatarUrl` null: the default avatar. As handed out, an avatar from another site (a
 * message's `avatar_url`) already comes through the image proxy (`image-proxy.ts`): only the
 * app shows it, so it doesn't need the original.
 */
export const messageWebhookSchema = z.object({
  id: snowflakeSchema,
  name: z.string(),
  avatarUrl: z.string().nullable(),
});
export type MessageWebhook = z.infer<typeof messageWebhookSchema>;
