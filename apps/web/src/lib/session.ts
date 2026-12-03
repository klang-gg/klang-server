/**
 * The signed-in user's state.
 *
 * It lives in TanStack Query and not in Zustand on purpose: it's server state, not real-time
 * state. Zustand comes in Phase 2, with the gateway, which is where real-time state lives.
 */
import {
  ErrorCode,
  readNotificationPreferences,
  type PublicUser,
  type UpdateMyUserInput,
  type UpdateSettingsInput,
  type UserSettingsPayload,
} from '@klang/shared';
import { queryOptions, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useCallback } from 'react';

import { ApiRequestError, api } from './api.js';
import { useGatewayStore } from './gateway-store.js';
import { queryClient as appQueryClient } from './query-client.js';
import {
  VOICE_DEVICES_KEY,
  saveVoiceDevices,
  withMachineVoiceDevices,
  type VoiceDevices,
} from './voice-devices.js';

/**
 * The user's shape and the settings' come from `@klang/shared`: they're the same ones the API
 * returns and the ones that travel through the gateway, and with two definitions they'd end
 * up diverging.
 */
export type CurrentUser = PublicUser;
export type UserSettings = UserSettingsPayload;

export const currentUserKey = ['users', '@me'] as const;
export const settingsKey = ['users', '@me', 'settings'] as const;
/**
 * The Better Auth session, where it comes from whether you have two-factor authentication on
 * (`useTwoFactor`). Your `USER_UPDATE` marks it as stale: turning it on or off in another
 * session shows in Settings › Security without reloading.
 */
export const authSessionKey = ['auth', 'session'] as const;

/**
 * How many times a failed startup query repeats by itself, and with what wait.
 *
 * Three attempts in about three seconds and that's it: what isn't fixed in that time isn't
 * fixed by insisting, and whoever opens the app deserves to know what's going on (the
 * routes/layout.tsx screen, with its "Try again"). What's an answer and not a failure isn't
 * repeated: a sanction or a requested deletion have their screen, and an answer that isn't a
 * user isn't going to change by asking again.
 */
export const STARTUP_RETRIES = 2;

export function retryStartup(failures: number, error: unknown): boolean {
  if (failures >= STARTUP_RETRIES) return false;
  if (!(error instanceof ApiRequestError)) return false;
  return (
    error.code !== ErrorCode.ACCOUNT_SANCTIONED && error.code !== ErrorCode.ACCOUNT_PENDING_DELETION
  );
}

/** 1 s and then 2 s: just enough to get over a momentary outage without making anyone wait. */
export function startupRetryDelay(attempt: number): number {
  return 1_000 * 2 ** attempt;
}

/**
 * The answer looks like a user. It isn't the full validation (`publicUserSchema`): the web and
 * the API are deployed separately, and a new field in one of them can't leave anyone out. It's
 * just enough not to take as a session what something in front of the API (a proxy, a captive
 * portal) answers with a 200.
 */
export function looksLikeUser(value: unknown): value is CurrentUser {
  if (typeof value !== 'object' || value === null) return false;
  const { id, username } = value as { id?: unknown; username?: unknown };
  return typeof id === 'string' && typeof username === 'string';
}

/** What's thrown when `/users/@me` answers 200 with something that isn't a user. */
export class UnexpectedResponse extends Error {
  constructor() {
    super('The /users/@me response is not a user.');
    this.name = 'UnexpectedResponse';
  }
}

/**
 * Who you are. The options are separate from the hook because the startup also uses them
 * (lib/first-screen.ts) to request it before the first render.
 *
 * `retryOnMount: false` is what prevents the loop. With the query in error and without data,
 * any component that used it requested it again on mount; when requested it goes to
 * `pending`, the shell stops painting its inside while it doesn't know who you are, on failure
 * it mounts it again, and round again: hundreds of requests per second and a black screen.
 * Now a failure stays a failure until someone clicks "Try again" (routes/layout.tsx).
 */
export const currentUserQueryOptions = queryOptions({
  queryKey: currentUserKey,
  queryFn: async (): Promise<CurrentUser | null> => {
    let user: unknown;
    try {
      user = await api.get<unknown>('/api/v1/users/@me');
    } catch (error) {
      // No session isn't a failure: it's the normal state of someone who hasn't signed in yet.
      if (error instanceof ApiRequestError && error.status === 401) return null;
      throw error;
    }
    if (!looksLikeUser(user)) throw new UnexpectedResponse();
    return user;
  },
  retry: retryStartup,
  retryDelay: startupRetryDelay,
  retryOnMount: false,
});

export function useCurrentUser() {
  return useQuery(currentUserQueryOptions);
}

