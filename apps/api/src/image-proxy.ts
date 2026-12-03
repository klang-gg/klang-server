/**
 * The image proxy's side in the API (Klang 0.0.25, docs/09, its image proxy section): when a
 * message is handed out (`/api/v1`, the events, `/api/v10`), each image another site serves gets
 * its address through `img.klangcdn.com`, signed with `IMAGE_PROXY_KEY` so the Worker only
 * fetches what Klang put in a message. The format is `@klang/shared`'s (`image-proxy.ts`).
 *
 * It's done when handing out, never when storing: the database keeps the URL the service or the
 * page gave, and a new key (or a new domain) applies to every message at once. Signing is one
 * HMAC per image, a few microseconds.
 *
 * Without `IMAGE_PROXY_URL` and `IMAGE_PROXY_KEY` (development without the Worker), nothing is
 * added and the app loads the images from their website, as before the 0.0.25. The rule of what
 * may be shown (`isBrowserImageUrl`: Internet hosts, never Discord's CDNs) applies either way.
 */
import { createHmac } from 'node:crypto';

import {
  IMAGE_PROXY_SIGNATURE_BYTES,
  imageProxyAddress,
  imageProxySigningInput,
  isBrowserImageUrl,
  mapComponentMedia,
  type Embed,
  type MessageComponent,
  type MessageWebhook,
  type RichEmbed,
} from '@klang/shared';

import { env } from './env.js';

export interface ImageProxyConfig {
  readonly url: string;
  readonly key: string;
}

/** The deployment's, or `null` without it. */
const configured: ImageProxyConfig | null =
  env.IMAGE_PROXY_URL === undefined || env.IMAGE_PROXY_KEY === undefined
    ? null
    : { url: env.IMAGE_PROXY_URL, key: env.IMAGE_PROXY_KEY };

/** The signature of a URL: HMAC-SHA256 with the key, its first 16 bytes in base64url. */
export function imageProxySignature(key: string, url: string): string {
  return createHmac('sha256', key)
    .update(imageProxySigningInput(url))
    .digest()
    .subarray(0, IMAGE_PROXY_SIGNATURE_BYTES)
    .toString('base64url');
}

/**
 * An image of another site through the proxy: its signed address, or `undefined` without the
 * proxy configured. Only for a URL that already passed `isBrowserImageUrl`.
 */
export function proxiedImageUrl(
  url: string,
  config: ImageProxyConfig | null = configured,
): string | undefined {
  return config === null
    ? undefined
    : imageProxyAddress(config.url, imageProxySignature(config.key, url), url);
}

/**
 * Klang's own file (an embed's `attachment://` image, once resolved to the message's attachment,
 * 0.0.27, U7): it's on Klang's CDN, so it goes as it is, with itself as its address, as an
 * attachment does (Discord's `proxy_url`), and never through the image proxy.
 */
function isOwnFile(url: string): boolean {
  return url.startsWith(`${env.R2_PUBLIC_BASE_URL}/`);
}

/** An image with its proxy address, or `null` if it mustn't be shown (stored before the rule). */
function withProxy<T extends { readonly url: string }>(
  image: T,
  config: ImageProxyConfig | null,
): (T & { proxyUrl?: string }) | null {
  if (isOwnFile(image.url)) return { ...image, proxyUrl: image.url };
  if (!isBrowserImageUrl(image.url)) return null;
  const proxyUrl = proxiedImageUrl(image.url, config);
  return proxyUrl === undefined ? image : { ...image, proxyUrl };
}

/** An icon (an author's, a footer's) with its proxy address, or without the icon. */
function withProxyIcon<T extends { readonly iconUrl?: string | undefined }>(
  part: T,
  config: ImageProxyConfig | null,
): T & { proxyIconUrl?: string } {
  const { iconUrl } = part;
  if (iconUrl === undefined) return part;
  if (isOwnFile(iconUrl)) return { ...part, proxyIconUrl: iconUrl };
  if (!isBrowserImageUrl(iconUrl)) {
    const { iconUrl: _dropped, ...rest } = part;
    return rest as T;
  }
  const proxyIconUrl = proxiedImageUrl(iconUrl, config);
  return proxyIconUrl === undefined ? part : { ...part, proxyIconUrl };
}

/** A link preview as handed out: its image through the proxy, or without it. */
export function proxiedPreview(embed: Embed, config: ImageProxyConfig | null = configured): Embed {
  // `!`: a preview stored by hand (or by an old version) may lack the field altogether.
  if (!embed.image) return embed;
  const image = withProxy(embed.image, config);
  // A preview that is only the image, without it, has nothing to show; the rest keep their card.
  return { ...embed, image };
}

/** A rich embed (a webhook's or a bot's) as handed out: its images and icons through the proxy. */
export function proxiedRichEmbed(
  embed: RichEmbed,
  config: ImageProxyConfig | null = configured,
): RichEmbed {
  const { image, thumbnail, ...rest } = embed;
  const out: RichEmbed = rest;
  if (embed.author !== undefined) out.author = withProxyIcon(embed.author, config);
  if (embed.footer !== undefined) out.footer = withProxyIcon(embed.footer, config);
  const shownImage = image === undefined ? null : withProxy(image, config);
  if (shownImage !== null) out.image = shownImage;
  const shownThumbnail = thumbnail === undefined ? null : withProxy(thumbnail, config);
  if (shownThumbnail !== null) out.thumbnail = shownThumbnail;
  return out;
}

/**
 * A bot's components (0.0.27) as handed out: each external image (a thumbnail's, a gallery
 * item's) with its proxy address, like a rich embed's. A file (`{ attachmentId }`) is one of the
 * message's attachments, on Klang's CDN: as it is. Only walks a tree that has components.
 */
export function proxiedComponents(
  components: readonly MessageComponent[],
  config: ImageProxyConfig | null = configured,
): MessageComponent[] {
  if (config === null) return [...components];
  return mapComponentMedia(components, (media) => {
    const url = media['url'];
    if (typeof url !== 'string' || !isBrowserImageUrl(url)) return media;
    const proxyUrl = proxiedImageUrl(url, config);
    return proxyUrl === undefined ? media : { ...media, proxyUrl };
  });
}

/**
 * The avatar a webhook's message shows (`webhook.avatarUrl`): Klang's own (the webhook's, on
 * the attachments' CDN) as it is; another site's (a message's `avatar_url`) through the proxy,
 * in its place, as only the app shows it; and one that mustn't be shown, none.
 */
export function proxiedAvatarUrl(
  url: string | null,
  config: ImageProxyConfig | null = configured,
): string | null {
  if (url === null || url.startsWith(`${env.R2_PUBLIC_BASE_URL}/`)) return url;
  if (!isBrowserImageUrl(url)) return null;
  return proxiedImageUrl(url, config) ?? url;
}

/** Who a webhook's message is from, with its avatar as handed out. */
export function proxiedWebhook(
  webhook: MessageWebhook,
  config: ImageProxyConfig | null = configured,
): MessageWebhook {
  const avatarUrl = proxiedAvatarUrl(webhook.avatarUrl, config);
  return avatarUrl === webhook.avatarUrl ? webhook : { ...webhook, avatarUrl };
}
