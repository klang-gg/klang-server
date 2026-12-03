/**
 * The link previews of a message (docs/02, `messages.embeds`).
 *
 * One card per link, like in Discord: the bar with the site's colour, its name, the linked
 * title, the trimmed description and the image. A YouTube or Vimeo video carries its
 * thumbnail with the play button and, when clicked, its player in the same slot. A URL that
 * is an image is shown as the image.
 *
 * Nothing jumps when it arrives: while the server computes them their slot is painted (with
 * the shape they'll have), a video's is always 16:9 at the same width, and an image's comes
 * from its dimensions.
 *
 * Everything here is written by another site: it's painted as text (React escapes it) and the
 * images load without saying where they're viewed from (`referrerpolicy="no-referrer"`) and,
 * since the 0.0.25, through Klang's image proxy (`proxyUrl`, docs/09): the website never sees
 * the reader's IP.
 */
import { playerUrl, videoFromUrl, type Embed, type Message } from '@klang/shared';
import { IconButton, Skeleton, cn, relativeLuminance } from '@klang/ui';
import { X } from '@klang/ui/icons';
import { Play } from 'lucide-react';
import { memo, useEffect, useState, type CSSProperties } from 'react';
import { useTranslation } from 'react-i18next';

import { remainingEmbedWait, useEmbedPlayer } from '../lib/embeds.js';
import { shownImage } from '../lib/external-images.js';
import { hex } from '../lib/servers.js';

import { MEDIA_FRAME, reservedBox } from './attachments.js';

/** The thin light around an image inside the card, with the inner radius (docs/08). */
const INNER_FRAME = 'rounded-ui outline-1 -outline-offset-1 outline-line';

/** A card's width: Discord's, which lets you read the title at a glance. */
const WIDTH = 'w-full max-w-[432px]';

/**
 * The bar's colour: the site's, unless it's almost white or almost black, which in one of
 * the two themes can't be seen and in the other looks like a border. Then, the neutral one.
 */
function barStyle(color: number | null): CSSProperties | undefined {
  if (color === null) return undefined;
  const light = relativeLuminance({
    r: (color >> 16) & 0xff,
    g: (color >> 8) & 0xff,
    b: color & 0xff,
  });
  return light > 0.75 || light < 0.03 ? undefined : { backgroundColor: hex(color) };
}

export function Bar({ color }: { readonly color: number | null }) {
  return (
    <span
      aria-hidden="true"
      className="absolute inset-y-0 left-0 w-1 bg-line-strong"
      style={barStyle(color)}
    />
  );
}

/** The card's link: out of the app, without saying where you come from. */
export function Link({
  href,
  className,
  children,
}: {
  readonly href: string;
  readonly className?: string;
  readonly children: React.ReactNode;
}) {
  return (
    <a
      href={href}
      target="_blank"
      rel="noopener noreferrer nofollow ugc"
      className={cn(
        'outline-none hover:underline focus-visible:underline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent-hover',
        className,
      )}
    >
      {children}
    </a>
  );
}

/** An image from another site. If it doesn't load, no broken icon is left: it disappears. */
export function ExternalImage({
  src,
  className,
  style,
  alt = '',
}: {
  readonly src: string;
  readonly className?: string;
  readonly style?: CSSProperties | undefined;
  readonly alt?: string;
}) {
  const [broken, setBroken] = useState(false);
  if (broken) return null;
  return (
    <img
      src={src}
      alt={alt}
      loading="lazy"
      decoding="async"
      referrerPolicy="no-referrer"
      onError={() => {
        setBroken(true);
      }}
      className={className}
      style={style}
    />
  );
}

