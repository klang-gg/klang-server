/**
 * A voice channel's chat next to the shared screen (docs/05, text in voice channels):
 * the same conversation as the channel's page, in a column to the right of the viewer. Its
 * width is changed by dragging the left edge (or with the arrows) and remembered in this
 * browser.
 */
import type { Message } from '@klang/shared';
import { IconButton } from '@klang/ui';
import { Maximize2, X } from '@klang/ui/icons';
import { Volume2 } from 'lucide-react';
import {
  useCallback,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type PointerEvent as ReactPointerEvent,
} from 'react';
import { useTranslation } from 'react-i18next';

import { jumpToMessage } from '../lib/notifications.js';
import { readItem } from '../lib/stored-item.js';

import { ChannelBeginning } from './channel-beginning.js';
import { useChannelContext } from './channel-context.js';
import { Conversation } from './conversation.js';
import { PinnedMessagesButton, usePinConfirmation } from './pinned-messages.js';
import { ProfileDialog } from './profile-dialog.js';

/** The column's width: just enough to read without covering the screen. */
const WIDTH = { min: 300, default: 360, storageKey: 'klang:viewer:chat-width' } as const;

function savedWidth(): number {
  try {
    const saved = Number(readItem(localStorage, WIDTH.storageKey));
    return Number.isFinite(saved) && saved >= WIDTH.min ? saved : WIDTH.default;
  } catch {
    return WIDTH.default;
  }
}

function saveWidth(width: number): void {
  try {
    localStorage.setItem(WIDTH.storageKey, String(Math.round(width)));
  } catch {
    // Without storage, it goes back to the usual one on reload.
  }
}

export function VoiceChatSidebar({
  guildId,
  channelId,
  onClose,
  onFullscreen,
}: {
  readonly guildId: string;
  readonly channelId: string;
  readonly onClose: () => void;
  /** Goes to the channel's page (its chat in full screen). */
  readonly onFullscreen: () => void;
}) {
  const { t } = useTranslation(['voice', 'servers']);
  const context = useChannelContext(guildId, channelId);
  const { server, channel, mentions, authorColor, permissions } = context;
  const [width, setWidth] = useState(savedWidth);
  const [showPinned, setShowPinned] = useState(false);
  const columnRef = useRef<HTMLElement>(null);

  const pinFromList = usePinConfirmation({
    channelId,
    scope: 'server',
    mentions,
    colorOf: authorColor,
  });
  // The pins are from this same channel: going to one is jumping inside this conversation.
  const goToMessage = useCallback((message: Message) => {
    setShowPinned(false);
    jumpToMessage(message.channelId, message.id);
  }, []);

  /** At most, half the viewer: the screen is what people came to see. */
  const max = (): number =>
    Math.max(WIDTH.min, Math.round((columnRef.current?.parentElement?.clientWidth ?? 0) / 2));
  const clamp = (value: number): number => Math.min(Math.max(value, WIDTH.min), max());

  /** Dragging the left edge changes the width (to the left, wider). */
  const startDrag = (start: ReactPointerEvent<HTMLDivElement>): void => {
    start.preventDefault();
    const from = width;
    const origin = start.clientX;
    const onMove = (event: PointerEvent): void => {
      setWidth(clamp(from + origin - event.clientX));
    };
    const onRelease = (event: PointerEvent): void => {
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onRelease);
      saveWidth(clamp(from + origin - event.clientX));
    };
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onRelease);
  };

  const onKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>): void => {
    if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return;
    event.preventDefault();
    const next = clamp(width + (event.key === 'ArrowLeft' ? 32 : -32));
    setWidth(next);
    saveWidth(next);
  };

  if (!server || channel?.type !== 'voice') return null;

  const header = (
    <header className="flex h-12 shrink-0 items-center gap-2 border-b border-line pl-3 pr-1.5">
      <Volume2 aria-hidden="true" className="size-[18px] shrink-0 text-muted" />
      <h2 className="min-w-0 flex-1 truncate text-sm font-semibold">{channel.name}</h2>
      <PinnedMessagesButton
        channelId={channelId}
        scope="server"
        open={showPinned}
        onOpenChange={setShowPinned}
        canPin={permissions.canPin}
        mentions={mentions}
        colorOf={authorColor}
        onJump={goToMessage}
        onUnpin={pinFromList.request}
      />
      <IconButton label={t('viewer.chatFullView')} onClick={onFullscreen}>
        <Maximize2 aria-hidden="true" />
      </IconButton>
      <IconButton label={t('viewer.closeChat')} tooltip={false} onClick={onClose}>
        <X aria-hidden="true" />
      </IconButton>
    </header>
  );

  return (
    <aside
      ref={columnRef}
      aria-label={t('viewer.chatOf', { name: channel.name })}
      style={{ width }}
      className="relative flex min-h-0 shrink-0 animate-[fade-in_150ms_var(--ease-out)] flex-col border-l border-line bg-surface-base text-primary max-md:hidden"
    >
      {/* The left edge: dragged (or the arrows are used) to change the width. */}
      <div
        role="separator"
        aria-orientation="vertical"
        aria-label={t('viewer.chatWidth')}
        aria-valuemin={WIDTH.min}
        aria-valuenow={width}
        tabIndex={0}
        onPointerDown={startDrag}
        onKeyDown={onKeyDown}
        className="group/edge absolute inset-y-0 -left-1.5 z-10 flex w-3 cursor-col-resize touch-none items-center justify-center outline-none"
      >
        <span className="h-10 w-1 rounded-full bg-line-strong opacity-0 transition-opacity duration-150 group-hover/edge:opacity-100 group-focus-visible/edge:opacity-100" />
      </div>

      <div className="flex min-h-0 flex-1">
        <Conversation
          key={channelId}
          channelId={channelId}
          title={channel.name}
          placeholder={t('servers:channel.messageInVoice', { name: channel.name })}
          header={header}
          panel={null}
          beginning={<ChannelBeginning name={channel.name} topic={channel.topic} isVoice compact />}
          permissions={permissions}
          mentions={mentions}
          nameOf={context.nameOf}
          colorOf={authorColor}
          onViewProfile={context.onViewProfile}
          onUserMenu={context.onUserMenu}
          searchCandidates={context.searchCandidates}
          searchChannels={context.searchChannels}
          scope="server"
          commandsIn={guildId}
          onViewPinned={() => {
            setShowPinned(true);
          }}
        />
      </div>

      {pinFromList.dialog}
      {context.userMenu}
      <ProfileDialog
        user={context.profile}
        server={server}
        onClose={() => {
          context.setProfile(null);
        }}
      />
    </aside>
  );
}
