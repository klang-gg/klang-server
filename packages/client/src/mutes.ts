/**
 * Muting a server, a DM, a group, a channel or a category, for you (docs/03, muting; 18 October
 * 2026), as in Discord: 15 minutes, 1 hour, 8 hours, 24 hours or until you turn it back on.
 * Shared by the web and the phone (docs/19): each app says how a failure is told.
 *
 * It's painted at once, without waiting for the network, and saved in the
 * account: the API spreads it to all your sessions (`USER_MUTE_UPDATE`). This one receives it
 * too, and if you pick two things in a row, the echo of the first would arrive after having
 * painted the second: what arrives while something of yours about the same thing is in
 * flight is ignored, and when it ends the last thing the API answered wins.
 */
import type { UserMuteUpdatePayload } from '@klang/protocol';
import { untilToMillis, type MuteScope, type MuteDuration, type Mute } from '@klang/shared';

import { api } from './api.js';
import { muteUntil, useGatewayStore } from './gateway-store.js';

/** What's in flight for each muted thing, so as not to overwrite it with its own echo. */
const inFlight = new Map<string, number>();

function keyOf(scope: MuteScope, id: string): string {
  return `${scope}:${id}`;
}

function routeOf(scope: MuteScope, id: string): string {
  return scope === 'guild'
    ? `/api/v1/users/@me/guilds/${id}/mute`
    : `/api/v1/users/@me/channels/${id}/mute`;
}

/** What the app does when the API says no (the change has already gone back). */
export type MuteFailure = (error: unknown) => void;

/**
 * Requests the change with the new state already painted. If the API says no, it goes back
 * to how it was (unless there's another change behind, which is the one that counts) and
 * tells the app (`onFailure`).
 */
async function change(
  scope: MuteScope,
  id: string,
  next: number | null,
  request: () => Promise<number | null>,
  onFailure: MuteFailure,
): Promise<void> {
  const store = useGatewayStore.getState();
  const before = muteUntil(store, scope, id) ?? null;
  store.onMute(scope, id, next);
  const key = keyOf(scope, id);
  inFlight.set(key, (inFlight.get(key) ?? 0) + 1);
  try {
    const saved = await request();
    // The right time is the API's: the one here may be a few seconds off.
    if (inFlight.get(key) === 1) useGatewayStore.getState().onMute(scope, id, saved);
  } catch (error) {
    if (inFlight.get(key) === 1) useGatewayStore.getState().onMute(scope, id, before);
    onFailure(error);
  } finally {
    const left = (inFlight.get(key) ?? 1) - 1;
    if (left === 0) inFlight.delete(key);
    else inFlight.set(key, left);
  }
}

/** Mutes something for `durationSeconds` (null: until you turn it back on). */
export function mute(
  scope: MuteScope,
  id: string,
  durationSeconds: MuteDuration | null,
  onFailure: MuteFailure,
): void {
  const until =
    durationSeconds === null ? Number.POSITIVE_INFINITY : Date.now() + durationSeconds * 1000;
  void change(
    scope,
    id,
    until,
    async () => {
      const mute = await api.put<Mute>(routeOf(scope, id), { durationSeconds });
      return untilToMillis(mute.until);
    },
    onFailure,
  );
}

/** Removes the mute. */
export function unmute(scope: MuteScope, id: string, onFailure: MuteFailure): void {
  void change(
    scope,
    id,
    null,
    async () => {
      await api.delete(routeOf(scope, id));
      return null;
    },
    onFailure,
  );
}

/** What arrives through the gateway: from another session, or the echo of a change of yours. */
export function receiveMuteUpdate(update: UserMuteUpdatePayload): void {
  if (inFlight.has(keyOf(update.scope, update.id))) return;
  useGatewayStore
    .getState()
    .onMute(update.scope, update.id, update.muted ? untilToMillis(update.until) : null);
}
