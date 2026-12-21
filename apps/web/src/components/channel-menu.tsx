/**
 * The menu of a channel or a category in a server's list (docs/08, right-click menus): the
 * actions of the icons that show up on hover (invite, edit, create a channel inside) and
 * those without an icon (mark as read, copy the link or the ID, collapse, delete). The
 * dialogs are opened by the list, which is where they live.
 */
import { channelHasUnread, useGatewayStore } from '@klang/client/gateway-store';
import { withFollowedThreads } from '@klang/client/threads';
import type { Server, ServerChannel } from '@klang/shared';
import { MenuItem, MenuLabel, MenuSeparator } from '@klang/ui';
import { Link2, MessageCircle, Pencil, Plus, Settings, UserPlus } from '@klang/ui/icons';
import { useNavigate } from '@tanstack/react-router';
import { CheckCheck, FoldVertical, IdCard, Trash2, UnfoldVertical } from 'lucide-react';
import { useTranslation } from 'react-i18next';

import { copyWithNotice, copyableId, channelLink, markChannelsRead } from '../lib/menu-actions.js';
import { channelMenuEntries } from '../lib/menus.js';
import { useChannelVoice } from '../lib/voice-status.js';

import { MuteOptions } from './mute.js';

/**
 * The channels that count for "Mark as read": itself, or the ones inside. Voice ones
 * too, since they have a chat (docs/05, text in voice channels).
 */
function readableChannels(server: Server, channel: ServerChannel): string[] {
  if (channel.type !== 'category') return [channel.id];
  return server.channels
    .filter((c) => c.parentId === channel.id && c.type !== 'category')
    .map((c) => c.id);
}

/** How a channel is named in the menu: with its hash if it's a text channel. */
export function channelMenuLabel(channel: Pick<ServerChannel, 'type' | 'name'>): string {
  return channel.type === 'text' ? `#${channel.name}` : channel.name;
}

export function ChannelMenuItems({
  server,
  channel,
  collapsed,
  onInvite,
  onEdit,
  onCreateChannel,
  onToggleCollapse,
  onDelete,
  onSetStatus,
}: {
  readonly server: Server;
  readonly channel: ServerChannel;
  /** Only in a category: whether it's collapsed. */
  readonly collapsed: boolean;
  readonly onInvite: (channel: ServerChannel) => void;
  readonly onEdit: (channel: ServerChannel) => void;
  readonly onCreateChannel: (category: ServerChannel) => void;
  readonly onToggleCollapse: (category: ServerChannel) => void;
  readonly onDelete: (channel: ServerChannel) => void;
  /** Set or change a voice channel's status: the list opens the field under its name. */
  readonly onSetStatus: (channel: ServerChannel) => void;
}) {
  const { t } = useTranslation(['menus', 'servers', 'serverSettings', 'common', 'voice']);
  const toRead = readableChannels(server, channel);
  // Only while the menu is open: a boolean, it repaints if it changes. With the threads you
  // follow in them, which "Mark as read" also reads.
  const unread = useGatewayStore((state) =>
    withFollowedThreads(state, toRead).some((id) =>
      channelHasUnread(state.lastMessages[id], state.readStates[id]),
    ),
  );
  // Whether I'm inside and how many people there are, for the status (only counts in a voice one).
  const voice = useChannelVoice(server.id, channel.id);
  const e = channelMenuEntries({ server, channel, unread, voice });
  const isCategory = channel.type === 'category';
  const navigate = useNavigate();

  return (
    <>
      <MenuLabel>{channelMenuLabel(channel)}</MenuLabel>
      {e.openChat ? (
        <MenuItem
          onSelect={() => {
            // Reading a voice channel's chat doesn't connect you to it: for that, its name.
            void navigate({
              to: '/servers/$guildId/$channelId',
              params: { guildId: server.id, channelId: channel.id },
            });
          }}
        >
          <MessageCircle aria-hidden="true" />
          {t('channel.openChat')}
        </MenuItem>
      ) : null}
      {e.status === null ? null : (
        <MenuItem
          onSelect={() => {
            onSetStatus(channel);
          }}
        >
          <Pencil aria-hidden="true" />
          {e.status === 'set' ? t('voice:channelStatus.add') : t('voice:channelStatus.change')}
        </MenuItem>
      )}
      {e.markRead ? (
        <MenuItem
          onSelect={() => {
            markChannelsRead(toRead);
          }}
        >
          <CheckCheck aria-hidden="true" />
          {t('channel.markRead')}
        </MenuItem>
      ) : null}
      {e.mute ? (
        <MuteOptions scope="channel" id={channel.id} target={isCategory ? 'category' : 'channel'} />
      ) : null}
      {isCategory ? (
        <MenuItem
          onSelect={() => {
            onToggleCollapse(channel);
          }}
        >
          {collapsed ? <UnfoldVertical aria-hidden="true" /> : <FoldVertical aria-hidden="true" />}
          {collapsed ? t('channel.expand') : t('channel.collapse')}
        </MenuItem>
      ) : null}
      {e.invite ? (
        <MenuItem
          onSelect={() => {
            onInvite(channel);
          }}
        >
          <UserPlus aria-hidden="true" />
          {t('servers:sidebar.menu.invite')}
        </MenuItem>
      ) : null}
      {e.copyLink ? (
        <MenuItem
          onSelect={() => {
            copyWithNotice(channelLink(server.id, channel.id), t('common:notices.linkCopied'));
          }}
        >
          <Link2 aria-hidden="true" />
          {t('channel.copyLink')}
        </MenuItem>
      ) : null}

      {e.edit || e.createChannel ? <MenuSeparator /> : null}
      {e.edit ? (
        <MenuItem
          onSelect={() => {
            onEdit(channel);
          }}
        >
          <Settings aria-hidden="true" />
          {isCategory ? t('channel.editCategory') : t('channel.edit')}
        </MenuItem>
      ) : null}
      {e.createChannel ? (
        <MenuItem
          onSelect={() => {
            onCreateChannel(channel);
          }}
        >
          <Plus aria-hidden="true" />
          {t('servers:sidebar.menu.createChannel')}
        </MenuItem>
      ) : null}
      {e.delete ? (
        <MenuItem
          danger
          onSelect={() => {
            onDelete(channel);
          }}
        >
          <Trash2 aria-hidden="true" />
          {isCategory
            ? t('serverSettings:channel.deleteCategory')
            : t('serverSettings:channel.deleteChannel')}
        </MenuItem>
      ) : null}

      <MenuSeparator />
      <MenuItem
        onSelect={() => {
          copyWithNotice(copyableId(channel.id), t('common:notices.idCopied'));
        }}
      >
        <IdCard aria-hidden="true" />
        {t('channel.copyId')}
      </MenuItem>
    </>
  );
}
