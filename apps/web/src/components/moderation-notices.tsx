/**
 * What the composer says about slowmode and timeouts (docs/02, slowmode, and docs/04,
 * timeouts). Both count down, so each one has its own one-second tick, and only while
 * there's something to count: that way nothing else repaints.
 */
import { useChannelSlowmodeWait } from '@klang/client/slowmode';
import type { PendingVerification } from '@klang/shared';
import { Button, Tooltip } from '@klang/ui';
import { Clock } from '@klang/ui/icons';
import { Link } from '@tanstack/react-router';
import { ShieldCheck, Timer } from 'lucide-react';
import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';

import { useFormatter } from '../i18n/format.js';
import { useNow } from '../lib/games.js';
import { openSettings } from '../lib/subscription.js';

const SECOND_MS = 1000;

/** "0:08": what's left until `until`, refreshed every second while mounted. */
function Countdown({ until }: { readonly until: number }) {
  const f = useFormatter();
  const now = useNow(SECOND_MS);
  return <span className="tabular-nums">{f.countdown((until - now) / SECOND_MS)}</span>;
}

/**
 * To the right of "is typing": "Slowmode is on" and, if you have to wait, how
 * long is left. The wait switches itself off when it's over (lib/slowmode.ts).
 */
export function SlowmodeIndicator({
  channelId,
  seconds,
}: {
  readonly channelId: string;
  readonly seconds: number;
}) {
  const { t } = useTranslation('chat');
  const f = useFormatter();
  const wait = useChannelSlowmodeWait(channelId);
  const waiting = wait > Date.now();

  return (
    <Tooltip label={t('composer.slowmode.every', { duration: f.duration(seconds) })} side="top">
      <p
        data-slowmode
        data-still-icons
        tabIndex={0}
        className="flex h-6 shrink-0 items-center gap-1.5 rounded-ui px-1 text-xs text-secondary outline-none focus-visible:outline-2 focus-visible:outline-accent-hover"
      >
        <Timer aria-hidden="true" className="size-3.5" />
        {waiting ? (
          <span>
            <span className="sr-only">{t('composer.slowmode.waitToSend')}</span>
            <Countdown until={wait} />
          </span>
        ) : (
          t('composer.slowmode.enabled')
        )}
      </p>
    </Tooltip>
  );
}

/**
 * Instead of the composer, for whoever is timed out: what they can't do and how long they have
 * left. When it's over, the gateway sends them their view with the permissions back and the
 * composer returns.
 */
export function TimeoutNotice({ until }: { readonly until: string }) {
  const { t } = useTranslation('chat');
  const f = useFormatter();
  const now = useNow(SECOND_MS);
  const left = Math.max(0, (Date.parse(until) - now) / SECOND_MS);

  // A `div` and not a `p`: the animated icon has a wrapper that's a `div`.
  return (
    <div
      data-timed-out
      data-still-icons
      className="flex min-h-12 items-center gap-2 rounded-card bg-surface-raised px-4 py-2 text-base text-secondary shadow-raised"
    >
      <Clock aria-hidden="true" className="size-4 shrink-0 text-warning" />
      <span>
        {t('conversation.timedOut', {
          timeLeft: f.countdown(left),
        })}
      </span>
    </div>
  );
}

/**
 * Instead of the composer, for whoever the server's **verification level** doesn't let write
 * yet (docs/04, verification level): what the server asks for and what to do. What depends
 * on the person has its button (sign up, verify the email); what is waiting, the countdown
 * with the amber clock, like a timeout, and when it's over the composer returns by itself
 * (`usePendingServerVerification`). The server decides; this only explains it.
 */
