/**
 * The rich embeds a webhook's service or a bot writes under its message (docs/02, `RichEmbed`):
 * what's pure about painting Discord's card, shared by the web and the phone (docs/19, M1-N).
 * Which of its images Klang shows (through the image proxy, `shownImage`) and how its fields
 * share rows. Each app paints the card its own way; everything in it is the service's text.
 */
import type { RichEmbed } from '@klang/shared';

import { shownImage } from './embeds.js';

/** The addresses an embed's pictures load from, only those Klang shows (docs/09). */
export interface RichEmbedImages {
  readonly image: string | undefined;
  readonly thumbnail: string | undefined;
  readonly authorIcon: string | undefined;
  readonly footerIcon: string | undefined;
}

/**
 * What the API stored before the 0.0.25 security review only had to be `https`: only what Klang
 * shows (`isBrowserImageUrl`, docs/09), and through the image proxy when the API gives its address
 * (always in production; without the proxy configured, from the service).
 */
export function richEmbedImages(embed: RichEmbed): RichEmbedImages {
  return {
    image: shownImage(embed.image?.url, embed.image?.proxyUrl),
    thumbnail: shownImage(embed.thumbnail?.url, embed.thumbnail?.proxyUrl),
    authorIcon: shownImage(embed.author?.iconUrl, embed.author?.proxyIconUrl),
    footerIcon: shownImage(embed.footer?.iconUrl, embed.footer?.proxyIconUrl),
  };
}

/** Discord's most fields side by side: three. */
export const EMBED_FIELD_COLUMNS = 3;

type Field = NonNullable<RichEmbed['fields']>[number];

/**
 * The fields in rows, as Discord lays them out: `inline` ones go side by side, up to `columns`
 * in a row; any other takes a whole row of its own (and ends the inline row before it). With one
 * column, each field is its own row. The web does the same with a CSS grid of three.
 */
export function embedFieldRows<T extends Pick<Field, 'inline'>>(
  fields: readonly T[],
  columns: number = EMBED_FIELD_COLUMNS,
): T[][] {
  const rows: T[][] = [];
  let current: T[] = [];
  const fit = Math.max(1, Math.trunc(columns));
  for (const field of fields) {
    if (field.inline && fit > 1) {
      current.push(field);
      if (current.length >= fit) {
        rows.push(current);
        current = [];
      }
      continue;
    }
    if (current.length > 0) {
      rows.push(current);
      current = [];
    }
    rows.push([field]);
  }
  if (current.length > 0) rows.push(current);
  return rows;
}

/**
 * How many inline fields fit side by side in a card's text column of `width` points: one under
 * 240 (a phone's narrow card reads better a field per row), two under 360, three above. Only the
 * phone asks: the web's grid has its own breakpoint.
 */
export function embedFieldColumns(width: number): number {
  if (width < 240) return 1;
  if (width < 360) return 2;
  return EMBED_FIELD_COLUMNS;
}
