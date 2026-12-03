import type { ReactNode } from 'react';

import { cn } from '../cn.js';

const BASE = 'inline-flex h-5 shrink-0 items-center gap-1.5 rounded-full px-2 text-xs font-normal';

const TONES = {
  /** On the frame, a row or a card: the pill is a notch of light with its hairline. */
  default: 'bg-surface-hover text-secondary ring-1 ring-inset ring-line',
  /** Over a screen or a video, always dark whatever the theme. */
  video: 'bg-white/15 text-white',
} as const;

/**
 * "● Live" (docs/08, live badge): someone is sharing their screen. A neutral pill with a
 * small red dot in front, as on Twitch: it says what's happening without the weight of an
 * alarm, and the dot (shape, not only colour) is what catches the eye. Sentence case and
 * normal weight, like every other label. The dot doesn't pulse: movement nobody caused is
 * kept for the voice and "is typing".
 *
 * With `onClick` it's a button (watching the screen); without it, a label. The button's name
 * starts with the word on screen and adds what it does ("Live, Watch Ana's screen"): someone
 * who says "click Live" by voice reaches it (WCAG 2.5.3, label in name), which an
 * `aria-label` replacing the word didn't allow. Built as one `aria-label` and not with a hidden
 * span: Chrome puts a space before the comma around a positioned one.
 */
export function LiveBadge({
  children,
  tone = 'default',
  className,
  onClick,
  label,
}: {
  /** The word, in the app's language ("Live"). */
  readonly children: ReactNode;
  readonly tone?: keyof typeof TONES;
  readonly className?: string;
  readonly onClick?: () => void;
  /** What the button does, for the screen reader ("Watch Ana's screen"). */
  readonly label?: string;
}) {
  const content = (
    <>
      <span aria-hidden="true" className="size-1.5 shrink-0 rounded-full bg-danger" />
      {children}
    </>
  );
  if (onClick) {
    return (
      <button
        type="button"
        aria-label={
          label === undefined
            ? undefined
            : typeof children === 'string'
              ? `${children}, ${label}`
              : label
        }
        onClick={onClick}
        className={cn(
          BASE,
          TONES[tone],
          'outline-none transition-[background-color,color,box-shadow] duration-150 ease-out hover:text-primary hover:ring-line-strong focus-visible:outline-2 focus-visible:outline-accent-hover',
          tone === 'video' && 'hover:bg-white/25 hover:text-white',
          className,
        )}
      >
        {content}
      </button>
    );
  }
  return <span className={cn(BASE, TONES[tone], className)}>{content}</span>;
}
