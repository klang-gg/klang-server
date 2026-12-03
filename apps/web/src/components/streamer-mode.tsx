/**
 * Streamer mode on screen (docs/00; docs/08, streamer mode): the banner on top to leave it
 * with one click, the entry in your card and Settings › Streamer mode.
 *
 * Each piece subscribes to exactly what it needs from the store (lib/streamer-mode.ts). What
 * it hides isn't here: the CSS hides it over `data-private`, without repainting anything.
 */
import { platform, type StreamerModePreferences } from '@klang/shared';
import { MenuItem, Switch } from '@klang/ui';
import { Radio } from 'lucide-react';
import { useTranslation } from 'react-i18next';

import {
  enableStreamerMode,
  setStreamerPreferences,
  disableStreamerMode,
  selectStreamerActive,
  useStreamerMode,
} from '../lib/streamer-mode.js';

/**
 * On top, while it's on: "Streamer mode" and "Turn off". No accent: it's a state, not
 * something that demands your attention; the shape (the broadcast icon) and the place set it
 * apart.
 */
export function StreamerModeBanner() {
  const { t } = useTranslation('people');
  const active = useStreamerMode(selectStreamerActive);
  const program = useStreamerMode((state) => (state.preferences.manual ? null : state.detected));
  if (!active) return null;
  return (
    <p
      role="status"
      data-streamer-banner
      className="flex h-8 shrink-0 animate-[fade-in_200ms_var(--ease-out)] items-center justify-center gap-3 bg-surface-raised text-sm text-secondary"
    >
      <span className="inline-flex min-w-0 items-center gap-1.5">
        <Radio aria-hidden="true" className="size-3.5 shrink-0 text-primary" />
        <span className="font-medium text-primary">{t('streamer.banner')}</span>
        {program ? (
          <span className="truncate text-muted max-sm:hidden">
            {t('streamer.byProgram', { program })}
          </span>
        ) : null}
      </span>
      <button
        type="button"
        onClick={disableStreamerMode}
        className="rounded-ui px-1 font-semibold text-primary underline-offset-2 outline-none hover:underline focus-visible:outline-2 focus-visible:outline-accent-hover"
      >
        {t('streamer.disable')}
      </button>
    </p>
  );
}

/** In your card's menu, under your status: turn it on or off without going to Settings. */
export function StreamerModeMenuItem() {
  const { t } = useTranslation('people');
  const active = useStreamerMode(selectStreamerActive);
  return (
    <MenuItem
      onSelect={() => {
        if (active) disableStreamerMode();
        else enableStreamerMode();
      }}
    >
      <Radio aria-hidden="true" />
      {active ? t('streamer.disableMode') : t('streamer.enableMode')}
    </MenuItem>
  );
}

type HiddenItem = Exclude<keyof StreamerModePreferences, 'manual' | 'automatic'>;

function Toggle({
  title,
  description,
  prefKey,
  setting,
}: {
  readonly title: string;
  readonly description: string;
  readonly prefKey: HiddenItem | 'automatic';
  readonly setting?: string;
}) {
  const value = useStreamerMode((state) => state.preferences[prefKey]);
  return (
    <div data-setting={setting} className="flex items-center justify-between gap-6 py-3">
      <div className="flex min-w-0 flex-col gap-0.5">
        <p className="text-base text-primary">{title}</p>
        <p className="text-sm text-muted text-pretty">{description}</p>
      </div>
      <Switch
        label={title}
        checked={value}
        onCheckedChange={(checked) => {
          setStreamerPreferences({ [prefKey]: checked });
        }}
      />
    </div>
  );
}

/**
 * Settings › Streamer mode: turning it on, the automatic mode (desktop only) and what it
 * hides. It belongs to this device, and it says so.
 */
export function StreamerModeSettings() {
  const { t } = useTranslation('settings');
  const active = useStreamerMode(selectStreamerActive);
  // The program is only named if it's the one that turned it on: by hand, there's no need.
  const program = useStreamerMode((state) => (state.preferences.manual ? null : state.detected));
  const automatic = platform.canDetectStreamingSoftware();

  return (
    <div className="flex max-w-xl flex-col">
      <p className="pb-3 text-sm text-muted text-pretty">{t('streamer.explanation')}</p>
      <div className="flex flex-col divide-y divide-line">
        <div data-setting="streamer-mode" className="flex items-center justify-between gap-6 py-4">
          <div className="flex min-w-0 flex-col gap-0.5">
            <p className="text-base text-primary">{t('streamer.enable.title')}</p>
            <p className="text-sm text-muted text-pretty">
              {active && program
                ? t('streamer.enable.byProgram', { program })
                : t('streamer.enable.description')}
            </p>
          </div>
          <Switch
            label={t('streamer.enable.title')}
            checked={active}
            onCheckedChange={(checked) => {
              if (checked) enableStreamerMode();
              else disableStreamerMode();
            }}
          />
        </div>
        {automatic ? (
          <Toggle
            title={t('streamer.auto.title')}
            description={t('streamer.auto.description')}
            prefKey="automatic"
            setting="streamer-auto"
          />
        ) : (
          <p data-setting="streamer-auto" className="py-3 text-sm text-muted text-pretty">
            {t('streamer.auto.browser')}
          </p>
        )}
      </div>

      <h4 className="pt-6 text-lg font-semibold text-primary">{t('streamer.whatItHides')}</h4>
      <div data-setting="streamer-hides" className="flex flex-col divide-y divide-line">
        <Toggle
          title={t('streamer.data.title')}
          description={t('streamer.data.description')}
          prefKey="personalData"
        />
        <Toggle
          title={t('streamer.invites.title')}
          description={t('streamer.invites.description')}
          prefKey="invites"
        />
        <Toggle
          title={t('streamer.notices.title')}
          description={t('streamer.notices.description')}
          prefKey="notifications"
        />
        <Toggle
          title={t('streamer.sounds.title')}
          description={t('streamer.sounds.description')}
          prefKey="sounds"
        />
      </div>
    </div>
  );
}