export function VerificationNotice({ pending }: { readonly pending: PendingVerification }) {
  const { t } = useTranslation(['chat', 'settings']);
  const waits = pending.until !== null;

  return (
    <div
      data-verification={pending.requirement}
      data-still-icons
      className="flex min-h-12 flex-wrap items-center gap-x-3 gap-y-2 rounded-card bg-surface-raised px-4 py-2 text-base text-secondary shadow-raised"
    >
      <span className="flex min-w-0 flex-1 items-center gap-2">
        {waits ? (
          <Clock aria-hidden="true" className="size-4 shrink-0 text-warning" />
        ) : (
          <ShieldCheck aria-hidden="true" className="size-4 shrink-0 text-muted" />
        )}
        <span className="min-w-0 text-pretty">
          {pending.until === null ? (
            t(`conversation.verification.${pending.requirement}`)
          ) : (
            <VerificationWait requirement={pending.requirement} until={pending.until} />
          )}
        </span>
      </span>
      {pending.requirement === 'registered' ? (
        <Button asChild variant="secondary" size="sm">
          <Link to="/auth/register">{t('settings:common.claimAccount')}</Link>
        </Button>
      ) : pending.requirement === 'email' ? (
        <Button
          variant="secondary"
          size="sm"
          onClick={() => {
            openSettings('account', 'email');
          }}
        >
          {t('conversation.verification.verifyEmail')}
        </Button>
      ) : null}
    </div>
  );
}

/** "6:59 left", counting down, with its own one-second tick. */
function VerificationWait({
  requirement,
  until,
}: {
  readonly requirement: PendingVerification['requirement'];
  readonly until: number;
}) {
  const { t } = useTranslation('chat');
  const f = useFormatter();
  const now = useNow(SECOND_MS);
  const time = f.countdown(Math.max(0, (until - now) / SECOND_MS));
  return requirement === 'member_age'
    ? t('conversation.verification.member_age', { timeLeft: time })
    : t('conversation.verification.account_age', { timeLeft: time });
}

/**
 * Above the composer, for whoever is timed out but can write here: their own open ticket
 * (docs/04, timeouts). It says that here they can, that everywhere else they can only read,
 * and how long they have left, with the same amber clock, small and without a box: the
 * composer is below and it's what matters. The server decides; this only explains it.
 */
export function TimedOutInOwnTicketNotice({ until }: { readonly until: string }) {
  const { t } = useTranslation('chat');
  const f = useFormatter();
  const now = useNow(SECOND_MS);
  const left = Math.max(0, (Date.parse(until) - now) / SECOND_MS);

  return (
    <div
      data-timed-out-in-ticket
      data-still-icons
      className="flex items-start gap-1.5 px-1 pb-1.5 text-sm text-secondary"
    >
      <Clock aria-hidden="true" className="mt-0.5 size-3.5 shrink-0 text-warning" />
      <span className="min-w-0">
        {t('conversation.timedOutInTicket', { timeLeft: f.countdown(left) })}
      </span>
    </div>
  );
}

/** The longest a `setTimeout` waits (about 24.8 days). */
const MAX_TIMEOUT_MS = 2 ** 31 - 1;

/**
 * The timed-out icon next to someone's name (the member list, their profile), with until when.
 * It goes away by itself when it's over: a timer repaints it at that time, because no event
 * arrives when it expires (docs/03, timeouts).
 */
export function TimedOutBadge({ until }: { readonly until: string | null | undefined }) {
  const { t } = useTranslation('servers');
  const f = useFormatter();
  const [, repaint] = useState(0);
  const end = until == null ? Number.NaN : Date.parse(until);
  const active = Number.isFinite(end) && end > Date.now();

  // A timer, not derived state: all it does is repaint at its time.
  useEffect(() => {
    if (!active) return;
    const timer = setTimeout(
      () => {
        repaint((value) => value + 1);
      },
      Math.min(end - Date.now() + 50, MAX_TIMEOUT_MS),
    );
    return () => {
      clearTimeout(timer);
    };
  }, [active, end]);

  if (!active || until == null) return null;
  const label = t('members.timedOut', {
    time: f.date(until, { dateStyle: 'medium', timeStyle: 'short' }),
  });
  return (
    <Tooltip label={label} side="top">
      <span
        role="img"
        aria-label={label}
        data-timed-out-badge
        data-still-icons
        className="flex shrink-0 text-warning"
      >
        <Clock aria-hidden="true" className="size-3.5" />
      </span>
    </Tooltip>
  );
}
