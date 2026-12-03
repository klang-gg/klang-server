import type { ComponentProps } from 'react';

import { cn } from '../cn.js';

export type InputProps = ComponentProps<'input'>;

/**
 * Bare field, no label. For when the context already says what it is —a search, a
 * group's name— or when `TextField` provides the label.
 *
 * It's a well: darker than its surroundings, with a hairline border. On focus the line
 * turns accent-coloured and a soft halo appears, visible without shouting.
 *
 * 16 px on mobile and 14 on desktop: below 16, Safari on iOS zooms in on focus and
 * throws the whole screen off.
 */
export function Input({ className, ...props }: InputProps) {
  return (
    <input
      className={cn(
        'h-10 w-full rounded-ui bg-surface-ground px-3 text-lg text-primary sm:text-base',
        'ring-1 ring-inset ring-line outline-none',
        'transition-[box-shadow] duration-150 ease-out',
        'placeholder:text-muted',
        'hover:ring-line-strong/60',
        'focus-visible:ring-2 focus-visible:ring-accent-hover',
        'disabled:cursor-not-allowed disabled:opacity-50',
        'aria-[invalid=true]:ring-danger',
        className,
      )}
      {...props}
    />
  );
}
