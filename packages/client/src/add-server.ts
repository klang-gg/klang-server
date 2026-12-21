/**
 * Having a new server: creating one or joining one with an invite (docs/00), shared by the web's
 * "Create your server" dialog and the phone's "Add a server" sheet (docs/19, M1-P).
 *
 * Nothing here changes the rail by itself: the API sends `GUILD_CREATE` to all your sessions.
 * The phone, which opens the server as soon as the answer arrives, puts it in the store first
 * if the event hasn't come yet (`addServerIfMissing`): the answer is the same view.
 */
import { ErrorCode, MAX_SERVERS_PER_USER, type Server, type ServerTemplate } from '@klang/shared';
import { useMutation, useQueryClient } from '@tanstack/react-query';

import { ApiRequestError, api } from './api.js';
import { useGatewayStore } from './gateway-store.js';

/** An invite's code, whether it's pasted as a code or as a whole link. */
export function inviteCodeOf(text: string): string {
  const trimmed = text.trim().replace(/\/+$/, '');
  return trimmed.split('/').at(-1) ?? trimmed;
}

export interface CreateServerInput {
  readonly name: string;
  readonly template: ServerTemplate;
  /** The template's channels are created in this language (the one the form shows them in). */
  readonly locale: string;
}

/** `POST /guilds`: the new server's view, the same `GUILD_CREATE` brings. */
export function createServer(input: CreateServerInput): Promise<Server> {
  return api.post<Server>('/api/v1/guilds', input);
}

/** `createServer` with the mutation's state (pending, the error), for a form. */
export function useCreateServer() {
  return useMutation({ mutationFn: createServer });
}

/** `POST /invites/:code`: joining (or the server's view, if you're already in it). */
export function joinWithInvite(code: string): Promise<Server> {
  return api.post<Server>(`/api/v1/invites/${code}`);
}

export function useJoinServer() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: joinWithInvite,
    onSuccess: (_server, code) => {
      // The cards of that invite count one more (and the person who just joined).
      void queryClient.invalidateQueries({ queryKey: ['invites', code] });
    },
  });
}

/**
 * The server just created or joined, in the rail now if its `GUILD_CREATE` hasn't arrived yet
 * (with many channels it can take a bit longer than the answer). When it comes, it replaces this
 * one whole, as always.
 */
export function addServerIfMissing(server: Server): void {
  const state = useGatewayStore.getState();
  if (!state.servers.some((s) => s.id === server.id)) state.onGuildCreate(server);
}

/** Why a server couldn't be created; each app says it in its own words (`servers`, `errors.*`). */
export type CreateServerFailure =
  | { readonly kind: 'dailyLimitHours'; readonly count: number }
  | { readonly kind: 'dailyLimitMinutes'; readonly count: number }
  | { readonly kind: 'tooManyServers'; readonly max: number }
  /** Offline: the error's own text says so. */
  | { readonly kind: 'asSaid'; readonly message: string }
  | { readonly kind: 'other' };

export function createServerFailure(error: unknown): CreateServerFailure {
  if (error instanceof ApiRequestError) {
    if (error.code === ErrorCode.RATE_LIMITED) {
      const { retryAfterSeconds } = (error.details ?? {}) as { retryAfterSeconds?: number };
      // How long is left, said as one would say it: "in 3 hours", "in 20 minutes".
      const seconds = retryAfterSeconds ?? 24 * 3600;
      return seconds >= 3600
        ? { kind: 'dailyLimitHours', count: Math.ceil(seconds / 3600) }
        : { kind: 'dailyLimitMinutes', count: Math.max(1, Math.ceil(seconds / 60)) };
    }
    if (error.code === ErrorCode.PLAN_LIMIT_REACHED) {
      return { kind: 'tooManyServers', max: MAX_SERVERS_PER_USER };
    }
    if (error.status === 0) return { kind: 'asSaid', message: error.message };
  }
  return { kind: 'other' };
}

/** Why an invite couldn't be used. `invalid` is the catch-all: expired, used up or mistyped. */
export type JoinServerFailure =
  | { readonly kind: 'tooManyServers'; readonly max: number }
  | { readonly kind: 'banned' }
  | { readonly kind: 'tooManyAttempts' }
  /** The joins' pause and the account's age (docs/02): the error's text already says when. */
  | { readonly kind: 'asSaid'; readonly message: string }
  | { readonly kind: 'invalid' };

export function joinServerFailure(error: unknown): JoinServerFailure {
  if (error instanceof ApiRequestError) {
    if (error.code === ErrorCode.PLAN_LIMIT_REACHED) {
      return { kind: 'tooManyServers', max: MAX_SERVERS_PER_USER };
    }
    if (error.code === ErrorCode.MISSING_ACCESS) return { kind: 'banned' };
    if (error.code === ErrorCode.RATE_LIMITED) return { kind: 'tooManyAttempts' };
    if (
      error.code === ErrorCode.JOINS_PAUSED ||
      error.code === ErrorCode.ACCOUNT_TOO_NEW ||
      error.status === 0
    ) {
      return { kind: 'asSaid', message: error.message };
    }
  }
  return { kind: 'invalid' };
}
