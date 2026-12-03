/**
 * People's themes (docs/02, themes): your library, one by its id, the gallery, and creating,
 * editing, publishing, installing and removing.
 *
 * The library is requested once and kept up to date with the gateway events
 * (`USER_THEME_UPDATE`, `USER_THEME_DELETE`, docs/03): creating one on the laptop shows it on
 * the desktop without asking again. Each theme also goes in its own entry (`['themes', 'detail', id]`),
 * which is the one the appearance reads for the one in use.
 */
import {
  THEME_BACKGROUND_MAX_BYTES,
  type CreateThemeInput,
  type UpdateThemeInput,
  type MyThemes,
  type ThemesPage,
  type Theme,
} from '@klang/shared';
import {
  useInfiniteQuery,
  useMutation,
  useQuery,
  useQueryClient,
  type QueryClient,
} from '@tanstack/react-query';
import { create } from 'zustand';

import { formatter } from '../i18n/format.js';
import { translate } from '../i18n/index.js';

import { ApiRequestError, api } from './api.js';
import { currentUserKey, type CurrentUser } from './session.js';

export const MY_THEMES_KEY = ['themes', '@me'] as const;
const GALLERY_KEY = ['themes', 'gallery'] as const;

export function themeKey(id: string) {
  return ['themes', 'detail', id] as const;
}

export function useMyThemes(enabled = true) {
  const queryClient = useQueryClient();
  return useQuery({
    queryKey: MY_THEMES_KEY,
    enabled,
    queryFn: async () => {
      const themes = await api.get<MyThemes>('/api/v1/users/@me/themes');
      for (const theme of [...themes.own, ...themes.installed]) {
        queryClient.setQueryData(themeKey(theme.id), theme);
      }
      return themes;
    },
    // What changes arrives through the gateway.
    staleTime: Infinity,
  });
}

/** One by its id: the one in use, a link's. Without an id, nothing. */
export function useTheme(id: string | null) {
  return useQuery({
    queryKey: themeKey(id ?? ''),
    enabled: id !== null,
    queryFn: () => api.get<Theme>(`/api/v1/themes/${id ?? ''}`),
    // Yours are kept by the gateway; others' change little and show on reload.
    staleTime: 10 * 60_000,
    // A 404 (deleted, or you no longer have it) isn't fixed by insisting.
    retry: (attempts, error) =>
      attempts < 2 && !(error instanceof ApiRequestError && error.status === 404),
  });
}

/** The gallery, 24 at a time, from newest to oldest. */
export function useThemeGallery(enabled: boolean) {
  return useInfiniteQuery({
    queryKey: GALLERY_KEY,
    enabled,
    initialPageParam: null as string | null,
    queryFn: ({ pageParam }) =>
      api.get<ThemesPage>(
        pageParam === null ? '/api/v1/themes' : `/api/v1/themes?before=${pageParam}`,
      ),
    getNextPageParam: (page) =>
      page.themes.length < 24 ? undefined : (page.themes.at(-1)?.id ?? undefined),
    staleTime: 60_000,
  });
}

// --- What arrives (from the API or the gateway) ---

function myId(queryClient: QueryClient): string | null {
  return queryClient.getQueryData<CurrentUser | null>(currentUserKey)?.id ?? null;
}

/** A new or changed one: to its entry and to the library, in its list. */
export function receiveTheme(queryClient: QueryClient, theme: Theme): void {
  queryClient.setQueryData(themeKey(theme.id), theme);
  queryClient.setQueryData<MyThemes>(MY_THEMES_KEY, (before) => {
    if (!before) return before;
    const own = theme.author.id === myId(queryClient);
    const list = own ? before.own : before.installed;
    const others = list.filter((t) => t.id !== theme.id);
    // The new one on top, as the API gives it; the changed one stays where it was.
    const next = list.some((t) => t.id === theme.id)
      ? list.map((t) => (t.id === theme.id ? theme : t))
      : [theme, ...others];
    return own ? { ...before, own: next } : { ...before, installed: next };
  });
  // In the gallery, the same one (with its new installs counter, for example).
  queryClient.setQueryData<{ pages: ThemesPage[]; pageParams: unknown[] }>(
    GALLERY_KEY,
    (before) =>
      before && {
        ...before,
        pages: before.pages.map((p) => ({
          themes: p.themes.map((t) => (t.id === theme.id ? theme : t)),
        })),
      },
  );
}

