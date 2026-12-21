/**
 * A private conversation's menu (docs/08, right-click menus), in the direct messages list and
 * in the rail: mark it as read, pin it to the top of the list (docs/02, pinned
 * conversations), mute it and, if it's with one person, close it (docs/02, closing a DM)
 * plus that person's options (their profile, the friendship, block…); if it's a group, leave
 * it. At the end, its ID. Closing and leaving ask for confirmation, with the same dialog as
 * the row's X (`useLeaveOrClose`), which the list takes from here (`requestLeave`).
 *
 * One for the whole list; it brings its own profile, because the list has nowhere to open it.
 */
import { useIsConversationPinned, useConversationUnread } from '@klang/client/gateway-store';
import type { PublicUser } from '@klang/shared';
import { MenuAtPoint, MenuItem, MenuLabel, MenuSeparator } from '@klang/ui';
import { CheckCheck, DoorOpen, IdCard, Pin, PinOff, X } from 'lucide-react';
import { useCallback, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';

import { conversationName, usePrivateChannel } from '../lib/conversations.js';
import { copyWithNotice, copyableId, markChannelsRead } from '../lib/menu-actions.js';
import { unpinConversation, pinConversation } from '../lib/pinned-conversations.js';

import { useLeaveOrClose } from './leave-or-close.js';
import { MuteOptions } from './mute.js';
import { ProfileDialog } from './profile-dialog.js';
import { useUserMenu } from './user-menu.js';

interface ConversationMenu {
  readonly open: (channelId: string, x: number, y: number) => void;
  readonly menu: ReactNode;
  readonly requestLeave: (channelId: string) => void;
}

export function useConversationMenu(): ConversationMenu {
  const { t } = useTranslation(['menus', 'chat', 'common']);
  const [openAt, setOpenAt] = useState<{ channelId: string; x: number; y: number } | null>(null);
  const [profile, setProfile] = useState<PublicUser | null>(null);
  const channel = usePrivateChannel(openAt?.channelId ?? null);
  const unread = useConversationUnread(openAt?.channelId ?? '');
  const pinned = useIsConversationPinned(channel?.guildId);
  const leaveOrClose = useLeaveOrClose();
  const userMenu = useUserMenu({ onViewProfile: setProfile });

  const open = useCallback((channelId: string, x: number, y: number) => {
    setOpenAt({ channelId, x, y });
  }, []);

  const other = channel?.type === 'dm' ? channel.recipients[0] : undefined;
  const name = channel ? conversationName(channel) : '';

  const markReadItem = unread ? (
    <MenuItem
      onSelect={() => {
        if (channel) markChannelsRead([channel.channelId]);
      }}
    >
      <CheckCheck aria-hidden="true" />
      {t('conversation.markRead')}
    </MenuItem>
  ) : null;
  // It shows at once in the list (it moves up or back to its place), so it has no toast.
  const pinItem = channel ? (
    <MenuItem
      onSelect={() => {
        if (pinned) unpinConversation(channel.guildId);
        else pinConversation(channel.guildId);
      }}
    >
      {pinned ? <PinOff aria-hidden="true" /> : <Pin aria-hidden="true" />}
      {pinned ? t('conversation.unpin') : t('conversation.pin')}
    </MenuItem>
  ) : null;
  const muteItem = channel ? (
    <MuteOptions scope="guild" id={channel.guildId} target="conversation" />
  ) : null;
  const copyIdItem = channel ? (
    <MenuItem
      onSelect={() => {
        copyWithNotice(copyableId(channel.channelId), t('common:notices.idCopied'));
      }}
    >
      <IdCard aria-hidden="true" />
      {t('conversation.copyId')}
    </MenuItem>
  ) : null;

  const menu = (
    <>
      {openAt && channel ? (
        <MenuAtPoint
          x={openAt.x}
          y={openAt.y}
          label={t('conversation.label', { name })}
          onClose={() => {
            setOpenAt(null);
          }}
        >
          {other ? (
            userMenu.optionsFor(other, other.displayName, {
              before: (
                <>
                  {markReadItem}
                  {pinItem}
                  {muteItem}
                  <MenuItem
                    onSelect={() => {
                      leaveOrClose.request(channel.channelId);
                    }}
                  >
                    <X aria-hidden="true" />
                    {t('chat:private.closeDm')}
                  </MenuItem>
                </>
              ),
              after: copyIdItem,
            })
          ) : (
            <>
              <MenuLabel>{name}</MenuLabel>
              {markReadItem}
              {pinItem}
              {muteItem}
              <MenuItem
                danger
                onSelect={() => {
                  leaveOrClose.request(channel.channelId);
                }}
              >
                <DoorOpen aria-hidden="true" />
                {t('chat:private.leaveGroup')}
              </MenuItem>
              <MenuSeparator />
              {copyIdItem}
            </>
          )}
        </MenuAtPoint>
      ) : null}
      {userMenu.menu}
      {leaveOrClose.dialog}
      <ProfileDialog
        user={profile}
        onClose={() => {
          setProfile(null);
        }}
      />
    </>
  );

  return { open, menu, requestLeave: leaveOrClose.request };
}
