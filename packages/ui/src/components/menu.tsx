import * as RadixMenu from '@radix-ui/react-dropdown-menu';
import { Check, ChevronRight } from 'lucide-react';
import { useEffect, useRef, useState, type ReactNode, type Ref } from 'react';

import { cn } from '../cn.js';

import { menuRow, unmarkRow } from './context-menu.js';

export const Menu = RadixMenu.Root;
export const MenuTrigger = RadixMenu.Trigger;

/**
 * Dropdown menu.
 *
 * It grows from the button that opens it (`--radix-dropdown-menu-content-transform-origin`)
 * and not from its centre: that way you can read where it comes from. 150 ms, because
 * it's opened many times a day and anything longer feels like waiting.
 */
export function MenuContent({
  children,
  align = 'end',
  side = 'bottom',
  sideOffset = 6,
  className,
  onCloseAutoFocus,
  ref,
}: {
  readonly children: ReactNode;
  readonly align?: 'start' | 'center' | 'end';
  readonly side?: 'top' | 'right' | 'bottom' | 'left';
  readonly sideOffset?: number;
  readonly className?: string;
  readonly onCloseAutoFocus?: (event: Event) => void;
  readonly ref?: Ref<HTMLDivElement>;
}) {
  return (
    <RadixMenu.Portal>
      <RadixMenu.Content
        ref={ref}
        align={align}
        side={side}
        sideOffset={sideOffset}
        collisionPadding={8}
        {...(onCloseAutoFocus ? { onCloseAutoFocus } : {})}
        className={cn(
          // Never taller than what fits: in a short window, it scrolls inside.
          'z-50 max-h-(--radix-dropdown-menu-content-available-height) min-w-52 overflow-y-auto rounded-card bg-surface-overlay p-1 shadow-overlay',
          'origin-(--radix-dropdown-menu-content-transform-origin)',
          'data-[state=open]:animate-[pop-in_150ms_var(--ease-out)]',
          'data-[state=closed]:animate-[fade-out_100ms_var(--ease-out)]',
          className,
        )}
      >
        {children}
      </RadixMenu.Content>
    </RadixMenu.Portal>
  );
}

/** What a menu's rows share: height, radius, icon and the light on hover. */
const ROW = cn(
  // Radius 8 inside a box of 12 with 4 of padding: parallel curves.
  'flex h-8 cursor-pointer select-none items-center gap-2.5 rounded-ui px-2.5 text-base outline-none',
  '[&_svg]:size-4 [&_svg]:shrink-0',
  'data-[disabled]:cursor-not-allowed data-[disabled]:opacity-50',
);
const NEUTRAL_ROW =
  'text-primary data-[highlighted]:bg-surface-hover [&_svg]:text-secondary data-[highlighted]:[&_svg]:text-primary';

/**
 * An option's keyboard shortcut, on the right and dimmed: you learn it by looking at it,
 * without it competing with the name.
 */
function Shortcut({ children }: { readonly children: string }) {
  return (
    <kbd className="ml-auto pl-6 font-sans text-xs font-normal text-muted group-data-[highlighted]/fila:text-inherit">
      {children}
    </kbd>
  );
}

export function MenuItem({
  children,
  onSelect,
  danger,
  shortcut,
  disabled,
}: {
  readonly children: ReactNode;
  readonly onSelect: () => void;
  readonly danger?: boolean;
  /** The keyboard shortcut that does the same, if any ("Ctrl+K", "Shift+Delete"). */
  readonly shortcut?: string | undefined;
  readonly disabled?: boolean | undefined;
}) {
  return (
    <RadixMenu.Item
      onSelect={onSelect}
      disabled={disabled ?? false}
      className={cn(
        'group/row',
        ROW,
        danger
          ? 'text-danger-text data-[highlighted]:bg-danger data-[highlighted]:text-on-danger'
          : NEUTRAL_ROW,
      )}
    >
      {children}
      {shortcut ? <Shortcut>{shortcut}</Shortcut> : null}
    </RadixMenu.Item>
  );
}

/**
 * An option with a dimmed line below saying the state of what it affects ("Unmute server"
 * and, below, "Muted until 18:30"), like the status ones on your card.
 */
