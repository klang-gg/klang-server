import * as RadixTabs from '@radix-ui/react-tabs';
import type { ComponentProps } from 'react';

import { cn } from '../cn.js';

export const Tabs = RadixTabs.Root;

/**
 * Tabs.
 *
 * Pills with no box around them: they're a filter of what's below, not a container.
 * The active one is marked with light —a slightly lighter surface— and not with the
 * accent, which is reserved for what calls for you (the requests counter).
 *
 * Vertical, they work as a side menu, as in settings.
 */
export function TabsList({ className, ...props }: ComponentProps<typeof RadixTabs.List>) {
  return (
    <RadixTabs.List
      className={cn(
        'flex items-center gap-1 data-[orientation=vertical]:flex-col data-[orientation=vertical]:items-stretch',
        className,
      )}
      {...props}
    />
  );
}

export function TabsTrigger({ className, ...props }: ComponentProps<typeof RadixTabs.Trigger>) {
  return (
    <RadixTabs.Trigger
      className={cn(
        'inline-flex h-8 select-none items-center gap-2 whitespace-nowrap rounded-ui px-3',
        'text-base font-medium text-secondary outline-none',
        'transition-[background-color,color] duration-150 ease-out',
        'hover:bg-surface-hover hover:text-primary',
        'focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-accent-hover',
        'data-[state=active]:bg-surface-selected data-[state=active]:text-primary',
        'data-[orientation=vertical]:justify-start',
        '[&_svg]:size-4 [&_svg]:shrink-0',
        className,
      )}
      {...props}
    />
  );
}

export function TabsContent({ className, ...props }: ComponentProps<typeof RadixTabs.Content>) {
  return (
    <RadixTabs.Content
      className={cn(
        'outline-none data-[state=active]:animate-[fade-in_180ms_var(--ease-out)]',
        className,
      )}
      {...props}
    />
  );
}
