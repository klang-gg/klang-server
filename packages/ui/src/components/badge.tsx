import { cva, type VariantProps } from 'class-variance-authority';
import type { ComponentProps } from 'react';

import { cn } from '../cn.js';

const variants = cva(
  'inline-flex h-[18px] min-w-[18px] items-center justify-center gap-1 rounded-full px-1.5 text-2xs font-semibold',
  {
    variants: {
      variant: {
        accent: 'bg-accent text-on-accent',
        neutral: 'bg-surface-hover text-secondary',
        outline: 'text-secondary ring-1 ring-inset ring-line',
        danger: 'bg-danger text-on-danger',
      },
    },
    defaultVariants: { variant: 'neutral' },
  },
);

/** A counter or a short label. Never for text meant to be read in full. */
export function Badge({
  className,
  variant,
  ...props
}: ComponentProps<'span'> & VariantProps<typeof variants>) {
  return <span data-tabular className={cn(variants({ variant }), className)} {...props} />;
}
