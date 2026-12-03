/**
 * Where an image of another site loads from (Klang 0.0.25, docs/09, its image proxy section): a
 * link preview's, a webhook's or a bot's embed. The API hands each one out with `proxyUrl`, its
 * address in Klang's image proxy (`img.klangcdn.com`), and that's what the app loads: the website
 * never sees who reads, and the CSP's `img-src` only lets that origin in.
 *
 * Only without the proxy configured (development without the Worker) there's no `proxyUrl`, and
 * the image loads from its website as before. And only what Klang shows (`isBrowserImageUrl`: an
 * Internet host, never one of Discord's CDNs): what the API stored before the rule isn't painted.
 *
 * Since 0.0.27 (U7) an embed's image can be one of the message's own files (a bot's
 * `attachment://`), on Klang's CDN: the API hands it out with the same address as its `proxyUrl`,
 * and that's what loads (`proxyUrl` is never stored, so only the API can say so).
 */
import { isBrowserImageUrl } from '@klang/shared';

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
