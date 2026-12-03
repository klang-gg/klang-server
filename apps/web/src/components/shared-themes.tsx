/**
 * The themes people share (docs/02, themes): the gallery of the published ones and the
 * dialog of one, the one its link (`/themes/:id`) or a gallery card opens.
 *
 * Before installing, you see it: the big preview and "Try it", which puts the theme on the
 * whole app without saving anything until you close. Installing is free for everyone.
 */
import type { Theme } from '@klang/shared';
import { Avatar, Button, Dialog, DialogContent, DialogTitle, Skeleton, cn } from '@klang/ui';
import { Copy, Eye } from '@klang/ui/icons';
import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';

import { useFormatter } from '../i18n/format.js';
import { ApiRequestError } from '../lib/api.js';
import { previewAppearance } from '../lib/appearance.js';
import { toClipboard } from '../lib/menu-actions.js';
import { useCurrentUser, useSettings, useUpdateSettings } from '../lib/session.js';
import {
  openTheme,
  themeLink,
  useThemeGallery,
  useInstallTheme,
  useMyThemes,
  useUninstallTheme,
  useTheme,
  useOpenTheme,
} from '../lib/themes.js';

import { ThemeThumbnail, ThemePreview } from './theme-preview.js';

/** A gallery card: the thumbnail, the name, who made it and how many have it. */
function GalleryCard({ theme, onOpen }: { readonly theme: Theme; readonly onOpen: () => void }) {
  const { t } = useTranslation('themes');
  return (
    <button
      type="button"
      onClick={onOpen}
      className="group/theme flex min-w-0 flex-col gap-2 text-left outline-none"
    >
      <span className="block h-24 overflow-hidden rounded-card ring-1 ring-line transition-[box-shadow] duration-150 ease-out group-hover/theme:ring-line-strong group-focus-visible/theme:outline-2 group-focus-visible/theme:outline-offset-2 group-focus-visible/theme:outline-accent-hover">
        <ThemeThumbnail data={theme.data} />
      </span>
      <span className="flex min-w-0 flex-col">
        <span className="truncate text-base text-primary">{theme.name}</span>
        <span className="truncate text-xs text-muted">
          {t('gallery.byAndCount', { name: theme.author.displayName, count: theme.installCount })}
        </span>
      </span>
    </button>
  );
}

export function ThemeGallery({
  open,
  onOpenChange,
  onOpenTheme,
}: {
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
  readonly onOpenTheme: (id: string) => void;
}) {
  const { t } = useTranslation('themes');
  const gallery = useThemeGallery(open);
  const themes = gallery.data?.pages.flatMap((page) => page.themes) ?? [];

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent title={t('gallery.title')} description={t('gallery.description')} size="xl">
        {gallery.isPending ? (
          <div className="grid grid-cols-2 gap-x-3 gap-y-4 sm:grid-cols-3">
            {[0, 1, 2, 3, 4, 5].map((i) => (
              <Skeleton key={i} className="h-24 rounded-card" />
            ))}
          </div>
        ) : themes.length === 0 ? (
          <p className="py-8 text-center text-base text-secondary">{t('gallery.empty')}</p>
        ) : (
          <div className="flex flex-col gap-5">
            <div className="grid grid-cols-2 gap-x-3 gap-y-4 sm:grid-cols-3">
              {themes.map((theme) => (
                <GalleryCard
                  key={theme.id}
                  theme={theme}
                  onOpen={() => {
                    onOpenTheme(theme.id);
                  }}
                />
              ))}
            </div>
            {gallery.hasNextPage ? (
              <Button
                variant="secondary"
                className="self-center"
                disabled={gallery.isFetchingNextPage}
                onClick={() => {
                  void gallery.fetchNextPage();
                }}
              >
                {t('gallery.more')}
              </Button>
            ) : null}
          </div>
        )}
      </DialogContent>
    </Dialog>
  );
}

/**
 * The open theme, from its link or from the gallery. It goes in the shell, once, like
 * Settings: it opens over whatever you're doing.
 */
export function OpenThemeDialog() {
  const id = useOpenTheme((s) => s.id);
  return (
    <Dialog
      open={id !== null}
      onOpenChange={(open) => {
        if (!open) openTheme(null);
      }}
    >
      {id === null ? null : <ThemeContent id={id} />}
    </Dialog>
  );
}

