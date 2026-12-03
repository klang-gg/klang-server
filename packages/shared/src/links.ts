/**
 * Links inside a message and their previews (docs/02, `messages.embeds`).
 *
 * This only **recognises**: which pieces of the text are links, which ones ask for a
 * preview and whether any is a YouTube or Vimeo video. Fetching the page is done by the
 * API, with its protection (apps/api/src/link-previews), and painting it, by the client.
 * It's here because both have to count the same: the client reserves the preview's space
 * before it arrives, and if it counted different links than the server, it would reserve
 * for nothing.
 */
import { z } from 'zod';

import { gifFromMessage } from './gifs.js';

/** Previews per message, at most: more is a message nobody reads. */
export const MAX_EMBEDS = 5;

/**
 * The bits of `messages.flags` (docs/02). 2 is the same one Discord uses for the same
 * thing, so as not to invent another number.
 */
export const MessageFlag = {
  /** Its author (or a moderator) removed the previews: they aren't computed again. */
  SUPPRESS_EMBEDS: 1 << 2,
  /**
   * It has a thread with its own id (docs/02, threads), Discord's number. With it, reading a
   * page of messages only asks for threads if some message carries one; and the message carries
   * `thread` (its “N replies”).
   */
  HAS_THREAD: 1 << 5,
  /**
   * Only the person who used the command sees it (Klang 0.0.26, docs/12, 12.4): a bot's answer
   * with Discord's `flags: 64`. Never stored in `messages`: it lives in Valkey 15 minutes and
   * travels only to that person (`EPHEMERAL_MESSAGE_*`, docs/03). Discord's number.
   */
  EPHEMERAL: 1 << 6,
  /**
   * The message is built from components v2 (Klang 0.0.27, docs/02, "Componentes de mensajes"):
   * sections, text displays, containers, galleries… and no `content` nor embeds. Only a bot or an
   * application's webhook sets it, and it can't be removed once set. Discord's number.
   */
  IS_COMPONENTS_V2: 1 << 15,
  /**
   * A tombstone (a deleted message) that someone with `MANAGE_MESSAGES` has removed: it no
   * longer shows in the history. The purge cron takes it like the others. Not Discord's.
   */
  REMOVED: 1 << 16,
  /**
   * It carries a poll (docs/02, polls). With it, reading a page of messages only
   * asks for polls if some message carries one. Not Discord's.
   */
  HAS_POLL: 1 << 17,
} as const;

export function embedsSuppressed(flags: number): boolean {
  return (flags & MessageFlag.SUPPRESS_EMBEDS) !== 0;
}

// --- The shape of a preview ---

export const videoProviderSchema = z.enum(['youtube', 'vimeo']);
export type VideoProvider = z.infer<typeof videoProviderSchema>;

export const embedImageSchema = z.object({
  /** Always `https`, on the Internet (`isBrowserImageUrl`): the image as the website gives it. */
  url: z.url({ protocol: /^https$/ }),
  /**
   * The same image through the image proxy (`image-proxy.ts`, docs/09), which is what the app
   * loads: the website never sees the reader. Never stored: the API adds it when it hands the
   * message out. Without the proxy configured (development without the key), it isn't there and
   * the app loads `url`.
   */
  proxyUrl: z.string().optional(),
  width: z.number().int().positive().nullable(),
  height: z.number().int().positive().nullable(),
  /** Large, under the text; or a small thumbnail to its right (`twitter:card summary`). */
  large: z.boolean(),
});

export const embedVideoSchema = z.object({
  provider: videoProviderSchema,
  id: z.string().regex(/^[\w-]{1,32}$/),
  /** The second it starts at (`t=` in the URL), or null. */
  start: z.number().int().min(0).nullable(),
});

export const embedSchema = z.object({
  /** The link as it's written in the message. */
  url: z.string().max(2048),
  /** `link`: a page; `image`: the URL is an image; `video`: YouTube or Vimeo. */
  type: z.enum(['link', 'image', 'video']),
  siteName: z.string().max(100).nullable(),
  title: z.string().max(256).nullable(),
  description: z.string().max(400).nullable(),
  /** The website's `theme-color`, as an RGB integer; null if it has none. */
  color: z.number().int().min(0).max(0xffffff).nullable(),
  /** Who publishes it (the YouTube channel), if the website says so. */
  author: z
    .object({ name: z.string().max(100), url: z.url({ protocol: /^https?$/ }).nullable() })
    .nullable(),
  image: embedImageSchema.nullable(),
  video: embedVideoSchema.nullable(),
});

