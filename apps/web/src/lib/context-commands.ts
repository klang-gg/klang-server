/**
 * The bots' user and message commands, from right click › Apps (Klang 0.0.26, U8; docs/08, "Clic
 * derecho › Apps"; docs/12, 6.1): which ones there are where the person is, and using one. The
 * list is the same one the composer's picker caches (`GET /api/v1/channels/:id/commands`,
 * `useChannelCommands`), and using one goes through the same machinery as a slash command: the
 * row "Sending…", "thinking…", the failure and the ephemeral answers (lib/interactions.ts).
 */
import {
  ErrorCode,
  type ChannelCommand,
  type CommandApplication,
  type CommandTypeValue,
} from '@klang/shared';
import { useQueryClient } from '@tanstack/react-query';
import { useParams } from '@tanstack/react-router';
import { useCallback, useMemo } from 'react';
import { useTranslation } from 'react-i18next';

import { ApiRequestError } from './api.js';
import { conversationById, useGatewayStore } from './gateway-store.js';
import {
  addPending,
  commandsKey,
  createInteraction,
  dropPending,
  setPendingId,
  useChannelCommands,
  type CommandPlace,
} from './interactions.js';
import { notifyFailure } from './menu-actions.js';

/**
 * Where the person is, when a menu doesn't come from a conversation (the member list, a profile
 * opened from it): the channel of the address. A server's text or voice channel, or the DM with a
 * bot; anywhere else (Friends, a DM between people, a group), nothing.
 */
export function useRouteCommandPlace(): CommandPlace | undefined {
  const params: { guildId?: string; channelId?: string } = useParams({ strict: false });
  const { guildId, channelId } = params;
  // Primitive selections: the menu doesn't repaint with every change of the store.
  const serverChannel = useGatewayStore((state) =>
    guildId === undefined || channelId === undefined
      ? null
      : (state.servers
          .find((server) => server.id === guildId)
          ?.channels.find((channel) => channel.id === channelId)?.type ?? null),
  );
  const botDm = useGatewayStore((state) => {
    if (guildId !== undefined || channelId === undefined) return null;
    const conversation = conversationById(state.privateChannels, channelId);
    return conversation?.type === 'dm' && conversation.recipients[0]?.bot === true
      ? conversation.guildId
      : null;
  });
  return useMemo(() => {
    if (channelId === undefined) return undefined;
    if (guildId !== undefined) {
      return serverChannel === 'text' || serverChannel === 'voice'
        ? { guildId, channelId }
        : undefined;
    }
    return botDm === null ? undefined : { guildId: botDm, channelId };
  }, [guildId, channelId, serverChannel, botDm]);
}

/**
 * Whether a place can have commands at all: a server with a bot in it (a bot's managed role says
 * so, without asking), or the DM with a bot. Only then the list is asked for when a menu opens.
 */
function useMayHaveCommands(place: CommandPlace | undefined): boolean {
  return useGatewayStore((state) => {
    if (place === undefined) return false;
    const server = state.servers.find((candidate) => candidate.id === place.guildId);
    // Not a server: the DM with a bot (the only other place that gives a `CommandPlace`).
    if (server === undefined) return true;
    return server.roles.some((role) => role.applicationId !== undefined);
  });
}

export interface ContextCommand {
  readonly command: ChannelCommand;
  readonly application: CommandApplication | undefined;
}

const NONE: readonly ContextCommand[] = [];

/**
 * The user (2) or message (3) commands the person can use there, by app and name, from the cached
 * list (asked for the first time the menu opens). Empty while it arrives or if there are none.
 */
export function useContextCommands(
  place: CommandPlace | undefined,
  type: Extract<CommandTypeValue, 2 | 3>,
): readonly ContextCommand[] {
  const enabled = useMayHaveCommands(place);
  const list = useChannelCommands(place?.guildId ?? '', place?.channelId ?? '', enabled);
  return useMemo(() => {
    const data = list.data;
    if (data === undefined) return NONE;
    const found = data.commands
      .filter((command) => command.type === type)
      .map((command) => ({
        command,
        application: data.applications.find((app) => app.id === command.applicationId),
      }));
    return found.length === 0 ? NONE : found;
  }, [list.data, type]);
}

/**
 * Using a user or message command on its target: the row "Sending “Save for later”…" is
 * painted in the same frame in that channel, and the rest comes through the gateway, as a slash
 * command's. If the API says no, the row goes and a toast says why (the menu is closed by then);
 * a stale list is asked for again.
 */
export function useRunContextCommand(): (
  place: CommandPlace,
  item: ContextCommand,
  targetId: string,
) => void {
  const queryClient = useQueryClient();
  const { t } = useTranslation('chat');
  return useCallback(
    (place, { command, application }, targetId) => {
      const nonce = crypto.randomUUID();
      addPending({
        nonce,
        channelId: place.channelId,
        application: application ?? { id: command.applicationId, name: '', iconUrl: null },
        command: command.displayName,
        contextMenu: true,
      });
      createInteraction({
        kind: 'command',
        commandId: command.id,
        commandVersion: command.version,
        channelId: place.channelId,
        options: [],
        targetId,
        nonce,
      }).then(
        ({ id }) => {
          setPendingId(nonce, id);
        },
        (error: unknown) => {
          dropPending(nonce);
          const code = error instanceof ApiRequestError ? error.code : null;
          if (code === ErrorCode.COMMAND_OUTDATED || code === ErrorCode.UNKNOWN_COMMAND) {
            void queryClient.invalidateQueries({ queryKey: commandsKey(place.guildId) });
          }
          notifyFailure(error, t('commands.apps.failed', { name: command.displayName }));
        },
      );
    },
    [queryClient, t],
  );
}
