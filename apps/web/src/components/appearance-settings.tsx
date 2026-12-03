/**
 * Settings › Appearance (docs/08, themes): the theme, your themes, your accent colour, the
 * font size and the corners.
 *
 * Everything applies right away and is saved to the account (it reaches your other sessions
 * via `USER_SETTINGS_UPDATE`). What's free has no lock; creating and editing themes is for
 * Plus and Pro, and the "Create theme" card says so without shouting (docs/06: no notices that
 * pop up). Each theme's thumbnail is drawn with its own colours, not the current one's.
 */
import {
  RADIUS_SCALE,
  TEXT_SCALE,
  KLANG_THEMES,
  OVERTURE_THEMES,
  findKlangTheme,
  intFromHex,
  getEntitlements,
  hexFromInt,
  type ThemeData,
  type Theme,
} from '@klang/shared';
import {
  Button,
  IconButton,
  Menu,
  MenuContent,
  MenuItem,
  MenuSeparator,
  MenuTrigger,
  cn,
} from '@klang/ui';
import { Check, Copy, Lock, Pencil, Plus } from '@klang/ui/icons';
import {
  Compass,
  CopyPlus,
  Globe,
  GlobeLock,
  MoreHorizontal,
  RotateCcw,
  Trash2,
} from 'lucide-react';
import { useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';

import { useFormatter } from '../i18n/format.js';
import { SafeTrans } from '../i18n/safe-trans.js';
import { KLANG_APPEARANCE, previewAppearance, useSystemDark } from '../lib/appearance.js';
import { useSellsPlans } from '../lib/instance.js';
import { copyWithNotice } from '../lib/menu-actions.js';
import {
  useCurrentUser,
  useSettings,
  useUpdateSettings,
  type UserSettings,
} from '../lib/session.js';
import { openSettings, usePlan, useSubscription } from '../lib/subscription.js';
import {
  openTheme,
  themeLink,
  useDeleteTheme,
  useMyThemes,
  usePublishTheme,
  useUninstallTheme,
} from '../lib/themes.js';

import { ColorInput, sliderFill } from './color-input.js';
import { ConfirmDialog } from './confirm-dialog.js';
import { ThemeGallery } from './shared-themes.js';
import { ThemeEditor, type ThemeDraft } from './theme-editor.js';
import { ThemeThumbnail, themeColors } from './theme-preview.js';

/** The accents offered at one click, the same as the profile colour. */
const ACCENTS = [
  '#6d4aff',
  '#3b82f6',
  '#06b6d4',
  '#10b981',
  '#f59e0b',
  '#f97316',
  '#ef4444',
  '#ec4899',
];

/** Which one is applied, as a unique key: `klang:dark`, `preset:sakura`, `theme:123`. */
function appliedKey(settings: UserSettings): string {
  if (settings.themeId !== null) return `theme:${settings.themeId}`;
  if (settings.themePreset !== null) return `preset:${settings.themePreset}`;
  return `klang:${settings.theme}`;
}

/**
 * A theme card: its thumbnail, its name and, if needed, a line below. It's a real radio (the
 * keyboard already knows how to go through a radio group), like the density ones. The chosen
 * one is marked with a ring and a check, not with the accent fill.
 */
function ThemeCard({
  name,
  value,
  active,
  label,
  detail,
  onSelect,
  thumbnail,
  menu,
}: {
  readonly name: string;
  readonly value: string;
  readonly active: boolean;
  readonly label: string;
  readonly detail?: string;
  readonly onSelect: () => void;
  readonly thumbnail: ReactNode;
  readonly menu?: ReactNode;
}) {
  return (
    <div className="reveal group/option relative flex min-w-0 flex-col gap-2">
      <label className="flex cursor-pointer flex-col gap-2">
        <input
          type="radio"
          name={name}
          value={value}
          checked={active}
          onChange={onSelect}
          className="peer sr-only"
        />
        <span
          className={cn(
            'relative block h-20 overflow-hidden rounded-card ring-1 transition-[box-shadow] duration-150 ease-out',
            'peer-focus-visible:outline-2 peer-focus-visible:outline-offset-2 peer-focus-visible:outline-accent-hover',
            active ? 'ring-2 ring-accent' : 'ring-line group-hover/option:ring-line-strong',
          )}
        >
          {thumbnail}
          {active ? (
            <span
              data-still-icons
              className="absolute right-1.5 top-1.5 flex size-5 animate-[pop-in_160ms_var(--ease-out)] items-center justify-center rounded-full bg-accent text-on-accent"
            >
              <Check aria-hidden="true" className="size-3" strokeWidth={3} />
            </span>
          ) : null}
        </span>
        <span className="flex min-w-0 flex-col pr-7">
          <span
            className={cn(
              'truncate text-base',
              active ? 'font-medium text-primary' : 'text-secondary',
            )}
          >
            {label}
          </span>
          {detail ? <span className="truncate text-xs text-muted">{detail}</span> : null}
        </span>
      </label>
      {menu ? <div className="absolute bottom-0 right-0">{menu}</div> : null}
    </div>
  );
}

/** The card for creating a new one: a slot with its +, or with a lock without the plan. */
function CreateCard({
  allowed,
  onCreate,
}: {
  readonly allowed: boolean;
  readonly onCreate: () => void;
}) {
  const { t } = useTranslation('themes');
  const billing = useSellsPlans();
  return (
    <button
      type="button"
      onClick={() => {
        if (allowed) onCreate();
        else if (billing) openSettings('subscription');
      }}
      className="group/create flex min-w-0 flex-col gap-2 text-left outline-none"
    >
      <span
        className={cn(
          'flex h-20 items-center justify-center rounded-card ring-1 ring-inset ring-line transition-[box-shadow,background-color] duration-150 ease-out',
          'group-hover/create:bg-surface-hover group-hover/create:ring-line-strong',
          'group-focus-visible/create:outline-2 group-focus-visible/create:outline-offset-2 group-focus-visible/create:outline-accent-hover',
        )}
      >
        <span className="flex size-8 items-center justify-center rounded-full bg-surface-raised text-secondary shadow-raised">
          {allowed ? (
            <Plus aria-hidden="true" className="size-4" />
          ) : (
            <span data-still-icons className="contents">
              <Lock aria-hidden="true" className="size-4" />
            </span>
          )}
        </span>
      </span>
      <span className="flex flex-col">
        <span className="text-base text-secondary">{t('appearance.create')}</span>
        {allowed || !billing ? null : (
          <span className="text-xs text-muted">{t('appearance.withPlus')}</span>
        )}
      </span>
    </button>
  );
}

/** The menu of one of yours or an installed one: edit, duplicate, publish, share, remove. */
function ThemeMenu({
  theme,
  own,
  canEdit,
  canPublish,
  onEdit,
  onDuplicate,
  onDelete,
}: {
  readonly theme: Theme;
  readonly own: boolean;
  readonly canEdit: boolean;
  readonly canPublish: boolean;
  readonly onEdit: () => void;
  readonly onDuplicate: () => void;
  readonly onDelete: () => void;
}) {
  const { t } = useTranslation(['themes', 'common']);
  const publish = usePublishTheme();
  const remove = useUninstallTheme();

  return (
    <Menu>
      <MenuTrigger asChild>
        <IconButton
          label={t('appearance.actions.menu', { name: theme.name })}
          size="xs"
          tooltip={false}
          className="revealable data-[state=open]:opacity-100"
        >
          <MoreHorizontal aria-hidden="true" />
        </IconButton>
      </MenuTrigger>
      <MenuContent align="end">
        {own && canEdit ? (
          <MenuItem onSelect={onEdit}>
            <Pencil aria-hidden="true" />
            {t('appearance.actions.edit')}
          </MenuItem>
        ) : null}
        {canEdit ? (
          <MenuItem onSelect={onDuplicate}>
            <CopyPlus aria-hidden="true" />
            {t('appearance.actions.duplicate')}
          </MenuItem>
        ) : null}
        {own && !theme.published && canPublish ? (
          <MenuItem
            onSelect={() => {
              publish.mutate({ id: theme.id, publish: true });
            }}
          >
            <Globe aria-hidden="true" />
            {t('appearance.actions.publish')}
          </MenuItem>
        ) : null}
        {own && theme.published ? (
          <MenuItem
            onSelect={() => {
              publish.mutate({ id: theme.id, publish: false });
            }}
          >
            <GlobeLock aria-hidden="true" />
            {t('appearance.actions.unpublish')}
          </MenuItem>
        ) : null}
        {theme.published ? (
          <MenuItem
            onSelect={() => {
              copyWithNotice(themeLink(theme.id), t('common:notices.linkCopied'));
            }}
          >
            <Copy aria-hidden="true" />
            {t('appearance.actions.copyLink')}
          </MenuItem>
        ) : null}
        <MenuSeparator />
        {own ? (
          <MenuItem danger onSelect={onDelete}>
            <Trash2 aria-hidden="true" />
            {t('appearance.actions.delete')}
          </MenuItem>
        ) : (
          <MenuItem
            danger
            onSelect={() => {
              remove.mutate(theme.id);
            }}
          >
            <Trash2 aria-hidden="true" />
            {t('appearance.actions.remove')}
          </MenuItem>
        )}
      </MenuContent>
    </Menu>
  );
}

/**
 * One of the appearance sliders: it shows while you drag (preview, without saving on every
 * step) and is saved on release.
 */
function AppearanceSlider({
  setting,
  title,
  value,
  min,
  max,
  step,
  ends,
  text,
  onPreview,
  onSave,
  children,
}: {
  readonly setting: string;
  readonly title: string;
  readonly value: number;
  readonly min: number;
  readonly max: number;
  readonly step: number;
  readonly ends: readonly [string, string];
  readonly text: (value: number) => string;
  readonly onPreview: (value: number | null) => void;
  readonly onSave: (value: number) => void;
  readonly children?: ReactNode;
}) {
  const [dragging, setDragging] = useState<number | null>(null);
  const shown = dragging ?? value;
  const release = (): void => {
    if (dragging === null) return;
    if (dragging !== value) onSave(dragging);
    setDragging(null);
    onPreview(null);
  };

  return (
    <div data-setting={setting} className="flex flex-col gap-3">
      <div className="flex items-baseline justify-between gap-3">
        <label htmlFor={`slider-${setting}`} className="text-base font-semibold">
          {title}
        </label>
        <output htmlFor={`slider-${setting}`} className="text-sm text-secondary">
          {text(shown)}
        </output>
      </div>
      <input
        id={`slider-${setting}`}
        type="range"
        min={min}
        max={max}
        step={step}
        value={shown}
        aria-valuetext={text(shown)}
        onChange={(event) => {
          const next = Number(event.target.value);
          setDragging(next);
          onPreview(next);
        }}
        onPointerUp={release}
        onKeyUp={release}
        onBlur={release}
        style={sliderFill(shown, min, max)}
        className="slider w-full"
      />
      <div className="flex justify-between text-xs text-muted">
        <span>{ends[0]}</span>
        <span>{ends[1]}</span>
      </div>
      {children}
    </div>
  );
}

export function AppearanceSettings() {
  const { t } = useTranslation(['themes', 'settings']);
  const format = useFormatter();
  const { data: user } = useCurrentUser();
  const { data: settings } = useSettings(Boolean(user));
  const save = useUpdateSettings();
  const systemDark = useSystemDark();
  const { data: myThemes } = useMyThemes(Boolean(user));
  const plan = usePlan();
  const { customThemes, publishThemes, maxCustomThemes } = getEntitlements(null, plan);
  const remove = useDeleteTheme();

  const [draft, setDraft] = useState<ThemeDraft | null>(null);
  const [gallery, setGallery] = useState(false);
  // Before any `return`: hooks always go in the same order (with the editor open it returns
  // earlier, and React gave "Rendered fewer hooks than expected").
  const hasOverture = useSubscription((s) => (s.subscription?.overture ?? null) !== null);
  const [toDelete, setToDelete] = useState<Theme | null>(null);

  if (!settings) return null;

  if (draft) {
    return (
      <ThemeEditor
        draft={draft}
        onExit={() => {
          setDraft(null);
        }}
      />
    );
  }

  const applied = appliedKey(settings);
  const mode = settings.theme;
  const modeBase = mode === 'system' ? (systemDark ? 'dark' : 'light') : mode;
  const accent = settings.uiAccent === null ? null : hexFromInt(settings.uiAccent);
  const own = myThemes?.own ?? [];
  const installed = myThemes?.installed ?? [];
  const full = own.length >= maxCustomThemes;

  const createFrom = (data: ThemeData, name: string, id: string | null = null): void => {
    setDraft({ id, name, data });
  };
  // What's shown now is what's carried into a new theme: the natural starting point.
  const appliedData = (): ThemeData => {
    const fromPeople = [...own, ...installed].find((tm) => tm.id === settings.themeId)?.data;
    const ours =
      settings.themePreset === null ? undefined : findKlangTheme(settings.themePreset)?.data;
    const data = fromPeople ?? ours;
    if (data) return { ...data, background: fromPeople === data ? data.background : null };
    return {
      version: 1,
      base: modeBase,
      colors: themeColors(null, modeBase),
      gradient: null,
      background: null,
    };
  };

  const applyKlang = (theme: 'dark' | 'light' | 'system'): void => {
    save.mutate({ theme, themePreset: null, themeId: null });
  };

  return (
    <div className="flex flex-col gap-9">
      {/* The theme: Klang's and our eight, all free. */}
      <fieldset data-setting="theme" className="flex flex-col gap-3">
        <legend className="pb-3 text-base font-semibold">{t('settings:appearance.theme')}</legend>
        <div className="grid grid-cols-2 gap-x-3 gap-y-4 sm:grid-cols-3 lg:grid-cols-4">
          {(['dark', 'light', 'system'] as const).map((value) => (
            <ThemeCard
              key={value}
              name="theme"
              value={`klang:${value}`}
              active={applied === `klang:${value}`}
              label={t(`settings:appearance.themes.${value}`)}
              onSelect={() => {
                applyKlang(value);
              }}
              thumbnail={
                value === 'system' ? (
                  <span className="grid h-full grid-cols-2">
                    <ThemeThumbnail data={null} base="light" />
                    <ThemeThumbnail data={null} base="dark" />
                  </span>
                ) : (
                  <ThemeThumbnail data={null} base={value} />
                )
              }
            />
          ))}
          {KLANG_THEMES.map((theme) => (
            <ThemeCard
              key={theme.id}
              name="theme"
              value={`preset:${theme.id}`}
              active={applied === `preset:${theme.id}`}
              label={t(`appearance.ours.${theme.id}`)}
              onSelect={() => {
                save.mutate({ themePreset: theme.id, themeId: null });
              }}
              thumbnail={<ThemeThumbnail data={theme.data} />}
            />
          ))}
        </div>
      </fieldset>

      {/* Overture's, only with the pass (docs/06): the API rejects them without it. */}
      {hasOverture ? (
        <fieldset data-setting="overture-themes" className="flex flex-col gap-3">
          <legend className="pb-1 text-base font-semibold">{t('appearance.overture')}</legend>
          <p className="pb-2 text-sm text-muted">{t('appearance.overtureText')}</p>
          <div className="grid grid-cols-2 gap-x-3 gap-y-4 sm:grid-cols-3 lg:grid-cols-4">
            {OVERTURE_THEMES.map((theme) => (
              <ThemeCard
                key={theme.id}
                name="theme"
                value={`preset:${theme.id}`}
                active={applied === `preset:${theme.id}`}
                label={t(`appearance.ours.${theme.id}`)}
                onSelect={() => {
                  save.mutate({ themePreset: theme.id, themeId: null });
                }}
                thumbnail={<ThemeThumbnail data={theme.data} />}
              />
            ))}
          </div>
        </fieldset>
      ) : null}

      {/* Yours and the installed ones. */}
      <fieldset data-setting="custom-themes" className="flex flex-col gap-3">
        <div className="flex items-center justify-between gap-3 pb-3">
          <legend className="text-base font-semibold">{t('appearance.yours')}</legend>
          <Button
            variant="secondary"
            size="sm"
            onClick={() => {
              setGallery(true);
            }}
          >
            <Compass aria-hidden="true" />
            {t('appearance.browse')}
          </Button>
        </div>
        <div className="grid grid-cols-2 gap-x-3 gap-y-4 sm:grid-cols-3 lg:grid-cols-4">
          <CreateCard
            allowed={customThemes && !full}
            onCreate={() => {
              createFrom(appliedData(), t('editor.defaultName'));
            }}
          />
          {[
            ...own.map((theme) => [theme, true] as const),
            ...installed.map((theme) => [theme, false] as const),
          ].map(([theme, isOwn]) => (
            <ThemeCard
              key={theme.id}
              name="theme"
              value={`theme:${theme.id}`}
              active={applied === `theme:${theme.id}`}
              label={theme.name}
              detail={
                isOwn
                  ? theme.published
                    ? t('appearance.published', { count: theme.installCount })
                    : t('appearance.private')
                  : t('appearance.from', { name: theme.author.displayName })
              }
              onSelect={() => {
                save.mutate({ themeId: theme.id, themePreset: null });
              }}
              thumbnail={<ThemeThumbnail data={theme.data} />}
              menu={
                <ThemeMenu
                  theme={theme}
                  own={isOwn}
                  canEdit={customThemes}
                  canPublish={publishThemes}
                  onEdit={() => {
                    createFrom(theme.data, theme.name, theme.id);
                  }}
                  onDuplicate={() => {
                    // Someone else's background can't be carried into one of yours (it's
                    // theirs, docs/02).
                    createFrom(
                      { ...theme.data, background: isOwn ? theme.data.background : null },
                      t('editor.copy', { name: theme.name }),
                    );
                  }}
                  onDelete={() => {
                    setToDelete(theme);
                  }}
                />
              }
            />
          ))}
        </div>
        {customThemes ? (
          full ? (
            <p className="text-sm text-muted">{t('appearance.full', { count: maxCustomThemes })}</p>
          ) : null
        ) : own.length > 0 ? (
          <p className="text-sm text-muted">{t('appearance.noPlan')}</p>
        ) : (
          <p className="text-sm text-muted">{t('appearance.whatIsPaid')}</p>
        )}
      </fieldset>

      {/* Your accent, over any theme. */}
      <fieldset data-setting="accent" className="flex flex-col gap-2">
        <legend className="pb-1 text-base font-semibold">{t('appearance.accent.title')}</legend>
        <p className="pb-2 text-sm text-muted">{t('appearance.accent.hint')}</p>
        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            aria-pressed={accent === null}
            onClick={() => {
              save.mutate({ uiAccent: null });
            }}
            className={cn(
              'flex h-7 items-center gap-1.5 rounded-full px-2.5 text-sm text-secondary ring-1 ring-inset ring-line transition-[background-color,box-shadow] duration-150 ease-out hover:bg-surface-hover',
              'outline-none focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent-hover',
              accent === null && 'bg-surface-selected font-medium text-primary ring-line-strong',
            )}
          >
            {accent === null ? (
              <span data-still-icons className="contents">
                <Check aria-hidden="true" className="size-3.5" />
              </span>
            ) : null}
            {t('appearance.accent.fromTheme')}
          </button>
          {ACCENTS.map((color) => {
            const chosen = accent === color;
            return (
              <button
                key={color}
                type="button"
                aria-label={t('appearance.accent.swatch', { color })}
                aria-pressed={chosen}
                onClick={() => {
                  save.mutate({ uiAccent: intFromHex(color) });
                }}
                style={{ backgroundColor: color }}
                className={cn(
                  'flex size-7 items-center justify-center rounded-full text-white outline-none transition-transform duration-150 ease-out hover:scale-110 active:scale-95 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent-hover',
                  chosen && 'ring-2 ring-primary ring-offset-2 ring-offset-surface-overlay',
                )}
              >
                {chosen ? (
                  <span data-still-icons className="contents">
                    <Check aria-hidden="true" className="size-4" />
                  </span>
                ) : null}
              </button>
            );
          })}
          <label
            className={cn(
              'relative flex size-7 cursor-pointer items-center justify-center overflow-hidden rounded-full bg-[conic-gradient(from_0deg,#ef4444,#f59e0b,#10b981,#06b6d4,#6d4aff,#ec4899,#ef4444)] has-[:focus-visible]:outline-2 has-[:focus-visible]:outline-offset-2 has-[:focus-visible]:outline-accent-hover',
              accent !== null &&
                !ACCENTS.includes(accent) &&
                'ring-2 ring-primary ring-offset-2 ring-offset-surface-overlay',
            )}
          >
            <ColorInput
              label={t('appearance.accent.other')}
              value={accent ?? '#6d4aff'}
              onPreview={(color) => {
                previewAppearance({ accent: color });
              }}
              onCommit={(color) => {
                save.mutate({ uiAccent: intFromHex(color) });
                previewAppearance(null);
              }}
              className="absolute inset-0 cursor-pointer opacity-0"
            />
          </label>
        </div>
      </fieldset>

      <AppearanceSlider
        setting="text-size"
        title={t('appearance.fontSize.title')}
        value={settings.fontScale}
        min={TEXT_SCALE.min}
        max={TEXT_SCALE.max}
        step={TEXT_SCALE.step}
        ends={[t('appearance.fontSize.small'), t('appearance.fontSize.tooBig')]}
        text={(value) => format.number(value / 100, { style: 'percent' })}
        onPreview={(value) => {
          previewAppearance(value === null ? null : { textScale: value });
        }}
        onSave={(fontScale) => {
          save.mutate({ fontScale });
        }}
      >
        <p className="rounded-card bg-surface-raised px-4 py-3 text-message text-primary">
          {t('appearance.fontSize.example')}
        </p>
      </AppearanceSlider>

      <AppearanceSlider
        setting="corners"
        title={t('appearance.corners.title')}
        value={settings.cornerRadius}
        min={RADIUS_SCALE.min}
        max={RADIUS_SCALE.max}
        step={RADIUS_SCALE.step}
        ends={[t('appearance.corners.square'), t('appearance.corners.round')]}
        text={(value) => format.number(value / 100, { style: 'percent' })}
        onPreview={(value) => {
          previewAppearance(value === null ? null : { radiusScale: value });
        }}
        onSave={(cornerRadius) => {
          save.mutate({ cornerRadius });
        }}
      />

      <div className="flex flex-col items-start gap-2 border-t border-line pt-6">
        <Button
          variant="secondary"
          onClick={() => {
            save.mutate(KLANG_APPEARANCE);
          }}
        >
          <RotateCcw aria-hidden="true" />
          {t('appearance.reset.button')}
        </Button>
        <p className="text-sm text-muted text-pretty">
          {/* The address goes in one piece: cut as "… with ?" / "theme=default" it can't be
              copied by eye. */}
          <SafeTrans
            t={t}
            i18nKey="appearance.reset.hint"
            components={{
              code: (
                <code className="whitespace-nowrap rounded-sm bg-surface-raised px-1 py-px font-mono text-[0.92em] text-secondary ring-1 ring-inset ring-line" />
              ),
            }}
          />
        </p>
      </div>

      <ThemeGallery
        open={gallery}
        onOpenChange={setGallery}
        onOpenTheme={(id) => {
          setGallery(false);
          openTheme(id);
        }}
      />

      <ConfirmDialog
        open={toDelete !== null}
        onOpenChange={(open) => {
          if (!open) setToDelete(null);
        }}
        title={t('appearance.delete.title', { name: toDelete?.name ?? '' })}
        action={t('appearance.delete.confirm')}
        pending={remove.isPending}
        onConfirm={() => {
          if (!toDelete) return;
          remove.mutate(toDelete.id, {
            onSuccess: () => {
              setToDelete(null);
            },
          });
        }}
      >
        <p>
          {toDelete?.published || (toDelete?.installCount ?? 0) > 0
            ? t('appearance.delete.textPublished', { count: toDelete?.installCount ?? 0 })
            : t('appearance.delete.text')}
        </p>
      </ConfirmDialog>
    </div>
  );
}
