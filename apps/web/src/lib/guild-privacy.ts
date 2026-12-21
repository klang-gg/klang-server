/**
 * "Allow direct messages from server members", per server (Klang 0.0.28, R3; docs/02, "Perfil y
 * privacidad", `guild_members.allow_dms`): in the server menu, under Privacy. Off, that server
 * doesn't count as shared for "Who can send you direct messages" nor for "Who can send you
 * friend requests"; the API decides (dm-privacy.ts).
 *
 * Like the notification level: painted at once and saved in the account, and the API spreads it
 * to all your sessions (`USER_GUILD_PRIVACY_UPDATE`). If it fails, it goes back.
 */
import { useGatewayStore } from '@klang/client/gateway-store';
import type { UserGuildPrivacyUpdatePayload } from '@klang/protocol';

import { translate } from '../i18n/index.js';

import { api } from './api.js';
import { notifyFailure } from './menu-actions.js';

/** Whether you allow DMs from this server's members: a missing one is "yes". */
export function useAllowsDms(guildId: string): boolean {
  return useGatewayStore(
    (state) => state.servers.find((server) => server.id === guildId)?.me.allowDms ?? true,
  );
}

export function setAllowDms(guildId: string, allowDms: boolean): void {
  const store = useGatewayStore.getState();
  const before = store.servers.find((server) => server.id === guildId)?.me.allowDms ?? true;
  if (before === allowDms) return;
  store.onGuildPrivacy(guildId, allowDms);
  void (async () => {
    try {
      const saved = await api.put<UserGuildPrivacyUpdatePayload>(
        `/api/v1/users/@me/guilds/${guildId}/privacy`,
        { allowDms },
      );
      useGatewayStore.getState().onGuildPrivacy(guildId, saved.allowDms);
    } catch (error) {
      useGatewayStore.getState().onGuildPrivacy(guildId, before);
      notifyFailure(error, translate('privacy.failed', { ns: 'menus' }));
    }
  })();
}
