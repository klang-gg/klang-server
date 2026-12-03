import { cva, type VariantProps } from 'class-variance-authority';
import type { ComponentProps } from 'react';

import { cn } from '../cn.js';

import { Tooltip } from './tooltip.js';

const variants = cva(
  cn(
    'relative inline-flex shrink-0 select-none items-center justify-center rounded-ui',
    'outline-none transition-[background-color,color,transform] duration-150 ease-out',
    'active:scale-[0.94] active:duration-100',
    'disabled:pointer-events-none disabled:opacity-40',
    '[&_svg]:pointer-events-none [&_svg]:shrink-0',
    'focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-accent-hover',
    // The hit area reaches the 44 px the quality floor requires without the button
    // taking up 44: the pseudo-element doesn't push anyone.
    "after:absolute after:left-1/2 after:top-1/2 after:size-11 after:-translate-x-1/2 after:-translate-y-1/2 after:content-['']",
  ),
  {
    variants: {
      size: {
        xs: 'size-7 [&_svg]:size-4',
        sm: 'size-8 [&_svg]:size-4',
        md: 'size-9 [&_svg]:size-[18px]',
        lg: 'size-11 [&_svg]:size-5',
      },
      active: {
        true: 'bg-surface-selected text-primary',
        false: 'text-secondary hover:bg-surface-hover hover:text-primary',
      },
    },
    defaultVariants: { size: 'md', active: false },
  },
);

export interface IconButtonProps extends ComponentProps<'button'>, VariantProps<typeof variants> {
  /** Required: a button with no text doesn't exist for a screen reader. */
  readonly label: string;
  /**
   * Where the tooltip with the label appears (top, by default), or `false` to not show
   * it (when what's around already says what it does).
   */
  readonly tooltip?: 'top' | 'right' | 'bottom' | 'left' | false;
  /**
   * What the icon does on hover (theme.css): by default, grow a bit. `false` to keep it
   * still.
   */
  readonly animation?: 'grow' | 'spin' | 'jolt' | 'tilt' | 'rise' | 'beat' | false;
}

/**
 * Icon-only button. The icon sizes itself to the chosen size.
 *
 * The label appears in the app's tooltip, not in the browser's `title`: that one arrives
 * late, doesn't follow the theme and showed on top of ours where there were both.
 */
export function IconButton({
  label,
  active,
  size,
  className,
  tooltip = 'top',
  animation = 'grow',
  ...props
}: IconButtonProps) {
  const button = (
    <button
      type="button"
      aria-label={label}
      aria-pressed={active ?? undefined}
      className={cn(
        variants({ size, active }),
        animation !== false && 'animated-icon',
        animation !== false && animation !== 'grow' && `icon-${animation}`,
        className,
      )}
      {...props}
    />
  );
  return tooltip === false ? (
    button
  ) : (
    <Tooltip label={label} side={tooltip}>
      {button}
    </Tooltip>
  );
}