export type Embed = z.infer<typeof embedSchema>;
export type EmbedImage = z.infer<typeof embedImageSchema>;
export type EmbedVideo = z.infer<typeof embedVideoSchema>;

// --- Links inside the text ---

export type LinkToken =
  | { readonly type: 'text'; readonly text: string }
  /** `suprimido`: it was between angle brackets (`<https://…>`), which asks for no preview. */
  | { readonly type: 'link'; readonly url: string; readonly suppressed: boolean };

/** A link between angle brackets, or a bare one (which ends where the attached text ends). */
const LINK = /<(https?:\/\/[^\s<>]+)>|https?:\/\/[^\s<>]+/giu;

/** The minimum for there to be a link: if it isn't there, no need to look further. */
const MAY_HAVE_LINKS = /https?:\/\//i;

/** What ends a sentence and is almost never part of the link: `mira https://x.com.` */
const TRAILING_PUNCTUATION = /[.,:;!?'"*_~|]$/u;

function openMinusClosed(text: string, open: string, close: string): number {
  let count = 0;
  for (const char of text) {
    if (char === open) count++;
    else if (char === close) count--;
  }
  return count;
}

/**
 * The link without what's extra at the end: punctuation, and a parenthesis that closes an
 * outer one (`(mira https://es.wikipedia.org/wiki/Klang)`) but not one of its own
 * (`…/wiki/Klang_(música)`).
 */
function trimLink(link: string): string {
  let url = link;
  for (;;) {
    if (TRAILING_PUNCTUATION.test(url)) {
      url = url.slice(0, -1);
    } else if (url.endsWith(')') && openMinusClosed(url, '(', ')') < 0) {
      url = url.slice(0, -1);
    } else if (url.endsWith(']') && openMinusClosed(url, '[', ']') < 0) {
      url = url.slice(0, -1);
    } else {
      return url;
    }
  }
}

/** Whether the text is a real web URL (with a host), and not something that looks like one. */
function isWebUrl(text: string): boolean {
  try {
    const url = new URL(text);
    return (url.protocol === 'http:' || url.protocol === 'https:') && url.hostname !== '';
  } catch {
    return false;
  }
}

/**
 * Splits a text into pieces of text and links, to paint the links as links.
 *
 * Only `http` and `https`: a `javascript:` never gets to be a link. The ones between angle
 * brackets are painted without the brackets and get no preview, like in Discord.
 */
export function tokenizeLinks(content: string): LinkToken[] {
  // Normally there are none: without walking the text with the whole expression.
  if (!MAY_HAVE_LINKS.test(content)) return [{ type: 'text', text: content }];
  const tokens: LinkToken[] = [];
  let from = 0;

  for (const match of content.matchAll(LINK)) {
    const start = match.index;
    const bracketed = match[1];
    const url = bracketed ?? trimLink(match[0]);
    if (!isWebUrl(url)) continue;

    const end = start + (bracketed === undefined ? url.length : match[0].length);
    if (start > from) tokens.push({ type: 'text', text: content.slice(from, start) });
    tokens.push({ type: 'link', url, suppressed: bracketed !== undefined });
    from = end;
  }

  if (from < content.length) tokens.push({ type: 'text', text: content.slice(from) });
  return tokens;
}

/**
 * Which links of a message ask for a preview, in order and without repeats (five at
 * most).
 *
 * These don't: the ones between angle brackets, the ones inside code, a KLIPY GIF (it
 * already shows as a GIF) and the app's own (`ownOrigins`): a Klang invite has its own
 * card, and a page of the app says nothing that isn't already visible.
 */
export function urlsForEmbeds(content: string, ownOrigins: readonly string[] = []): string[] {
  if (!MAY_HAVE_LINKS.test(content) || gifFromMessage(content) !== null) return [];

  const own = new Set(ownOrigins.map((origin) => new URL(origin).host.toLowerCase()));
  const withoutCode = content.replaceAll(/```[\s\S]*?```/g, ' ').replaceAll(/`[^`\n]*`/g, ' ');
  const urls: string[] = [];

  for (const token of tokenizeLinks(withoutCode)) {
    if (token.type !== 'link' || token.suppressed || urls.includes(token.url)) continue;
    if (own.has(new URL(token.url).host.toLowerCase())) continue;
    urls.push(token.url);
    if (urls.length >= MAX_EMBEDS) break;
  }
  return urls;
}

// --- Videos that play inline ---

/** A YouTube video id: eleven URL-safe base64 characters. */
const YOUTUBE_ID = /^[\w-]{11}$/;

const YOUTUBE_HOSTS = new Set([
  'youtube.com',
  'www.youtube.com',
  'm.youtube.com',
  'music.youtube.com',
  'youtube-nocookie.com',
  'www.youtube-nocookie.com',
]);

/**
 * The `t` of a YouTube or Vimeo URL, in seconds: `90`, `90s`, `1m30s`, `1h2m3s`.
 * What isn't understood doesn't count (the video starts from the beginning).
 */
export function timestampSeconds(value: string | null): number | null {
  if (value === null || value === '') return null;
  if (/^\d{1,6}$/.test(value)) return Number(value);
  const parts = /^(?:(\d{1,3})h)?(?:(\d{1,4})m)?(?:(\d{1,6})s)?$/.exec(value);
  if (!parts || (parts[1] ?? parts[2] ?? parts[3]) === undefined) return null;
  return Number(parts[1] ?? 0) * 3600 + Number(parts[2] ?? 0) * 60 + Number(parts[3] ?? 0);
}

/**
 * If the URL is a YouTube (watch, youtu.be, shorts, live, embed) or Vimeo video, which one
 * and from which second. Otherwise, null.
 */
export function videoFromUrl(text: string): EmbedVideo | null {
  let url: URL;
  try {
    url = new URL(text);
  } catch {
    return null;
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') return null;
  const host = url.hostname.toLowerCase();
  const segments = url.pathname.split('/').filter((segment) => segment !== '');

  let id: string | undefined;
  if (host === 'youtu.be') {
    id = segments[0];
  } else if (YOUTUBE_HOSTS.has(host)) {
    if (segments[0] === 'watch') id = url.searchParams.get('v') ?? undefined;
    else if (['shorts', 'live', 'embed', 'v'].includes(segments[0] ?? '')) id = segments[1];
  }
  if (id !== undefined) {
    if (!YOUTUBE_ID.test(id)) return null;
    const t = url.searchParams.get('t') ?? url.searchParams.get('start');
    return { provider: 'youtube', id, start: timestampSeconds(t) };
  }

  // Vimeo: vimeo.com/123456, vimeo.com/channels/something/123456 and the player itself.
  const vimeoId =
    host === 'vimeo.com' || host === 'www.vimeo.com'
      ? segments.at(-1)
      : host === 'player.vimeo.com' && segments[0] === 'video'
        ? segments[1]
        : undefined;
  if (vimeoId !== undefined && /^\d{1,12}$/.test(vimeoId)) {
    const t = /^#t=(.+)$/.exec(url.hash)?.[1] ?? null;
    return { provider: 'vimeo', id: vimeoId, start: timestampSeconds(t) };
  }
  return null;
}

/** The origins of the players that can be framed (the CSP's `frame-src`). */
export const PLAYER_ORIGINS = [
  'https://www.youtube-nocookie.com',
  'https://player.vimeo.com',
] as const;

/**
 * The player URL that goes in the `<iframe>`, already starting.
 *
 * YouTube, from youtube-nocookie.com: it sets no cookies until you press play (and here the
 * iframe only exists after pressing it). Vimeo, with `dnt=1`: no tracking.
 */
export function playerUrl(video: EmbedVideo): string {
  if (video.provider === 'youtube') {
    const params = new URLSearchParams({ autoplay: '1', rel: '0' });
    if (video.start !== null && video.start > 0) params.set('start', String(video.start));
    return `${PLAYER_ORIGINS[0]}/embed/${video.id}?${params.toString()}`;
  }
  const start = video.start !== null && video.start > 0 ? `#t=${String(video.start)}s` : '';
  return `${PLAYER_ORIGINS[1]}/video/${video.id}?autoplay=1&dnt=1${start}`;
}

/** A YouTube video's thumbnail: 480 × 360, without asking anyone. */
export function youtubeThumbnail(id: string): string {
  return `https://i.ytimg.com/vi/${id}/hqdefault.jpg`;
}