/** A video's player: the thumbnail and, when clicked, the `<iframe>` in its place. */
function Player({
  playerKey,
  embed,
}: {
  readonly playerKey: string;
  readonly embed: Embed & { video: NonNullable<Embed['video']> };
}) {
  const { t } = useTranslation('chat');
  const playing = useEmbedPlayer((state) => state.playing === playerKey);
  const play = useEmbedPlayer((state) => state.play);
  const stop = useEmbedPlayer((state) => state.stop);
  const shown = shownImage(embed.image?.url, embed.image?.proxyUrl);
  const name =
    embed.title ??
    (embed.siteName === null
      ? t('embeds.webVideo')
      : t('embeds.videoFrom', { site: embed.siteName }));

  // If the row leaves the list (or the previews are removed), the video stops.
  useEffect(
    () => () => {
      stop(playerKey);
    },
    [playerKey, stop],
  );

  return (
    <div className="relative mt-3 aspect-video w-full overflow-hidden rounded-ui bg-surface-ground">
      {playing ? (
        <iframe
          src={playerUrl(embed.video)}
          title={name}
          allow="autoplay; encrypted-media; picture-in-picture; fullscreen"
          allowFullScreen
          // YouTube won't play an embedded video without knowing which origin it's viewed
          // from (only the origin, without the conversation's path).
          referrerPolicy="strict-origin-when-cross-origin"
          sandbox="allow-scripts allow-same-origin allow-presentation allow-popups allow-popups-to-escape-sandbox"
          className="absolute inset-0 size-full border-0"
        />
      ) : (
        <button
          type="button"
          aria-label={t('embeds.play', { name })}
          onClick={() => {
            play(playerKey);
          }}
          className="group/video absolute inset-0 flex items-center justify-center outline-none focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-accent-hover"
        >
          {shown !== undefined ? (
            <ExternalImage
              src={shown}
              className="absolute inset-0 size-full object-cover transition-[filter] duration-150 ease-out group-hover/video:brightness-90"
            />
          ) : null}
          <span className="relative flex size-14 items-center justify-center rounded-full bg-surface-overlay/90 text-primary shadow-overlay transition-transform duration-150 ease-out group-hover/video:scale-105 group-active/video:scale-95">
            <Play aria-hidden="true" className="ml-0.5 size-6" fill="currentColor" />
          </span>
        </button>
      )}
    </div>
  );
}

/**
 * The X of "Remove previews", shown on hover (or with focus).
 *
 * It goes outside the card, to its right, so as not to cover its image, in a gap that counts
 * as part of it: that way the pointer reaches the X without it hiding on the way. On a narrow
 * screen there's no room outside and it goes in its corner.
 */
function RemoveButton({ onRemove }: { readonly onRemove: () => void }) {
  const { t } = useTranslation('chat');
  return (
    <div className="absolute right-1.5 top-1.5 z-10 sm:-right-10 sm:top-0 sm:pl-3">
      {/* What appears is the wrapper: the button has its own transitions. */}
      <span className="revealable block">
        <IconButton
          label={t('message.actions.removeEmbeds')}
          size="xs"
          tooltip="right"
          onClick={onRemove}
          className="rounded-full bg-surface-overlay shadow-raised"
        >
          <X aria-hidden="true" />
        </IconButton>
      </span>
    </div>
  );
}

interface CardProps {
  readonly embed: Embed;
  readonly playerKey: string;
  readonly onRemove: (() => void) | null;
}

/** The card of a page or a video. */
function Card({ embed, playerKey, onRemove }: CardProps) {
  const { t } = useTranslation('chat');
  const image = embed.image;
  // Through the image proxy (docs/09, 0.0.25): `lib/external-images.ts`.
  const src = shownImage(image?.url, image?.proxyUrl);
  const thumbnail = image !== null && src !== undefined && !image.large && embed.video === null;
  const large = image !== null && src !== undefined && image.large && embed.video === null;
  const video = embed.video;

  return (
    <div className={cn('reveal relative', WIDTH)}>
      {onRemove ? <RemoveButton onRemove={onRemove} /> : null}
      <article
        aria-label={embed.title ?? embed.siteName ?? t('embeds.label')}
        data-embed={embed.type}
        className="relative overflow-hidden rounded-card bg-surface-raised shadow-raised"
      >
        <Bar color={embed.color} />
        <div className="flex gap-3 py-3 pl-4 pr-3 sm:gap-4">
          <div className="flex min-w-0 flex-1 flex-col gap-1">
            {embed.siteName === null ? null : (
              <p className="truncate text-xs text-muted">{embed.siteName}</p>
            )}
            {embed.author === null ? null : embed.author.url === null ? (
              <p className="truncate text-sm font-semibold text-primary">{embed.author.name}</p>
            ) : (
              <Link href={embed.author.url} className="truncate text-sm font-semibold text-primary">
                {embed.author.name}
              </Link>
            )}
            {embed.title === null ? null : (
              <Link
                href={embed.url}
                className="line-clamp-2 text-base font-semibold text-primary [text-wrap:pretty]"
              >
                {embed.title}
              </Link>
            )}
            {embed.description === null ? null : (
              <p className="line-clamp-4 text-sm text-secondary [text-wrap:pretty]">
                {embed.description}
              </p>
            )}
            {video ? <Player playerKey={playerKey} embed={{ ...embed, video }} /> : null}
            {large ? (
              <Link href={embed.url} className="mt-2 block w-full hover:no-underline">
                <ExternalImage
                  src={src}
                  className={cn('block max-h-[300px] w-full object-cover', INNER_FRAME)}
                  style={{
                    aspectRatio:
                      image.width !== null && image.height !== null
                        ? `${String(image.width)} / ${String(image.height)}`
                        : '1.91 / 1',
                  }}
                />
              </Link>
            ) : null}
          </div>
          {thumbnail ? (
            <ExternalImage
              src={src}
              className={cn('size-16 shrink-0 object-cover sm:size-20', INNER_FRAME)}
            />
          ) : null}
        </div>
      </article>
    </div>
  );
}

