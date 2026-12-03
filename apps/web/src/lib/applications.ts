/**
 * Applications and bots in the web (Klang 0.0.25; docs/07, "La Klang 0.0.25", points 1, 2 and
 * 5; the contract in @klang/shared, applications.ts): the developer portal, installing a bot
 * (`/oauth2/authorize`) and a server's bots in Settings › Integrations.
 *
 * Everything goes through `/api/v1` with the session, like the rest of the app. The token is
 * never kept: it lives only in the screen that shows it, once.
 */
import {
  DEVELOPER_TERMS_VERSION,
  ErrorCode,
  INTERACTIONS_URL_CHECKS,
  type Application,
  type ApplicationVerification,
  type AuthorizeInfo,
  type BotBetaRequest,
  type CreateBotBetaRequestInput,
  type CreatedApplication,
  type DeveloperStatus,
  type CommandPermission,
  type GuildApplicationCommands,
  type GuildBot,
  type InteractionsUrlCheck,
  type PublicApplication,
  type ResetApplicationTokenInput,
  type UpdateApplicationInput,
  type VerificationRequestBody,
} from '@klang/shared';
import { useMutation, useQuery, useQueryClient, type QueryClient } from '@tanstack/react-query';
import { create } from 'zustand';

import { api } from './api.js';
import { uploadApplicationIcon } from './avatar.js';

/** Where the bot docs live (docs.klang.gg, in English, public since 0.0.25: N6). */
export const BOT_DOCS_URL = 'https://docs.klang.gg/bots/';
/** The developer terms (U13 publishes the page; linked from here already). */
export const DEVELOPER_TERMS_PATH = '/legal/developers';

export const developerStatusKey = ['developer'] as const;
export const applicationsKey = ['applications'] as const;
export const applicationKey = (id: string) => ['applications', id] as const;
export const verificationKey = (id: string) => ['applications', id, 'verification'] as const;
export const guildBotsKey = (guildId: string) => ['guild-bots', guildId] as const;
export const guildBotCommandsKey = (guildId: string, applicationId?: string) =>
  applicationId === undefined
    ? (['guild-bot-commands', guildId] as const)
    : (['guild-bot-commands', guildId, applicationId] as const);
export const authorizeKey = (query: string) => ['authorize', query] as const;

/**
 * Whether this account is in the closed beta (Settings › Developers shows the portal's way in, or
 * how to ask to join), the terms it accepted and how many applications it has. Outside the beta it still answers, with
 * `developer: false`. Guests aren't asked: they can't create applications (docs/12, 11.4).
 */
/**
 * What Settings › Developers and the portal's gate show (0.0.31): with bots off here (a self
 * install's default), one sentence and nothing else, without asking the status; a guest, the
 * closed screen; otherwise the portal for the beta (or everyone, in a self install without it),
 * the closed screen for the rest, or the request on its way.
 */
export type DevelopersView = 'off' | 'portal' | 'closed' | 'error' | 'loading';

export function developersView(
  botsOn: boolean,
  guest: boolean,
  status: { readonly data?: DeveloperStatus | undefined; readonly error?: unknown },
): DevelopersView {
  if (!botsOn) return 'off';
  if (status.data?.developer === true) return 'portal';
  if (guest || status.data?.developer === false) return 'closed';
  if (status.error) return 'error';
  return 'loading';
}

export function useDeveloperStatus(enabled = true) {
  return useQuery({
    queryKey: developerStatusKey,
    queryFn: () => api.get<DeveloperStatus>('/api/v1/users/@me/developer'),
    enabled,
    // It changes when the staff adds you, which is rare: once per session is enough, and the
    // portal asks again when it opens.
    staleTime: 5 * 60_000,
  });
}

/**
 * Asking to join the beta (U15): the answer is the request, which goes straight into the status
 * the closed screen reads (it turns into "sent · pending" without asking again).
 */
