/**
 * A server emoji, as an image (docs/02, server emojis).
 *
 * The id is enough: the image comes from the CDN, so it shows in any channel or DM even if
 * the viewer isn't in the emoji's server. If it doesn't load (it's been deleted), its name
 * stays as text, `:name:`, which is what Discord shows; never a broken icon.
 *
 * **Animated ones always move**, like in Discord, except with "reduce motion": then they're
 * shown still (the first frame, drawn on a canvas) and only move while the pointer is over
 * them. Motion nobody asked for is exactly what that preference asks to remove (docs/08).
 */
import { cn } from '@klang/ui';
import { useRef, useState } from 'react';

import { customEmojiUrl } from '../lib/emojis.js';

/** Where it goes: in a line of text, alone in the message (big), in a reaction or in the picker. */
export type EmojiSize = 'inline' | 'large' | 'reaction' | 'picker' | 'settings';

const SIZES: Record<EmojiSize, string> = {
  // A bit more than the font, like a Unicode emoji, and lowered so it sits on the line.
  inline: 'size-[1.375em] align-[-0.3em]',
  large: 'size-12 align-bottom',
  reaction: 'size-4',
  picker: 'size-7',
  settings: 'size-8',
};

function prefersReducedMotion(): boolean {
  return (
    typeof window !== 'undefined' && window.matchMedia('(prefers-reduced-motion: reduce)').matches
  );
}

export function CustomEmoji({
  id,
  name,
  animated,
  size = 'inline',
  className,
}: {
  readonly id: string;
  readonly name: string;
  readonly animated: boolean;
  readonly size?: EmojiSize;
  readonly className?: string | undefined;
}) {
  const [failed, setFailed] = useState(false);
  // Read once on mount: changing the preference with the app open is rare, and the next
  // emoji already picks it up.
  const [still] = useState(() => animated && prefersReducedMotion());
  const [hovered, setHovered] = useState(false);
  const canvas = useRef<HTMLCanvasElement>(null);
  const text = `:${name}:`;

  if (failed) {
    return <span className={className}>{text}</span>;
  }

  const classes = cn('inline-block shrink-0 object-contain', SIZES[size], className);
  const image = (
    <img
      src={customEmojiUrl(id)}
      alt={text}
      draggable={false}
      // When still, the image is hidden behind the canvas, and a lazy image without a box
      // never gets requested.
      loading={still ? 'eager' : 'lazy'}
      decoding="async"
      data-custom-emoji={id}
      onError={() => {
        setFailed(true);
      }}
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
      className="inline-flex align-[inherit]"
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
        aria-label={text}
        className={cn(classes, hovered && 'hidden')}
      />
      {image}
    </span>
  );
}
