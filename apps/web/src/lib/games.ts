/**
 * What you're playing (docs/00, desktop; docs/03, games).
 *
 * The detection is done by the desktop's main process (apps/desktop, juegos.ts); here it's
 * turned on or off according to "Show what you’re playing", it's given your added games, and what
 * it sees is sent through the gateway. In the browser there's nothing to look at: only other
 * people's is seen.
 */
import { useActivity, useGatewayStore } from '@klang/client/gateway-store';
import {
  platform,
  recentGamesSchema,
  type Activity,
  type CreateUserGameInput,
  type DetectedGame,
  type RecentGame,
  type RecentGames,
  type UserGame,
} from '@klang/shared';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { create } from 'zustand';

import { api } from './api.js';
import { API_URL } from './env.js';
import { MY_GAMES_KEY, recentGamesKey, gateway } from './gateway.js';

const detection = platform.desktop()?.games ?? null;

/** What the desktop sees right now, whether it's shared or not. */
export const useLocalGame = create<{ readonly game: DetectedGame | null }>(() => ({
  game: null,
}));

function onDetected(game: DetectedGame | null): void {
  useLocalGame.setState({ game });
  gateway.setActivity(
    game ? { name: game.name, gameId: game.gameId, startedAt: game.since } : null,
  );
}

/** Your added games. They also arrive through the gateway (`USER_GAMES_UPDATE`). */
export function useMyGames(enabled = true) {
  return useQuery({
    queryKey: MY_GAMES_KEY,
    queryFn: async () => (await api.get<{ games: UserGame[] }>('/api/v1/users/@me/games')).games,
    enabled,
    staleTime: Infinity,
  });
}

/**
 * Turns the detection on while there's a session and "Show what you’re playing" is on; off, the
 * process list isn't even looked at. It goes in the shell, once.
 */
export function useGameDetection(withSession: boolean): void {
  const show = useGatewayStore((state) => state.settings?.showActivity ?? null);
  const active = detection !== null && withSession && show === true;
  const { data: own } = useMyGames(active);

  useEffect(() => {
    if (!detection || show === null) return;
    if (!active) {
      detection.disable();
      onDetected(null);
      return;
    }
    const stopListening = detection.onChange(onDetected);
    detection.enable({ apiUrl: API_URL, ownGames: [] });
    void detection.current().then(onDetected);
    return stopListening;
  }, [active, show]);

  useEffect(() => {
    if (!detection || !active || !own) return;
    detection.setOwnGames(
      own.map((game) => ({
        name: game.name,
        executable: game.executable,
        gameId: game.gameId,
        cover: game.cover ?? null,
      })),
    );
  }, [active, own]);
}

/**
 * Your game, for your card: on desktop, the one it sees (even if you don't show it); in the
 * browser, the one your desktop app shares, if you have it open.
 *
 * The cover, on desktop, comes from what it already has at hand, without requesting anything:
 * the one from the catalog the app downloads (versions from before the covers don't give it),
 * the one from your games or the one the gateway put in what was published.
 */
export function useMyGame(): Activity | null {
  const local = useLocalGame((state) => state.game);
  const me = useGatewayStore((state) => state.user?.id);
  const published = useActivity(me);
  const { data: own } = useMyGames(detection !== null && local !== null);
  if (detection) {
    if (!local) return null;
    const fromPublished =
      published?.gameId === local.gameId && published.name === local.name ? published.cover : null;
    const ownCover = own?.find((game) => game.executable === local.executable)?.cover;
    return {
      name: local.name,
      gameId: local.gameId,
      startedAt: new Date(local.since).toISOString(),
      cover: local.cover ?? ownCover ?? fromPublished ?? null,
    };
  }
  return published;
}

/** Whether the desktop sees the game but doesn't share it (privacy, turned off). */
export function useGameOnlyForMe(): boolean {
  const local = useLocalGame((state) => state.game !== null);
  const show = useGatewayStore((state) => state.settings?.showActivity ?? true);
  return local && !show;
}

export function useAddGame() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (game: CreateUserGameInput) => api.post<UserGame>('/api/v1/users/@me/games', game),
    onSuccess: (game) => {
      queryClient.setQueryData<UserGame[]>(MY_GAMES_KEY, (before = []) => [
        ...before.filter((other) => other.id !== game.id),
        game,
      ]);
    },
  });
}

