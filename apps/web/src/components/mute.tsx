/**
 * Muting from the menus, and the mark of what's muted (docs/03, muting; October 18,
 * 2026), as in Discord.
 *
 * In the menus (the right click of a server, of a channel, of a category and of a
 * conversation, and the server name's dropdown), "Mute server ›" (or channel, category or
 * conversation) with the durations; if it already is, "Unmute" with until when underneath.
 * The mark is the struck-through bell, dimmed, next to the name: it says how something is,
 * it's not an action, and it doesn't move (docs/08, status icons never animate).
 *
 * Next to muting a server, its notification level (Klang 0.0.24): "Notifications ›" with
 * every message, only mentions or nothing.
 */
import { useMuteUntil, useNotificationLevel } from '@klang/client/gateway-store';
import {
  MUTE_DURATIONS,
  NOTIFICATION_LEVELS,
  type MuteScope,
  type MuteDuration,
  type NotificationLevel,
} from '@klang/shared';
import {
  MenuItem,
  MenuItemWithDetail,
  MenuRadioGroup,
  MenuRadioItem,
  MenuSub,
  MenuSubContent,
  MenuSubTrigger,
  Tooltip,
  cn,
} from '@klang/ui';
import { AtSign, Bell, BellOff, BellRing, MessagesSquare } from 'lucide-react';
import type { ReactNode } from 'react';
import { useTranslation } from 'react-i18next';

import { useFormatter } from '../i18n/format.js';
import { unmute, mute } from '../lib/mutes.js';
import { setNotificationLevel } from '../lib/notification-levels.js';

/**
 * What's being muted, to say it in the menu. The values are part of i18n keys
 * (`mute.remove.<value>`).
 */
export type MuteTarget = 'server' | 'channel' | 'category' | 'conversation';

const DURATION_KEY = {
  900: 'fifteenMinutes',
  3_600: 'oneHour',
  28_800: 'eightHours',
  86_400: 'oneDay',
} as const satisfies Record<MuteDuration, string>;

/** Whether two moments fall on the same day, in the viewer's time zone. */
function sameDay(a: number, b: number): boolean {
  return new Date(a).toDateString() === new Date(b).toDateString();
}

/**
 * Until when, in one sentence: "Muted until 18:30", "… until tomorrow at 9:15" (no article:
 * `hasta las 1:30` isn't said; it's 24 hours at most) or "Muted until you turn it back on".
 */
export function useMutedUntilText(): (until: number, now?: number) => string {
  const { t } = useTranslation('menus');
  const f = useFormatter();
  return (until, now = Date.now()) => {
    if (!Number.isFinite(until)) return t('mute.indefinite');
    const time = f.time(until);
    return sameDay(until, now) ? t('mute.untilToday', { time }) : t('mute.untilTomorrow', { time });
  };
}

/**
 * The mute options in a menu: the submenu with the durations or, if it already is, unmuting.
 * It's painted at once and saved behind (`silenciar`, lib/mutes.ts).
 */
export function MuteOptions({
  scope,
  id,
  target,
}: {
  readonly scope: MuteScope;
  readonly id: string;
  readonly target: MuteTarget;
}) {
  const { t } = useTranslation('menus');
  const until = useMuteUntil(scope, id);
  const untilText = useMutedUntilText();

  if (until !== undefined) {
    return (
      <MenuItemWithDetail
        icon={<BellRing />}
        label={t(`mute.remove.${target}`)}
        description={untilText(until)}
        onSelect={() => {
          unmute(scope, id);
        }}
      />
    );
  }

  return (
    <MenuSub>
      <MenuSubTrigger>
        <BellOff aria-hidden="true" />
        {t(`mute.mute.${target}`)}
      </MenuSubTrigger>
      <MenuSubContent>
        {MUTE_DURATIONS.map((seconds) => (
          <MenuItem
            key={seconds}
            onSelect={() => {
              mute(scope, id, seconds);
            }}
          >
            {t(`mute.forDuration.${DURATION_KEY[seconds]}`)}
          </MenuItem>
        ))}
        <MenuItem
          onSelect={() => {
            mute(scope, id, null);
          }}
        >
          {t('mute.untilTurnedOn')}
        </MenuItem>
      </MenuSubContent>
    </MenuSub>
  );
}

const LEVEL_ICON_CLASS = 'size-4 text-secondary';
const LEVEL_ICON = {
  all: <MessagesSquare className={LEVEL_ICON_CLASS} />,
  mentions: <AtSign className={LEVEL_ICON_CLASS} />,
  nothing: <BellOff className={LEVEL_ICON_CLASS} />,
} as const satisfies Record<NotificationLevel, ReactNode>;

/**
 * Your notification level in a server (docs/03, notification level; Klang 0.0.24), as a
 * submenu with the three options, the chosen one checked. It's painted at once and saved
 * behind (lib/notification-levels.ts).
 */
export function NotificationLevelOptions({ guildId }: { readonly guildId: string }) {
  const { t } = useTranslation('menus');
  const level = useNotificationLevel(guildId);
  return (
    <MenuSub>
      <MenuSubTrigger>
        <Bell aria-hidden="true" />
        {t('notificationLevel.title')}
      </MenuSubTrigger>
      <MenuSubContent className="w-72">
        <MenuRadioGroup
          value={level}
          onValueChange={(next: NotificationLevel) => {
            setNotificationLevel(guildId, next);
          }}
        >
          {NOTIFICATION_LEVELS.map((option) => (
            <MenuRadioItem
              key={option}
              value={option}
              icon={LEVEL_ICON[option]}
              label={t(`notificationLevel.${option}`)}
              description={t(`notificationLevel.${option}Detail`)}
            />
          ))}
        </MenuRadioGroup>
      </MenuSubContent>
    </MenuSub>
  );
}

/**
 * The struck-through bell next to the name of what's muted, with until when in its tooltip
 * and for the screen reader. Nothing if it isn't muted.
 */
export function MuteIndicator({
  scope,
  id,
  className,
}: {
  readonly scope: MuteScope;
  readonly id: string;
  readonly className?: string | undefined;
}) {
  const until = useMuteUntil(scope, id);
  const untilText = useMutedUntilText();
  if (until === undefined) return null;
  const label = untilText(until);
  return (
    <Tooltip label={label}>
      <span
        role="img"
        aria-label={label}
        data-still-icons
        className={cn('flex shrink-0 items-center text-muted', className)}
      >
        <BellOff aria-hidden="true" className="size-3.5" />
      </span>
    </Tooltip>
  );
}
