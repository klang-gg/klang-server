/**
 * From a page's head to its preview (docs/02, `messages.embeds`).
 *
 * What goes in `<head>` is read with htmlparser2: the OpenGraph meta tags (`og:*`), the
 * Twitter ones (`twitter:*`), `description`, `theme-color`, the `<title>` and the link to
 * its oEmbed. Everything coming out of here is text someone else's site writes: it's
 * trimmed, cleaned of control characters and always rendered as text (React escapes it;
 * never as HTML). Images, only `https`.
 *
 * Without network or environment: it's tested with hand-written HTML (meta-tags.test.ts).
 */
import { isBrowserImageUrl, type Embed } from '@klang/shared';
import { Parser } from 'htmlparser2';
import { z } from 'zod';

export interface PageMetadata {
  /** The page's `<title>`. */
  readonly title: string | null;
  /** `property` or `name` in lowercase → `content`. The first of each one counts. */
  readonly meta: ReadonlyMap<string, string>;
  /** The `href` of `<link rel="alternate" type="application/json+oembed">`. */
  readonly oembed: string | null;
}

/** Each text's caps: the same as `embedSchema` in @klang/shared. */
export const TEXT_CAPS = { siteName: 100, title: 256, description: 400, author: 100 } as const;

/**
 * Reads a page's meta tags. It stops on reaching `<body>`: what matters is in the head,
 * and the rest can be huge.
 */
export function readMetadata(html: string): PageMetadata {
  const meta = new Map<string, string>();
  let title: string | null = null;
  let oembed: string | null = null;
  let inTitle = false;
  let inSvg = 0;
  let done = false;
  let titleText = '';

  const parser = new Parser(
    {
      onopentag(name, attributes) {
        if (done) return;
        if (name === 'body') {
          done = true;
          return;
        }
        if (name === 'svg') inSvg++;
        if (name === 'title' && inSvg === 0 && title === null) {
          inTitle = true;
          titleText = '';
        }
        if (name === 'meta') {
          const key = (attributes['property'] ?? attributes['name'] ?? '').trim().toLowerCase();
          const content = attributes['content'];
          if (key !== '' && content !== undefined && !meta.has(key)) {
            meta.set(key, content);
          }
        }
        if (name === 'link' && oembed === null) {
          const rel = (attributes['rel'] ?? '').toLowerCase().split(/\s+/);
          const type = (attributes['type'] ?? '').toLowerCase();
          const href = attributes['href'];
          if (rel.includes('alternate') && type === 'application/json+oembed' && href) {
            oembed = href;
          }
        }
      },
      ontext(text) {
        if (inTitle) titleText += text;
      },
      onclosetag(name) {
        if (name === 'svg' && inSvg > 0) inSvg--;
        if (name === 'title' && inTitle) {
          inTitle = false;
          title = titleText;
        }
        if (name === 'head') done = true;
      },
    },
    { decodeEntities: true, lowerCaseTags: true, lowerCaseAttributeNames: true },
  );
  parser.write(html);
  parser.end();

  return { title, meta, oembed };
}

/**
 * Text from another site, ready to show: without control or direction characters (which
 * would flip what's read), with the spaces collapsed and trimmed.
 */
export function cleanText(text: string | null | undefined, max: number): string | null {
  if (text === null || text === undefined) return null;
  const clean = text
    // Control characters, the ones changing the text's direction (U+202A–U+202E,
    // U+2066–U+2069) and the replacement one (U+FFFD), which is what a character that
    // couldn't be read leaves.
    // eslint-disable-next-line no-control-regex -- removing control characters is exactly what's wanted
    .replaceAll(/[\u0000-\u001f\u007f-\u009f\u200e\u200f\u202a-\u202e\u2066-\u2069\ufffd]/gu, ' ')
    .replaceAll(/\s+/gu, ' ')
    .trim();
  if (clean === '') return null;
  if (clean.length <= max) return clean;
  // Without splitting a word (if possible) or an emoji, and with an ellipsis.
  const graphemes = Array.from(
    new Intl.Segmenter('es', { granularity: 'grapheme' }).segment(clean),
    (piece) => piece.segment,
  );
  const cut = graphemes.slice(0, max - 1).join('');
  const space = cut.lastIndexOf(' ');
  return `${(space > max * 0.6 ? cut.slice(0, space) : cut).trimEnd()}…`;
}