function ThemeContent({ id }: { readonly id: string }) {
  const { t } = useTranslation(['themes', 'common']);
  const format = useFormatter();
  const { data: user } = useCurrentUser();
  const { data: settings } = useSettings(Boolean(user));
  const theme = useTheme(id);
  const myThemes = useMyThemes(Boolean(user));
  const install = useInstallTheme();
  const remove = useUninstallTheme();
  const apply = useUpdateSettings();
  const [trying, setTrying] = useState(false);
  const [copied, setCopied] = useState(false);

  // Trying is a preview: on close (or when you stop trying), yours again.
  useEffect(() => {
    if (trying && theme.data) previewAppearance({ data: theme.data.data });
    else previewAppearance(null);
  }, [trying, theme.data]);
  useEffect(
    () => () => {
      previewAppearance(null);
    },
    [],
  );

  const data = theme.data;
  const isOwn = data !== undefined && data.author.id === user?.id;
  const installed = myThemes.data?.installed.some((tm) => tm.id === id) ?? false;
  const inUse = settings?.themeId === id;
  const busy = install.isPending || remove.isPending || apply.isPending;
  const error = install.error ?? remove.error;

  const use = (): void => {
    setTrying(false);
    apply.mutate({ themeId: id, themePreset: null });
  };

  if (theme.isError) {
    return (
      <DialogContent title={t('shared.title')} size="sm">
        <p className="text-base text-secondary">
          {theme.error instanceof ApiRequestError && theme.error.status === 404
            ? t('shared.notFound')
            : theme.error.message}
        </p>
      </DialogContent>
    );
  }

  return (
    <DialogContent bare size="lg" className="flex flex-col gap-5 p-6 max-sm:p-4">
      {data ? (
        <>
          <div className="flex items-start gap-3 pr-8">
            <div className="flex min-w-0 flex-1 flex-col gap-1">
              <DialogTitle className="truncate text-2xl font-semibold">{data.name}</DialogTitle>
              <p className="flex items-center gap-2 text-sm text-secondary">
                <Avatar size="xs" src={data.author.avatarUrl} name={data.author.displayName} />
                <span className="truncate">
                  {t('shared.from', { name: data.author.displayName })}
                </span>
              </p>
            </div>
          </div>

          <ThemePreview data={data.data} />

          <p className="text-sm text-muted">
            {trying
              ? t('shared.trying')
              : t('shared.installs', {
                  count: data.installCount,
                  installs: format.number(data.installCount),
                })}
          </p>

          {error ? (
            <p role="alert" className="text-sm text-danger-text">
              {error.message}
            </p>
          ) : null}

          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex flex-wrap gap-2">
              <Button
                variant="ghost"
                aria-pressed={trying}
                disabled={inUse}
                onClick={() => {
                  setTrying((before) => !before);
                }}
              >
                <Eye aria-hidden="true" />
                {trying ? t('shared.stopTrying') : t('shared.test')}
              </Button>
              {data.published ? (
                <Button
                  variant="ghost"
                  onClick={() => {
                    void toClipboard(themeLink(id)).then((ok) => {
                      if (ok) setCopied(true);
                    });
                  }}
                >
                  <Copy aria-hidden="true" />
                  {copied ? t('shared.copied') : t('shared.copy')}
                </Button>
              ) : null}
            </div>
            <div className="flex flex-wrap gap-2">
              {installed && !inUse ? (
                <Button
                  variant="ghost"
                  disabled={busy}
                  onClick={() => {
                    remove.mutate(id);
                  }}
                >
                  {t('shared.remove')}
                </Button>
              ) : null}
              {inUse ? (
                <Button variant="secondary" disabled>
                  {t('shared.inUse')}
                </Button>
              ) : isOwn || installed ? (
                <Button disabled={busy} onClick={use}>
                  {t('shared.use')}
                </Button>
              ) : (
                <Button
                  disabled={busy}
                  onClick={() => {
                    install.mutate(id, { onSuccess: use });
                  }}
                >
                  {t('shared.installAndUse')}
                </Button>
              )}
            </div>
          </div>
        </>
      ) : (
        <div className={cn('flex flex-col gap-5')}>
          <DialogTitle className="sr-only">{t('shared.title')}</DialogTitle>
          <Skeleton className="h-8 w-48 rounded-ui" />
          <Skeleton className="aspect-[16/10] w-full rounded-card" />
        </div>
      )}
    </DialogContent>
  );
}
