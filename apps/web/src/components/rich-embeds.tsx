/**
 * The rich embeds an incoming webhook's service writes under its message (docs/02,
 * `RichEmbed`; Klang 0.0.23): Discord's card, with the bar in its colour, the author, the
 * title with its link, the description with the messages' Markdown, the fields (up to three
 * per row when they're `inline`), the image, the thumbnail on the right and the footer with
 * its date.
 *
 * Like the link previews (message-embeds.tsx), everything here is written by another site: it's
 * painted as React nodes, never as HTML, the links leave the app without saying where from and
 * the images load the same way (`referrerpolicy="no-referrer"`), only by `https` (the API
 * drops the rest) and, since the 0.0.25, through Klang's image proxy (`proxyUrl`, docs/09): the
 * service never sees who reads. The Markdown is the conversation's, passed in (`renderMarkdown`), with the
 * masked links Discord allows in an embed.
 *
 * In the virtualized list the row is measured for real: the image keeps a 16:9 slot until it
 * loads and, once its size is known, keeps it (`naturalSizes`), so scrolling back to it
 * doesn't jump again.
 */
import type { RichEmbed } from '@klang/shared';
import { cn } from '@klang/ui';
import { memo, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';

import { useFormatter } from '../i18n/format.js';
import { shownImage } from '../lib/external-images.js';

import { Bar, ExternalImage, Link } from './message-embeds.js';

/** Discord's width for a rich embed: wider than a link's, its fields need it. */
const WIDTH = 'w-full max-w-[520px]';

/** The thin light around an image inside the card, with the inner radius (docs/08). */
const INNER_FRAME = 'rounded-ui outline-1 -outline-offset-1 outline-line';

/** The sizes of the images already seen, by URL: their slot doesn't change on the way back. */
const naturalSizes = new Map<string, { readonly width: number; readonly height: number }>();

/**
 * The embed's big image: a 16:9 slot until it loads, then its own shape (300 px at most). It
 * loads from `src` (the proxy's address) and its link opens `url`, the service's.
 */
function EmbedImage({ url, src }: { readonly url: string; readonly src: string }) {
  const [size, setSize] = useState(() => naturalSizes.get(url) ?? null);
  const [broken, setBroken] = useState(false);
  if (broken) return null;
  return (
    <Link href={url} className="mt-3 block w-full hover:no-underline">
      <img
        src={src}
        alt=""
        loading="lazy"
        decoding="async"
        referrerPolicy="no-referrer"
        onLoad={(event) => {
          const { naturalWidth: width, naturalHeight: height } = event.currentTarget;
          if (width > 0 && height > 0 && naturalSizes.get(url) === undefined) {
            naturalSizes.set(url, { width, height });
            setSize({ width, height });
          }
        }}
        onError={() => {
          setBroken(true);
        }}
        className={cn(
          'block max-h-[300px] max-w-full bg-surface-ground',
          size === null ? 'w-full object-cover' : 'w-auto object-contain',
          INNER_FRAME,
        )}
        style={{
          aspectRatio: size === null ? '16 / 9' : `${String(size.width)} / ${String(size.height)}`,
        }}
      />
    </Link>
  );
}

/** A small round icon from the service (the author's, the footer's). */
function Icon({ url, size }: { readonly url: string; readonly size: 'sm' | 'xs' }) {
  return (
    <ExternalImage
      src={url}
      className={cn(
        'shrink-0 rounded-full bg-surface-ground object-cover',
        size === 'sm' ? 'size-6' : 'size-5',
      )}
    />
  );
}

function Fields({
  fields,
  renderMarkdown,
}: {
  readonly fields: NonNullable<RichEmbed['fields']>;
  readonly renderMarkdown: (text: string) => ReactNode;
}) {
  // A grid of three: an inline field takes one column and the rest a whole row, so up to three
  // inline ones in a row go side by side and a non-inline one starts its own (like Discord).
  return (
    <dl className="mt-2 grid grid-cols-3 gap-x-4 gap-y-2 max-sm:grid-cols-1">
      {fields.map((field, index) => (
        <div
          key={index}
          data-embed-field={field.inline ? 'inline' : 'row'}
          className={cn('min-w-0', field.inline ? 'col-span-1' : 'col-span-3 max-sm:col-span-1')}
        >
          <dt className="break-words text-sm font-semibold text-primary">
            {renderMarkdown(field.name)}
          </dt>
          <dd className="whitespace-pre-wrap break-words text-sm text-secondary">
            {renderMarkdown(field.value)}
          </dd>
        </div>
      ))}
    </dl>
  );
}

function Card({
  embed,
  renderMarkdown,
}: {
  readonly embed: RichEmbed;
  readonly renderMarkdown: (text: string) => ReactNode;
}) {
  const { t } = useTranslation('chat');
  const f = useFormatter();
  const { author, footer, title, url, timestamp } = embed;
  // What the API stored before the 0.0.25 security review only had to be `https`: only what
  // Klang shows (`isBrowserImageUrl`, docs/09), and through the image proxy when the API gives
  // its address (always in production; without the proxy configured, from the service).
  const image = shownImage(embed.image?.url, embed.image?.proxyUrl);
  const thumbnail = shownImage(embed.thumbnail?.url, embed.thumbnail?.proxyUrl);
  const authorIcon = shownImage(author?.iconUrl, author?.proxyIconUrl);
  const footerIcon = shownImage(footer?.iconUrl, footer?.proxyIconUrl);
  const when =
    timestamp === undefined ? null : f.date(timestamp, { dateStyle: 'medium', timeStyle: 'short' });

  return (
    <article
      aria-label={title ?? author?.name ?? t('richEmbeds.label')}
      data-rich-embed=""
      className={cn('relative overflow-hidden rounded-card bg-surface-raised shadow-raised', WIDTH)}
    >
      <Bar color={embed.color ?? null} />
      <div className="flex gap-4 py-3 pl-4 pr-3">
        <div className="flex min-w-0 flex-1 flex-col">
          {author ? (
            <div className="flex min-w-0 items-center gap-2 pb-1">
              {authorIcon === undefined ? null : <Icon url={authorIcon} size="sm" />}
              {author.url === undefined ? (
                <span className="truncate text-sm font-semibold text-primary">{author.name}</span>
              ) : (
                <Link href={author.url} className="truncate text-sm font-semibold text-primary">
                  {author.name}
                </Link>
              )}
            </div>
          ) : null}
          {title === undefined ? null : url === undefined ? (
            <p className="break-words text-base font-semibold text-primary [text-wrap:pretty]">
              {title}
            </p>
          ) : (
            <Link
              href={url}
              className="break-words text-base font-semibold text-primary [text-wrap:pretty]"
            >
              {title}
            </Link>
          )}
          {embed.description === undefined ? null : (
            <div className="mt-1 whitespace-pre-wrap break-words text-sm text-secondary">
              {renderMarkdown(embed.description)}
            </div>
          )}
          {embed.fields && embed.fields.length > 0 ? (
            <Fields fields={embed.fields} renderMarkdown={renderMarkdown} />
          ) : null}
          {image === undefined || embed.image === undefined ? null : (
            <EmbedImage url={embed.image.url} src={image} />
          )}
          {footer || when !== null ? (
            <div className="mt-2 flex min-w-0 items-center gap-2 text-xs text-muted">
              {footerIcon === undefined ? null : <Icon url={footerIcon} size="xs" />}
              {footer ? <span className="min-w-0 truncate">{footer.text}</span> : null}
              {when === null || timestamp === undefined ? null : (
                <time dateTime={timestamp} data-tabular className="shrink-0">
                  {when}
                </time>
              )}
            </div>
          ) : null}
        </div>
        {thumbnail !== undefined ? (
          <ExternalImage
            src={thumbnail}
            className={cn('size-20 shrink-0 bg-surface-ground object-cover', INNER_FRAME)}
          />
        ) : null}
      </div>
    </article>
  );
}

/** A webhook message's rich embeds, one under the other. */
export const RichEmbeds = memo(function RichEmbeds({
  embeds,
  renderMarkdown,
}: {
  readonly embeds: readonly RichEmbed[];
  readonly renderMarkdown: (text: string) => ReactNode;
}) {
  if (embeds.length === 0) return null;
  return (
    <div className="flex flex-col gap-1.5 pt-1.5">
      {embeds.map((embed, index) => (
        <Card key={index} embed={embed} renderMarkdown={renderMarkdown} />
      ))}
    </div>
  );
});
