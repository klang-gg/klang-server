import * as RadixDialog from '@radix-ui/react-dialog';
import type { ReactNode } from 'react';

import { cn } from '../cn.js';
import { X } from '../icons/index.js';
import { useUiTexts } from '../ui-texts.js';

import { IconButton } from './icon-button.js';

export const Dialog = RadixDialog.Root;
export const DialogTrigger = RadixDialog.Trigger;
export const DialogClose = RadixDialog.Close;
export const DialogTitle = RadixDialog.Title;
export const DialogDescription = RadixDialog.Description;

const WIDTHS = {
  sm: 'max-w-sm',
  md: 'max-w-lg',
  lg: 'max-w-2xl',
  xl: 'max-w-4xl',
} as const;

/**
 * Modal dialog.
 *
 * Settings and the profile live here and not in a separate screen: they are asides
 * within what you were doing, not a place you go to.
 *
 * It enters growing from 96 % and leaves faster than it enters: when opening you're
 * looking, when closing you've already decided. It stays centred and doesn't grow from
 * the button that opens it, because it isn't anchored to it.
 *
 * With `bare` the dialog paints no header nor padding and the content lays itself out
 * freely —the profile with its colour banner, settings with its side menu—. Whoever uses
 * it has to put their own `DialogTitle`, which is what the screen reader reads when it
 * opens.
 */
export function DialogContent({
  title,
  description,
  size = 'md',
  bare = false,
  children,
  footer,
  focusDialog = false,
  onEscapeKeyDown,
  onCloseAutoFocus,
  onInteractOutside,
  className,
}: {
  readonly title?: string;
  /** A sentence of context under the title, when the title isn't enough. */
  readonly description?: string;
  readonly size?: keyof typeof WIDTHS;
  readonly bare?: boolean;
  readonly children: ReactNode;
  /** Actions anchored at the bottom, always visible even if the body scrolls. */
  readonly footer?: ReactNode;
  readonly className?: string;
  /**
   * On open, focus goes to the dialog and not to its first button. Needed when that
   * button has a tooltip: it opened with the focus and Escape closed the tooltip, not the
   * dialog.
   */
  readonly focusDialog?: boolean;
  /**
   * Before Escape closes the dialog; `preventDefault()` keeps it open. For when Escape
   * has something to undo inside, like clearing a search box.
   */
  readonly onEscapeKeyDown?: (event: KeyboardEvent) => void;
  /**
   * On close, before the focus goes back to what opened it; `preventDefault()` leaves it
   * where it is. For when closing takes you somewhere else (the quick switcher).
   */
  readonly onCloseAutoFocus?: (event: Event) => void;
  /**
   * A click or the focus outside, before it closes the dialog; `preventDefault()` keeps it
   * open. For what a stray click shouldn't throw away, like a half-filled payment.
   */
  readonly onInteractOutside?: (event: Event) => void;
}) {
  const texts = useUiTexts();
  return (
    <RadixDialog.Portal>
      <RadixDialog.Overlay
        className={cn(
          'fixed inset-0 z-50 bg-black/55 backdrop-blur-[3px]',
          'data-[state=open]:animate-[fade-in_200ms_var(--ease-out)]',
          'data-[state=closed]:animate-[fade-out_140ms_var(--ease-out)]',
        )}
      />
      <RadixDialog.Content
        // Without a description, Radix warns in the console; with an explicit `undefined`
        // it understands it's on purpose.
        {...(description ? {} : { 'aria-describedby': undefined })}
        {...(onEscapeKeyDown ? { onEscapeKeyDown } : {})}
        {...(onCloseAutoFocus ? { onCloseAutoFocus } : {})}
        {...(onInteractOutside ? { onInteractOutside } : {})}
        {...(focusDialog
          ? {
              onOpenAutoFocus: (event: Event) => {
                event.preventDefault();
                (event.currentTarget as HTMLElement | null)?.focus();
              },
            }
          : {})}
        className={cn(
          'fixed left-1/2 top-1/2 z-50 flex max-h-[85dvh] w-[calc(100vw-2rem)] -translate-x-1/2 -translate-y-1/2 flex-col overflow-hidden',
          'rounded-overlay bg-surface-overlay shadow-overlay outline-none',
          'data-[state=open]:animate-[dialog-in_220ms_var(--ease-out)]',
          'data-[state=closed]:animate-[dialog-out_140ms_var(--ease-out)]',
          WIDTHS[size],
          className,
        )}
      >
        {bare ? (
          children
        ) : (
          <>
            <header className="flex shrink-0 items-start gap-3 px-6 pb-4 pt-6">
              <div className="min-w-0 flex-1">
                {title ? (
                  <RadixDialog.Title className="text-xl font-semibold">{title}</RadixDialog.Title>
                ) : null}
                {description ? (
                  <RadixDialog.Description className="pt-1 text-base text-secondary">
                    {description}
                  </RadixDialog.Description>
                ) : null}
              </div>

              <RadixDialog.Close asChild>
                <IconButton tooltip={false} label={texts.close} size="sm" className="-mr-2 -mt-1">
                  <X aria-hidden="true" />
                </IconButton>
              </RadixDialog.Close>
            </header>

            <div className="min-h-0 flex-1 overflow-y-auto px-6 pb-6">{children}</div>

            {footer ? (
              <footer className="flex shrink-0 items-center justify-end gap-2 border-t border-line bg-surface-raised px-6 py-3">
                {footer}
              </footer>
            ) : null}
          </>
        )}
      </RadixDialog.Content>
    </RadixDialog.Portal>
  );
}

