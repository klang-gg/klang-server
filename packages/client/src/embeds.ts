/**
 * Link previews, without a screen (docs/02, `messages.embeds`): which image is shown and from
 * where, when a preview is still on its way (to reserve its space), whether a message is only an
 * image's URL, and the colour of a card's bar. The web and the phone paint the cards each their
 * own way with these rules.
 */
import { embedsSuppressed, isBrowserImageUrl, urlsForEmbeds, type Message } from '@klang/shared';

import { isPending } from './messages.js';

/**
 * Where an image of another site loads from (Klang 0.0.25, docs/09, its image proxy section): a
 * link preview's, a webhook's or a bot's embed. The API hands each one out with `proxyUrl`, its
 * address in Klang's image proxy (`img.klangcdn.com`), and that's what the app loads: the website
 * never sees who reads.
 *
 * Only without the proxy configured (development without the Worker) there's no `proxyUrl`, and
 * the image loads from its website as before. And only what Klang shows (`isBrowserImageUrl`: an
 * Internet host, never one of Discord's CDNs): what the API stored before the rule isn't painted.
 *
 * Since 0.0.27 (U7) an embed's image can be one of the message's own files (a bot's
 * `attachment://`), on Klang's CDN: the API hands it out with the same address as its `proxyUrl`,
 * and that's what loads (`proxyUrl` is never stored, so only the API can say so).
 */
export function shownImage(
  url: string | undefined,
  proxyUrl: string | undefined,
): string | undefined {
  if (url === undefined) return undefined;
  // One of the message's own files: the API hands it out with itself as its address.
  if (proxyUrl === url) return url;
  if (!isBrowserImageUrl(url)) return undefined;
  return proxyUrl ?? url;
}

/**
 * How long, at most, to wait for the previews of a just-sent message to arrive: what the API
 * takes to fetch the page (5 s at most) and a bit more. If they don't arrive (the API
 * restarted halfway), the space stops being reserved.
 */
export const EMBED_WAIT_MS = 8000;

/**
 * The links of a message whose preview is on its way: those that ask for one, if the server
 * hasn't computed them yet (`embeds: null`). Empty if there's nothing to wait for. The app's own
 * origins (`ownOrigins`) get no generic preview.
 */
export function expectedEmbedLinks(message: Message, ownOrigins: readonly string[]): string[] {
  if (message.embeds !== null || message.deletedAt !== null) return [];
  if (embedsSuppressed(message.flags)) return [];
  return urlsForEmbeds(message.content, [...ownOrigins]);
}

/** How long a message still has to wait for its previews, in ms (0: none). */
export function remainingEmbedWait(message: Message, now = Date.now()): number {
  // Your own unconfirmed one always waits: it hasn't gone out yet.
  if (isPending(message)) return EMBED_WAIT_MS;
  return Math.max(0, Date.parse(message.createdAt) + EMBED_WAIT_MS - now);
}

/**
 * If the message is just the URL of an image, the text is redundant: the image is shown (like
 * in Discord). With a video or a page, the link stays.
 */
export function isImageOnly(message: Pick<Message, 'embeds' | 'content'>): boolean {
  const [only, ...rest] = message.embeds ?? [];
  return (
    only?.type === 'image' &&
    only.image !== null &&
    rest.length === 0 &&
    message.content.trim() === only.url
  );
}

/** WCAG 2.1's relative luminance of one sRGB channel (0-255). */
function channelLuminance(channel: number): number {
  const value = channel / 255;
  return value <= 0.04045 ? value / 12.92 : Math.pow((value + 0.055) / 1.055, 2.4);
}

/**
 * A card's bar colour (`#rrggbb`): the site's, unless it's almost white or almost black, which
 * in one of the two themes can't be seen and in the other looks like a border. Then `null`: the
 * neutral one of each app's theme.
 */
export function embedBarColor(color: number | null): string | null {
  if (color === null) return null;
  const light =
    0.2126 * channelLuminance((color >> 16) & 0xff) +
    0.7152 * channelLuminance((color >> 8) & 0xff) +
    0.0722 * channelLuminance(color & 0xff);
  return light > 0.75 || light < 0.03 ? null : `#${color.toString(16).padStart(6, '0')}`;
}
