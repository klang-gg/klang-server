/**
 * Your own status, shared by the web's card and the phone's (docs/19, M1-L): online, idle, do not
 * disturb or invisible, which goes through the gateway (op 3, `GatewayClient.setOwnStatus`), and
 * the custom status (Klang 0.0.28, P1), which is saved to your account (`PATCH /users/@me`).
 * The forms and their texts are each client's.
 */
import {
  CUSTOM_STATUS_TEXT_MAX_LENGTH,
  type CustomStatus,
  type CustomStatusEmoji,
  type CustomStatusExpiry,
  type PresenceStatus,
  type PublicUser,
  type UpdateMyUserInput,
  type UserStatus,
} from '@klang/shared';
import { useMutation } from '@tanstack/react-query';

import { api } from './api.js';
import type { PickedEmoji } from './emojis.js';
import { useGatewayStore } from './gateway-store.js';

/**
 * The statuses you can pick, in the order they're offered. "Do not disturb" and "invisible" carry
 * a line that explains what they do (`card.explanation.<value>` in the web's `people`).
 */
export const OWN_STATUS_CHOICES: readonly {
  readonly value: UserStatus;
  readonly explained: boolean;
}[] = [
  { value: 'online', explained: false },
  { value: 'idle', explained: false },
  { value: 'dnd', explained: true },
  { value: 'invisible', explained: true },
];

/**
 * Your status is the one you picked, not the one the others see: invisible isn't "offline" for
 * whoever uses it, and before the gateway says anything you're online.
 */
export function chosenStatus(status: PresenceStatus): UserStatus {
  return status === 'offline' ? 'online' : status;
}

/** When a custom status being edited clears, to start with: as it was set, or "today". */
export function initialExpiry(current: CustomStatus | null): CustomStatusExpiry {
  return current?.expiresAt === null ? 'never' : 'today';
}

/** A status's emoji from the picker's: the character, or a server's (animated only if it is). */
export function statusEmojiOf(picked: PickedEmoji): CustomStatusEmoji {
  return picked.kind === 'unicode'
    ? { name: picked.emoji }
    : { id: picked.id, name: picked.name, ...(picked.animated ? { animated: true } : {}) };
}

/** What's typed as a status: one line (a pasted line break becomes a space), up to the limit. */
export function statusLine(text: string): string {
  return text.replace(/[\r\n]+/g, ' ').slice(0, CUSTOM_STATUS_TEXT_MAX_LENGTH);
}

/** The person's time zone, for "today" (it ends at their midnight, not the server's). */
export function localTimeZone(): string | undefined {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone;
  } catch {
    return undefined;
  }
}

/**
 * What's sent to set a custom status, or null if there's nothing to set (no text and no emoji):
 * the text trimmed (empty is none), the emoji and when it clears; with "today", the time zone.
 */
export function customStatusInput({
  text,
  emoji,
  expiry,
  timeZone,
}: {
  readonly text: string;
  readonly emoji: CustomStatusEmoji | null;
  readonly expiry: CustomStatusExpiry;
  readonly timeZone: string | undefined;
}): NonNullable<UpdateMyUserInput['customStatus']> | null {
  const trimmed = text.trim();
  if (trimmed === '' && emoji === null) return null;
  return {
    text: trimmed === '' ? null : trimmed,
    emoji,
    expiresIn: expiry,
    ...(expiry === 'today' ? { timeZone } : {}),
  };
}

/**
 * Sets or removes (null) your custom status, and paints it at once: the `USER_UPDATE` arrives
 * through the gateway in a moment, and this device doesn't wait for it. `onSaved` is the client's
 * own (the web keeps its copy of you in its query cache), before the store's.
 */
export function useSetCustomStatus(onSaved?: (user: PublicUser) => void) {
  return useMutation({
    mutationFn: (customStatus: UpdateMyUserInput['customStatus']) =>
      api.patch<PublicUser>('/api/v1/users/@me', { customStatus }),
    onSuccess: (user) => {
      onSaved?.(user);
      useGatewayStore.getState().onUserUpdate(user);
    },
  });
}
