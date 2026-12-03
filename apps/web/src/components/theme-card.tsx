/**
 * The card of a theme shared in a message (`https://<app>/themes/:id`), like an invite's:
 * on top its real colors (the theme's thumbnail), the name, whose it is and how many people
 * have it, and "View theme", which opens the usual dialog (try it across the whole app and
 * install it).
 *
 * It's the same size while loading, with the theme or if it no longer exists: a card that
 * changes height when its data arrives makes the message list jump.
 */
import { Button, Skeleton } from '@klang/ui';
import { Palette } from 'lucide-react';
import type { ReactNode } from 'react';
import { useTranslation } from 'react-i18next';

import { openTheme, useTheme } from '../lib/themes.js';

import { ThemeThumbnail } from './theme-preview.js';

function Frame({
  banner,
  eyebrow,
  title,
  detail,
  action,
  label,
}: {
  readonly banner: ReactNode;
  readonly eyebrow: ReactNode;
  readonly title: ReactNode;
  readonly detail: ReactNode;
  readonly action?: ReactNode;
  readonly label: string;
}) {
  return (
    <section
      aria-label={label}
      data-theme-card=""
      className="@container w-full max-w-[420px] overflow-hidden rounded-card bg-surface-raised shadow-raised"
    >
      <div className="relative h-24 overflow-hidden border-b border-line">{banner}</div>
      <div className="flex flex-col gap-2 px-3.5 pb-3.5 pt-3">
        <p className="flex h-4 items-center gap-1.5 truncate text-xs font-medium text-muted">
          <Palette aria-hidden="true" className="size-3.5 shrink-0" />
          {eyebrow}
        </p>
        <div className="flex flex-wrap items-center gap-3">
          <div className="min-w-0 flex-1 basis-[200px]">
            <div className="h-6 truncate text-lg font-semibold">{title}</div>
            <div className="h-5 truncate text-sm text-secondary">{detail}</div>
          </div>
          {action ? (
            <div className="flex shrink-0 @max-[339px]:w-full @max-[339px]:*:w-full">{action}</div>
          ) : null}
        </div>
      </div>
    </section>
  );
}

export function ThemeCard({ id, mine }: { readonly id: string; readonly mine: boolean }) {
  const { t } = useTranslation('themes');
  const theme = useTheme(id);
  const eyebrow = mine ? t('card.youShared') : t('card.sharedWithYou');

  if (theme.isPending) {
    return (
      <Frame
        label={t('card.loading')}
        banner={<Skeleton className="size-full rounded-none" />}
        eyebrow={eyebrow}
        title={<Skeleton className="mt-1 h-4 w-32" />}
        detail={<Skeleton className="mt-1 h-3 w-40" />}
      />
    );
  }

  if (theme.isError) {
    return (
      <Frame
        label={t('shared.notFound')}
        banner={<div className="size-full bg-surface-hover" />}
        eyebrow={eyebrow}
        title={<span className="text-secondary">{t('card.unavailable')}</span>}
        detail={t('shared.notFound')}
      />
    );
  }

  const data = theme.data;
  return (
    <Frame
      label={t('card.label', { name: data.name })}
      banner={<ThemeThumbnail data={data.data} />}
      eyebrow={eyebrow}
      title={data.name}
      detail={t('gallery.byAndCount', {
        name: data.author.displayName,
        count: data.installCount,
      })}
      action={
        <Button
          size="sm"
          onClick={() => {
            openTheme(data.id);
          }}
        >
          {t('card.view')}
        </Button>
      }
    />
  );
}
