/**
 * A URL's preview: what it is and how it's shown (docs/02, `messages.embeds`).
 *
 * - A YouTube or Vimeo video: its oEmbed is asked (title, channel and thumbnail) and it's
 *   shown with its player. YouTube's thumbnail is known without asking, so if its oEmbed
 *   doesn't answer it's shown anyway, without a title; if it says the video doesn't exist
 *   or is private, it isn't shown.
 * - An image (by its first bytes, not by what the header says): the image.
 * - A page: its card, with what its meta tags say; and its oEmbed, if it declares one and
 *   it's missing the title or the image.
 *
 * Everything requested goes through `safeFetch` (network.ts), oEmbed included.
 */
import { youtubeThumbnail, videoFromUrl, type Embed, type EmbedVideo } from '@klang/shared';

import { detectImageFormat, imageDimensions } from '../image.js';

import {
  TEXT_CAPS,
  decodeBody,
  safeLinkUrl,
  safeImageUrl,
  readMetadata,
  cleanText,
  oembedSchema,
  pagePreview,
  type OEmbed,
} from './meta-tags.js';
import { FetchFailure, safeFetch, type Resolver } from './network.js';

/** The most read from a page (only its head, in practice). */
const MAX_PAGE = 1024 * 1024;
/** Of an image the start is enough: the dimensions are in its header. */
const MAX_IMAGE = 256 * 1024;
const MAX_OEMBED = 64 * 1024;

export interface PreviewContext {
  readonly allowLocal: boolean;
  readonly resolver?: Resolver;
  readonly timeoutMs?: number;
}

/** A dimension another site states: an integer, positive and reasonable, or null. */
function dimension(value: number | undefined): number | null {
  return value !== undefined && Number.isInteger(value) && value > 0 && value <= 20_000
    ? value
    : null;
}

/** Each video service's color: their brand's, as Discord does. */
const COLORS = { youtube: 0xff0000, vimeo: 0x1ab7ea } as const;
const NAMES = { youtube: 'YouTube', vimeo: 'Vimeo' } as const;

function oembedEndpoint(video: EmbedVideo, url: string): string {
  const target = encodeURIComponent(url);
  return video.provider === 'youtube'
    ? `https://www.youtube.com/oembed?format=json&url=${target}`
    : `https://vimeo.com/api/oembed.json?url=${target}`;
}

async function fetchOEmbed(url: string, ctx: PreviewContext): Promise<OEmbed> {
  const response = await safeFetch(url, {
    allowLocal: ctx.allowLocal,
    ...(ctx.resolver === undefined ? {} : { resolver: ctx.resolver }),
    ...(ctx.timeoutMs === undefined ? {} : { timeoutMs: ctx.timeoutMs }),
    maxBytes: () => MAX_OEMBED,
    accept: 'application/json',
  });
  try {
    return oembedSchema.parse(JSON.parse(response.body.toString('utf8')));
  } catch {
    throw new FetchFailure('the oEmbed is not JSON', true);
  }
}

async function videoPreview(
  url: string,
  video: EmbedVideo,
  ctx: PreviewContext,
): Promise<Embed | null> {
  let oembed: OEmbed | null = null;
  try {
    oembed = await fetchOEmbed(oembedEndpoint(video, url), ctx);
  } catch (error) {
    // It doesn't exist, it's private or it can't be embedded: there's nothing to play.
    if (error instanceof FetchFailure && [401, 403, 404].includes(error.status ?? 0)) {
      return null;
    }
  }

  const base = new URL(url);
  const thumbnail =
    video.provider === 'youtube'
      ? youtubeThumbnail(video.id)
      : safeImageUrl(oembed?.thumbnail_url, base);
  // Vimeo's thumbnail isn't known without its oEmbed: without it, there's no card to render.
  if (thumbnail === null) return null;

  const author = cleanText(oembed?.author_name, TEXT_CAPS.author);
  return {
    url,
    type: 'video',
    siteName: NAMES[video.provider],
    title: cleanText(oembed?.title, TEXT_CAPS.title),
    description: null,
    color: COLORS[video.provider],
    author: author === null ? null : { name: author, url: safeLinkUrl(oembed?.author_url, base) },
    image: {
      url: thumbnail,
      // YouTube's is always 480 × 360 (with bars, which the client crops to 16:9).
      width: video.provider === 'youtube' ? 480 : dimension(oembed?.thumbnail_width),
      height: video.provider === 'youtube' ? 360 : dimension(oembed?.thumbnail_height),
      large: true,
    },
    video,
  };
}