export function useRequestBetaAccess() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (input: CreateBotBetaRequestInput) =>
      api.post<BotBetaRequest>('/api/v1/users/@me/developer/requests', input),
    onSuccess: (request) => {
      queryClient.setQueryData<DeveloperStatus>(developerStatusKey, (status) =>
        status === undefined ? status : { ...status, request },
      );
    },
  });
}

export function useApplications(enabled = true) {
  return useQuery({
    queryKey: applicationsKey,
    queryFn: () => api.get<Application[]>('/api/v1/applications'),
    enabled,
  });
}

export function useApplication(id: string, enabled = true) {
  return useQuery({
    queryKey: applicationKey(id),
    queryFn: () => api.get<Application>(`/api/v1/applications/${id}`),
    enabled,
  });
}

/** Puts a fresh copy of an application in the list and in its own query. */
function store(queryClient: QueryClient, application: Application): void {
  queryClient.setQueryData(applicationKey(application.id), application);
  queryClient.setQueryData<Application[]>(applicationsKey, (list) =>
    list === undefined
      ? list
      : list.some((a) => a.id === application.id)
        ? list.map((a) => (a.id === application.id ? application : a))
        : [...list, application],
  );
}

/**
 * Creating one. The first time it also accepts the developer terms, with the version the screen
 * showed (`acceptTermsVersion`). The answer carries the token, once: the screen keeps it in its
 * state and nowhere else.
 */
export function useCreateApplication() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (input: { readonly name: string; readonly acceptTerms: boolean }) =>
      api.post<CreatedApplication>('/api/v1/applications', {
        name: input.name.trim(),
        ...(input.acceptTerms ? { acceptTermsVersion: DEVELOPER_TERMS_VERSION } : {}),
      }),
    onSuccess: (created) => {
      store(queryClient, created.application);
      void queryClient.invalidateQueries({ queryKey: developerStatusKey });
    },
  });
}

export function useUpdateApplication(id: string) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (changes: UpdateApplicationInput) =>
      api.patch<Application>(`/api/v1/applications/${id}`, changes),
    onSuccess: (application) => {
      store(queryClient, application);
    },
  });
}

/**
 * Saving the interactions URL (0.0.26, U5), or clearing it with `null`. The API checks it before
 * saving (a signed PING and a badly signed one): it can take a few seconds.
 */
export function useSetInteractionsEndpoint(id: string) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (url: string | null) =>
      api.put<Application>(`/api/v1/applications/${id}/interactions-endpoint`, { url }),
    onSuccess: (application) => {
      store(queryClient, application);
    },
  });
}

/**
 * Which part of the URL's check failed, and what the bot answered, from the API's error; `null`
 * if the error is another one.
 */
export function interactionsUrlFailure(
  error: unknown,
): { readonly check: InteractionsUrlCheck; readonly status: number | null } | null {
  if (
    typeof error !== 'object' ||
    error === null ||
    (error as { code?: unknown }).code !== ErrorCode.INTERACTIONS_URL_INVALID
  ) {
    return null;
  }
  const details = (error as { details?: unknown }).details;
  if (typeof details !== 'object' || details === null) return null;
  const { check, status } = details as { check?: unknown; status?: unknown };
  if (!INTERACTIONS_URL_CHECKS.includes(check as InteractionsUrlCheck)) return null;
  return {
    check: check as InteractionsUrlCheck,
    status: typeof status === 'number' ? status : null,
  };
}

export function useApplicationIcon(id: string) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (file: File) => uploadApplicationIcon(id, file),
    onSuccess: (application) => {
      store(queryClient, application);
    },
  });
}

/** Resetting the token: the password (and the 2FA code); the new one comes back once. */
export function useResetToken(id: string) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (input: ResetApplicationTokenInput) =>
      api.post<CreatedApplication>(`/api/v1/applications/${id}/bot/reset-token`, input),
    onSuccess: (created) => {
      store(queryClient, created.application);
    },
  });
}

