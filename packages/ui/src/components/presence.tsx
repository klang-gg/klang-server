import { useId } from 'react';

import { cn } from '../cn.js';
import { useUiTexts } from '../ui-texts.js';

export type PresenceStatus = 'online' | 'idle' | 'dnd' | 'invisible' | 'offline';

/**
 * Presence indicator.
 *
 * **Never colour alone** (`docs/08`): each status also has its own shape, so someone
 * with colour blindness can tell them apart. Filled circle for online, moon for idle,
 * circle with a bar for do not disturb and empty ring for offline.
 *
 * The gaps of the moon, the bar and the empty ring are cut, not painted: they show whatever is
 * behind, which over an avatar is the hole `Avatar` cuts for the dot. A cutout is then always
 * the right colour: a row on hover, a menu, a profile's gradient.
 *
 * None of them is the accent: violet means "this is an action or it calls for you", and
 * mixing it with presence would make neither of the two mean anything.
 */
export function Presence({
  status,
  className,
  noTooltip = false,
}: {
  readonly status: PresenceStatus;
  readonly className?: string;
  /**
   * Without the `<title>`, which the browser shows as its own tooltip: when there's
   * already one of ours on top (the profile), both appeared. The name stays in
   * `aria-label`.
   */
  readonly noTooltip?: boolean;
}) {
  const id = useId();
  const name = useUiTexts().presence[status];

  return (
    <svg
      role="img"
      aria-label={name}
      viewBox="0 0 12 12"
      className={cn('block size-2.5 shrink-0', className)}
    >
      {noTooltip ? null : <title>{name}</title>}
      {status === 'online' ? (
        <circle cx="6" cy="6" r="6" fill="var(--online)" />
      ) : status === 'idle' ? (
        <>
          <mask id={id}>
            <rect width="12" height="12" fill="white" />
            <circle cx="3" cy="3" r="4" fill="black" />
          </mask>
          <circle cx="6" cy="6" r="6" fill="var(--idle)" mask={`url(#${id})`} />
        </>
      ) : status === 'dnd' ? (
        <>
          <mask id={id}>
            <rect width="12" height="12" fill="white" />
            <rect x="2.75" y="4.75" width="6.5" height="2.5" rx="1.25" fill="black" />
          </mask>
          <circle cx="6" cy="6" r="6" fill="var(--dnd)" mask={`url(#${id})`} />
        </>
      ) : (
        <circle cx="6" cy="6" r="4.6" fill="none" stroke="var(--text-muted)" strokeWidth="2.8" />
      )}
    </svg>
  );
}
