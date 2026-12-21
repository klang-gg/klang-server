/**
 * Settings › Notifications (docs/02, `notification_preferences`; docs/08, settings), in two
 * blocks that don't mix:
 *
 *  - **In Klang**: what goes into the bell. Always shown. The API enforces it, by not creating
 *    the ones of a type that's off.
 *  - **Sound and notifications**: what tells you someone wrote to you when you're not looking,
 *    on desktop and in the browser (18 October 2026): Klang's message sound, the system
 *    notifications (in the browser, with its permission), about what and from whom, and on
 *    desktop whether a call brings the window to the front.
 *
 * Everything is saved to the account: each switch sends only its key and the API merges it
 * with the rest, so two windows changing different things don't overwrite each other.
 */
import { useGatewayStore } from '@klang/client/gateway-store';
import {
  readNotificationPreferences,
  platform,
  type NotificationPreferencesPatch,
  type DmNotificationsFrom,
  type NotificationPreferences,
} from '@klang/shared';
import { Button, Switch, cn } from '@klang/ui';
import { Check } from '@klang/ui/icons';
import { useId, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';

import {
  requestNotificationPermission,
  useBrowserNotifications,
} from '../lib/browser-notifications.js';
import { useUpdateSettings } from '../lib/session.js';

type BooleanKey = {
  [K in keyof NotificationPreferences]: NotificationPreferences[K] extends boolean ? K : never;
}[keyof NotificationPreferences];

/** Yours, complete; `null` while they haven't arrived (the controls, disabled). */
function usePreferences(): NotificationPreferences | null {
  const saved = useGatewayStore((state) => state.settings?.notificationPreferences);
  const loaded = useGatewayStore((state) => state.settings !== null);
  return loaded ? readNotificationPreferences(saved) : null;
}

function useChange(): (change: NotificationPreferencesPatch) => void {
  const update = useUpdateSettings();
  return (change) => {
    update.mutate({ notificationPreferences: change });
  };
}

/** A line with its switch. The label is the text itself (clicking it works too). */
function PreferenceSwitch({
  title,
  description,
  preferenceKey,
  preferences,
  disabled = false,
  setting,
  large = false,
}: {
  readonly title: string;
  readonly description?: ReactNode;
  readonly preferenceKey: BooleanKey;
  readonly preferences: NotificationPreferences | null;
  readonly disabled?: boolean;
  readonly setting?: string;
  /** A block's main row: with more room. */
  readonly large?: boolean;
}) {
  const change = useChange();
  const value = preferences?.[preferenceKey] ?? true;
  return (
    <div
      data-setting={setting}
      className={cn(
        'flex items-center justify-between gap-6',
        large ? 'py-4' : 'py-2.5',
        disabled && 'opacity-60',
      )}
    >
      <div className="flex min-w-0 flex-col gap-0.5">
        <p className="text-base text-primary">{title}</p>
        {description ? <p className="text-sm text-muted text-pretty">{description}</p> : null}
      </div>
      <Switch
        label={title}
        checked={value}
        disabled={preferences === null || disabled}
        onCheckedChange={(enabled) => {
          change({ [preferenceKey]: enabled });
        }}
      />
    </div>
  );
}

/** A block's heading and what it explains. */
function Block({
  id,
  title,
  description,
  children,
}: {
  readonly id: string;
  readonly title: string;
  readonly description: string;
  readonly children: ReactNode;
}) {
  return (
    <section aria-labelledby={id} className="flex flex-col">
      <h4 id={id} className="text-lg font-semibold text-primary">
        {title}
      </h4>
      <p className="mt-0.5 text-sm text-muted text-pretty">{description}</p>
      <div className="mt-2 flex flex-col">{children}</div>
    </section>
  );
}

/** In Klang: what goes into the bell. */
function InKlang({ preferences }: { readonly preferences: NotificationPreferences | null }) {
  const { t } = useTranslation('settings');
  const id = useId();
  return (
    <Block
      id={`${id}-klang`}
      title={t('notifications.inKlang.title')}
      description={t('notifications.inKlang.description')}
    >
      <div data-setting="bell" className="flex flex-col divide-y divide-line">
        <PreferenceSwitch
          title={t('notifications.inKlang.mentions')}
          preferenceKey="bellMentions"
          preferences={preferences}
        />
        <PreferenceSwitch
          title={t('notifications.inKlang.replies')}
          preferenceKey="bellReplies"
          preferences={preferences}
        />
        <PreferenceSwitch
          title={t('notifications.inKlang.requests')}
          preferenceKey="bellFriendRequests"
          preferences={preferences}
        />
        <PreferenceSwitch
          title={t('notifications.inKlang.accepted')}
          preferenceKey="bellFriendAccepts"
          preferences={preferences}
        />
      </div>
      <p className="pt-2 text-sm text-muted text-pretty">{t('notifications.inKlang.always')}</p>
    </Block>
  );
}

const DM_SOURCES: readonly DmNotificationsFrom[] = ['everyone', 'friends'];

/** Whom DM notifications come from: the same options as "Who can send you direct messages". */
function DmSource({
  preferences,
  disabled,
}: {
  readonly preferences: NotificationPreferences | null;
  readonly disabled: boolean;
}) {
  const { t } = useTranslation('settings');
  const change = useChange();
  const name = useId();
  const current = preferences?.desktopDirectMessagesFrom ?? 'everyone';
  return (
    <fieldset
      data-setting="notify-from"
      disabled={preferences === null || disabled}
      className={cn('flex flex-col py-3', disabled && 'opacity-60')}
    >
      <legend className="float-left w-full text-base text-primary">
        {t('notifications.notices.from')}
      </legend>
      <div className="mt-2 flex max-w-sm flex-col gap-1">
        {DM_SOURCES.map((option) => {
          const active = current === option;
          return (
            <label
              key={option}
              className={cn(
                'relative flex h-11 items-center gap-3 rounded-ui px-3 transition-colors duration-150 ease-out has-[:focus-visible]:outline-2 has-[:focus-visible]:outline-accent-hover',
                disabled ? 'cursor-default' : 'cursor-pointer',
                active ? 'bg-surface-selected' : !disabled && 'hover:bg-surface-raised',
              )}
            >
              <input
                type="radio"
                name={name}
                value={option}
                checked={active}
                onChange={() => {
                  change({ desktopDirectMessagesFrom: option });
                }}
                className="sr-only"
              />
              <span className="min-w-0 flex-1 text-base">
                {option === 'everyone'
                  ? t('notifications.notices.anyone')
                  : t('notifications.notices.friends')}
              </span>
              <span data-still-icons className="flex size-4 shrink-0">
                {active ? <Check aria-hidden="true" className="size-4 text-accent-text" /> : null}
              </span>
            </label>
          );
        })}
      </div>
    </fieldset>
  );
}

/**
 * The browser's permission for notifications, with what can be done: turning them on (with
 * the click, which is the gesture browsers ask for), or saying how to unblock them.
 */
function BrowserNotifications({ disabled }: { readonly disabled: boolean }) {
  const { t } = useTranslation('settings');
  const permission = useBrowserNotifications((state) => state.permission);
  const status =
    permission === 'granted'
      ? t('notifications.notices.browserEnabled')
      : permission === 'denied'
        ? t('notifications.notices.browserBlocked')
        : permission === 'default'
          ? t('notifications.notices.browserNotAsked')
          : t('notifications.notices.browserUnsupported');
  return (
    <div
      data-setting="browser-notifications"
      className={cn('flex items-center justify-between gap-6 py-2.5', disabled && 'opacity-60')}
    >
      <div className="flex min-w-0 flex-col gap-0.5">
        <p className="text-base text-primary">{t('notifications.notices.browser')}</p>
        <p role="status" className="text-sm text-muted text-pretty">
          {status}
        </p>
      </div>
      {permission === 'default' ? (
        <Button
          variant="secondary"
          size="sm"
          disabled={disabled}
          onClick={() => {
            void requestNotificationPermission();
          }}
        >
          {t('notifications.notices.enable')}
        </Button>
      ) : null}
    </div>
  );
}

/** Sound and notifications: what tells you when someone writes and you're not looking. */
function SoundAndNotifications({
  preferences,
}: {
  readonly preferences: NotificationPreferences | null;
}) {
  const { t } = useTranslation('settings');
  const id = useId();
  const desktop = platform.isDesktop();
  const notificationsOff = preferences?.desktopEnabled === false;
  // "Notify me about" applies to both the sound and the notifications: it's only off without both.
  const nothing = preferences !== null && !preferences.desktopEnabled && !preferences.desktopSound;
  const noDms = nothing || preferences?.desktopDirectMessages === false;

  return (
    <Block
      id={`${id}-notifications`}
      title={t('notifications.notices.title')}
      description={t('notifications.notices.description')}
    >
      <div className="flex flex-col divide-y divide-line">
        <PreferenceSwitch
          title={t('notifications.notices.sound')}
          description={t('notifications.notices.soundDescription')}
          preferenceKey="desktopSound"
          preferences={preferences}
          setting="message-sound"
          large
        />
        <PreferenceSwitch
          title={t('notifications.notices.enabled')}
          description={
            desktop
              ? t('notifications.notices.enabledDesktop')
              : t('notifications.notices.enabledBrowser')
          }
          preferenceKey="desktopEnabled"
          preferences={preferences}
          setting="desktop-notifications"
          large
        />
        {desktop ? null : <BrowserNotifications disabled={notificationsOff} />}
      </div>

      <fieldset className="mt-4 flex flex-col" disabled={nothing}>
        <legend className="float-left w-full pb-1 text-sm font-medium text-secondary">
          {t('notifications.notices.notifyAbout')}
        </legend>
        <div className="flex flex-col divide-y divide-line">
          <PreferenceSwitch
            title={t('notifications.notices.dm')}
            preferenceKey="desktopDirectMessages"
            preferences={preferences}
            disabled={nothing}
          />
          <PreferenceSwitch
            title={t('notifications.notices.groups')}
            preferenceKey="desktopGroups"
            preferences={preferences}
            disabled={nothing}
          />
          <PreferenceSwitch
            title={t('notifications.notices.mentions')}
            preferenceKey="desktopMentions"
            preferences={preferences}
            disabled={nothing}
          />
          <PreferenceSwitch
            title={t('notifications.notices.general')}
            preferenceKey="desktopEveryoneAndRoles"
            preferences={preferences}
            disabled={nothing}
          />
          {/* These two have no message sound: they're only system notifications. */}
          <PreferenceSwitch
            title={t('notifications.notices.requests')}
            preferenceKey="desktopFriendRequests"
            preferences={preferences}
            disabled={notificationsOff}
          />
          <PreferenceSwitch
            title={t('notifications.notices.calls')}
            preferenceKey="desktopCalls"
            preferences={preferences}
            disabled={notificationsOff}
          />
        </div>
      </fieldset>

      <div className="mt-2 flex flex-col divide-y divide-line border-t border-line">
        <DmSource preferences={preferences} disabled={noDms} />
        {/* It's not a notification, it's the window: it doesn't depend on the switch above. */}
        {desktop ? (
          <PreferenceSwitch
            title={t('notifications.notices.toFront')}
            description={t('notifications.notices.toFrontDescription')}
            preferenceKey="desktopCallsBringToFront"
            preferences={preferences}
            setting="calls-to-front"
            large
          />
        ) : null}
      </div>
    </Block>
  );
}

/** The "Notifications" section of the settings. */
export function NotificationSettings() {
  const preferences = usePreferences();
  return (
    <div className="flex max-w-xl flex-col gap-10">
      <InKlang preferences={preferences} />
      <SoundAndNotifications preferences={preferences} />
    </div>
  );
}