/** Deleting it, typing its name (`DELETE` with the name in the body). */
export function useDeleteApplication(id: string) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (name: string) => api.delete(`/api/v1/applications/${id}`, { name }),
    onSuccess: () => {
      queryClient.removeQueries({ queryKey: applicationKey(id) });
      queryClient.setQueryData<Application[]>(applicationsKey, (list) =>
        list?.filter((a) => a.id !== id),
      );
      void queryClient.invalidateQueries({ queryKey: developerStatusKey });
    },
  });
}

// --- The verification (Klang 0.0.28, D.10) ---

/** Where the request stands and what's missing before asking (only the owner). */
export function useVerification(id: string, enabled = true) {
  return useQuery({
    queryKey: verificationKey(id),
    queryFn: () => api.get<ApplicationVerification>(`/api/v1/applications/${id}/verification`),
    enabled,
  });
}

/**
 * Asking for it: the answer is the new state, which goes straight into its query; the
 * application's `verificationStatus` follows.
 */
export function useRequestVerification(id: string) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (request: VerificationRequestBody) =>
      api.post<ApplicationVerification>(`/api/v1/applications/${id}/verification`, request),
    onSuccess: (state) => {
      queryClient.setQueryData(verificationKey(id), state);
      queryClient.setQueryData<Application>(applicationKey(id), (application) =>
        application === undefined
          ? application
          : { ...application, verificationStatus: state.status },
      );
    },
  });
}

/** Accepting the developer terms on their own (before the first application). */
export function useAcceptDeveloperTerms() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: () =>
      api.put<DeveloperStatus>('/api/v1/users/@me/developer/terms', {
        version: DEVELOPER_TERMS_VERSION,
      }),
    onSuccess: (status) => {
      queryClient.setQueryData(developerStatusKey, status);
    },
  });
}

// --- Installing: /oauth2/authorize ---

/**
 * What the install screen needs, in one trip: the bot, what it asks for and your servers where
 * you have `MANAGE_GUILD`. The link's query goes through as it came (Discord's parameters).
 */
export function useAuthorizeInfo(query: string, enabled = true) {
  return useQuery({
    queryKey: authorizeKey(query),
    queryFn: () => api.get<AuthorizeInfo>(`/api/v1/oauth2/authorize?${query}`),
    enabled,
    retry: false,
  });
}

export function useInstallBot() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (input: {
      readonly clientId: string;
      readonly guildId: string;
      readonly permissions: string;
      readonly scope?: string;
    }) => api.post<GuildBot>('/api/v1/oauth2/authorize', input),
    onSuccess: (_bot, input) => {
      void queryClient.invalidateQueries({ queryKey: guildBotsKey(input.guildId) });
    },
  });
}

// --- A server's bots: Settings › Integrations › Bots ---

export function useGuildBots(guildId: string, enabled = true) {
  return useQuery({
    queryKey: guildBotsKey(guildId),
    queryFn: () => api.get<GuildBot[]>(`/api/v1/guilds/${guildId}/bots`),
    enabled,
  });
}

/** Removing one: it leaves with its managed role. The row goes at once. */
export function useRemoveBot(guildId: string) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (applicationId: string) =>
      api.delete(`/api/v1/guilds/${guildId}/bots/${applicationId}`),
    onSuccess: (_result, applicationId) => {
      queryClient.setQueryData<GuildBot[]>(guildBotsKey(guildId), (list) =>
        list?.filter((bot) => bot.applicationId !== applicationId),
      );
    },
  });
}

// --- A bot's commands: Settings › Integrations › a bot › Commands (0.0.26, U8) ---

/** Its commands in this server and who can use each one, in your language. */
export function useGuildBotCommands(guildId: string, applicationId: string) {
  return useQuery({
    queryKey: guildBotCommandsKey(guildId, applicationId),
    queryFn: () =>
      api.get<GuildApplicationCommands>(
        `/api/v1/guilds/${guildId}/applications/${applicationId}/commands`,
      ),
  });
}

/**
 * Saving who can use a command (or, with the application's id, all of them): the whole list, as
 * the API takes it. The list shows it with the answer; everyone in the server hears
 * `APPLICATION_COMMANDS_UPDATE`.
 */
