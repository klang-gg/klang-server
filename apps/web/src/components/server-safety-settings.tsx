/**
 * Server settings › Safety (docs/02, raid protection; docs/08): pausing joins, the
 * automatic raid alert, the verification level for writing and the minimum account age for
 * joining. Free for every server, with `MANAGE_GUILD`.
 *
 * Each thing is saved when changed, like the privacy settings: they're switches and options,
 * not a form. What's urgent goes at the top (whether joins are paused, and the button to do it
 * in the middle of a raid); what's set once, below.
 */
import {
  RAID_ALERT,
  MIN_ACCOUNT_AGES,
  JOIN_PAUSE_DURATIONS,
  VERIFICATION_LEVELS,
  type MinAccountAge,
  type JoinPauseDuration,
  type VerificationLevel,
  type Server,
} from '@klang/shared';
import { Button, Menu, MenuContent, MenuItem, MenuTrigger, Switch, cn } from '@klang/ui';
import { Check } from '@klang/ui/icons';
import { ChevronDown, CirclePause, CirclePlay, ShieldAlert } from 'lucide-react';
import { useId } from 'react';
import { useTranslation } from 'react-i18next';

import { useFormatter } from '../i18n/format.js';
import { useJoinsPauseUntilText, useJoinsPaused } from '../lib/raid-protection.js';
import { useJoinsPause, useUpdateServer } from '../lib/servers.js';

import { NativeSelect } from './server-dialogs.js';

/** The state of joins and the button to pause or resume them. */
function JoinsSection({ server }: { readonly server: Server }) {
  const { t } = useTranslation('serverSettings');
  const f = useFormatter();
  const pause = useJoinsPause(server.id);
  const inForce = useJoinsPaused(server);
  const formatUntil = useJoinsPauseUntilText();
  const current = inForce ? server.joinsPause : null;

  return (
    <section aria-labelledby="safety-joins" className="flex flex-col gap-3">
      <h4 id="safety-joins" className="text-lg font-semibold">
        {t('safety.pause.title')}
      </h4>
      {current ? (
        <div
          role="status"
          data-joins-paused={current.automatic ? 'alert' : 'manual'}
          data-still-icons
          className="flex flex-wrap items-center gap-x-4 gap-y-3 rounded-card bg-surface-raised px-4 py-3 shadow-raised ring-1 ring-inset ring-warning/40"
        >
          <CirclePause aria-hidden="true" className="size-5 shrink-0 text-warning" />
          <div className="min-w-0 flex-1">
            <p className="text-base font-medium text-primary">
              {current.automatic ? t('safety.pause.byAlert') : t('safety.pause.paused')}
            </p>
            <p className="text-sm text-secondary">
              {formatUntil(current.until)} {t('safety.pause.invitesRemain')}
            </p>
          </div>
          <Button
            variant="secondary"
            size="sm"
            disabled={pause.isPending}
            onClick={() => {
              pause.mutate('resume');
            }}
          >
            <CirclePlay aria-hidden="true" />
            {t('safety.pause.resume')}
          </Button>
        </div>
      ) : (
        <div className="flex flex-wrap items-center gap-x-4 gap-y-3">
          <p className="min-w-0 flex-1 text-sm text-secondary text-pretty">
            {t('safety.pause.explanation')}
          </p>
          <Menu>
            <MenuTrigger asChild>
              <Button variant="secondary" size="sm" disabled={pause.isPending}>
                <CirclePause aria-hidden="true" />
                {t('safety.pause.pause')}
                <ChevronDown aria-hidden="true" />
              </Button>
            </MenuTrigger>
            <MenuContent align="end">
              {JOIN_PAUSE_DURATIONS.map((seconds: JoinPauseDuration) => (
                <MenuItem
                  key={seconds}
                  onSelect={() => {
                    pause.mutate({ durationSeconds: seconds });
                  }}
                >
                  {t('safety.pause.forDuration', { duration: f.duration(seconds) })}
                </MenuItem>
              ))}
              <MenuItem
                onSelect={() => {
                  pause.mutate({ durationSeconds: null });
                }}
              >
                {t('safety.pause.untilResumed')}
              </MenuItem>
            </MenuContent>
          </Menu>
        </div>
      )}
      {pause.isError ? (
        <p role="alert" className="text-sm text-danger-text">
          {pause.error.message}
        </p>
      ) : null}
    </section>
  );
}