export function MenuItemWithDetail({
  icon,
  label,
  description,
  onSelect,
}: {
  readonly icon: ReactNode;
  readonly label: string;
  readonly description: string;
  readonly onSelect: () => void;
}) {
  return (
    <RadixMenu.Item
      onSelect={onSelect}
      className={cn(
        'group/row flex min-h-8 cursor-pointer select-none items-start gap-2.5 rounded-ui px-2.5 py-1.5 text-base text-primary outline-none',
        'data-[highlighted]:bg-surface-hover [&_svg]:size-4 [&_svg]:shrink-0 [&_svg]:text-secondary data-[highlighted]:[&_svg]:text-primary',
      )}
    >
      <span aria-hidden="true" className="flex h-5 shrink-0 items-center">
        {icon}
      </span>
      <span className="flex min-w-0 flex-1 flex-col">
        <span className="leading-5">{label}</span>
        <span className="text-sm text-muted text-pretty">{description}</span>
      </span>
    </RadixMenu.Item>
  );
}

/**
 * A submenu (someone's roles, a message's reactions): it opens to the side on hover or
 * with the right arrow, and you go back with the left one.
 */
export const MenuSub = RadixMenu.Sub;

export function MenuSubTrigger({ children }: { readonly children: ReactNode }) {
  return (
    <RadixMenu.SubTrigger className={cn(ROW, NEUTRAL_ROW, 'data-[state=open]:bg-surface-hover')}>
      {children}
      <ChevronRight aria-hidden="true" className="ml-auto" />
    </RadixMenu.SubTrigger>
  );
}

export function MenuSubContent({
  children,
  className,
}: {
  readonly children: ReactNode;
  readonly className?: string;
}) {
  return (
    <RadixMenu.Portal>
      <RadixMenu.SubContent
        // The menu's padding, so the rows of both end up at the same height.
        sideOffset={6}
        alignOffset={-4}
        collisionPadding={8}
        className={cn(
          'z-50 max-h-(--radix-dropdown-menu-content-available-height) min-w-44 overflow-y-auto rounded-card bg-surface-overlay p-1 shadow-overlay',
          'origin-(--radix-dropdown-menu-content-transform-origin)',
          'data-[state=open]:animate-[pop-in_150ms_var(--ease-out)]',
          'data-[state=closed]:animate-[fade-out_100ms_var(--ease-out)]',
          className,
        )}
      >
        {children}
      </RadixMenu.SubContent>
    </RadixMenu.Portal>
  );
}

/**
 * An option that is checked and unchecked (someone's role). It doesn't close the menu:
 * several are usually checked in a row.
 */
export function MenuCheckboxItem({
  checked,
  onCheckedChange,
  disabled,
  children,
}: {
  readonly checked: boolean;
  readonly onCheckedChange: (checked: boolean) => void;
  readonly disabled?: boolean | undefined;
  readonly children: ReactNode;
}) {
  return (
    <RadixMenu.CheckboxItem
      checked={checked}
      disabled={disabled ?? false}
      onCheckedChange={onCheckedChange}
      onSelect={(event) => {
        event.preventDefault();
      }}
      className={cn(ROW, NEUTRAL_ROW)}
    >
      {children}
      <span className="ml-auto flex size-4 shrink-0 items-center justify-center pl-2">
        <RadixMenu.ItemIndicator>
          <Check aria-hidden="true" className="size-4" strokeWidth={2.5} />
        </RadixMenu.ItemIndicator>
      </span>
    </RadixMenu.CheckboxItem>
  );
}

/**
 * Mutually exclusive options inside a menu (your status, for example). They're real
 * radios for the screen reader (`menuitemradio` with its `aria-checked`), and the chosen
 * one is marked with light and a check, not with the accent: choosing isn't a pending
 * action.
 */
export function MenuRadioGroup<T extends string>({
  value,
  onValueChange,
  children,
}: {
  readonly value: T;
  readonly onValueChange: (value: T) => void;
  readonly children: ReactNode;
}) {
  return (
    <RadixMenu.RadioGroup
      value={value}
      onValueChange={(next) => {
        onValueChange(next as T);
      }}
    >
      {children}
    </RadixMenu.RadioGroup>
  );
}

