/**
 * KLIPY's response, translated into ours (`GifPage` from @klang/shared).
 *
 * Kept apart from the route (routes/gifs.ts) so it can be tested without env or network.
 * KLIPY gives each GIF in several sizes (`hd`, `md`, `sm`, `xs`) and formats (`gif`,
 * `webp`, `mp4`, `jpg`): the `md` MP4 is what gets sent (ten times smaller than the GIF,
 * and it looks the same), the picker shows the `sm` MP4, and the small JPG is the still
 * image while the clip loads. The small WebP weighed 260 KB per thumbnail: 24 at once, 6 MB.
 */
import type { Gif, GifPage } from '@klang/shared';
import { z } from 'zod';

const file = z.object({
  url: z.url(),
  width: z.coerce.number().int().positive(),
  height: z.coerce.number().int().positive(),
});

const formats = z.object({
  gif: file.optional(),
  webp: file.optional(),
  mp4: file.optional(),
  jpg: file.optional(),
});

const item = z.object({
  id: z.union([z.string(), z.number()]),
  title: z.string().nullish(),
  type: z.string().nullish(),
  file: z
    .object({
      hd: formats.optional(),
      md: formats.optional(),
      sm: formats.optional(),
      xs: formats.optional(),
    })
    .optional(),
});

const response = z.object({
  data: z.object({
    data: z.array(z.unknown()),
    current_page: z.coerce.number().int().optional(),
    has_next: z.boolean().optional(),
  }),
});

function translate(raw: unknown): Gif | null {
  const parsed = item.safeParse(raw);
  // Whatever isn't a GIF with files (ads or other types) isn't shown.
  if (!parsed.success || (parsed.data.type != null && parsed.data.type !== 'gif')) return null;
  const { file } = parsed.data;
  const sent = file?.md?.mp4 ?? file?.md?.gif ?? file?.sm?.mp4 ?? file?.sm?.gif;
  const preview = file?.sm?.mp4 ?? file?.xs?.mp4 ?? sent;
  const still = file?.sm?.jpg ?? file?.xs?.jpg ?? file?.md?.jpg;
  if (!sent || !preview || !still) return null;
  return {
    id: String(parsed.data.id),
    title: parsed.data.title ?? '',
    url: sent.url,
    preview: preview.url,
    poster: still.url,
    width: sent.width,
    height: sent.height,
  };
}

/** A KLIPY page as a `GifPage`. Throws if the shape isn't the expected one. */
export function klipyPage(json: unknown, page: number): GifPage {
  const { data } = response.parse(json);
  const gifs = data.data.map(translate).filter((gif) => gif !== null);
  return { gifs, next: data.has_next === true ? page + 1 : null };
}