/** A URL that is an image: the image, with its slot reserved by its dimensions. */
function ImageOnly({ embed, onRemove }: Omit<CardProps, 'playerKey'>) {
  const { t } = useTranslation('chat');
  const image = embed.image;
  const src = shownImage(image?.url, image?.proxyUrl);
  if (image === null || src === undefined) return null;
  return (
    <div data-embed="image" className="reveal relative w-fit max-w-full">
      {onRemove ? <RemoveButton onRemove={onRemove} /> : null}
      <a
        href={embed.url}
        target="_blank"
        rel="noopener noreferrer nofollow ugc"
        aria-label={t('embeds.openImage')}
        className="block rounded-card outline-none focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent-hover"
      >
        <ExternalImage
          src={src}
          alt={t('embeds.linkedImage')}
          className={cn('block max-h-80 max-w-full object-contain sm:max-w-md', MEDIA_FRAME)}
          style={reservedBox(image)}
        />
      </a>
    </div>
  );
}

/** The slot of a preview that's on its way, with the shape it will have. */
function Placeholder({ url }: { readonly url: string }) {
  const video = videoFromUrl(url) !== null;
  return (
    <div
      aria-hidden="true"
      data-embed-pending=""
      className={cn('relative overflow-hidden rounded-card bg-surface-raised shadow-raised', WIDTH)}
    >
      <Bar color={null} />
      <div className="flex flex-col gap-2 py-3 pl-4 pr-3">
        <Skeleton className="h-3 w-20" />
        {video ? <Skeleton className="h-3.5 w-28" /> : null}
        <Skeleton className="h-4 w-3/4" />
        {video ? (
          <Skeleton className="mt-2 aspect-video w-full" />
        ) : (
          <>
            <Skeleton className="h-3 w-full" />
            <Skeleton className="h-3 w-2/3" />
          </>
        )}
      </div>
    </div>
  );
}

/**
 * If the message is just the URL of an image, the text is redundant: the image is shown (like
 * in Discord). With a video or a page, the link stays.
 */
export function isImageOnly(message: Message): boolean {
  const [only, ...rest] = message.embeds ?? [];
  return (
    only?.type === 'image' &&
    only.image !== null &&
    rest.length === 0 &&
    message.content.trim() === only.url
  );
}

export interface MessageEmbedsProps {
  readonly message: Message;
  /** The links whose preview is on its way (`embeds: null`). */
  readonly pending: readonly string[];
  readonly onRemove: ((messageId: string) => void) | null;
}

/** A message's previews, or the slot of the ones on their way. */
export const MessageEmbeds = memo(function MessageEmbeds({
  message,
  pending,
  onRemove,
}: MessageEmbedsProps) {
  // While they're awaited, the slot; if they don't arrive in time, we stop waiting.
  const [, repaint] = useState(0);
  const remaining = message.embeds === null && pending.length > 0 ? remainingEmbedWait(message) : 0;
  useEffect(() => {
    if (remaining <= 0) return;
    const timer = setTimeout(() => {
      repaint((n) => n + 1);
    }, remaining);
    return () => {
      clearTimeout(timer);
    };
  }, [remaining]);

  const remove =
    onRemove === null
      ? null
      : () => {
          onRemove(message.id);
        };

  if (message.embeds === null) {
    if (remaining <= 0) return null;
    return (
      <div className="flex flex-col gap-1.5 pt-1.5">
        {pending.map((url) => (
          <Placeholder key={url} url={url} />
        ))}
      </div>
    );
  }
  if (message.embeds.length === 0) return null;

  return (
    <div className="flex flex-col gap-1.5 pt-1.5">
      {message.embeds.map((embed, index) =>
        embed.type === 'image' ? (
          <ImageOnly key={embed.url} embed={embed} onRemove={remove} />
        ) : (
          <Card
            key={embed.url}
            embed={embed}
            playerKey={`${message.id}:${String(index)}`}
            onRemove={remove}
          />
        ),
      )}
    </div>
  );
});