export function useSaveCommandPermissions(guildId: string, applicationId: string) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (input: { commandId: string; permissions: readonly CommandPermission[] }) =>
      api.put<{ commandId: string; entries: CommandPermission[] }>(
        `/api/v1/guilds/${guildId}/applications/${applicationId}/commands/${input.commandId}/permissions`,
        { permissions: input.permissions },
      ),
    onSuccess: ({ commandId, entries }) => {
      queryClient.setQueryData<GuildApplicationCommands>(
        guildBotCommandsKey(guildId, applicationId),
        (data) =>
          data === undefined
            ? data
            : {
                ...data,
                permissions: [
                  ...data.permissions.filter((item) => item.commandId !== commandId),
                  ...(entries.length === 0 ? [] : [{ commandId, entries }]),
                ],
              },
      );
    },
  });
}

/**
 * Who can use a server's commands changed somewhere (`APPLICATION_COMMANDS_UPDATE`): an open
 * Integrations › Commands asks again; a closed one, when it opens.
 */
export function onGuildBotCommandsChanged(queryClient: QueryClient, guildId: string): void {
  void queryClient.invalidateQueries({ queryKey: guildBotCommandsKey(guildId) });
}

/**
 * A bot joining or leaving one of your servers (`GUILD_MEMBER_ADD`/`REMOVE`, docs/03): its list
 * in Integrations is asked for again if it's open; if not, when it opens.
 */
export function onServerBotsChanged(queryClient: QueryClient, guildId: string): void {
  void queryClient.invalidateQueries({ queryKey: guildBotsKey(guildId) });
}

// --- The token, shown once ---

/**
 * The token that has just been created or reset, for the screen that shows it once. Only in
 * memory: never in storage, never in a query's cache; leaving the portal or "I've saved it"
 * forgets it, and after that only when it was created and last used are seen.
 */
export const useRevealedToken = create<{
  readonly revealed: { readonly applicationId: string; readonly token: string } | null;
}>(() => ({ revealed: null }));

export function revealToken(applicationId: string, token: string): void {
  useRevealedToken.setState({ revealed: { applicationId, token } });
}

export function forgetToken(): void {
  useRevealedToken.setState({ revealed: null });
}

/**
 * What a bot's profile shows of its application: its description (docs/07, point 5). Only for a
 * bot, and once per bot: it doesn't change while the profile is open.
 */
export function useBotApplication(userId: string, enabled: boolean) {
  return useQuery({
    queryKey: ['bot-application', userId] as const,
    queryFn: () => api.get<PublicApplication>(`/api/v1/users/${userId}/application`),
    enabled,
    staleTime: 10 * 60_000,
    retry: false,
  });
}

/**
 * What the closed beta's screen offers (U15), worked out from who you are and your latest
 * request: a guest or an unconfirmed email can't ask (and it says why); a pending request shows
 * as sent; a rejection waits until its `retryAt`; anything else (never asked, the 30 days gone
 * by, or approved and later taken off the list) can ask.
 */
export type BetaRequestState =
  | { readonly kind: 'guest' }
  | { readonly kind: 'unverified' }
  | { readonly kind: 'canAsk' }
  | { readonly kind: 'pending'; readonly request: BotBetaRequest }
  | { readonly kind: 'rejected'; readonly request: BotBetaRequest; readonly retryAt: string };

export function betaRequestState(
  me: { readonly isAnonymous: boolean; readonly emailVerified?: boolean } | null | undefined,
  request: BotBetaRequest | null | undefined,
  now: number = Date.now(),
): BetaRequestState {
  if (!me || me.isAnonymous) return { kind: 'guest' };
  if (request?.status === 'pending') return { kind: 'pending', request };
  if (
    request?.status === 'rejected' &&
    request.retryAt !== null &&
    Date.parse(request.retryAt) > now
  ) {
    return { kind: 'rejected', request, retryAt: request.retryAt };
  }
  if (me.emailVerified !== true) return { kind: 'unverified' };
  return { kind: 'canAsk' };
}
