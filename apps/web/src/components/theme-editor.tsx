/**
 * The theme editor (Plus and Pro; docs/06, themes): the 23 colours, the frame's gradient and
 * the background image, with the live preview.
 *
 * While you edit, **the whole app** wears the theme (it's a preview: `previsualizar`,
 * lib/appearance.ts) and, to the side, the big thumbnail. On leaving without saving, the
 * previous one comes back by itself. Each pair of colours that doesn't reach its docs/08
 * contrast is flagged, and if the main text isn't readable over the panel or the frame it
 * can't be saved: it's the same floor the API checks.
 */
import {
  KLANG_COLORS,
  BACKGROUND_MAX_BLUR,
  THEME_BACKGROUND_MAX_BYTES,
  THEME_NAME_MAX_LENGTH,
  KLANG_THEMES,
  OVERTURE_THEMES,
  BACKGROUND_MAX_VISIBILITY,
  BACKGROUND_RECOMMENDED_VISIBILITY,
  contrastWarnings,
  themeDataSchema,
  deriveAccent,
  luminance,
  type ThemeColor,
  type ThemeColors,
  type ThemeData,
} from '@klang/shared';
import { Button, IconButton, Input, Switch, TextField, cn } from '@klang/ui';
import { ArrowLeft, Plus, Upload, X } from '@klang/ui/icons';
import { AlertTriangle, CircleCheck } from 'lucide-react';
import { useEffect, useId, useState, type ChangeEvent, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';

import { useFormatter } from '../i18n/format.js';
import { ApiRequestError } from '../lib/api.js';
import { previewAppearance } from '../lib/appearance.js';
import { useUpdateSettings } from '../lib/session.js';
import { setSettingsWide, useSubscription } from '../lib/subscription.js';
import {
  InvalidThemeBackgroundError,
  uploadThemeBackground,
  useCreateTheme,
  useEditTheme,
} from '../lib/themes.js';

import { sliderFill } from './color-input.js';
import { ThemeThumbnail, ThemePreview } from './theme-preview.js';

/** What's being edited: a new one (`id` null) or one of yours. */
export interface ThemeDraft {
  readonly id: string | null;
  readonly name: string;
  readonly data: ThemeData;
}

/** The colours by groups, in the order they're thought of. The keys are i18n keys. */
const GROUPS: readonly {
  readonly key: 'backgrounds' | 'text' | 'accent' | 'states' | 'borders';
  readonly colors: readonly ThemeColor[];
}[] = [
  {
    key: 'backgrounds',
    colors: [
      'surfaceGround',
      'surfaceBase',
      'surfaceRaised',
      'surfaceOverlay',
      'surfaceHover',
      'surfaceSelected',
    ],
  },
  { key: 'text', colors: ['textPrimary', 'textSecondary', 'textMuted'] },
  { key: 'accent', colors: ['accent', 'accentHover', 'accentText', 'accentSoft', 'onAccent'] },
  {
    key: 'states',
    colors: ['online', 'idle', 'dnd', 'danger', 'dangerText', 'success', 'warning'],
  },
  { key: 'borders', colors: ['border', 'borderStrong'] },
];

/** What comes from the accent when it adjusts by itself. */
const FROM_ACCENT: readonly ThemeColor[] = ['accentHover', 'accentText', 'accentSoft', 'onAccent'];

/** Light or dark, by the panel: it decides the shadows and the loading screen. */
function baseOf(colors: ThemeColors): ThemeData['base'] {
  return luminance(colors.surfaceBase) > 0.4 ? 'light' : 'dark';
}

/** `#rrggbbaa` → `#rrggbb` and its opacity in %. */
function splitAlpha(color: string): { readonly hex: string; readonly alpha: number } {
  const alpha = color.length === 9 ? Number.parseInt(color.slice(7, 9), 16) / 255 : 1;
  return { hex: color.slice(0, 7), alpha: Math.round(alpha * 100) };
}

function joinAlpha(hex: string, alpha: number): string {
  if (alpha >= 100) return hex;
  return `${hex}${Math.round((alpha / 100) * 255)
    .toString(16)
    .padStart(2, '0')}`;
}

/** A colour row: the swatch (which opens the picker), its name and its code. */
function ColorRow({
  name,
  value,
  onChange,
  extra,
}: {
  readonly name: string;
  readonly value: string;
  readonly onChange: (color: string) => void;
  readonly extra?: ReactNode;
}) {
  const { t } = useTranslation('themes');
  const id = useId();
  const [typed, setTyped] = useState<string | null>(null);
  const hex = value.slice(0, 7);

  return (
    <div className="flex min-h-10 items-center gap-3">
      <label
        className="relative size-8 shrink-0 cursor-pointer overflow-hidden rounded-ui shadow-raised ring-1 ring-inset ring-line has-[:focus-visible]:outline-2 has-[:focus-visible]:outline-offset-2 has-[:focus-visible]:outline-accent-hover"
        style={{ backgroundColor: hex }}
      >
        <input
          type="color"
          aria-label={name}
          value={hex}
          onChange={(event) => {
            onChange(event.target.value);
          }}
          className="absolute inset-0 cursor-pointer opacity-0"
        />
      </label>
      <label htmlFor={id} className="min-w-0 flex-1 truncate text-base text-secondary">
        {name}
      </label>
      {extra}
      <Input
        id={id}
        aria-label={t('editor.code', { color: name })}
        value={typed ?? hex}
        spellCheck={false}
        maxLength={7}
        onChange={(event) => {
          const text = event.target.value.trim();
          setTyped(text);
          if (/^#[0-9a-fA-F]{6}$/.test(text)) onChange(text.toLowerCase());
        }}
        onBlur={() => {
          setTyped(null);
        }}
        className={cn(
          'h-8 w-[5.5rem] shrink-0 font-mono text-sm uppercase',
          typed !== null && !/^#[0-9a-fA-F]{6}$/.test(typed) && 'ring-danger',
        )}
      />
    </div>
  );
}

function Section({
  title,
  children,
  action,
}: {
  readonly title: string;
  readonly children: ReactNode;
  readonly action?: ReactNode;
}) {
  return (
    <section className="flex flex-col gap-2">
      <div className="flex min-h-8 items-center justify-between gap-3">
        <h4 className="text-base font-semibold">{title}</h4>
        {action}
      </div>
      {children}
    </section>
  );
}

/** A slider with its name and its value, for the gradient and the background. */
function LabeledRange({
  name,
  value,
  min,
  max,
  text,
  onChange,
}: {
  readonly name: string;
  readonly value: number;
  readonly min: number;
  readonly max: number;
  readonly text: string;
  readonly onChange: (value: number) => void;
}) {
  const id = useId();
  return (
    <div className="flex items-center gap-3">
      <label htmlFor={id} className="w-28 shrink-0 text-base text-secondary">
        {name}
      </label>
      <input
        id={id}
        type="range"
        min={min}
        max={max}
        value={value}
        aria-valuetext={text}
        onChange={(event) => {
          onChange(Number(event.target.value));
        }}
        style={sliderFill(value, min, max)}
        className="slider min-w-0 flex-1"
      />
      <output htmlFor={id} className="w-12 shrink-0 text-right text-sm text-secondary">
        {text}
      </output>
    </div>
  );
}

export function ThemeEditor({
  draft,
  onExit,
}: {
  readonly draft: ThemeDraft;
  readonly onExit: () => void;
}) {
  const { t } = useTranslation(['themes', 'settings', 'common']);
  const format = useFormatter();
  const [name, setName] = useState(draft.name);
  const [data, setData] = useState<ThemeData>(draft.data);
  // The rest of the accent adjusts by itself until you touch one of them by hand.
  const [derive, setDerive] = useState(draft.id === null);
  const [uploading, setUploading] = useState(false);
  const [backgroundError, setBackgroundError] = useState<string | null>(null);
  const create = useCreateTheme();
  const edit = useEditTheme();
  const apply = useUpdateSettings();
  const hasOverture = useSubscription((st) => (st.subscription?.overture ?? null) !== null);

  // The whole app is the preview while you edit; on leaving, the previous one comes back.
  // Without your accent on top: what's being edited is the theme's.
  useEffect(() => {
    previewAppearance({ data, accent: null });
  }, [data]);
  useEffect(
    () => () => {
      previewAppearance(null);
    },
    [],
  );
  // Settings widens while the editor is open, so the preview and the buttons fit on the
  // right; leaving the editor (or Settings) narrows it back.
  useEffect(() => {
    setSettingsWide(true);
    return () => {
      setSettingsWide(false);
    };
  }, []);

  const parsed = themeDataSchema.safeParse(data);
  const warnings = contrastWarnings(data.colors);
  const validName = name.trim().length > 0 && name.trim().length <= THEME_NAME_MAX_LENGTH;
  const saving = create.isPending || edit.isPending;
  const error = create.error ?? edit.error;

  const changeColor = (key: ThemeColor, value: string): void => {
    setData((previous) => {
      const colors = { ...previous.colors, [key]: value };
      if (key === 'accent' && derive) {
        Object.assign(colors, deriveAccent(value, baseOf(colors), colors));
      }
      return { ...previous, base: baseOf(colors), colors: colors };
    });
    if (FROM_ACCENT.includes(key)) setDerive(false);
  };

  const startFrom = (source: ThemeData): void => {
    // The colours change; the gradient and the image you already set stay.
    setData((previous) => ({ ...previous, base: source.base, colors: source.colors }));
  };

  const pickBackground = async (event: ChangeEvent<HTMLInputElement>): Promise<void> => {
    const file = event.target.files?.[0];
    event.target.value = '';
    if (!file) return;
    setBackgroundError(null);
    setUploading(true);
    try {
      const url = await uploadThemeBackground(file);
      setData((previous) => ({
        ...previous,
        background: {
          url,
          visibility: previous.background?.visibility ?? 35,
          blur: previous.background?.blur ?? 0,
        },
      }));
    } catch (reason) {
      setBackgroundError(
        reason instanceof InvalidThemeBackgroundError || reason instanceof ApiRequestError
          ? reason.message
          : t('editor.background.uploadFailed'),
      );
    } finally {
      setUploading(false);
    }
  };

  const save = (): void => {
    if (!parsed.success || !validName) return;
    const input = { name: name.trim(), data: parsed.data };
    if (draft.id === null) {
      create.mutate(input, {
        onSuccess: (theme) => {
          // The one you just created is the one you want to see: it's applied.
          apply.mutate({ themeId: theme.id, themePreset: null });
          onExit();
        },
      });
    } else {
      edit.mutate({ id: draft.id, ...input }, { onSuccess: onExit });
    }
  };

  const gradient = data.gradient;
  const background = data.background;

  return (
    // It fades in while Settings widens: the switch to two columns happens under the fade,
    // not as a jump in plain sight.
    <div className="@container flex animate-[fade-in_240ms_var(--ease-out)] flex-col gap-6">
      <div className="flex items-center gap-2">
        <IconButton label={t('editor.back')} size="sm" onClick={onExit}>
          <ArrowLeft aria-hidden="true" />
        </IconButton>
        <h4 className="min-w-0 flex-1 truncate text-xl font-semibold">
          {draft.id === null
            ? t('editor.createTitle')
            : t('editor.editTitle', { name: draft.name })}
        </h4>
      </div>

      <div className="grid gap-8 @2xl:grid-cols-[minmax(0,1fr)_280px]">
        <div className="flex min-w-0 flex-col gap-7">
          <TextField
            label={t('editor.name')}
            value={name}
            maxLength={THEME_NAME_MAX_LENGTH}
            onChange={(event) => {
              setName(event.target.value);
            }}
          />

          <Section title={t('editor.from')}>
            <div className="grid grid-cols-4 gap-2 @md:grid-cols-5">
              {[
                {
                  id: 'dark',
                  name: t('settings:appearance.themes.dark'),
                  data: {
                    version: 1,
                    base: 'dark',
                    colors: KLANG_COLORS.dark,
                    gradient: null,
                    background: null,
                  } as ThemeData,
                },
                {
                  id: 'light',
                  name: t('settings:appearance.themes.light'),
                  data: {
                    version: 1,
                    base: 'light',
                    colors: KLANG_COLORS.light,
                    gradient: null,
                    background: null,
                  } as ThemeData,
                },
                // Overture's, only for whoever has them (docs/06).
                ...[...KLANG_THEMES, ...(hasOverture ? OVERTURE_THEMES : [])].map((theme) => ({
                  id: theme.id,
                  name: t(`appearance.ours.${theme.id}`),
                  data: theme.data,
                })),
              ].map((source) => (
                <button
                  key={source.id}
                  type="button"
                  onClick={() => {
                    startFrom(source.data);
                  }}
                  className="group/from flex min-w-0 flex-col gap-1 text-left outline-none"
                >
                  <span className="block h-10 overflow-hidden rounded-ui ring-1 ring-line transition-[box-shadow] duration-150 ease-out group-hover/from:ring-line-strong group-focus-visible/from:outline-2 group-focus-visible/from:outline-offset-2 group-focus-visible/from:outline-accent-hover">
                    <ThemeThumbnail data={source.data} />
                  </span>
                  <span className="truncate text-xs text-secondary">{source.name}</span>
                </button>
              ))}
            </div>
          </Section>

          {GROUPS.map((group) => (
            <Section
              key={group.key}
              title={t(`editor.groups.${group.key}`)}
              action={
                group.key === 'accent' ? (
                  <label className="flex items-center gap-2 text-sm text-secondary">
                    {t('editor.derive')}
                    <Switch
                      checked={derive}
                      onCheckedChange={(on) => {
                        setDerive(on);
                        if (on) changeColor('accent', data.colors.accent);
                      }}
                    />
                  </label>
                ) : undefined
              }
            >
              <div className="flex flex-col gap-1">
                {group.colors.map((key) => {
                  if (key === 'border') {
                    const { hex, alpha } = splitAlpha(data.colors.border);
                    return (
                      <ColorRow
                        key={key}
                        name={t(`editor.colors.${key}`)}
                        value={hex}
                        onChange={(color) => {
                          changeColor('border', joinAlpha(color, alpha));
                        }}
                        extra={
                          <input
                            type="range"
                            min={0}
                            max={100}
                            value={alpha}
                            aria-label={t('editor.opacity')}
                            aria-valuetext={format.number(alpha / 100, { style: 'percent' })}
                            onChange={(event) => {
                              changeColor('border', joinAlpha(hex, Number(event.target.value)));
                            }}
                            style={sliderFill(alpha, 0, 100)}
                            className="slider w-20 shrink-0"
                          />
                        }
                      />
                    );
                  }
                  return (
                    <ColorRow
                      key={key}
                      name={t(`editor.colors.${key}`)}
                      value={data.colors[key]}
                      onChange={(color) => {
                        changeColor(key, color);
                      }}
                    />
                  );
                })}
              </div>
            </Section>
          ))}

          <Section
            title={t('editor.gradient.title')}
            action={
              <Switch
                label={t('editor.gradient.title')}
                checked={gradient !== null}
                onCheckedChange={(on) => {
                  setData((previous) => ({
                    ...previous,
                    gradient: on
                      ? {
                          angle: 135,
                          colors: [previous.colors.surfaceGround, previous.colors.accentSoft],
                        }
                      : null,
                  }));
                }}
              />
            }
          >
            <p className="text-sm text-muted">{t('editor.gradient.hint')}</p>
            {gradient ? (
              <div className="flex flex-col gap-2 pt-1">
                <LabeledRange
                  name={t('editor.gradient.angle')}
                  value={gradient.angle}
                  min={0}
                  max={360}
                  text={`${String(gradient.angle)}°`}
                  onChange={(angle) => {
                    setData((previous) => ({
                      ...previous,
                      gradient: previous.gradient && { ...previous.gradient, angle: angle },
                    }));
                  }}
                />
                {gradient.colors.map((color, i) => (
                  <ColorRow
                    key={i}
                    name={t('editor.gradient.color', { n: i + 1 })}
                    value={color}
                    onChange={(next) => {
                      setData((previous) => ({
                        ...previous,
                        gradient: previous.gradient && {
                          ...previous.gradient,
                          colors: previous.gradient.colors.map((c, j) => (j === i ? next : c)),
                        },
                      }));
                    }}
                    extra={
                      gradient.colors.length > 2 ? (
                        <IconButton
                          label={t('editor.gradient.remove')}
                          size="xs"
                          onClick={() => {
                            setData((previous) => ({
                              ...previous,
                              gradient: previous.gradient && {
                                ...previous.gradient,
                                colors: previous.gradient.colors.filter((_c, j) => j !== i),
                              },
                            }));
                          }}
                        >
                          <X aria-hidden="true" />
                        </IconButton>
                      ) : undefined
                    }
                  />
                ))}
                {gradient.colors.length < 3 ? (
                  <Button
                    variant="ghost"
                    size="sm"
                    className="self-start"
                    onClick={() => {
                      setData((previous) => ({
                        ...previous,
                        gradient: previous.gradient && {
                          ...previous.gradient,
                          colors: [...previous.gradient.colors, previous.colors.surfaceGround],
                        },
                      }));
                    }}
                  >
                    <Plus aria-hidden="true" />
                    {t('editor.gradient.add')}
                  </Button>
                ) : null}
              </div>
            ) : null}
          </Section>

          <Section title={t('editor.background.title')}>
            <p className="text-sm text-muted">
              {t('editor.background.hint', { size: format.fileSize(THEME_BACKGROUND_MAX_BYTES) })}
            </p>
            <div className="flex flex-wrap items-center gap-3 pt-1">
              {background ? (
                <img
                  src={background.url}
                  alt=""
                  className="h-12 w-20 rounded-ui object-cover ring-1 ring-line"
                />
              ) : null}
              <label
                className={cn(
                  'relative inline-flex h-8 cursor-pointer items-center gap-2 rounded-ui bg-surface-raised px-3 text-sm font-medium shadow-raised transition-[background-color,transform] duration-150 ease-out hover:bg-surface-hover active:scale-[0.97] has-[:focus-visible]:outline-2 has-[:focus-visible]:outline-accent-hover',
                  uploading && 'pointer-events-none opacity-50',
                )}
              >
                <Upload aria-hidden="true" className="size-4" />
                {uploading
                  ? t('editor.background.uploading')
                  : background
                    ? t('editor.background.change')
                    : t('editor.background.upload')}
                <input
                  type="file"
                  accept="image/png,image/jpeg,image/webp"
                  disabled={uploading}
                  onChange={(event) => {
                    void pickBackground(event);
                  }}
                  className="sr-only"
                />
              </label>
              {background ? (
                <Button
                  variant="ghost"
                  size="sm"
                  onClick={() => {
                    setData((previous) => ({ ...previous, background: null }));
                  }}
                >
                  {t('editor.background.remove')}
                </Button>
              ) : null}
            </div>
            {backgroundError ? (
              <p role="alert" className="text-sm text-danger-text">
                {backgroundError}
              </p>
            ) : null}
            {background ? (
              <div className="flex flex-col gap-2 pt-1">
                <LabeledRange
                  name={t('editor.background.visibility')}
                  value={background.visibility}
                  min={5}
                  max={BACKGROUND_MAX_VISIBILITY}
                  text={format.number(background.visibility / 100, { style: 'percent' })}
                  onChange={(visibility) => {
                    setData((previous) => ({
                      ...previous,
                      background: previous.background && {
                        ...previous.background,
                        visibility: visibility,
                      },
                    }));
                  }}
                />
                <LabeledRange
                  name={t('editor.background.blur')}
                  value={background.blur}
                  min={0}
                  max={BACKGROUND_MAX_BLUR}
                  text={`${String(background.blur)} px`}
                  onChange={(blur) => {
                    setData((previous) => ({
                      ...previous,
                      background: previous.background && { ...previous.background, blur: blur },
                    }));
                  }}
                />
                {background.visibility > BACKGROUND_RECOMMENDED_VISIBILITY ? (
                  <p className="text-sm text-warning">{t('editor.background.tooMuch')}</p>
                ) : null}
              </div>
            ) : null}
          </Section>
        </div>

        <aside className="flex flex-col gap-4 self-start @2xl:sticky @2xl:top-0">
          <div className="flex flex-col gap-2">
            <p className="text-xs font-medium text-muted">{t('editor.preview')}</p>
            <ThemePreview data={data} />
            <p className="text-xs text-muted">{t('editor.previewHint')}</p>
          </div>

          <div className="flex flex-col gap-2" aria-live="polite">
            <p className="text-xs font-medium text-muted">{t('editor.contrast.title')}</p>
            {!parsed.success ? (
              <p className="flex gap-2 text-sm text-danger-text">
                <span data-still-icons className="contents">
                  <AlertTriangle aria-hidden="true" className="mt-0.5 size-4 shrink-0" />
                </span>
                {t('editor.contrast.unreadable')}
              </p>
            ) : warnings.length === 0 ? (
              <p className="flex items-center gap-2 text-sm text-secondary">
                <span data-still-icons className="contents">
                  <CircleCheck aria-hidden="true" className="size-4 shrink-0 text-success" />
                </span>
                {t('editor.contrast.good')}
              </p>
            ) : null}
            {warnings.length > 0 ? (
              <ul className="flex flex-col gap-1.5">
                {warnings.slice(0, 6).map((warning) => (
                  <li
                    key={`${warning.foreground}-${warning.background}`}
                    className="flex gap-2 text-sm text-secondary"
                  >
                    <span data-still-icons className="contents">
                      <AlertTriangle
                        aria-hidden="true"
                        className="mt-0.5 size-4 shrink-0 text-warning"
                      />
                    </span>
                    <span>
                      {t('editor.contrast.pair', {
                        foreground: t(`editor.colors.${warning.foreground}`),
                        background: t(`editor.colors.${warning.background}`),
                        ratio: format.number(warning.ratio, { maximumFractionDigits: 1 }),
                        min: format.number(warning.minimum, { maximumFractionDigits: 1 }),
                      })}
                    </span>
                  </li>
                ))}
                {warnings.length > 6 ? (
                  <li className="text-sm text-muted">
                    {t('editor.contrast.more', { count: warnings.length - 6 })}
                  </li>
                ) : null}
              </ul>
            ) : null}
          </div>

          {error ? (
            <p role="alert" className="text-sm text-danger-text">
              {error.message}
            </p>
          ) : null}

          <div className="flex justify-end gap-2">
            <Button variant="ghost" onClick={onExit}>
              {t('common:actions.cancel')}
            </Button>
            <Button disabled={!parsed.success || !validName || saving} onClick={save}>
              {draft.id === null ? t('editor.create') : t('editor.save')}
            </Button>
          </div>
        </aside>
      </div>
    </div>
  );
}