/**
 * A panel that slides in from the left, full height: the navigation of a narrow screen
 * (the staff panel's menu on mobile). It's a Radix dialog like the others —focus trapped,
 * Escape and a tap outside close it— with the usual scrim. It enters in 220 ms and leaves
 * in 140; with "reduce motion" it doesn't slide (theme.css). The title is for the screen
 * reader: what's visible is put in by whoever uses it.
 */
export function SideDialog({
  title,
  children,
  className,
}: {
  readonly title: string;
  readonly children: ReactNode;
  readonly className?: string;
}) {
  return (
    <RadixDialog.Portal>
      <RadixDialog.Overlay
        className={cn(
          'fixed inset-0 z-50 bg-black/55 backdrop-blur-[3px]',
          'data-[state=open]:animate-[fade-in_200ms_var(--ease-out)]',
          'data-[state=closed]:animate-[fade-out_140ms_var(--ease-out)]',
        )}
      />
      <RadixDialog.Content
        aria-describedby={undefined}
        className={cn(
          'fixed inset-y-0 left-0 z-50 flex w-[min(18rem,calc(100vw-3rem))] flex-col',
          'bg-surface-ground shadow-overlay outline-none',
          'data-[state=open]:animate-[side-in_220ms_var(--ease-out)]',
          'data-[state=closed]:animate-[side-out_140ms_var(--ease-out)]',
          className,
        )}
      >
        <RadixDialog.Title className="sr-only">{title}</RadixDialog.Title>
        {children}
      </RadixDialog.Content>
    </RadixDialog.Portal>
  );
}

/**
 * A full-screen dialog that paints itself freely, with no panel nor scrim (the Overture
 * Pass celebration in the app). It's a Radix dialog like the others: open on top of
 * another one (Settings), it takes the mouse, the keyboard and the focus, and Escape
 * closes only this one. Whoever uses it puts their own `DialogTitle`.
 */
export function FullScreenDialog({
  children,
  className,
}: {
  readonly children: ReactNode;
  readonly className?: string;
}) {
  return (
    <RadixDialog.Portal>
      <RadixDialog.Content
        aria-describedby={undefined}
        className={cn('fixed inset-0 z-[200] outline-none', className)}
      >
        {children}
      </RadixDialog.Content>
    </RadixDialog.Portal>
  );
}