/** A `theme-color` (`#rgb`, `#rrggbb`, `#rrggbbaa`, `rgb(…)`) as an integer, or null. */
export function parseColor(text: string | undefined): number | null {
  if (text === undefined) return null;
  const value = text.trim().toLowerCase();
  const short = /^#([\da-f]{3})$/.exec(value)?.[1];
  if (short !== undefined) {
    return Number.parseInt(Array.from(short, (digit) => digit + digit).join(''), 16);
  }
  const long = /^#([\da-f]{6})(?:[\da-f]{2})?$/.exec(value);
  if (long?.[1] !== undefined) return Number.parseInt(long[1], 16);
  const rgb = /^rgba?\(\s*(\d{1,3})[\s,]+(\d{1,3})[\s,]+(\d{1,3})/.exec(value);
  if (rgb) {
    const [r, g, b] = [rgb[1], rgb[2], rgb[3]].map(Number) as [number, number, number];
    if (r > 255 || g > 255 || b > 255) return null;
    return (r << 16) | (g << 8) | b;
  }
  return null;
}

/**
 * The URL of an image of the page, absolute and as Klang shows it (`isBrowserImageUrl`):
 * `https`, on its usual port, to an Internet host and never one of Discord's CDNs. Since the
 * 0.0.25 the app loads it through the image proxy (docs/09), which applies the same rule.
 */
export function safeImageUrl(text: string | undefined, base: URL): string | null {
  if (text === undefined || text.trim() === '') return null;
  let url: URL;
  try {
    url = new URL(text.trim(), base);
  } catch {
    return null;
  }
  return isBrowserImageUrl(url.href) ? url.href : null;
}

/** A link URL (the author) that can go in an `<a>`: http or https, or null. */
export function safeLinkUrl(text: string | undefined, base: URL): string | null {
  if (text === undefined || text.trim() === '') return null;
  try {
    const url = new URL(text.trim(), base);
    return (url.protocol === 'https:' || url.protocol === 'http:') && url.href.length <= 2048
      ? url.href
      : null;
  } catch {
    return null;
  }
}

function dimension(text: string | undefined): number | null {
  if (text === undefined || !/^\d{1,5}$/.test(text.trim())) return null;
  const value = Number(text.trim());
  return value > 0 && value <= 20_000 ? value : null;
}

/** The site's name, if it doesn't say: its host without `www.`. */
function hostName(url: URL): string {
  return url.hostname.replace(/^www\./, '');
}

/**
 * A page's preview, or null if there's nothing to show (neither title, nor description, nor
 * image).
 *
 * `final` is the URL after the redirects: the relative ones (`og:image="/foto.jpg"`) go
 * against it. `messageUrl`, the one the message's sender wrote.
 */
export function pagePreview(metadata: PageMetadata, final: URL, messageUrl: string): Embed | null {
  const m = metadata.meta;
  const title = cleanText(
    m.get('og:title') ?? m.get('twitter:title') ?? metadata.title,
    TEXT_CAPS.title,
  );
  const description = cleanText(
    m.get('og:description') ?? m.get('twitter:description') ?? m.get('description'),
    TEXT_CAPS.description,
  );
  const image = safeImageUrl(
    m.get('og:image:secure_url') ??
      m.get('og:image') ??
      m.get('og:image:url') ??
      m.get('twitter:image') ??
      m.get('twitter:image:src'),
    final,
  );
  if (title === null && description === null && image === null) return null;

  const width = dimension(m.get('og:image:width'));
  const height = dimension(m.get('og:image:height'));
  const card = m.get('twitter:card')?.trim().toLowerCase();
  // Large if the site asks for it or if the image is wide; knowing nothing, a thumbnail: a
  // small image stretched looks worse than a large one made small.
  const large =
    card === 'summary_large_image' ||
    card === 'player' ||
    (card !== 'summary' && width !== null && width >= 400);

  return {
    url: messageUrl,
    type: 'link',
    siteName: cleanText(m.get('og:site_name') ?? hostName(final), TEXT_CAPS.siteName),
    title,
    description,
    color: parseColor(m.get('theme-color')),
    author: null,
    image: image === null ? null : { url: image, width, height, large },
    video: null,
  };
}

/** What matters of an oEmbed response (https://oembed.com). */
export const oembedSchema = z.object({
  title: z.string().optional(),
  author_name: z.string().optional(),
  author_url: z.string().optional(),
  provider_name: z.string().optional(),
  thumbnail_url: z.string().optional(),
  thumbnail_width: z.coerce.number().optional(),
  thumbnail_height: z.coerce.number().optional(),
});
export type OEmbed = z.infer<typeof oembedSchema>;

/**
 * A page's text. The character set comes from the header or, if it doesn't say, from
 * `<meta charset>` at the start; otherwise, UTF-8.
 */
export function decodeBody(body: Buffer, charset: string | null): string {
  const start = body.subarray(0, 4096).toString('latin1');
  const declared =
    charset ?? /<meta[^>]+charset\s*=\s*["']?\s*([\w-]+)/i.exec(start)?.[1] ?? 'utf-8';
  try {
    return new TextDecoder(declared.toLowerCase()).decode(body);
  } catch {
    return new TextDecoder('utf-8').decode(body);
  }
}
