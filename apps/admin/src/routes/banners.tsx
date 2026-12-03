/**
 * The global banner (docs/02, `platform_banners`; admins): a notice at the top of the app for
 * everyone —a maintenance, an incident—, with a start and an end, one at a time and 14 days at
 * most. It can't be edited: to change one, it's cancelled and another one is created.
 *
 * The list, the live one first; "New banner" opens the editor in its place, with its arrow
 * back: on the left the text by language (English always, which is the fallback; the others,
 * added from a menu), the link and when; on the right, fixed, **the strip as it'll be seen**
 * in the app, in the language chosen above it.
 */
import { LANGUAGES, LANGUAGE_NAMES, type Language, type PlatformBanner } from '@klang/shared';
import { Button, Menu, MenuContent, MenuItem, MenuTrigger, cn } from '@klang/ui';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { ArrowLeft, ExternalLink, Megaphone, Plus, X } from 'lucide-react';
import { useState } from 'react';
import { useTranslation } from 'react-i18next';

import { Empty, LoadError, Loading, PageHeader, Tag } from '../components/common.js';
import { api } from '../lib/api.js';
import { useBanners, type AdminBanner } from '../lib/decisions.js';
import { formatDate, formatNumber } from '../lib/format.js';
import { routes } from '../lib/queries.js';

const WELL =
  'w-full resize-none rounded-ui bg-surface-ground px-3 py-2 text-base text-primary outline-none ring-1 ring-inset ring-line placeholder:text-muted focus:ring-2 focus:ring-accent-hover/70';
const MAX = 280;
const FOURTEEN_DAYS = 14 * 24 * 3_600_000;

/** `datetime-local` wants the local time without a zone. */
function localInput(ms: number): string {
  const d = new Date(ms - new Date(ms).getTimezoneOffset() * 60_000);
  return d.toISOString().slice(0, 16);
}

/**
 * The strip, as the app paints it (apps/web, the global banner): the frame's thin strip with
 * the megaphone, the text, the link's domain and the X.
 */
export function BannerStrip({
  text,
  linkUrl,
}: {
  readonly text: string;
  readonly linkUrl: string | null;
}) {
  const { t } = useTranslation('decisions');
  let domain: string | null = null;
  try {
    domain = linkUrl ? new URL(linkUrl).hostname : null;
  } catch {
    domain = null;
  }
  return (
    <div className="flex min-h-8 items-center justify-center gap-x-3 bg-surface-raised px-10 py-1 text-sm text-secondary">
      <span className="inline-flex min-w-0 items-center gap-1.5">
        <Megaphone aria-hidden="true" className="size-3.5 shrink-0 text-primary" />
        <span className="text-pretty text-primary">
          {text || t('banners.editor.textPlaceholder')}
        </span>
      </span>
      {domain ? (
        <span className="inline-flex shrink-0 items-center gap-1 font-semibold text-primary">
          {domain}
          <ExternalLink aria-hidden="true" className="size-3" />
        </span>
      ) : null}
      <X aria-hidden="true" className="absolute right-3 size-3.5 text-muted" />
    </div>
  );
}

function status(b: AdminBanner, now: number): 'live' | 'scheduled' | 'ended' | 'cancelled' {
  if (b.cancelledAt) return 'cancelled';
  if (Date.parse(b.endsAt) <= now) return 'ended';
  return Date.parse(b.startsAt) <= now ? 'live' : 'scheduled';
}

