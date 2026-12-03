import { useState } from 'react';

import { cn } from '../cn.js';
import { isAnimatedImage, prefersReducedMotion, useStillFrame } from '../still-image.js';

/**
 * When an animated image moves (docs/08, animated media):
 *
 * - `on-hover` (on hover): still (its first frame) except with the pointer or focus on
 *   what contains it: a link, a button, a menu or list item, a tab or whatever carries
 *   `data-animates-images`. That's lists, the rail and the conversation.
 * - `always` (always): the profile, the banner of the server you're in and the previews
 *   in Settings. With "reduce motion", still too, and it moves only with the pointer over
 *   it.
 */
export type AnimateMode = 'on-hover' | 'always';

export interface AnimatedImageProps {
  readonly src: string;
  readonly alt?: string | undefined;
  /** The image's classes: size, shape, border. They go on the box that contains it. */
  readonly className?: string | undefined;
  readonly animate?: AnimateMode | undefined;
  /** The longer side of the still frame, in px. Enough for its size at 3x. */
  readonly frameSize?: number | undefined;
  /** When the visible image has been painted (to fade it in). */
  readonly onLoaded?: (() => void) | undefined;
  readonly draggable?: boolean | undefined;
}

/**
 * An image that, if animated, only moves when it should. If it isn't animated it's an
 * `<img>` and nothing more, as always.
 *
 * Animated and still, it's a box with the image's classes and inside, one on top of the
 * other, the still frame and the GIF, hidden until the CSS shows it on hover. Moreover,
 * the GIF already comes from the cache and, while it decodes, the frame below stays
 * visible: it doesn't flicker or change size. While there's no frame, the empty box: the
 * same gap as an `<img>` still loading.
 */
export function AnimatedImage({
  src,
  alt = '',
  className,
  animate = 'on-hover',
  frameSize = 256,
  onLoaded,
  draggable,
}: AnimatedImageProps) {
  const animated = isAnimatedImage(src);
  const [reducedMotion] = useState(prefersReducedMotion);
  const still = animated && (animate === 'on-hover' || reducedMotion);
  const frame = useStillFrame(src, still, frameSize);

  const loaded = (img: HTMLImageElement | null): void => {
    // If it was already in the cache it may be complete before `onLoad` arrives.
    if (img?.complete && img.naturalWidth > 0) onLoaded?.();
  };

  if (!still || frame?.status === 'failed') {
    return (
      <img
        src={src}
        alt={alt}
        decoding="async"
        draggable={draggable}
        ref={onLoaded ? loaded : undefined}
        onLoad={onLoaded}
        className={className}
      />
    );
  }

  const ready = frame?.status === 'ready' ? frame.url : null;
  const layer = 'absolute inset-0 size-full max-w-none object-cover';
  return (
    <span
      role={alt ? 'img' : undefined}
      aria-label={alt || undefined}
      data-animate={animate}
      // `always` with "reduce motion": it moves with the pointer over it.
      data-animates-images={animate === 'always' ? '' : undefined}
      className={cn('relative inline-block shrink-0 overflow-hidden', className)}
    >
      {ready === null ? null : (
        <>
          <img
            src={ready}
            alt=""
            draggable={draggable}
            ref={onLoaded ? loaded : undefined}
            onLoad={onLoaded}
            data-still-image=""
            className={layer}
          />
          <img
            src={src}
            alt=""
            // The mode it was requested with to extract the frame: that way it comes from the cache.
            crossOrigin="anonymous"
            decoding="async"
            draggable={draggable}
            data-animated-image=""
            className={layer}
          />
        </>
      )}
    </span>
  );
}
