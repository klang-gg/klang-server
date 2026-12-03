import type { ComponentProps } from 'react';

import { cn } from '../cn.js';

/** Above this, "99+": a wider number says nothing more and pushes the row. */
const MAX_SHOWN = 99;

/**
 * What the badge reads: the number, or "max+" above `max`. The top bar's inbox caps it at 9
 * (docs/08, the top bar): on its 24 px icon a "99+" covered the icon whole.
 */
export function countLabel(count: number, max = MAX_SHOWN): string {
  return count > max ? `${String(max)}+` : String(count);
}

/**
 * The red number of what calls for you (docs/08, counters): mentions in the rail, the
 * channel list and the quick switcher, unread direct messages, notifications in the bell and
 * pending requests. Every count badge in the app is this one, so they all read the same; the
 * colour is the `--counter` token, never a loose class.
 *
 * `md` (18 px) goes in rows and on the rail's icons; `sm` (16 px), on a 32 px icon button
 * such as the bell. Where it sits on the corner of an icon, the caller positions it and gives
 * it the ring of what's behind (`ring-surface-ground`…), like the presence cutout.
 *
 * Unread without a number isn't this: it's the violet dot or pill. `max` caps the number shown
 * (99 by default); the screen reader still gets the whole count from the caller's label.
 */
export function CountBadge({
  count,
  size = 'md',
  max = MAX_SHOWN,
  className,
  ...props
}: Omit<ComponentProps<'span'>, 'children'> & {
  readonly count: number;
  readonly size?: 'sm' | 'md';
  readonly max?: number;
}) {
  return (
    <span
      data-tabular
      data-count-badge=""
      className={cn(
        'inline-flex shrink-0 animate-[pop-in_200ms_var(--ease-out)] items-center justify-center rounded-full bg-counter font-semibold text-on-counter',
        size === 'sm'
          ? 'h-4 min-w-4 px-1 text-[10px] leading-none'
          : 'h-[18px] min-w-[18px] px-1.5 text-2xs',
        className,
      )}
      {...props}
    >
      {countLabel(count, max)}
    </span>
  );
}
