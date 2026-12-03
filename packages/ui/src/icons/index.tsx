/**
 * Animated icons: the lucide-animated ones (MIT) that have a match in lucide, with the
 * same name as in `lucide-react`. You change the import and nothing else:
 *
 *   import { Mic } from '@klang/ui/icons';   // instead of 'lucide-react'
 *
 * The animation doesn't fire when hovering the icon, which is tiny, but the button, link
 * or menu item that contains it (or whatever carries `data-animates-icons`, for rows that
 * are none of those things). With the keyboard, the same: when visible focus reaches it.
 * Whoever asks for reduced motion sees none.
 *
 * Icons that state a status rather than an action (muted, in use, blocked…) don't move
 * even if what carries them is a button: they go inside `data-still-icons`, which stops
 * the search for the trigger. A crossed-out microphone that wiggles on hover looks like a
 * button, and it isn't.
 *
 * They are mounted animated from the start: we tried painting them static and loading
 * `motion` separately (loading a conversation took ~60 ms longer in development), but
 * then the first hover didn't move, and we decided it wasn't worth it.
 *
 * The ones not here still come from `lucide-react`, with `IconButton`'s CSS animation
 * (theme.css). The files in `animados/` are the originals with two changes: the classes
 * go on the `<svg>`, and the `<div>` that wraps it has no box (`display: contents`) and
 * exposes its node.
 */
import { Plus as LucidePlus, X as LucideX } from 'lucide-react';
import type { ComponentType } from 'react';
import { useEffect, useRef } from 'react';

import { cn } from '../cn.js';

import { ANIMATED_ICONS, type Animatable, type AnimatedIconKey } from './animated/all.js';

export interface AnimatedIconProps {
  readonly className?: string;
  readonly strokeWidth?: number | string;
  readonly 'aria-hidden'?: boolean | 'true' | 'false';
  /** Default size; the class (`size-4`) or the button carrying it almost always wins. */
  readonly size?: number;
}

/** What these and the `lucide-react` ones have in common, for lists that mix both. */
export type Icon = ComponentType<Omit<AnimatedIconProps, 'size'>>;

/** What triggers the animation of the icon inside it. */
const TRIGGER = 'button, a, label, [role="menuitem"], [role="tab"], [data-animates-icons]';
/** What stops that search: the status icons inside don't move. */
const STILL = '[data-still-icons]';

function animated(key: AnimatedIconKey, name: string) {
  const Original = ANIMATED_ICONS[key];
  function AnimatedIcon({ className, strokeWidth = 2, size = 24, ...props }: AnimatedIconProps) {
    const anchor = useRef<HTMLDivElement>(null);
    const icon = useRef<Animatable>(null);

    useEffect(() => {
      const trigger = anchor.current?.parentElement?.closest(`${STILL}, ${TRIGGER}`);
      if (!trigger || trigger.matches(STILL)) return;
      const reduced = window.matchMedia('(prefers-reduced-motion: reduce)');
      const start = (): void => {
        if (!reduced.matches) icon.current?.startAnimation();
      };
      const stop = (): void => {
        icon.current?.stopAnimation();
      };
      const onFocus = (): void => {
        if (trigger.matches(':focus-visible')) start();
      };
      trigger.addEventListener('pointerenter', start);
      trigger.addEventListener('pointerleave', stop);
      trigger.addEventListener('focusin', onFocus);
      trigger.addEventListener('focusout', stop);
      return () => {
        trigger.removeEventListener('pointerenter', start);
        trigger.removeEventListener('pointerleave', stop);
        trigger.removeEventListener('focusin', onFocus);
        trigger.removeEventListener('focusout', stop);
      };
    }, []);

    return (
      <Original
        ref={icon}
        anchor={anchor}
        strokeWidth={strokeWidth}
        size={size}
        {...(className === undefined ? {} : { className })}
        {...props}
      />
    );
  }
  AnimatedIcon.displayName = name;
  return AnimatedIcon;
}

/**
 * Icons that never move, not even with `IconButton`'s CSS animation: close and add are
 * pressed without thinking, and watching them move at every step got tiring.
 */
function still(LucideIcon: typeof LucideX, name: string) {
  function StillIcon({ className, ...props }: Omit<AnimatedIconProps, 'size'>) {
    return <LucideIcon className={cn('own-icon', className)} {...props} />;
  }
  StillIcon.displayName = name;
  return StillIcon;
}

export const X = still(LucideX, 'X');
export const Plus = still(LucidePlus, 'Plus');

// The names are the `lucide-react` ones; where lucide-animated only has a close
// cousin (LogOut → logout, Pencil → square-pen…), the cousin is used.
export const ArrowLeft = animated('arrow-left', 'ArrowLeft');
export const ArrowUp = animated('arrow-up', 'ArrowUp');
export const AtSign = animated('at-sign', 'AtSign');
export const AudioLines = animated('audio-lines', 'AudioLines');
export const AudioWaveform = AudioLines;
export const Ban = animated('ban', 'Ban');
export const Bluetooth = animated('bluetooth', 'Bluetooth');
export const Check = animated('check', 'Check');
export const ChevronDown = animated('chevron-down', 'ChevronDown');
export const ChevronLeft = animated('chevron-left', 'ChevronLeft');
export const ChevronRight = animated('chevron-right', 'ChevronRight');
export const Clock = animated('clock', 'Clock');
export const Copy = animated('copy', 'Copy');
export const CornerUpLeft = animated('corner-up-left', 'CornerUpLeft');
export const Download = animated('download', 'Download');
export const ExternalLink = animated('external-link', 'ExternalLink');
export const Eye = animated('eye', 'Eye');
export const FileText = animated('file-text', 'FileText');
export const FolderPlus = animated('folder-plus', 'FolderPlus');
export const GripVertical = animated('grip-vertical', 'GripVertical');
export const Keyboard = animated('keyboard', 'Keyboard');
export const Languages = animated('languages', 'Languages');
export const Link2 = animated('link-2', 'Link2');
export const Lock = animated('lock', 'Lock');
export const LogOut = animated('logout', 'LogOut');
export const Maximize = animated('maximize', 'Maximize');
export const Maximize2 = animated('maximize-2', 'Maximize2');
export const MessageCircle = animated('message-circle', 'MessageCircle');
export const MessageSquareText = animated('message-square', 'MessageSquareText');
export const Mic = animated('mic', 'Mic');
export const MicOff = animated('mic-off', 'MicOff');
export const Minimize = animated('minimize', 'Minimize');
export const Minimize2 = Minimize;
export const Palette = animated('palette', 'Palette');
export const Pencil = animated('square-pen', 'Pencil');
export const PhoneOff = animated('phone-off', 'PhoneOff');
export const Settings = animated('settings', 'Settings');
export const ShieldCheck = animated('shield-check', 'ShieldCheck');
export const SlidersHorizontal = animated('sliders-horizontal', 'SlidersHorizontal');
export const Upload = animated('upload', 'Upload');
export const UserPlus = animated('user-plus', 'UserPlus');
export const UserRound = animated('user', 'UserRound');
export const UserRoundPlus = animated('user-round-plus', 'UserRoundPlus');
export const Users = animated('users', 'Users');
