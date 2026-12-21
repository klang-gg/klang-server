/**
 * Your notification level in a server (docs/03, notification level; Klang 0.0.24): every
 * message, only mentions or nothing, as in Discord. Shared by the web and the phone (docs/19):
 * each app says how a failure is told.
 *
 * Like the mutes (mutes.ts): it's painted at once, without waiting for the network,
 * and saved in the account; the API spreads it to all your sessions
 * (`USER_NOTIFICATION_LEVEL_UPDATE`). What arrives while a change of yours to the same server is
 * in flight is ignored, and when it ends the last thing the API answered wins.
 */
import type { UserNotificationLevelUpdatePayload } from '@klang/protocol';
import type { GuildNotificationLevel, NotificationLevel } from '@klang/shared';

import { api } from './api.js';
import { notificationLevelOf, useGatewayStore } from './gateway-store.js';

/** How many changes are in flight per server, so as not to overwrite them with their echo. */
const inFlight = new Map<string, number>();

/** Sets your level in a server. `onFailure`, once it has gone back, if the API says no. */
export function setNotificationLevel(
  guildId: string,
  level: NotificationLevel,
  onFailure: (error: unknown) => void,
): void {
  const store = useGatewayStore.getState();
  const before = notificationLevelOf(store, guildId);
  if (before === level) return;
  store.onNotificationLevel(guildId, level);
  inFlight.set(guildId, (inFlight.get(guildId) ?? 0) + 1);
  void (async () => {
    try {
      const saved = await api.put<GuildNotificationLevel>(
        `/api/v1/users/@me/guilds/${guildId}/notification-level`,
        { level },
      );
      if (inFlight.get(guildId) === 1) {
        useGatewayStore.getState().onNotificationLevel(guildId, saved.level);
      }
    } catch (error) {
      if (inFlight.get(guildId) === 1) {
        useGatewayStore.getState().onNotificationLevel(guildId, before);
      }
      onFailure(error);
    } finally {
      const left = (inFlight.get(guildId) ?? 1) - 1;
      if (left === 0) inFlight.delete(guildId);
      else inFlight.set(guildId, left);
    }
  })();
}

/** What arrives through the gateway: from another session, or the echo of a change of yours. */
export function receiveNotificationLevelUpdate(update: UserNotificationLevelUpdatePayload): void {
  if (inFlight.has(update.guildId)) return;
  useGatewayStore.getState().onNotificationLevel(update.guildId, update.level);
}
