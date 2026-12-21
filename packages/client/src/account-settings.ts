/**
 * Your account's settings (`PATCH /users/@me/settings`), shared by the web and the phone (docs/19,
 * M1-O): a change applied at once and the choices the privacy settings offer, in their order.
 *
 * A switch that waits for the server to move feels broken, and perceived performance is the
 * project's number one priority: the store has the change before the request goes out, and if the
 * API says no, it goes back.
 */
import {
  FRIEND_REQUESTS_FROM,
  readNotificationPreferences,
  type FriendRequestsFrom,
  type PresenceAudience,
  type UpdateSettingsInput,
  type UserSettingsPayload,
  type WhoCanDm,
} from '@klang/shared';
import { useMutation } from '@tanstack/react-query';

import { api } from './api.js';
import { useGatewayStore } from './gateway-store.js';

/**
 * Your settings with a change applied, at once. Notifications travel only with the keys that
 * change (the API merges them with the stored ones): here they're merged the same way.
 */
export function withSettingsChange(
  settings: UserSettingsPayload,
  patch: UpdateSettingsInput,
): UserSettingsPayload {
  const { notificationPreferences, ...rest } = patch;
  // The patch is partial but never carries `undefined` on purpose: Zod removes what's absent.
  return {
    ...settings,
    ...rest,
    ...(notificationPreferences === undefined
      ? {}
      : {
          notificationPreferences: {
            ...readNotificationPreferences(settings.notificationPreferences),
            ...notificationPreferences,
          },
        }),
  } as UserSettingsPayload;
}

/**
 * Saves a change to your account's settings, painted in the store before it goes. In a queue
 * (`scope`): two changes in a row could arrive out of order, and the last one saved would be the
 * first. If the API says no, the store goes back and `onFailure` (the client's notice) is told.
 * The web has its own, which also keeps its query cache and this machine's voice devices.
 */
export function useUpdateAccountSettings({
  onFailure,
}: { readonly onFailure?: (error: unknown) => void } = {}) {
  return useMutation({
    scope: { id: 'user-settings' },
    mutationFn: (patch: UpdateSettingsInput) =>
      api.patch<UserSettingsPayload>('/api/v1/users/@me/settings', patch),
    onMutate: (patch) => {
      const previous = useGatewayStore.getState().settings;
      if (previous) useGatewayStore.setState({ settings: withSettingsChange(previous, patch) });
      return { previous };
    },
    onError: (error, _patch, context) => {
      if (context?.previous) useGatewayStore.setState({ settings: context.previous });
      onFailure?.(error);
    },
    onSuccess: (settings) => {
      useGatewayStore.getState().onSettings(settings);
    },
  });
}

/**
 * "Who can send you direct messages" (docs/02): its three options in order, each with its key
 * under the web's `privacy.directMessages.options`.
 */
export const DIRECT_MESSAGE_CHOICES = [
  { value: 'everyone', key: 'everyone' },
  { value: 'mutual_servers', key: 'servers' },
  { value: 'friends', key: 'friends' },
] as const satisfies readonly { readonly value: WhoCanDm; readonly key: string }[];

/** "Who can see your status" (Klang 0.0.28, R6), under `privacy.presenceAudience.options`. */
export const PRESENCE_AUDIENCE_CHOICES = [
  { value: 'everyone', key: 'everyone' },
  { value: 'friends', key: 'friends' },
  { value: 'mutual_servers', key: 'servers' },
] as const satisfies readonly { readonly value: PresenceAudience; readonly key: string }[];

const FRIEND_REQUEST_KEYS = {
  everyone: 'everyone',
  friends_of_friends: 'friendsOfFriends',
  mutual_servers: 'servers',
  nobody: 'nobody',
} as const satisfies Record<FriendRequestsFrom, string>;

/** "Who can send you friend requests" (Klang 0.0.28, R1), under `privacy.friendRequests.options`. */
export const FRIEND_REQUEST_CHOICES: readonly {
  readonly value: FriendRequestsFrom;
  readonly key: (typeof FRIEND_REQUEST_KEYS)[FriendRequestsFrom];
}[] = FRIEND_REQUESTS_FROM.map((value) => ({ value, key: FRIEND_REQUEST_KEYS[value] }));
