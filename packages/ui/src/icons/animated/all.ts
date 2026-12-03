// All the animated ones together: a single chunk, which index.tsx loads when needed.
import type { ForwardRefExoticComponent, HTMLAttributes, Ref, RefAttributes } from 'react';

import { ArrowLeftIcon } from './arrow-left.js';
import { ArrowUpIcon } from './arrow-up.js';
import { AtSignIcon } from './at-sign.js';
import { AudioLinesIcon } from './audio-lines.js';
import { BanIcon } from './ban.js';
import { BluetoothIcon } from './bluetooth.js';
import { CheckIcon } from './check.js';
import { ChevronDownIcon } from './chevron-down.js';
import { ChevronLeftIcon } from './chevron-left.js';
import { ChevronRightIcon } from './chevron-right.js';
import { ClockIcon } from './clock.js';
import { CopyIcon } from './copy.js';
import { CornerUpLeftIcon } from './corner-up-left.js';
import { DownloadIcon } from './download.js';
import { ExternalLinkIcon } from './external-link.js';
import { EyeIcon } from './eye.js';
import { FileTextIcon } from './file-text.js';
import { FolderPlusIcon } from './folder-plus.js';
import { GripVerticalIcon } from './grip-vertical.js';
import { KeyboardIcon } from './keyboard.js';
import { LanguagesIcon } from './languages.js';
import { Link2Icon } from './link-2.js';
import { LockIcon } from './lock.js';
import { LogoutIcon } from './logout.js';
import { Maximize2Icon } from './maximize-2.js';
import { MaximizeIcon } from './maximize.js';
import { MessageCircleIcon } from './message-circle.js';
import { MessageSquareIcon } from './message-square.js';
import { MicOffIcon } from './mic-off.js';
import { MicIcon } from './mic.js';
import { MinimizeIcon } from './minimize.js';
import { PaletteIcon } from './palette.js';
import { PhoneOffIcon } from './phone-off.js';
import { SettingsIcon } from './settings.js';
import { ShieldCheckIcon } from './shield-check.js';
import { SlidersHorizontalIcon } from './sliders-horizontal.js';
import { SquarePenIcon } from './square-pen.js';
import { UploadIcon } from './upload.js';
import { UserPlusIcon } from './user-plus.js';
import { UserRoundPlusIcon } from './user-round-plus.js';
import { UserIcon } from './user.js';
import { UsersIcon } from './users.js';

export interface AnimatedIconProps extends HTMLAttributes<HTMLDivElement> {
  size?: number;
  strokeWidth?: number | string;
  anchor?: Ref<HTMLDivElement>;
}

export interface Animatable {
  startAnimation: () => unknown;
  stopAnimation: () => unknown;
}

export type AnimatedIcon = ForwardRefExoticComponent<AnimatedIconProps & RefAttributes<Animatable>>;

export type AnimatedIconKey =
  | 'arrow-left'
  | 'arrow-up'
  | 'at-sign'
  | 'audio-lines'
  | 'ban'
  | 'bluetooth'
  | 'check'
  | 'chevron-down'
  | 'chevron-left'
  | 'chevron-right'
  | 'clock'
  | 'copy'
  | 'corner-up-left'
  | 'download'
  | 'external-link'
  | 'eye'
  | 'file-text'
  | 'folder-plus'
  | 'grip-vertical'
  | 'keyboard'
  | 'languages'
  | 'link-2'
  | 'lock'
  | 'logout'
  | 'maximize-2'
  | 'maximize'
  | 'message-circle'
  | 'message-square'
  | 'mic-off'
  | 'mic'
  | 'minimize'
  | 'palette'
  | 'phone-off'
  | 'settings'
  | 'shield-check'
  | 'sliders-horizontal'
  | 'square-pen'
  | 'upload'
  | 'user-plus'
  | 'user-round-plus'
  | 'user'
  | 'users';

export const ANIMATED_ICONS: Readonly<Record<AnimatedIconKey, AnimatedIcon>> = {
  'arrow-left': ArrowLeftIcon,
  'arrow-up': ArrowUpIcon,
  'at-sign': AtSignIcon,
  'audio-lines': AudioLinesIcon,
  ban: BanIcon,
  bluetooth: BluetoothIcon,
  check: CheckIcon,
  'chevron-down': ChevronDownIcon,
  'chevron-left': ChevronLeftIcon,
  'chevron-right': ChevronRightIcon,
  clock: ClockIcon,
  copy: CopyIcon,
  'corner-up-left': CornerUpLeftIcon,
  download: DownloadIcon,
  'external-link': ExternalLinkIcon,
  eye: EyeIcon,
  'file-text': FileTextIcon,
  'folder-plus': FolderPlusIcon,
  'grip-vertical': GripVerticalIcon,
  keyboard: KeyboardIcon,
  languages: LanguagesIcon,
  'link-2': Link2Icon,
  lock: LockIcon,
  logout: LogoutIcon,
  'maximize-2': Maximize2Icon,
  maximize: MaximizeIcon,
  'message-circle': MessageCircleIcon,
  'message-square': MessageSquareIcon,
  'mic-off': MicOffIcon,
  mic: MicIcon,
  minimize: MinimizeIcon,
  palette: PaletteIcon,
  'phone-off': PhoneOffIcon,
  settings: SettingsIcon,
  'shield-check': ShieldCheckIcon,
  'sliders-horizontal': SlidersHorizontalIcon,
  'square-pen': SquarePenIcon,
  upload: UploadIcon,
  'user-plus': UserPlusIcon,
  'user-round-plus': UserRoundPlusIcon,
  user: UserIcon,
  users: UsersIcon,
};
