import * as RadixTooltip from '@radix-ui/react-tooltip';
import { useState, type ReactNode } from 'react';

import { cn } from '../cn.js';

export const TooltipProvider = RadixTooltip.Provider;

/**
 * Tooltip.
 *
 * The first one waits a moment, so it doesn't pop up when the mouse just passes by. The
 * next ones, while you keep moving along the bar, appear instantly and **without
 * animation** (`instant-open`): you already paid the wait with the first one.
 *
 * `oculto` silences it without unmounting it: while dragging a rail icon, passing over
 * the others shouldn't keep bringing up their names.
 *
 * `contenido` is for a tooltip with more than a sentence (a reaction's: the big emoji and
 * who reacted), instead of `label`. It's only mounted while open, so whatever it requests
 * it requests on opening, and what the screen reader hears is its text (the decorative
 * parts, with `aria-hidden`).
 */
export function Tooltip({
  label,
  content,
  side = 'right',
  hidden = false,
  children,
}: (
  | { readonly label: string; readonly content?: undefined }
  | { readonly content: ReactNode; readonly label?: undefined }
) & {
  readonly side?: 'top' | 'right' | 'bottom' | 'left';
  readonly hidden?: boolean;
  readonly children: ReactNode;
}) {
  // Always controlled (and not only when hidden): switching from uncontrolled to
  // controlled mid-life is what Radix doesn't allow.
  const [open, setOpen] = useState(false);
  const rich = content !== undefined;

  return (
    <RadixTooltip.Root
      open={open && !hidden}
      onOpenChange={(next) => {
        setOpen(next && !hidden);
      }}
    >
      <RadixTooltip.Trigger asChild>{children}</RadixTooltip.Trigger>
      <RadixTooltip.Portal>
        <RadixTooltip.Content
          side={side}
          sideOffset={8}
          className={cn(
            'z-50 origin-(--radix-tooltip-content-transform-origin) rounded-ui bg-surface-overlay text-sm text-primary shadow-overlay data-[state=delayed-open]:animate-[pop-in_140ms_var(--ease-out)]',
            rich ? 'max-w-72 px-3 py-2' : 'px-2.5 py-1.5 font-medium',
          )}
        >
          {rich ? content : label}
        </RadixTooltip.Content>
      </RadixTooltip.Portal>
    </RadixTooltip.Root>
  );
}
