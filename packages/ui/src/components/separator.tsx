import * as RadixSeparator from '@radix-ui/react-separator';
import type { ComponentProps } from 'react';

import { cn } from '../cn.js';

/** A line. Decorative by default: separating visually is not separating semantically. */
export function Separator({
  className,
  orientation = 'horizontal',
  ...props
}: ComponentProps<typeof RadixSeparator.Root>) {
  return (
    <RadixSeparator.Root
      decorative
      orientation={orientation}
      className={cn(
        'shrink-0 bg-line',
        orientation === 'horizontal' ? 'h-px w-full' : 'h-full w-px',
        className,
      )}
      {...props}
    />
  );
}
