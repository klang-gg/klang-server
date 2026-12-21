/**
 * Saving the rail's order (docs/02, `rail_position`).
 *
 * On drop it's painted at once, without waiting for the network, and the whole list is sent.
 * The API saves it and spreads it to all your sessions (`USER_GUILD_POSITIONS_UPDATE`,
 * docs/03); this one receives it too, and that's the delicate part: if you drop two in a row,
 * the first one's notice can arrive after the second has been painted, and the rail would go
 * back for an instant to how it was. That's why what arrives while something of yours is in
 * flight is ignored and, afterwards, any notice of an order of yours that isn't the last one.
 */
import { useGatewayStore } from '@klang/client/gateway-store';
import { sameOrder } from '@klang/client/sidebar-order';

import { api } from './api.js';

let inFlight = 0;
/** The orders this tab has sent, as text, and the last one. */
const sent = new Set<string>();
let last: string | null = null;

function currentOrder(): string[] {
  return useGatewayStore.getState().servers.map((server) => server.id);
}

/** Paints the new order and saves it. If the API rejects it, it goes back to the previous one. */
export function saveRailOrder(guildIds: readonly string[]): void {
  const before = currentOrder();
  if (sameOrder(before, guildIds)) return;
  const store = useGatewayStore.getState();
  store.onGuildPositions(guildIds);

  const key = guildIds.join(',');
  sent.add(key);
  last = key;
  inFlight++;
  api
    .put('/api/v1/users/@me/guild-positions', { guildIds })
    .catch(() => {
      // No network or the limit is used up: it's undone, unless there's already another one
      // behind (which is the one that counts now and carries the whole list).
      if (inFlight === 1) useGatewayStore.getState().onGuildPositions(before);
    })
    .finally(() => {
      inFlight--;
    });
}

/** What arrives through the gateway: from another session, or the echo of an order of yours. */
export function receiveRailOrder(guildIds: readonly string[]): void {
  const key = guildIds.join(',');
  if (inFlight > 0) return;
  if (sent.has(key) && key !== last) return;
  // One from another session wins from now on: this one's old echoes can no longer arrive
  // after it, and if another session goes back to an order this one sent a while ago, fine.
  if (!sent.has(key)) sent.clear();
  useGatewayStore.getState().onGuildPositions(guildIds);
}
