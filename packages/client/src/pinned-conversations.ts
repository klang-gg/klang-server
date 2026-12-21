/**
 * Pinning a DM or a group at the top of the list, for you (docs/03, pinned conversations;
 * 19 October 2026), as in Telegram or WhatsApp. Shared by the web and the phone (docs/19): each
 * app says how a failure is told.
 *
 * It's painted at once, without waiting for the network, and saved in the
 * account: the API spreads it to all your sessions (`USER_CONVERSATION_PIN_UPDATE`). What
 * arrives while a change of yours on the same conversation is in flight is ignored (if you
 * pin and unpin in a row, the echo of the first would arrive after painting the second), and
 * when it ends the last thing the API answered wins, as with mutes (mutes.ts).
 */
import type { UserConversationPinUpdatePayload } from '@klang/protocol';
import { PINNED_CONVERSATIONS_LIMIT, type PinnedConversation } from '@klang/shared';

import { api } from './api.js';
import { pinnedCount, useGatewayStore } from './gateway-store.js';

/** What's in flight for each conversation, so as not to overwrite it with its own echo. */
const inFlight = new Map<string, number>();

const routeOf = (guildId: string) => `/api/v1/users/@me/guilds/${guildId}/pin`;

/** How each app tells what went wrong (the change has already gone back). */
export interface PinFailures {
  /** The cap is reached: nothing was tried (the API's `CONVERSATION_PINS_LIMIT_REACHED`). */
  readonly onLimit: () => void;
  /** The API said no. */
  readonly onFailure: (error: unknown) => void;
}

/**
 * Requests the change with the new state already painted. If the API says no, it goes back
 * to how it was (unless there's another change behind, which is the one that counts) and
 * tells the app.
 */
async function change(
  guildId: string,
  next: number | null,
  onFailure: (error: unknown) => void,
  request: () => Promise<number | null>,
): Promise<void> {
  const store = useGatewayStore.getState();
  const before = store.pinnedConversations[guildId] ?? null;
  store.onConversationPin(guildId, next);
  inFlight.set(guildId, (inFlight.get(guildId) ?? 0) + 1);
  try {
    const saved = await request();
    // The right date is the API's: if it was already pinned in another session, it keeps its own.
    if (inFlight.get(guildId) === 1) {
      useGatewayStore.getState().onConversationPin(guildId, saved);
    }
  } catch (error) {
    if (inFlight.get(guildId) === 1) {
      useGatewayStore.getState().onConversationPin(guildId, before);
    }
    onFailure(error);
  } finally {
    const left = (inFlight.get(guildId) ?? 1) - 1;
    if (left === 0) inFlight.delete(guildId);
    else inFlight.set(guildId, left);
  }
}

/**
 * Pins the conversation at the top of the list. With the cap reached it doesn't even try: the
 * app says so with the same text the API would give, without the row going up and back down.
 */
export function pinConversation(guildId: string, { onLimit, onFailure }: PinFailures): void {
  const state = useGatewayStore.getState();
  if (guildId in state.pinnedConversations) return;
  if (pinnedCount(state) >= PINNED_CONVERSATIONS_LIMIT) {
    onLimit();
    return;
  }
  void change(guildId, Date.now(), onFailure, async () => {
    const pinned = await api.put<PinnedConversation>(routeOf(guildId));
    return Date.parse(pinned.pinnedAt);
  });
}

/** Unpins it: it goes back to its place by activity. */
export function unpinConversation(guildId: string, onFailure: (error: unknown) => void): void {
  void change(guildId, null, onFailure, async () => {
    await api.delete(routeOf(guildId));
    return null;
  });
}

/** What arrives through the gateway: from another session, or the echo of a change of yours. */
export function receiveConversationPin(update: UserConversationPinUpdatePayload): void {
  if (inFlight.has(update.guildId)) return;
  useGatewayStore
    .getState()
    .onConversationPin(
      update.guildId,
      update.pinnedAt === null ? null : Date.parse(update.pinnedAt),
    );
}
