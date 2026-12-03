/**
 * Timeouts on the client (docs/04, timeouts): the request, and the notice to whoever is
 * timed out.
 *
 * The server decides (the permission, the hierarchy, the duration); here we ask and tell.
 * The member list and the composer find out by themselves: through `GUILD_MEMBER_UPDATE` and
 * through the rebuilt server view.
 */
import { isTimedOutNow, type GuildMember, type Server } from '@klang/shared';
import { showToast } from '@klang/ui';
import { useMutation } from '@tanstack/react-query';

import { formatter } from '../i18n/format.js';
import { translate } from '../i18n/index.js';

import { api } from './api.js';

/** Time someone out for `segundos` from now, or remove it with `null`. */
export function useTimeout(guildId: string) {
  return useMutation({
    mutationFn: ({ userId, seconds }: { userId: string; seconds: number | null }) =>
      seconds === null
        ? api.delete(`/api/v1/guilds/${guildId}/members/${userId}/timeout`)
        : api.put<GuildMember>(`/api/v1/guilds/${guildId}/members/${userId}/timeout`, {
            seconds,
          }),
  });
}

/** Whether someone is timed out now, according to their member. */
export function isMemberTimedOutNow(
  member: Pick<GuildMember, 'communicationDisabledUntil'> | undefined,
  now = Date.now(),
): boolean {
  return isTimedOutNow(member?.communicationDisabledUntil, now);
}

/** In which servers you know you're timed out, and until when: to notify only once of each thing. */
const notified = new Map<string, string>();

/**
 * What to tell a person when their own member arrives (`GUILD_MEMBER_UPDATE`): that they've
 * been timed out (and until when), that it was removed, or nothing. Pure except for what was
 * already notified, for the tests.
 */
export function ownTimeoutChange(
  member: GuildMember,
  myId: string | undefined,
  now = Date.now(),
): 'timedOut' | 'released' | null {
  if (myId === undefined || member.user.id !== myId) return null;
  const until = member.communicationDisabledUntil ?? null;
  if (until !== null && isTimedOutNow(until, now)) {
    if (notified.get(member.guildId) === until) return null;
    notified.set(member.guildId, until);
    return 'timedOut';
  }
  if (!notified.has(member.guildId)) return null;
  notified.delete(member.guildId);
  return 'released';
}

/**
 * Notifies whoever was just timed out (or released) in a server, at once. The composer
 * already closes by itself with its new view; this says why and how long it lasts.
 */
export function notifyOwnTimeout(
  member: GuildMember,
  myId: string | undefined,
  servers: readonly Pick<Server, 'id' | 'name'>[],
): void {
  const change = ownTimeoutChange(member, myId);
  if (change === null) return;
  const serverName = servers.find((s) => s.id === member.guildId)?.name ?? '';
  if (change === 'released') {
    showToast(translate('timeout.releasedNotice', { ns: 'servers', server: serverName }));
    return;
  }
  const seconds = (Date.parse(member.communicationDisabledUntil ?? '') - Date.now()) / 1000;
  showToast(
    translate('timeout.timedOutNotice', {
      ns: 'servers',
      server: serverName,
      duration: formatter().duration(roundTimeoutDuration(seconds)),
    }),
    { kind: 'error' },
  );
}

/**
 * What's left of a just-set timeout, rounded to what was chosen: at five minutes a few
 * milliseconds are missing when the notice arrives, and "299 seconds" isn't what anyone asked
 * for. From one minute up, to whole minutes.
 */
export function roundTimeoutDuration(seconds: number): number {
  return seconds >= 60 ? Math.round(seconds / 60) * 60 : Math.max(1, Math.round(seconds));
}