/** One that's no longer in your library. */
export function forgetTheme(queryClient: QueryClient, id: string): void {
  queryClient.setQueryData<MyThemes>(
    MY_THEMES_KEY,
    (before) =>
      before && {
        own: before.own.filter((t) => t.id !== id),
        installed: before.installed.filter((t) => t.id !== id),
      },
  );
}

// --- What's done ---

export function useCreateTheme() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (input: CreateThemeInput) => api.post<Theme>('/api/v1/themes', input),
    onSuccess: (theme) => {
      receiveTheme(queryClient, theme);
    },
  });
}

export function useEditTheme() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: ({ id, ...patch }: UpdateThemeInput & { readonly id: string }) =>
      api.patch<Theme>(`/api/v1/themes/${id}`, patch),
    onSuccess: (theme) => {
      receiveTheme(queryClient, theme);
    },
  });
}

export function useDeleteTheme() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (id: string) => api.delete(`/api/v1/themes/${id}`),
    onSuccess: (_nothing, id) => {
      forgetTheme(queryClient, id);
      void queryClient.invalidateQueries({ queryKey: GALLERY_KEY });
    },
  });
}

export function usePublishTheme() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: ({ id, publish }: { readonly id: string; readonly publish: boolean }) =>
      publish
        ? api.put<Theme>(`/api/v1/themes/${id}/publication`)
        : api.delete<Theme>(`/api/v1/themes/${id}/publication`),
    onSuccess: (theme) => {
      receiveTheme(queryClient, theme);
      void queryClient.invalidateQueries({ queryKey: GALLERY_KEY });
    },
  });
}

export function useInstallTheme() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (id: string) => api.put<Theme>(`/api/v1/users/@me/themes/${id}`),
    onSuccess: (theme) => {
      receiveTheme(queryClient, theme);
    },
  });
}

export function useUninstallTheme() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (id: string) => api.delete(`/api/v1/users/@me/themes/${id}`),
    onSuccess: (_nothing, id) => {
      forgetTheme(queryClient, id);
    },
  });
}

// --- The background image ---

const FORMATS: Record<string, 'png' | 'jpeg' | 'webp'> = {
  'image/png': 'png',
  'image/jpeg': 'jpeg',
  'image/webp': 'webp',
};

/** The background isn't one of the images that can be uploaded: it can't be used. */
export class InvalidThemeBackgroundError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'InvalidThemeBackground';
  }
}

/**
 * Uploads a background image in three steps (ask for permission, upload straight to storage
 * and confirm) and returns its URL, the one that goes in the theme. The API checks the real
 * bytes.
 */
export async function uploadThemeBackground(file: File): Promise<string> {
  const format = FORMATS[file.type];
  if (!format)
    throw new InvalidThemeBackgroundError(translate('editor.background.invalid', { ns: 'themes' }));
  if (file.size > THEME_BACKGROUND_MAX_BYTES) {
    throw new InvalidThemeBackgroundError(
      translate('editor.background.tooBig', {
        ns: 'themes',
        size: formatter().fileSize(THEME_BACKGROUND_MAX_BYTES),
      }),
    );
  }
  const upload = await api.post<{ uploadUrl: string; key: string }>('/api/v1/themes/backgrounds', {
    format,
    size: file.size,
  });
  const response = await fetch(upload.uploadUrl, {
    method: 'PUT',
    headers: { 'content-type': file.type },
    body: file,
  });
  if (!response.ok) throw new Error(translate('image.uploadFailed', { ns: 'people' }));
  return (await api.put<{ url: string }>('/api/v1/themes/backgrounds', { key: upload.key })).url;
}

// --- A link's theme and the gallery, opened from anywhere ---

/**
 * The shared theme being looked at (`/themes/:id`, or one from the gallery): it opens in a
 * dialog over whatever you were doing, like Settings.
 */
export const useOpenTheme = create<{ readonly id: string | null }>(() => ({ id: null }));

export function openTheme(id: string | null): void {
  useOpenTheme.setState({ id });
}

/** The link to share a theme: `/themes/:id` on the web, wherever it's opened. */
export function themeLink(id: string): string {
  return `${window.location.origin}/themes/${id}`;
}
