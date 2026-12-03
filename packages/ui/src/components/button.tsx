import { Slot } from '@radix-ui/react-slot';
import { cva, type VariantProps } from 'class-variance-authority';
import type { ComponentProps } from 'react';

import { cn } from '../cn.js';

/**
 * Only the main action carries the accent. If a screen has two violet buttons, one of
 * them is wrong.
 *
 * On press, the button shrinks 3 %: it's the confirmation that the interface heard you,
 * and it arrives before any network response. It uses `transform` and nothing else,
 * because it's the only thing that animates without recalculating the page.
 */
const variants = cva(
  cn(
    'inline-flex shrink-0 select-none items-center justify-center gap-2 whitespace-nowrap rounded-ui',
    'font-medium outline-none',
    'transition-[background-color,color,box-shadow,transform] duration-150 ease-out',
    'active:scale-[0.97] active:duration-100',
    'disabled:pointer-events-none disabled:opacity-50',
    // The icons inside size themselves: without this, each place gives them a different
    // size and the buttons stop looking like the same family.
    '[&_svg]:pointer-events-none [&_svg]:size-4 [&_svg]:shrink-0',
    'focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent-hover',
  ),
  {
    variants: {
      variant: {
        primary: 'bg-accent text-on-accent shadow-highlight hover:bg-accent-hover',
        secondary: 'bg-surface-raised text-primary shadow-raised hover:bg-surface-hover',
        outline: 'text-primary ring-1 ring-inset ring-line-strong hover:bg-surface-hover',
        ghost: 'text-secondary hover:bg-surface-hover hover:text-primary',
        danger: 'bg-danger text-on-danger shadow-highlight hover:brightness-110',
        link: 'h-auto px-0 text-accent-text underline-offset-4 hover:underline active:scale-100',
      },
      size: {
        sm: 'h-8 px-3 text-sm',
        md: 'h-9 px-3.5 text-base',
        lg: 'h-11 px-5 text-base',
        icon: 'size-9',
      },
    },
    defaultVariants: { variant: 'primary', size: 'md' },
  },
);

export type ButtonVariant = NonNullable<VariantProps<typeof variants>['variant']>;

export interface ButtonProps extends ComponentProps<'button'>, VariantProps<typeof variants> {
  /** Lends the style to the child instead of painting a `button`: for links. */
  readonly asChild?: boolean;
}

export function Button({ className, variant, size, asChild, type, ...props }: ButtonProps) {
  const Element = asChild ? Slot : 'button';

  return (
    <Element
      // A button inside a form submits by default. Letting only the one that asks for it
      // explicitly do so avoids accidental submits.
      {...(asChild ? {} : { type: type ?? 'button' })}
      className={cn(variants({ variant, size }), className)}
      {...props}
    />
  );
}