export function useRenameGame() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: ({ id, name }: { id: string; name: string }) =>
      api.patch<UserGame>(`/api/v1/users/@me/games/${id}`, { name }),
    onSuccess: (game) => {
      queryClient.setQueryData<UserGame[]>(MY_GAMES_KEY, (before = []) =>
        before.map((other) => (other.id === game.id ? game : other)),
      );
    },
  });
}

export function useRemoveGame() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (id: string) => api.delete(`/api/v1/users/@me/games/${id}`),
    onSuccess: (_response, id) => {
      queryClient.setQueryData<UserGame[]>(MY_GAMES_KEY, (before = []) =>
        before.filter((other) => other.id !== id),
      );
    },
  });
}

const recentKey = recentGamesKey;

/** How long the gateway takes to record the session that ends (it goes without waiting for anyone). */
const RECORD_MARGIN_MS = 2_000;

/**
 * What someone has played (docs/02, `user_recent_games`): the last ten, with when. It's
 * requested when their profile opens, without waiting to paint it, like the mutuals. Valid for
 * a minute: there's no event that tells. The only thing that changes it while it's being
 * looked at is the visible session ending (`activity`): then it's requested again, after the
 * margin in which the gateway records it.
 */
export function useRecentGames(userId: string, activity: Activity | null) {
  const queryClient = useQueryClient();
  const session = activity
    ? `${activity.gameId ?? ''}|${activity.name}|${activity.startedAt}`
    : null;
  const [seen, setSeen] = useState(session);
  // Adjusted during render, without an effect: the effect only schedules the request.
  const [ended, setEnded] = useState(0);
  if (seen !== session) {
    setSeen(session);
    if (seen !== null) setEnded((n) => n + 1);
  }
  useEffect(() => {
    if (ended === 0) return;
    const timer = setTimeout(() => {
      void queryClient.invalidateQueries({ queryKey: recentKey(userId) });
    }, RECORD_MARGIN_MS);
    return () => {
      clearTimeout(timer);
    };
  }, [ended, queryClient, userId]);

  return useQuery({
    queryKey: recentKey(userId),
    queryFn: async (): Promise<RecentGame[]> =>
      recentGamesSchema.parse(await api.get<RecentGames>(`/api/v1/users/${userId}/recent-games`))
        .games,
    staleTime: 60_000,
    // A 404 (you have nothing to do with each other) isn't fixed by retrying.
    retry: false,
  });
}

/** "Clear my game history" (Settings › Privacy). */
export function useClearGameHistory() {
  const queryClient = useQueryClient();
  const me = useGatewayStore((state) => state.user?.id);
  return useMutation({
    mutationFn: () => api.delete('/api/v1/users/@me/recent-games'),
    onSuccess: () => {
      if (me) queryClient.setQueryData<RecentGame[]>(recentKey(me), []);
    },
  });
}

/** The open programs that can be added (desktop only). */
export function openPrograms() {
  return detection?.openPrograms() ?? Promise.resolve([]);
}

export const canDetectGames = detection !== null;

const MINUTE_MS = 60_000;

/**
 * How long it's been, in hours and minutes: 0 and 0 is "a moment". Without seconds: it's
 * glanced at, and a number that changes every second draws attention without saying anything.
 * The text is set by `usePlayingSince`, in the active language.
 */
export function playTime(
  since: string,
  now: number,
): { readonly hours: number; readonly minutes: number } {
  const total = Math.max(0, Math.floor((now - Date.parse(since)) / MINUTE_MS));
  return { hours: Math.floor(total / 60), minutes: total % 60 };
}

/** "Just started", "For 25 min", "For 1 h 5 min", "For 2 h". */
export function usePlayingSince(): (since: string, now: number) => string {
  const { t } = useTranslation('games');
  return (since, now) => {
    const { hours, minutes } = playTime(since, now);
    if (hours === 0 && minutes === 0) return t('elapsed.justNow');
    if (hours === 0) return t('elapsed.minutes', { count: minutes });
    if (minutes === 0) return t('elapsed.hours', { count: hours });
    // `horas` and `minutos` are the i18n interpolation variables.
    return t('elapsed.hoursAndMinutes', { hours, minutes });
  };
}

/**
 * The time, renewed every minute, for the "For 25 min". A single timer per component that
 * shows it (your card's bar and the open profile), not per row.
 */
export function useNow(every = MINUTE_MS): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const timer = setInterval(() => {
      setNow(Date.now());
    }, every);
    return () => {
      clearInterval(timer);
    };
  }, [every]);
  return now;
}