function Editor({ onClose }: { readonly onClose: () => void }) {
  const { t } = useTranslation(['decisions', 'common']);
  const queryClient = useQueryClient();
  const [texts, setTexts] = useState<Partial<Record<Language, string>>>({ en: '' });
  const [link, setLink] = useState('');
  const [startNow, setStartNow] = useState(true);
  const [start, setStart] = useState(() => localInput(Date.now() + 3_600_000));
  const [end, setEnd] = useState(() => localInput(Date.now() + 2 * 3_600_000));
  const [previewIn, setPreviewIn] = useState<Language>('en');

  // English first: it's the one that's always there, and the fallback.
  const languages: Language[] = [
    'en',
    ...LANGUAGES.filter((l) => l !== 'en' && texts[l] !== undefined),
  ];
  const missingLanguages = LANGUAGES.filter((l) => texts[l] === undefined);
  const startsAt = startNow ? Date.now() : Date.parse(start);
  const endsAt = Date.parse(end);
  const linkBad = link.trim() !== '' && !/^https:\/\/[^\s@/]+\.[^\s@]+/.test(link.trim());
  const windowBad = !(endsAt > startsAt) || endsAt - startsAt > FOURTEEN_DAYS;
  const hours = Math.max(0, Math.round((endsAt - startsAt) / 3_600_000));
  const tooLong = languages.some((l) => (texts[l] ?? '').length > MAX);
  const missing =
    (texts.en ?? '').trim() === ''
      ? t('banners.editor.missing.english')
      : languages.some((l) => (texts[l] ?? '').trim() === '')
        ? t('banners.editor.missing.empty')
        : tooLong
          ? t('banners.editor.missing.tooLong')
          : linkBad
            ? t('banners.editor.missing.link')
            : windowBad
              ? t('banners.editor.missing.window')
              : null;

  const create = useMutation({
    mutationFn: () =>
      api.post<PlatformBanner>(`${routes.A}/banners`, {
        text: Object.fromEntries(languages.map((l) => [l, (texts[l] ?? '').trim()])),
        linkUrl: link.trim() || null,
        startsAt: new Date(startsAt).toISOString(),
        endsAt: new Date(endsAt).toISOString(),
      }),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ['banners'] });
      onClose();
    },
  });

  const shownLanguage = texts[previewIn] === undefined ? 'en' : previewIn;
  return (
    <div data-banner-editor className="flex flex-col gap-6">
      <button
        type="button"
        onClick={onClose}
        className="-ml-1 inline-flex h-10 items-center gap-1 self-start rounded-ui px-1 text-sm text-secondary hover:text-primary md:h-auto"
      >
        <ArrowLeft aria-hidden="true" className="size-4" />
        {t('banners.title')}
      </button>
      <PageHeader title={t('banners.editor.title')} description={t('banners.editor.description')} />

      <div className="grid gap-8 lg:grid-cols-[minmax(0,1fr)_minmax(0,32rem)]">
        <div className="flex flex-col gap-6">
          <section className="flex flex-col gap-3">
            <div className="flex items-center justify-between gap-3">
              <h2 className="text-base font-semibold">{t('banners.editor.text')}</h2>
              {missingLanguages.length > 0 ? (
                <Menu>
                  <MenuTrigger asChild>
                    <Button size="sm" variant="ghost">
                      <Plus aria-hidden="true" />
                      {t('banners.editor.addLanguage')}
                    </Button>
                  </MenuTrigger>
                  <MenuContent align="end">
                    {missingLanguages.map((l) => (
                      <MenuItem
                        key={l}
                        onSelect={() => {
                          setTexts((current) => ({ ...current, [l]: '' }));
                          setPreviewIn(l);
                        }}
                      >
                        <span lang={l}>{LANGUAGE_NAMES[l]}</span>
                      </MenuItem>
                    ))}
                  </MenuContent>
                </Menu>
              ) : null}
            </div>
            {languages.map((l) => {
              const value = texts[l] ?? '';
              return (
                <label key={l} className="flex flex-col gap-1.5">
                  <span className="flex items-center gap-2 text-xs font-medium text-muted">
                    <span lang={l}>{LANGUAGE_NAMES[l]}</span>
                    {l === 'en' ? (
                      <span className="font-normal">{t('banners.editor.englishRequired')}</span>
                    ) : null}
                    <span className="flex-1" />
                    {value.length > MAX - 40 ? (
                      <span data-tabular className={cn(value.length > MAX && 'text-danger-text')}>
                        {formatNumber(value.length)}/{formatNumber(MAX)}
                      </span>
                    ) : null}
                    {l === 'en' ? null : (
                      <button
                        type="button"
                        aria-label={t('banners.editor.removeLanguage', {
                          language: LANGUAGE_NAMES[l],
                        })}
                        onClick={() => {
                          setTexts((current) =>
                            Object.fromEntries(
                              Object.entries(current).filter(([key]) => key !== l),
                            ),
                          );
                          if (previewIn === l) setPreviewIn('en');
                        }}
                        className="flex size-6 items-center justify-center rounded-full text-muted hover:bg-surface-hover hover:text-primary"
                      >
                        <X aria-hidden="true" className="size-3.5" />
                      </button>
                    )}
                  </span>
                  <textarea
                    lang={l}
                    value={value}
                    rows={2}
                    onFocus={() => {
                      setPreviewIn(l);
                    }}
                    onChange={(event) => {
                      setTexts((current) => ({ ...current, [l]: event.target.value }));
                    }}
                    placeholder={l === 'en' ? t('banners.editor.textPlaceholder') : undefined}
                    className={WELL}
                  />
                </label>
              );
            })}
            <p className="text-sm text-muted">{t('banners.editor.fallback')}</p>
          </section>

          <label className="flex flex-col gap-1.5">
            <span className="text-xs font-medium text-muted">{t('banners.editor.link')}</span>
            <input
              value={link}
              inputMode="url"
              placeholder="https://status.klang.gg"
              onChange={(event) => {
                setLink(event.target.value);
              }}
              className={cn(WELL, 'h-10 py-0', linkBad && 'ring-danger')}
            />
            <span className={cn('text-sm', linkBad ? 'text-danger-text' : 'text-muted')}>
              {linkBad ? t('banners.editor.linkBad') : t('banners.editor.linkHelp')}
            </span>
          </label>

          <section className="flex flex-col gap-3">
            <h2 className="text-base font-semibold">{t('banners.editor.when')}</h2>
            <div className="grid gap-4 sm:grid-cols-2">
              <div className="flex flex-col gap-1.5">
                <span className="text-xs font-medium text-muted">{t('banners.editor.starts')}</span>
                <div
                  role="group"
                  aria-label={t('banners.editor.starts')}
                  className="flex w-fit gap-0.5 rounded-ui bg-surface-ground p-0.5 ring-1 ring-inset ring-line"
                >
                  {[true, false].map((now) => (
                    <button
                      key={String(now)}
                      type="button"
                      aria-pressed={startNow === now}
                      onClick={() => {
                        setStartNow(now);
                      }}
                      className="inline-flex h-8 items-center rounded-[6px] px-3 text-sm font-medium text-secondary outline-none hover:text-primary focus-visible:outline-2 focus-visible:outline-accent-hover aria-pressed:bg-surface-hover aria-pressed:text-primary aria-pressed:shadow-raised"
                    >
                      {now ? t('banners.editor.now') : t('banners.editor.later')}
                    </button>
                  ))}
                </div>
                {startNow ? null : (
                  <input
                    type="datetime-local"
                    value={start}
                    onChange={(event) => {
                      setStart(event.target.value);
                    }}
                    className={cn(WELL, 'h-10 py-0 [color-scheme:dark]')}
                  />
                )}
              </div>
              <label className="flex flex-col gap-1.5">
                <span className="text-xs font-medium text-muted">{t('banners.editor.ends')}</span>
                <input
                  type="datetime-local"
                  value={end}
                  onChange={(event) => {
                    setEnd(event.target.value);
                  }}
                  className={cn(WELL, 'h-10 py-0 [color-scheme:dark]', windowBad && 'ring-danger')}
                />
              </label>
            </div>
            <p
              data-tabular
              className={cn('text-sm', windowBad ? 'text-danger-text' : 'text-muted')}
            >
              {windowBad
                ? t('banners.editor.windowBad')
                : t('banners.editor.lasts', { count: hours })}
            </p>
          </section>
        </div>

        <aside className="flex flex-col gap-3 lg:sticky lg:top-0 lg:self-start">
          <div className="flex items-center justify-between gap-3">
            <h2 className="text-base font-semibold">{t('banners.editor.preview')}</h2>
            <div
              role="group"
              aria-label={t('banners.editor.previewLanguage')}
              className="flex flex-wrap gap-0.5 rounded-ui bg-surface-ground p-0.5 ring-1 ring-inset ring-line"
            >
              {languages.map((l) => (
                <button
                  key={l}
                  type="button"
                  aria-pressed={shownLanguage === l}
                  onClick={() => {
                    setPreviewIn(l);
                  }}
                  className="inline-flex h-7 items-center rounded-[6px] px-2 text-xs font-medium uppercase text-secondary outline-none hover:text-primary aria-pressed:bg-surface-hover aria-pressed:text-primary aria-pressed:shadow-raised"
                >
                  {l}
                </button>
              ))}
            </div>
          </div>
          {/* The app in small: the top bar, the strip, and the frame with its panel. */}
          <div
            aria-hidden="true"
            className="overflow-hidden rounded-card bg-surface-ground shadow-raised ring-1 ring-inset ring-line"
          >
            <div className="flex h-6 items-center gap-1.5 px-3">
              <span className="size-2.5 rounded-[3px] bg-accent" />
              <span className="h-1.5 w-8 rounded-full bg-surface-hover" />
            </div>
            <div className="relative">
              <BannerStrip
                text={texts[shownLanguage] ?? ''}
                linkUrl={linkBad ? null : link.trim() || null}
              />
            </div>
            <div className="flex h-40 gap-2 p-2">
              <div className="flex w-8 flex-col gap-1.5">
                {[0, 1, 2].map((i) => (
                  <span key={i} className="size-7 rounded-full bg-surface-raised" />
                ))}
              </div>
              <div className="flex w-20 flex-col gap-1.5 pt-1">
                {[0, 1, 2, 3].map((i) => (
                  <span key={i} className="h-2 rounded-full bg-surface-raised" />
                ))}
              </div>
              <div className="flex-1 rounded-ui bg-surface-base shadow-panel" />
            </div>
          </div>
          <p className="text-sm text-muted text-pretty">{t('banners.editor.previewHelp')}</p>
        </aside>
      </div>

      <div className="flex flex-wrap items-center gap-2 border-t border-line pt-4">
        <p
          className={cn('min-w-0 flex-1 text-sm', create.error ? 'text-danger-text' : 'text-muted')}
        >
          {create.error ? create.error.message : missing}
        </p>
        <Button variant="ghost" onClick={onClose}>
          {t('common:cancel')}
        </Button>
        <Button
          disabled={missing !== null || create.isPending}
          onClick={() => {
            create.mutate();
          }}
        >
          {startNow ? t('banners.editor.publish') : t('banners.editor.schedule')}
        </Button>
      </div>
    </div>
  );
}

