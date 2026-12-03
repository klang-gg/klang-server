/**
 * A server sticker, as an image (docs/02, server stickers; docs/08).
 *
 * The id is enough: the image comes from the CDN, so it shows in any channel or DM even if
 * the viewer isn't in the sticker's server. Its alt text is the description (or the name, if
 * it has none).
 *
 * **Animated ones always move**, like emojis, except with "reduce motion": then they show
 * still (the first frame, drawn on a canvas) and move only while the pointer is over them.
 *
 * In a message (`MessageSticker`) it's big, 160 px (96 in compact), with its name in the
 * tooltip; if it's been deleted (the API sends it as `null`) or the image no longer loads,
 * the "Sticker deleted" placeholder, the same size: nothing jumps and there's no broken icon.
 */
import type { MessageSticker } from '@klang/shared';
import { Tooltip, cn } from '@klang/ui';
import { Sticker as StickerIcon } from 'lucide-react';
import { useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';

import { stickerImageUrl } from '../lib/stickers.js';

/** Where it goes: in a message (normal or compact), in the picker or in settings. */
export type StickerSize = 'message' | 'compact' | 'picker' | 'settings';

const SIZES: Record<StickerSize, string> = {
  message: 'size-40',
  compact: 'size-24',
  picker: 'size-[72px]',
  settings: 'size-12',
};

function prefersReducedMotion(): boolean {
  return (
    typeof window !== 'undefined' && window.matchMedia('(prefers-reduced-motion: reduce)').matches
  );
}

/** A sticker's image, still with "reduce motion" if it moves. */
export function StickerImage({
  id,
  alt,
  animated,
  size,
  onError,
  className,
}: {
  readonly id: string;
  readonly alt: string;
  readonly animated: boolean;
  readonly size: StickerSize;
  /** If the image doesn't load (it's been deleted): whoever paints it decides what to put instead. */
  readonly onError?: (() => void) | undefined;
  readonly className?: string | undefined;
}) {
  // Read once on mount, as with emojis: changing the preference with the app open is rare,
  // and the next sticker already picks it up.
  const [still] = useState(() => animated && prefersReducedMotion());
  const [hovered, setHovered] = useState(false);
  const canvas = useRef<HTMLCanvasElement>(null);

  const classes = cn('block shrink-0 object-contain', SIZES[size], className);
  const image = (
    <img
      src={stickerImageUrl(id)}
      alt={alt}
      draggable={false}
      // When still, the image is hidden behind the canvas, and a lazy image without a box is
      // never requested.
      loading={still ? 'eager' : 'lazy'}
      decoding="async"
      data-sticker={id}
      onError={onError}
      onLoad={(event) => {
        // The first frame, to show it still: a canvas with a cross-origin image can't be
        // read, but it can be painted, which is all that's needed.
        const target = canvas.current;
        if (!still || !target) return;
        const img = event.currentTarget;
        target.width = img.naturalWidth;
        target.height = img.naturalHeight;
        target.getContext('2d')?.drawImage(img, 0, 0);
      }}
      className={cn(classes, still && !hovered && 'hidden')}
    />
  );

  if (!still) return image;

  return (
    <span
      className="inline-flex"
      onPointerEnter={() => {
        setHovered(true);
      }}
      onPointerLeave={() => {
        setHovered(false);
      }}
    >
      <canvas
        ref={canvas}
        role="img"
        aria-label={alt}
        className={cn(classes, hovered && 'hidden')}
      />
      {image}
    </span>
  );
}

/** The placeholder of a sticker that's gone: the same size, quiet. */
function StickerPlaceholder({ compact }: { readonly compact: boolean }) {
  const { t } = useTranslation('chat');
  return (
    <div
      data-sticker-deleted=""
      className={cn(
        'flex flex-col items-center justify-center gap-1.5 rounded-card bg-surface-ground px-2 text-center text-muted ring-1 ring-inset ring-line',
        SIZES[compact ? 'compact' : 'message'],
      )}
    >
      <StickerIcon aria-hidden="true" className={compact ? 'size-5' : 'size-7'} />
      <span className="text-xs">{t('stickers.deleted')}</span>
    </div>
  );
}

/** A message's sticker: big, with its name in the tooltip, or its placeholder if it's gone. */
export function MessageSticker({
  sticker,
  compact,
  pending = false,
}: {
  readonly sticker: MessageSticker | null;
  readonly compact: boolean;
  /** Not confirmed yet (the optimistic one): a bit dimmed, like the text. */
  readonly pending?: boolean;
}) {
  const [failed, setFailed] = useState(false);
  if (sticker === null || failed) return <StickerPlaceholder compact={compact} />;
  return (
    <Tooltip label={sticker.name} side="top">
      <span
        data-message-sticker={sticker.name}
        className={cn(
          'inline-flex w-fit transition-opacity duration-150 ease-out',
          pending && 'opacity-60',
        )}
      >
        <StickerImage
          id={sticker.id}
          alt={sticker.description ?? sticker.name}
          animated={sticker.animated}
          size={compact ? 'compact' : 'message'}
          onError={() => {
            setFailed(true);
          }}
        />
      </span>
    </Tooltip>
  );
}
