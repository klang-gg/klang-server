/**
 * A server's menu from its icon in the rail (docs/08, right-click menus): the options of its
 * name's dropdown without having to go in, and marking it all as read.
 *
 * One for the whole rail: `abrir` goes on each icon's right click, and `menu` (with its
 * dialogs, which live outside because the menu closes when choosing) is painted once.
 */
import {
  selectUser,
  useGatewayStore,
  useServer,
  useServerUnread,
} from '@klang/client/gateway-store';
import type { Server } from '@klang/shared';
import { MenuAtPoint, MenuItem, MenuLabel, MenuSeparator } from '@klang/ui';
import { FolderPlus, Plus, Settings, UserPlus } from '@klang/ui/icons';
import { useMatchRoute, useNavigate } from '@tanstack/react-router';
import {
  ChartColumn,
  CheckCheck,
  CircleUserRound,
  DoorOpen,
  Flag,
  Gem,
  IdCard,
  UserRoundPen,
} from 'lucide-react';
import { useCallback, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';

import { openServerProfileEditor } from '../lib/guild-profile.js';
import { useSellsPlans } from '../lib/instance.js';
import { copyWithNotice, copyableId, markChannelsRead } from '../lib/menu-actions.js';
import { serverMenuEntries } from '../lib/menus.js';
import { startReport } from '../lib/platform-moderation.js';
import { entryChannel, useLeaveServer } from '../lib/servers.js';

import { ChangeNicknameDialog } from './change-nickname-dialog.js';
import { ConfirmDialog } from './confirm-dialog.js';
import { GuildPrivacyOptions } from './guild-privacy-options.js';
import { InviteDialog } from './invite-dialog.js';
import { MuteOptions, NotificationLevelOptions } from './mute.js';
import { CreateChannelDialog } from './server-dialogs.js';
import { ServerSettingsDialog } from './server-settings.js';
import { UpgradeServerDialog } from './subscription.js';

type DialogKind =
  'invite' | 'settings' | 'upgrade' | 'create-channel' | 'create-category' | 'leave' | 'nickname';

function ServerMenuItems({
  server,
  onDialog,
  onStats,
}: {
  readonly server: Server;
  readonly onDialog: (dialog: DialogKind) => void;
  readonly onStats: () => void;
}) {
  const { t } = useTranslation(['menus', 'servers', 'common']);
  const me = useGatewayStore(selectUser);
  const unread = useServerUnread(server.id);
  // Upgrading a server only exists where tiers are sold (not in a self-hosted install, docs/14).
  const billing = useSellsPlans();
  const e = serverMenuEntries({
    server,
    myId: me?.id,
    unread,
    entryChannel: entryChannel(server),
  });

  return (
    <>
      <MenuLabel>{server.name}</MenuLabel>
      {e.markRead ? (
        <MenuItem
          onSelect={() => {
            // Text ones and voice ones, which have a chat too.
            markChannelsRead(server.channels.filter((c) => c.type !== 'category').map((c) => c.id));
          }}
        >
          <CheckCheck aria-hidden="true" />
          {t('server.markRead')}
        </MenuItem>
      ) : null}
      {e.invite ? (
        <MenuItem
          onSelect={() => {
            onDialog('invite');
          }}
        >
          <UserPlus aria-hidden="true" />
          {t('servers:sidebar.menu.invite')}
        </MenuItem>
      ) : null}
      {billing ? (
        <MenuItem
          onSelect={() => {
            onDialog('upgrade');
          }}
        >
          <Gem aria-hidden="true" />
          {t('servers:sidebar.menu.upgrade')}
        </MenuItem>
      ) : null}

      <MenuSeparator />
      <MuteOptions scope="guild" id={server.id} target="server" />
      <NotificationLevelOptions guildId={server.id} />
      <GuildPrivacyOptions guildId={server.id} />
      {e.nickname ? (
        <MenuItem
          onSelect={() => {
            onDialog('nickname');
          }}
        >
          <UserRoundPen aria-hidden="true" />
          {t('servers:sidebar.menu.nickname')}
        </MenuItem>
      ) : null}
      {/* Your avatar, banner and bio here (P3): any member, like Discord. */}
      <MenuItem
        onSelect={() => {
          openServerProfileEditor(server.id);
        }}
      >
        <CircleUserRound aria-hidden="true" />
        {t('servers:sidebar.menu.serverProfile')}
      </MenuItem>

      {e.settings || e.stats || e.createChannel ? <MenuSeparator /> : null}
      {e.settings ? (
        <MenuItem
          onSelect={() => {
            onDialog('settings');
          }}
        >
          <Settings aria-hidden="true" />
          {t('servers:sidebar.menu.settings')}
        </MenuItem>
      ) : null}
      {e.stats ? (
        <MenuItem
          onSelect={() => {
            onStats();
          }}
        >
          <ChartColumn aria-hidden="true" />
          {t('servers:sidebar.menu.stats')}
        </MenuItem>
      ) : null}
      {e.createChannel ? (
        <>
          <MenuItem
            onSelect={() => {
              onDialog('create-channel');
            }}
          >
            <Plus aria-hidden="true" />
            {t('servers:sidebar.menu.createChannel')}
          </MenuItem>
          <MenuItem
            onSelect={() => {
              onDialog('create-category');
            }}
          >
            <FolderPlus aria-hidden="true" />
            {t('servers:sidebar.menu.createCategory')}
          </MenuItem>
        </>
      ) : null}

      {e.leave || e.report ? <MenuSeparator /> : null}
      {e.leave ? (
        <MenuItem
          danger
          onSelect={() => {
            onDialog('leave');
          }}
        >
          <DoorOpen aria-hidden="true" />
          {t('servers:sidebar.menu.logOut')}
        </MenuItem>
      ) : null}
      {e.report ? (
        <MenuItem
          danger
          onSelect={() => {
            startReport({ targetType: 'guild', guildId: server.id, name: server.name });
          }}
        >
          <Flag aria-hidden="true" />
          {t('servers:sidebar.menu.report')}
        </MenuItem>
      ) : null}

      <MenuSeparator />
      <MenuItem
        onSelect={() => {
          copyWithNotice(copyableId(server.id), t('common:notices.idCopied'));
        }}
      >
        <IdCard aria-hidden="true" />
        {t('server.copyId')}
      </MenuItem>
    </>
  );
}

interface ServerMenu {
  readonly open: (server: Server, x: number, y: number) => void;
  readonly menu: ReactNode;
}

export function useServerMenu(): ServerMenu {
  const { t } = useTranslation(['menus', 'servers']);
  const navigate = useNavigate();
  const matchRoute = useMatchRoute();
  const leave = useLeaveServer();
  const me = useGatewayStore(selectUser);
  const billing = useSellsPlans();
  const [openAt, setOpenAt] = useState<{ guildId: string; x: number; y: number } | null>(null);
  const [dialog, setDialog] = useState<{ guildId: string; kind: DialogKind } | null>(null);
  // Live: if someone renames it with the menu open, it shows; if it stops existing, it closes.
  const menuServer = useServer(openAt?.guildId ?? null);
  const dialogServer = useServer(dialog?.guildId ?? null);

  const open = useCallback((server: Server, x: number, y: number) => {
    setOpenAt({ guildId: server.id, x, y });
  }, []);

  const handleOpenChange = (stillOpen: boolean): void => {
    if (!stillOpen) setDialog(null);
  };

  const inviteChannel = dialogServer ? entryChannel(dialogServer) : null;

  const menu = (
    <>
      {openAt && menuServer ? (
        <MenuAtPoint
          x={openAt.x}
          y={openAt.y}
          label={t('server.label', { name: menuServer.name })}
          onClose={() => {
            setOpenAt(null);
          }}
        >
          <ServerMenuItems
            server={menuServer}
            onStats={() => {
              setOpenAt(null);
              void navigate({ to: '/servers/$guildId/stats', params: { guildId: menuServer.id } });
            }}
            onDialog={(kind) => {
              setDialog({ guildId: menuServer.id, kind });
            }}
          />
        </MenuAtPoint>
      ) : null}

      {dialogServer && dialog?.kind === 'invite' && inviteChannel ? (
        <InviteDialog
          server={dialogServer}
          channelId={inviteChannel.id}
          open
          onOpenChange={handleOpenChange}
        />
      ) : null}
      {dialogServer && me && dialog?.kind === 'nickname' ? (
        <ChangeNicknameDialog server={dialogServer} user={me} onOpenChange={handleOpenChange} />
      ) : null}
      {dialogServer && dialog?.kind === 'create-channel' ? (
        <CreateChannelDialog
          server={dialogServer}
          parentId={null}
          open
          onOpenChange={handleOpenChange}
        />
      ) : null}
      {dialogServer && dialog?.kind === 'create-category' ? (
        <CreateChannelDialog
          server={dialogServer}
          isCategory
          open
          onOpenChange={handleOpenChange}
        />
      ) : null}
      {dialogServer && dialog?.kind === 'upgrade' ? (
        <UpgradeServerDialog
          server={dialogServer}
          open
          onOpenChange={handleOpenChange}
          onReopen={() => {
            setDialog({ guildId: dialogServer.id, kind: 'upgrade' });
          }}
        />
      ) : null}
      {dialogServer && dialog?.kind === 'settings' ? (
        <ServerSettingsDialog
          server={dialogServer}
          open
          onOpenChange={handleOpenChange}
          onUpgrade={
            billing
              ? () => {
                  setDialog({ guildId: dialogServer.id, kind: 'upgrade' });
                }
              : undefined
          }
        />
      ) : null}

      <ConfirmDialog
        open={dialogServer !== null && dialog?.kind === 'leave'}
        onOpenChange={handleOpenChange}
        title={t('servers:sidebar.logOut.title', { name: dialogServer?.name ?? '' })}
        action={t('servers:sidebar.menu.logOut')}
        pending={leave.isPending}
        onConfirm={() => {
          if (!dialogServer) return;
          const guildId = dialogServer.id;
          const inside = Boolean(
            matchRoute({ to: '/servers/$guildId', params: { guildId }, fuzzy: true }),
          );
          leave.mutate(guildId, {
            onSuccess: () => {
              setDialog(null);
              if (inside) void navigate({ to: '/messages' });
            },
          });
        }}
      >
        <p>{t('servers:sidebar.logOut.text')}</p>
      </ConfirmDialog>
    </>
  );

  return { open, menu };
}