export function Banners() {
  const { t } = useTranslation(['decisions', 'common']);
  const queryClient = useQueryClient();
  const banners = useBanners();
  const [editing, setEditing] = useState(false);
  const rows = banners.data?.pages.flatMap((p) => p.items) ?? [];
  const now = Date.now();
  const cancel = useMutation({
    mutationFn: (id: string) => api.post(`${routes.A}/banners/${id}/cancel`, {}),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ['banners'] });
    },
  });

  if (editing) {
    return (
      <Editor
        onClose={() => {
          setEditing(false);
        }}
      />
    );
  }
  const busy = rows.some((b) => ['live', 'scheduled'].includes(status(b, now)));
  return (
    <>
      <PageHeader
        title={t('banners.title')}
        description={t('banners.description')}
        actions={
          <Button
            onClick={() => {
              setEditing(true);
            }}
          >
            <Plus aria-hidden="true" />
            {t('banners.new')}
          </Button>
        }
      />
      {busy ? <p className="-mt-3 mb-4 text-sm text-muted">{t('banners.oneAtATime')}</p> : null}
      {banners.isPending ? (
        <Loading />
      ) : banners.error ? (
        <LoadError error={banners.error} />
      ) : rows.length === 0 ? (
        <Empty>{t('banners.empty')}</Empty>
      ) : (
        <ul className="flex flex-col divide-y divide-line overflow-hidden rounded-card bg-surface-raised shadow-raised">
          {rows.map((b) => {
            const s = status(b, now);
            return (
              <li
                key={b.id}
                data-banner-row={s}
                className="flex flex-wrap items-start gap-x-4 gap-y-2 px-4 py-3"
              >
                <span className="flex size-9 shrink-0 items-center justify-center rounded-ui bg-surface-hover">
                  <Megaphone aria-hidden="true" className="size-4 text-secondary" />
                </span>
                <div className="min-w-0 flex-1 basis-64">
                  <p className="flex flex-wrap items-center gap-2 text-sm">
                    <Tag tone={s === 'live' ? 'good' : s === 'scheduled' ? 'accent' : 'neutral'}>
                      {t(`banners.status.${s}`)}
                    </Tag>
                    <span className="text-xs text-muted">
                      {t('banners.languages', { count: Object.keys(b.text).length })}
                    </span>
                  </p>
                  <p className="mt-1 text-base text-primary">{b.text['en']}</p>
                  <p data-tabular className="mt-1 text-xs text-muted">
                    {t('banners.window', {
                      from: formatDate(b.startsAt),
                      to: formatDate(b.endsAt),
                    })}
                    {b.createdBy ? ` ${t('banners.by', { name: b.createdBy.displayName })}` : ''}
                  </p>
                </div>
                {s === 'live' || s === 'scheduled' ? (
                  <Button
                    size="sm"
                    variant="secondary"
                    disabled={cancel.isPending}
                    onClick={() => {
                      cancel.mutate(b.id);
                    }}
                  >
                    {s === 'live' ? t('banners.takeDown') : t('banners.cancel')}
                  </Button>
                ) : null}
              </li>
            );
          })}
        </ul>
      )}
    </>
  );
}