/** The automatic alert: the switch and what it does, with its numbers. */
function RaidAlertSection({ server }: { readonly server: Server }) {
  const { t } = useTranslation('serverSettings');
  const f = useFormatter();
  const update = useUpdateServer(server.id);

  return (
    <section className="flex flex-col gap-2">
      <label className="flex items-center gap-4 rounded-card bg-surface-raised px-4 py-3 shadow-raised">
        <span data-still-icons className="flex shrink-0 self-start pt-0.5">
          <ShieldAlert aria-hidden="true" className="size-5 text-muted" />
        </span>
        <span className="min-w-0 flex-1">
          <span className="block text-base font-medium">{t('safety.alert.title')}</span>
          <span className="block text-sm text-muted text-pretty">
            {t('safety.alert.description', {
              min: RAID_ALERT.min,
              percent: f.number(RAID_ALERT.ratio, { style: 'percent' }),
              max: RAID_ALERT.max,
              window: f.duration(RAID_ALERT.windowSeconds),
              pause: f.duration(RAID_ALERT.pauseSeconds),
              grace: f.duration(RAID_ALERT.graceSeconds),
            })}
          </span>
        </span>
        <Switch
          checked={server.raidAlerts}
          label={t('safety.alert.title')}
          disabled={update.isPending}
          onCheckedChange={(raidAlerts) => {
            update.mutate({ raidAlerts });
          }}
        />
      </label>
      {update.isError ? (
        <p role="alert" className="text-sm text-danger-text">
          {update.error.message}
        </p>
      ) : null}
    </section>
  );
}

/**
 * The verification level: five options in sight, each with what it asks for (they add up),
 * like "Who can send you direct messages". It limits writing, not joining.
 */
function VerificationLevelSection({ server }: { readonly server: Server }) {
  const { t } = useTranslation('serverSettings');
  const update = useUpdateServer(server.id);
  const name = useId();
  const descriptionId = `${name}-description`;

  return (
    <fieldset
      data-setting="verification-level"
      aria-describedby={descriptionId}
      className="flex flex-col"
    >
      <legend className="float-left w-full text-lg font-semibold">{t('safety.level.title')}</legend>
      <p id={descriptionId} className="mt-1 text-sm text-secondary text-pretty">
        {t('safety.level.description')}
      </p>
      <div className="mt-3 flex max-w-lg flex-col gap-1">
        {VERIFICATION_LEVELS.map((level: VerificationLevel) => {
          const active = server.verificationLevel === level;
          return (
            <label
              key={level}
              className={cn(
                'relative flex min-h-11 cursor-pointer items-center gap-3 rounded-ui px-3 py-2 transition-colors duration-150 ease-out has-[:focus-visible]:outline-2 has-[:focus-visible]:outline-accent-hover',
                active ? 'bg-surface-selected' : 'hover:bg-surface-raised',
              )}
            >
              <input
                type="radio"
                name={name}
                value={level}
                checked={active}
                disabled={update.isPending}
                onChange={() => {
                  update.mutate({ verificationLevel: level });
                }}
                className="sr-only"
              />
              <span className="min-w-0 flex-1">
                <span className="block text-base">{t(`safety.level.options.${level}.title`)}</span>
                <span className="block text-sm text-muted">
                  {t(`safety.level.options.${level}.description`)}
                </span>
              </span>
              <span data-still-icons className="flex size-4 shrink-0">
                {active ? <Check aria-hidden="true" className="size-4 text-accent-text" /> : null}
              </span>
            </label>
          );
        })}
      </div>
      <p className="mt-3 max-w-lg text-sm text-muted text-pretty">{t('safety.level.exempt')}</p>
      {update.isError ? (
        <p role="alert" className="mt-2 text-sm text-danger-text">
          {update.error.message}
        </p>
      ) : null}
    </fieldset>
  );
}

/** The minimum account age for joining: a dropdown with the five there are. */
function MinAccountAgeSection({ server }: { readonly server: Server }) {
  const { t } = useTranslation('serverSettings');
  const f = useFormatter();
  const update = useUpdateServer(server.id);

  return (
    <section className="flex max-w-lg flex-col gap-2">
      <h4 className="text-lg font-semibold">{t('safety.accountAge.title')}</h4>
      <p className="text-sm text-secondary text-pretty">{t('safety.accountAge.description')}</p>
      <NativeSelect
        label={t('safety.accountAge.label')}
        value={String(server.minAccountAgeSeconds)}
        onChange={(value) => {
          update.mutate({ minAccountAgeSeconds: Number(value) as MinAccountAge });
        }}
      >
        {MIN_ACCOUNT_AGES.map((seconds) => (
          <option key={seconds} value={seconds}>
            {seconds === 0
              ? t('safety.accountAge.noMinimum')
              : t('safety.accountAge.atLeast', { duration: f.duration(seconds) })}
          </option>
        ))}
      </NativeSelect>
      {update.isError ? (
        <p role="alert" className="text-sm text-danger-text">
          {update.error.message}
        </p>
      ) : null}
    </section>
  );
}

export function ServerSafetySettings({ server }: { readonly server: Server }) {
  const { t } = useTranslation('serverSettings');

  return (
    <div className="flex flex-col">
      <h3 className="pb-2 text-2xl font-semibold">{t('sections.safety')}</h3>
      <p className="max-w-lg pb-6 text-sm text-secondary text-pretty">{t('safety.explanation')}</p>
      <div className="flex max-w-xl flex-col gap-8">
        <JoinsSection server={server} />
        <RaidAlertSection server={server} />
        <VerificationLevelSection server={server} />
        <MinAccountAgeSection server={server} />
      </div>
    </div>
  );
}
