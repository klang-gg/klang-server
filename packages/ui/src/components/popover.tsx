import * as RadixPopover from '@radix-ui/react-popover';
import type { ReactNode } from 'react';

import { cn } from '../cn.js';

export const Popover = RadixPopover.Root;
export const PopoverTrigger = RadixPopover.Trigger;
export const PopoverClose = RadixPopover.Close;
/** Where it hooks on without a trigger of its own (the profile card, next to what was clicked). */
export const PopoverAnchor = RadixPopover.Anchor;

/**
 * Floating panel (the emoji picker, the GIF one): like a menu, but with things inside
 * that you type in and move through, which a menu doesn't allow.
 *
 * It goes in a portal: inside the message list each row stacks on its own and a normal
 * panel would end up below the following rows.
 */
export function PopoverContent({
  children,
  align = 'end',
  side = 'top',
  sideOffset = 8,
  label,
  className,
  onOpenAutoFocus,
  onCloseAutoFocus,
  onInteractOutside,
}: {
  readonly children: ReactNode;
  readonly align?: 'start' | 'center' | 'end';
  readonly side?: 'top' | 'right' | 'bottom' | 'left';
  readonly sideOffset?: number;
  /** For the screen reader, if the panel has no title of its own. */
  readonly label?: string;
  readonly className?: string;
  readonly onOpenAutoFocus?: (event: Event) => void;
  readonly onCloseAutoFocus?: (event: Event) => void;
  /** A click or focus outside: `preventDefault` keeps it open. */
  readonly onInteractOutside?: (event: Event) => void;
}) {
  return (
    <RadixPopover.Portal>
      <RadixPopover.Content
        align={align}
        side={side}
        sideOffset={sideOffset}
        {...(label === undefined ? {} : { 'aria-label': label })}
        collisionPadding={8}
        {...(onOpenAutoFocus ? { onOpenAutoFocus } : {})}
        {...(onCloseAutoFocus ? { onCloseAutoFocus } : {})}
        {...(onInteractOutside ? { onInteractOutside } : {})}
        className={cn(
          'z-50 overflow-hidden rounded-card bg-surface-overlay shadow-overlay outline-none',
          'origin-(--radix-popover-content-transform-origin)',
          'data-[state=open]:animate-[pop-in_150ms_var(--ease-out)]',
          'data-[state=closed]:animate-[fade-out_100ms_var(--ease-out)]',
          className,
        )}
      >
        {children}
      </RadixPopover.Content>
    </RadixPopover.Portal>
  );
}
