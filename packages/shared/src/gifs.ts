/**
 * KLIPY GIFs.
 *
 * Search goes through our API (the key never leaves the server and is rate limited); the
 * files are served from KLIPY's CDN, at no bandwidth cost to us.
 *
 * A GIF that's sent is a message whose content is just the clip's URL, with its size in
 * the fragment (`#480x270`): the fragment doesn't travel when the file is requested, and
 * with it the conversation reserves the space before it loads. Only what comes from KLIPY
 * is painted as a GIF: any URL doesn't become an image that loads by itself (it would be
 * a tracking pixel).
 */
import { z } from 'zod';

export const gifSchema = z.object({
  id: z.string(),
  title: z.string(),
  /**
   * What's sent: the clip at conversation size, in MP4 (a 2.5 MB GIF is a 250 KB MP4 that
   * looks the same). If KLIPY doesn't have it in MP4, the GIF.
   */
  url: z.url(),
  /** What's shown in the picker: the small MP4. */
  preview: z.url(),
  /** A still image of a few KB, shown while the clip arrives. */
  poster: z.url(),
  width: z.number().int().positive(),
  height: z.number().int().positive(),
});
export type Gif = z.infer<typeof gifSchema>;

export const gifPageSchema = z.object({
  gifs: z.array(gifSchema),
  /** The next page, or null if there are no more. */
  next: z.number().int().positive().nullable(),
});
export type GifPage = z.infer<typeof gifPageSchema>;

export const searchGifsSchema = z.object({
  /** Without a query, the trending ones. */
  q: z.string().trim().max(100).optional(),
  page: z.coerce.number().int().min(1).max(50).default(1),
});

/** The KLIPY domains GIFs are accepted from in a message. */
function isKlipyHost(host: string): boolean {
  return host === 'klipy.com' || host.endsWith('.klipy.com');
}

/** A URL of a KLIPY file: `https` and from its CDN. Anything else isn't stored or painted. */
const klipyUrlSchema = z
  .url({ protocol: /^https$/ })
  .max(1024)
  .refine((text) => isKlipyHost(new URL(text).hostname.toLowerCase()), {
    message: 'Only KLIPY GIFs can be saved.',
  });

// --- Favourites (docs/02, `gif_favorites`) ---

/** How many GIFs can be saved, like in Discord. */
export const MAX_FAVORITE_GIFS = 500;

/** The id KLIPY gives each GIF. */
export const gifIdSchema = z.string().regex(/^[\w-]{1,64}$/, { message: 'Invalid GIF.' });

/**
 * A saved GIF: just enough to paint it and send it without asking KLIPY again.
 * `title` is for screen reader users (the button's name).
 */
export const favoriteGifSchema = z.object({
  id: gifIdSchema,
  title: z.string().max(200),
  url: klipyUrlSchema,
  preview: klipyUrlSchema,
  poster: klipyUrlSchema,
  width: z.number().int().positive().max(10_000),
  height: z.number().int().positive().max(10_000),
  createdAt: z.string(),
});
export type FavoriteGif = z.infer<typeof favoriteGifSchema>;

/** `PUT /users/@me/gif-favorites/:gifId`. */
export const saveFavoriteGifSchema = favoriteGifSchema.omit({ id: true, createdAt: true });
export type SaveFavoriteGif = z.infer<typeof saveFavoriteGifSchema>;

/** The message content for sending a GIF. */
export function gifMessageContent(gif: Pick<Gif, 'url' | 'width' | 'height'>): string {
  const withoutFragment = gif.url.split('#')[0] ?? gif.url;
  return `${withoutFragment}#${String(gif.width)}x${String(gif.height)}`;
}

/** If the message is a KLIPY GIF, which one and what size; otherwise, null. */
export function gifFromMessage(content: string): {
  url: string;
  width: number | null;
  height: number | null;
  /** Whether it's a video clip (it plays in a loop, without sound) and not an image. */
  video: boolean;
} | null {
  const text = content.trim();
  if (text === '' || /\s/.test(text)) return null;
  let url: URL;
  try {
    url = new URL(text);
  } catch {
    return null;
  }
  if (url.protocol !== 'https:' || !isKlipyHost(url.hostname)) return null;
  const size = /^#(\d{1,5})x(\d{1,5})$/.exec(url.hash);
  url.hash = '';
  return {
    url: url.toString(),
    width: size ? Number(size[1]) : null,
    height: size ? Number(size[2]) : null,
    video: /\.(mp4|webm)$/i.test(url.pathname),
  };
}