export function useSettings(enabled: boolean) {
  return useQuery({
    queryKey: settingsKey,
    // The devices and the talk key, this machine's (voice-devices.ts).
    queryFn: async () =>
      withMachineVoiceDevices(await api.get<UserSettings>('/api/v1/users/@me/settings')),
    enabled,
    // Like the user's: few attempts and, if they fail, the app goes on with the usual ones
    // (routes/layout.tsx). A component that mounts doesn't request it again.
    retry: retryStartup,
    retryDelay: startupRetryDelay,
    retryOnMount: false,
  });
}

/**
 * Settings are painted instantly and reconciled afterwards.
 *
 * A switch that waits for the server to move feels broken, and perceived performance is the
 * project's number one priority. If the request fails, it goes back to the previous value.
 */
/**
 * Your settings with a change applied, at once. Notifications travel only with the keys that
 * change (the API merges them with the stored ones): here they're merged the same way.
 */
export function withSettingsChange(
  settings: UserSettings,
  patch: UpdateSettingsInput,
): UserSettings {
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
  } as UserSettings;
}

/**
 * What's saved in the account. The microphone, the speakers and the talk key aren't: they're
 * this machine's (`useSaveVoiceDevices`, voice-devices.ts), and since 0.0.30 this web never
 * writes them to the account (the API still accepts them, for older clients).
 */
export type AccountSettingsChange = Omit<UpdateSettingsInput, keyof VoiceDevices>;

export function useUpdateSettings() {
  const queryClient = useQueryClient();

  return useMutation({
    // In a queue: two changes in a row (two arrows on a slider) went out at the same time and
    // could arrive out of order, and the last one to be saved (and painted) was the first.
    // With the same `scope`, each one waits for the previous one; the optimistic part is still
    // instant, because `onMutate` runs before waiting for its turn.
    scope: { id: 'user-settings' },
    mutationFn: (patch: AccountSettingsChange) =>
      api.patch<UserSettings>('/api/v1/users/@me/settings', patch),

    onMutate: async (patch) => {
      // The optimistic value is written **before** any await. If `cancelQueries` is awaited,
      // React gets to repaint the old value and the control makes a visible jump: it's
      // checked, unchecked and checked again.
      const previous = queryClient.getQueryData<UserSettings>(settingsKey);
      if (previous) queryClient.setQueryData(settingsKey, withSettingsChange(previous, patch));
      // Voice reads the settings from the gateway store (device, push to talk).
      useGatewayStore.setState((state) => ({
        settings: state.settings ? withSettingsChange(state.settings, patch) : state.settings,
      }));

      await queryClient.cancelQueries({ queryKey: settingsKey });
      return { previous };
    },

    onError: (_error, _patch, context) => {
      // With this machine's devices as they are now: one may have been chosen meanwhile.
      if (context?.previous) {
        queryClient.setQueryData(settingsKey, withMachineVoiceDevices(context.previous));
      }
    },

    onSuccess: (answer) => {
      // The answer carries the account's devices: this machine's go in their place.
      const settings = withMachineVoiceDevices(answer);
      queryClient.setQueryData(settingsKey, settings);
      useGatewayStore.setState({ settings });
    },
  });
}

/**
 * Saves the microphone, the speakers or the talk key on this machine (voice-devices.ts), and
 * applies it at once where voice and Settings read it. No request: nothing to wait for or undo.
 */
export function useSaveVoiceDevices(): (change: Partial<VoiceDevices>) => void {
  const queryClient = useQueryClient();
  return useCallback(
    (change: Partial<VoiceDevices>) => {
      const devices = saveVoiceDevices(change);
      queryClient.setQueryData<UserSettings>(settingsKey, (settings) =>
        settings ? { ...settings, ...devices } : settings,
      );
      useGatewayStore.setState((state) => ({
        settings: state.settings ? { ...state.settings, ...devices } : null,
      }));
    },
    [queryClient],
  );
}

/** This machine's devices in the settings, wherever they're read. */
function applyMachineVoiceDevices(): void {
  appQueryClient.setQueryData<UserSettings>(settingsKey, (settings) =>
    settings ? withMachineVoiceDevices(settings) : settings,
  );
  useGatewayStore.setState((state) => ({
    settings: state.settings ? withMachineVoiceDevices(state.settings) : null,
  }));
}

// Another tab of this browser changed them: this one follows, what sounds and Settings.
if (typeof window !== 'undefined') {
  window.addEventListener('storage', (event) => {
    if (event.key === VOICE_DEVICES_KEY) applyMachineVoiceDevices();
  });
}

export function useUpdateProfile() {
  const queryClient = useQueryClient();

  return useMutation({
    mutationFn: (patch: Omit<UpdateMyUserInput, 'customStatus'>) =>
      api.patch<CurrentUser>('/api/v1/users/@me', patch),
    onSuccess: (user) => {
      queryClient.setQueryData(currentUserKey, user);
    },
  });
}
