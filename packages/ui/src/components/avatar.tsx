import type { CSSProperties } from 'react';

import { cn } from '../cn.js';
import { useUiTexts } from '../ui-texts.js';

import { AnimatedImage, type AnimateMode } from './animated-image.js';
import { Presence, type PresenceStatus } from './presence.js';
import { Tooltip } from './tooltip.js';

export type AvatarSize = 'xs' | 'sm' | 'md' | 'lg' | 'xl';

const SIZES: Record<AvatarSize, string> = {
  xs: 'size-5 text-2xs',
  sm: 'size-6 text-2xs',
  md: 'size-8 text-sm',
  lg: 'size-10 text-base',
  xl: 'size-20 text-3xl',
};

/**
 * The presence dot: its size (the class, and the same in px), where its box sits from the
 * avatar's bottom-right corner (negative: it sticks out) and the gap cut around it.
 *
 * In lists it sticks out a little, as always. On the profile's 80 px avatar it sits inside
 * the 6 px ring (docs/08): its centre 26 px from the avatar's along each axis, so its edge
 * stays within the ring's outer circle (46 px) and the silhouette has no bump, as on Discord.
 */
interface DotGeometry {
  readonly dot: string;
  readonly size: number;
  readonly inset: number;
  readonly gap: number;
}

const PRESENCE: Record<AvatarSize, DotGeometry> = {
  xs: { dot: 'size-2', size: 8, inset: -2, gap: 2 },
  sm: { dot: 'size-2', size: 8, inset: -2, gap: 2 },
  md: { dot: 'size-2.5', size: 10, inset: -2, gap: 2.5 },
  lg: { dot: 'size-3', size: 12, inset: -2, gap: 3 },
  xl: { dot: 'size-[18px]', size: 18, inset: 5, gap: 4 },
};

/**
 * The hole the dot leaves in the face: a circle around the dot, `gap` wider, cut with a mask
 * (half a pixel of soft edge on each side, like the browser's own antialiasing). Cut, not
 * painted: what shows through is whatever is really behind the avatar (a row on hover, a
 * menu, a profile's gradient), so it can never be the wrong colour.
 */
export function presenceCutout(size: AvatarSize): string {
  const { size: dot, inset, gap } = PRESENCE[size];
  const centre = `calc(100% - ${String(inset + dot / 2)}px)`;
  const radius = dot / 2 + gap;
  return `radial-gradient(circle at ${centre} ${centre}, transparent ${String(radius - 0.5)}px, #000 ${String(radius + 0.5)}px)`;
}

/**
 * Eight hues for whoever hasn't picked a colour. Same lightness and same chroma in OKLCH,
 * so none shouts louder than another and the initial's white reads the same on all of
 * them. No yellows or oranges: at this lightness they turn brown.
 */
const HUES = [255, 285, 315, 350, 20, 150, 180, 215];

function hueOf(name: string): number {
  let hash = 0;
  for (let i = 0; i < name.length; i++) hash = (hash * 31 + name.charCodeAt(i)) | 0;
  return HUES[Math.abs(hash) % HUES.length] ?? 262;
}

/**
 * A person's colour: the one they picked or, if not, a stable one derived from their
 * name. Used by the avatar and the profile banner, so they are the same.
 *
 * The picked one is darkened a bit: it may be a garish yellow, and white text goes on
 * top.
 */
export function personColor(name: string, accentColor: number | null | undefined): string {
  return accentColor == null
    ? `oklch(0.6 0.15 ${String(hueOf(name))})`
    : `color-mix(in oklch, #${accentColor.toString(16).padStart(6, '0')} 78%, black)`;
}

/**
 * The initial's background. A very short gradient, lighter at the top, gives it the
 * volume of a token instead of a flat circle.
 */
function backgroundOf(name: string, accentColor: number | null | undefined): string {
  const base = personColor(name, accentColor);
  return `linear-gradient(160deg, color-mix(in oklch, ${base} 86%, white), ${base} 55%)`;
}

export interface AvatarProps {
  readonly name: string;
  readonly src?: string | null | undefined;
  readonly size?: AvatarSize | undefined;
  /** The user's accent colour, as a 24-bit integer. */
  readonly accentColor?: number | null | undefined;
  /**
   * Alt text. Empty by default, which is right next to a name already written:
   * repeating it only makes the screen reader say it twice. Filled in where the avatar
   * **is** the content, as in the profile.
   */
  readonly alt?: string | undefined;
  /** `round` for people, `square` for groups and servers. */
  readonly shape?: 'round' | 'square' | undefined;
  /** Presence, in the corner, with a hole cut around it in the face (`presenceCutout`). */
  readonly status?: PresenceStatus | undefined;
  /**
   * The status name in a tooltip when hovering the dot: where it isn't written next to
   * it (the profile), the dot alone isn't enough to know what it means.
   */
  readonly showStatusName?: boolean | undefined;
  readonly className?: string | undefined;
  /**
   * If it's a GIF, when it moves: `on-hover` (the usual, in lists and rows) or
   * `always` (the profile and previews). See `AnimatedImage`.
   */
  readonly animate?: AnimateMode | undefined;
}

/**
 * Avatar with a fallback initial.
 *
 * People go in a circle and groups in a rounded square: the circle is the convention
 * for "someone" in any messaging app, and the square lets icons breathe, which the
 * circle crops.
 *
 * Without a photo, each person has their colour: their accent's if they picked one, or
 * a stable one derived from their name. A list of grey circles with a letter is a list
 * where nobody is anybody.
 */
export function Avatar({
  name,
  src,
  size = 'md',
  shape = 'round',
  accentColor,
  alt,
  status,
  showStatusName = false,
  className,
  animate,
}: AvatarProps) {
  const texts = useUiTexts();
  const shapeClass =
    shape === 'round'
      ? 'rounded-full'
      : size === 'xl'
        ? 'rounded-[22px]'
        : size === 'lg'
          ? 'rounded-card'
          : 'rounded-ui';
  const initial = name.trim().slice(0, 1).toUpperCase() || '?';

  const face = src ? (
    <AnimatedImage
      src={src}
      alt={alt ?? ''}
      animate={animate}
      // The thin inner light line separates the photo from the background when the photo is dark.
      className={cn(
        'shrink-0 object-cover outline-1 -outline-offset-1 outline-line',
        shapeClass,
        SIZES[size],
        status ? null : className,
      )}
    />
  ) : (
    <span
      aria-hidden="true"
      style={{ backgroundImage: backgroundOf(name, accentColor) } satisfies CSSProperties}
      className={cn(
        'flex shrink-0 select-none items-center justify-center font-semibold text-white',
        shapeClass,
        SIZES[size],
        status ? null : className,
      )}
    >
      {initial}
    </span>
  );

  if (!status) return face;

  const { dot, inset } = PRESENCE[size];
  const withDot = (
    <span className="absolute rounded-full" style={{ right: inset, bottom: inset }}>
      <Presence status={status} className={dot} noTooltip={showStatusName} />
    </span>
  );

  return (
    <span className={cn('relative inline-flex shrink-0', className)}>
      {/* The mask goes on a box around the face, not on a copy: a GIF keeps moving. */}
      <span className="flex shrink-0" style={{ maskImage: presenceCutout(size) }}>
        {face}
      </span>
      {showStatusName ? (
        <Tooltip label={texts.presence[status]} side="bottom">
          {withDot}
        </Tooltip>
      ) : (
        withDot
      )}
    </span>
  );
}