export function MenuRadioItem({
  value,
  icon,
  label,
  description,
}: {
  readonly value: string;
  readonly icon: ReactNode;
  readonly label: string;
  /** What choosing it means, in a dimmed line below. */
  readonly description?: string | undefined;
}) {
  return (
    <RadixMenu.RadioItem
      value={value}
      className={cn(
        'group/option flex min-h-8 cursor-pointer select-none items-start gap-2.5 rounded-ui px-2.5 py-1.5 text-base text-primary outline-none',
        'data-[highlighted]:bg-surface-hover data-[state=checked]:bg-surface-selected',
      )}
    >
      <span aria-hidden="true" className="flex h-5 w-4 shrink-0 items-center justify-center">
        {icon}
      </span>
      <span className="flex min-w-0 flex-1 flex-col">
        <span className="leading-5">{label}</span>
        {description ? <span className="text-sm text-muted text-pretty">{description}</span> : null}
      </span>
      <RadixMenu.ItemIndicator className="flex h-5 shrink-0 items-center text-secondary">
        <Check aria-hidden="true" className="size-4" strokeWidth={2.5} />
      </RadixMenu.ItemIndicator>
    </RadixMenu.RadioItem>
  );
}

/**
 * Whether the last thing the person did was press a key (and not the mouse): a menu
 * opened with the menu key starts with its first option focused, like one opened with
 * Enter from its button. Radix only knows it for those opened from their button.
 */
let lastInputWasKeyboard = false;
if (typeof document !== 'undefined') {
  document.addEventListener(
    'keydown',
    () => {
      lastInputWasKeyboard = true;
    },
    true,
  );
  document.addEventListener(
    'pointerdown',
    () => {
      lastInputWasKeyboard = false;
    },
    true,
  );
}

/**
 * A menu that opens at a point and not from a button: the right-click one (on a message,
 * for example). It's the usual menu —keyboard, focus, close on clicking outside— anchored
 * to an invisible trigger placed where the click happened.
 *
 * On close, focus goes back to where it was before opening it: the invisible trigger
 * can't be focused, and without this focus would go to the start of the page.
 *
 * It isn't modal: with it open, the rest keeps receiving the pointer, so a right click on
 * another row closes this one and opens its own (with a modal one, that click fell on the
 * document and the browser's menu came up).
 *
 * Which way it opens: to the right of the point, except in the right third of the window
 * (the member list, a group's), where it goes left: next to the edge, opening it outwards
 * leaves it squeezed against the window and far from the row.
 */
export function MenuAtPoint({
  x,
  y,
  label,
  onClose,
  children,
}: {
  readonly x: number;
  readonly y: number;
  /** For the screen reader: what the menu is for. */
  readonly label: string;
  readonly onClose: () => void;
  readonly children: ReactNode;
}) {
  const [previousFocus] = useState(() =>
    typeof document === 'undefined' ? null : (document.activeElement as HTMLElement | null),
  );
  const [byKeyboard] = useState(() => lastInputWasKeyboard);
  // This menu's row stays lit while it's open (`markRow`).
  useEffect(() => {
    const row = menuRow();
    return () => {
      unmarkRow(row);
    };
  }, [x, y]);
  const content = useRef<HTMLDivElement>(null);
  const towardsLeft = typeof window !== 'undefined' && x > window.innerWidth * (2 / 3);
  useEffect(() => {
    if (!byKeyboard) return;
    // The content arrives through a portal, one or two frames later.
    let attempts = 0;
    let frame = 0;
    const focus = (): void => {
      const first = content.current?.querySelector<HTMLElement>(
        '[role^="menuitem"]:not([data-disabled])',
      );
      if (first) first.focus();
      else if (attempts++ < 5) frame = requestAnimationFrame(focus);
    };
    frame = requestAnimationFrame(focus);
    return () => {
      cancelAnimationFrame(frame);
    };
  }, [byKeyboard]);
  return (
    <RadixMenu.Root
      open
      modal={false}
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
    >
      <RadixMenu.Trigger asChild>
        <span
          aria-label={label}
          style={{ position: 'fixed', left: x, top: y, width: 0, height: 0 }}
        />
      </RadixMenu.Trigger>
      <MenuContent
        ref={content}
        align={towardsLeft ? 'end' : 'start'}
        side="bottom"
        sideOffset={2}
        onCloseAutoFocus={(event) => {
          event.preventDefault();
          previousFocus?.focus({ preventScroll: true });
        }}
      >
        {children}
      </MenuContent>
    </RadixMenu.Root>
  );
}

export function MenuSeparator() {
  return <RadixMenu.Separator className="-mx-1 my-1 h-px bg-line" />;
}

export function MenuLabel({ children }: { readonly children: ReactNode }) {
  return (
    <RadixMenu.Label className="px-2.5 pb-1 pt-1.5 text-xs font-medium text-muted">
      {children}
    </RadixMenu.Label>
  );
}