function imagePreview(url: string, final: URL, body: Buffer): Embed | null {
  // The browser loads it directly: it has to be https (CSP and mixed content).
  const direct = safeImageUrl(final.href, final) ?? safeImageUrl(url, final);
  if (direct === null) return null;
  const size = imageDimensions(body);
  return {
    url,
    type: 'image',
    siteName: null,
    title: null,
    description: null,
    color: null,
    author: null,
    image: {
      url: direct,
      width: size?.width ?? null,
      height: size?.height ?? null,
      large: true,
    },
    video: null,
  };
}

/**
 * A URL's preview, or null if it has none (or it couldn't be fetched for good). Throws
 * `FetchFailure` if it failed but might work next time: the caller decides how long to
 * remember each thing.
 */
export async function computePreview(url: string, ctx: PreviewContext): Promise<Embed | null> {
  const video = videoFromUrl(url);
  if (video !== null) return videoPreview(url, video, ctx);

  const response = await safeFetch(url, {
    allowLocal: ctx.allowLocal,
    ...(ctx.resolver === undefined ? {} : { resolver: ctx.resolver }),
    ...(ctx.timeoutMs === undefined ? {} : { timeoutMs: ctx.timeoutMs }),
    maxBytes: (type) => (type?.startsWith('image/') === true ? MAX_IMAGE : MAX_PAGE),
    untilHeadEnd: true,
    accept: 'text/html,application/xhtml+xml;q=0.9,image/avif,image/webp,image/*;q=0.8,*/*;q=0.5',
  });

  // An image is recognized by its bytes: an SVG (scripts inside) or something claiming to be
  // an image that isn't one isn't shown as an image.
  if (detectImageFormat(response.body) !== null) {
    return imagePreview(url, response.url, response.body);
  }
  if (response.type !== 'text/html' && response.type !== 'application/xhtml+xml') return null;

  const metadata = readMetadata(decodeBody(response.body, response.charset));
  const preview = pagePreview(metadata, response.url, url);

  // Its oEmbed, if it has one and it's needed: some sites only state the title or the author there.
  const missingSomething = preview?.title == null || preview.image === null;
  const declaredOEmbed = safeLinkUrl(metadata.oembed ?? undefined, response.url);
  if (!missingSomething || declaredOEmbed === null) return preview;

  let oembed: OEmbed;
  try {
    oembed = await fetchOEmbed(declaredOEmbed, ctx);
  } catch {
    return preview;
  }
  const title = preview?.title ?? cleanText(oembed.title, TEXT_CAPS.title);
  const thumbnail = safeImageUrl(oembed.thumbnail_url, response.url);
  const image =
    preview?.image ??
    (thumbnail === null
      ? null
      : {
          url: thumbnail,
          width: dimension(oembed.thumbnail_width),
          height: dimension(oembed.thumbnail_height),
          large: (dimension(oembed.thumbnail_width) ?? 0) >= 400,
        });
  if (title === null && image === null && preview === null) return null;
  const author = cleanText(oembed.author_name, TEXT_CAPS.author);

  return {
    url,
    type: 'link',
    siteName:
      preview?.siteName ??
      cleanText(
        oembed.provider_name ?? response.url.hostname.replace(/^www\./, ''),
        TEXT_CAPS.siteName,
      ),
    title,
    description: preview?.description ?? null,
    color: preview?.color ?? null,
    author:
      author === null ? null : { name: author, url: safeLinkUrl(oembed.author_url, response.url) },
    image,
    video: null,
  };
}
