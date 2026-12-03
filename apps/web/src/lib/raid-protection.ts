/**
 * Raid protection, on the web's side (docs/02, raid protection). The API decides;
 * here it's explained with the same rules (`@klang/shared`): why someone can't write and
 * when they'll be able to, and whether a server's joins are paused.
 */
import type { GuildRaidAlertPayload } from '@klang/protocol';
import {
  isVerificationExempt,
  isJoinsPauseActive,
  pendingVerification,
  type PublicUser,
  type Server,
  type PendingVerification,
} from '@klang/shared';
import { showToast } from '@klang/ui';
import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';

import { formatter, useFormatter } from '../i18n/format.js';
import { translate } from '../i18n/index.js';

/** The longest a `setTimeout` waits (about 24.8 days). */
const MAX_MS = 2 ** 31 - 1;

/**
 * What someone is missing to write in a server because of its verification level, or
 * `null` if nothing (no level, exempt or already meets it). Exempt: the owner, whoever has
 * `ADMINISTRATOR` and whoever has any role, as in the API.
 */
export function pendingServerVerification(
  server: Server | null | undefined,
  user: PublicUser | null | undefined,
  now: number = Date.now(),
): PendingVerification | null {
  if (!server || !user || server.verificationLevel === 'none') return null;
  const exempt = isVerificationExempt({
    isOwner: server.ownerId === user.id,
    roles: server.me.roleIds.length,
    permissions: BigInt(server.permissions),
  });
  if (exempt) return null;
  return pendingVerification(
    {
      level: server.verificationLevel,
      anonymous: user.isAnonymous,
      emailVerified: user.emailVerified,
      accountCreatedAt: Date.parse(user.createdAt),
      memberSince: Date.parse(server.me.joinedAt),
    },
    now,
  );
}

/**
 * `pendingServerVerification`, repainting at its time: when the wait ends (the 10 minutes)
 * no event arrives, so a timer looks again right then and the composer comes back by
 * itself. What depends on the person (signing up, verifying the email) arrives with their
 * `USER_UPDATE`, which already repaints.
 */
export function usePendingServerVerification(
  server: Server | null | undefined,
  user: PublicUser | null | undefined,
): PendingVerification | null {
  const [, repaint] = useState(0);
  const pending = pendingServerVerification(server, user);
  const until = pending?.until ?? null;

  // A timer, not derived state: all it does is paint again at its time.
  useEffect(() => {
    if (until === null) return;
    const timer = setTimeout(
      () => {
        repaint((value) => value + 1);
      },
      Math.min(Math.max(0, until - Date.now()) + 50, MAX_MS),
    );
    return () => {
      clearTimeout(timer);
    };
  }, [until]);

  return pending;
}

/**
 * Whether a server's joins are paused now, repainting when the pause ends: no event arrives
 * when it expires (docs/03).
 */
export function useJoinsPaused(server: Server | null | undefined): boolean {
  const [, repaint] = useState(0);
  const pause = server?.joinsPause ?? null;
  const active = isJoinsPauseActive(pause);
  const until = active && pause?.until != null ? Date.parse(pause.until) : null;

  useEffect(() => {
    if (until === null) return;
    const timer = setTimeout(
      () => {
        repaint((value) => value + 1);
      },
      Math.min(Math.max(0, until - Date.now()) + 50, MAX_MS),
    );
    return () => {
      clearTimeout(timer);
    };
  }, [until]);

  return active;
}

/** How a pause is told: "Until 18:00", "Until Oct 25, 18:00" or endless. */
export function useJoinsPauseUntilText(): (until: string | null) => string {
  const { t } = useTranslation('serverSettings');
  const f = useFormatter();
  return (until) => {
    if (until === null) return t('safety.pause.indefinite');
    const date = new Date(until);
    const today = new Date();
    const sameDay = date.toDateString() === today.toDateString();
    return sameDay
      ? t('safety.pause.untilTime', { time: f.time(date) })
      : t('safety.pause.untilDate', {
          date: f.date(date, { dateStyle: 'medium', timeStyle: 'short' }),
        });
  };
}

/**
 * The raid alert has paused a server's joins (`GUILD_RAID_ALERT`, docs/03): it only reaches
 * whoever manages it. A short notice, with how long the pause lasts, that doesn't cover the
 * strip of the channel list (it stays in view with "Resume" while it lasts); how many people
 * joined stays in the audit log.
 */
export function notifyRaidAlert(alert: GuildRaidAlertPayload, serverName: string): void {
  const f = formatter();
  showToast(
    translate('raids.notice', {
      ns: 'servers',
      server: serverName,
      pause: f.timeLeft(Math.max(0, (Date.parse(alert.until) - Date.now()) / 1000)),
    }),
    { kind: 'error' },
  );
}
