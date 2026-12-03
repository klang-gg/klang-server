import type { ComponentProps } from 'react';

import { cn } from '../cn.js';

/**
 * The placeholder for something that is still arriving.
 *
 * With the shape and size of what's about to appear, so nothing jumps when it arrives.
 * It's the opposite of a centred "Loading…", which besides saying nothing leaves the
 * screen blank and then fills it all at once.
 */
export function Skeleton({ className, ...props }: ComponentProps<'div'>) {
  return (
    <div
      aria-hidden="true"
      className={cn('animate-pulse rounded-ui bg-surface-hover', className)}
      {...props}
    />
  );
}
