/**
 * Settings › Security › "Active sessions" (docs/09): where your account is signed in, to
 * close the one you don't recognise.
 *
 * One row per session, this device's first (the API decides): the chip with what it is
 * (the "K" for the desktop app, a screen or a phone), "Chrome on Windows" and below it
 * when it was last used and the IP. Last activity has one-day precision (docs/02), so it
 * says "Active today" or "Active 3 days ago", never a time.
 *
 * Closing one asks for confirmation and is painted at once (it is removed from the list
 * before the API answers, and comes back with a toast if it fails); the gateway sends that
 * device to the sign-in screen (4012, docs/03). Closing this one is signing out. The list
 * is fetched when the section opens and again when the gateway says it changed
 * (`SESSIONS_UPDATE`: a session closed or a sign-in elsewhere), without polling.
 */
import {
  activeToday,
  sessionName,
  useCloseOtherSessions,
  useCloseSession,
  useOpenSessions,
} from '@klang/client/open-sessions';
import type { OpenSession } from '@klang/shared';
import { Button, IconButton, Logo, showToast } from '@klang/ui';
import { LogOut } from '@klang/ui/icons';
import { Monitor, MonitorSmartphone, Smartphone } from 'lucide-react';
import { useState } from 'react';
import { useTranslation } from 'react-i18next';

import { useFormatter } from '../i18n/format.js';
import { longDate, exitToSignIn } from '../lib/account.js';
import { ApiRequestError } from '../lib/api.js';

import { ConfirmDialog } from './confirm-dialog.js';

/** "Chrome on Windows", "Desktop app on macOS"… with whatever is known. */
function useNameOf(): (session: OpenSession) => string {
  const { t } = useTranslation('settings');
  return (session) => {
    const name = sessionName(session);
    switch (name.key) {
      case 'app':
        return t('security.sessions.app');
      case 'appOn':
        return t('security.sessions.appOn', { os: name.os });
      case 'mobileApp':
        return t('security.sessions.mobileApp');
      case 'mobileAppOn':
        return t('security.sessions.mobileAppOn', { os: name.os });
      case 'browserOn':
        return t('security.sessions.browserOn', { browser: name.browser, os: name.os });
      case 'browser':
        return name.browser;
      case 'unknownBrowserOn':
        return t('security.sessions.unknownBrowserOn', { os: name.os });
      case 'unknown':
        return t('security.sessions.unknown');
    }
  };
}

/** The 40 px chip with what the device is. It is a status icon: it doesn't move. */
function DeviceChip({ device }: { readonly device: OpenSession['device'] }) {
  return (
    <span
      aria-hidden="true"
      data-still-icons
      className="relative flex size-10 shrink-0 items-center justify-center rounded-card bg-surface-hover text-secondary"
    >
      {device === 'desktop-app' ? (
        <Logo className="size-5" />
      ) : device === 'mobile' || device === 'mobile-app' ? (
        <Smartphone className="size-5" />
      ) : device === 'computer' ? (
        <Monitor className="size-5" />
      ) : (
        <MonitorSmartphone className="size-5" />
      )}
      <span className="pointer-events-none absolute inset-0 rounded-[inherit] ring-1 ring-inset ring-line" />
    </span>
  );
}

function SessionRow({
  session,
  now,
  onClose,
}: {
  readonly session: OpenSession;
  readonly now: number;
  readonly onClose: (session: OpenSession) => void;
}) {
  const { t } = useTranslation('settings');
  const f = useFormatter();
  const name = useNameOf()(session);
  const today = activeToday(session, now);

  return (
    <li
      data-session={session.current ? 'current' : 'other'}
      className="flex min-h-14 items-center gap-3 rounded-ui px-2 py-2"
    >
      <DeviceChip device={session.device} />
      <div className="min-w-0 flex-1 leading-tight">
        <p className="truncate text-base font-medium text-primary">{name}</p>
        <p className="flex flex-wrap gap-x-3 text-sm text-muted">
          {session.current ? (
            <span className="font-medium text-secondary">{t('security.sessions.thisDevice')}</span>
          ) : (
            <span title={t('security.sessions.openedAt', { date: longDate(session.createdAt) })}>
              {today
                ? t('security.sessions.activeToday')
                : t('security.sessions.activeAgo', {
                    when: f.timeAgo(session.lastActiveAt, now),
                  })}
            </span>
          )}
          {session.ipAddress === null ? null : (
            <span className="tabular-nums">
              {t('security.sessions.ip', { ip: session.ipAddress })}
            </span>
          )}
        </p>
      </div>
      <IconButton
        label={t('security.sessions.close')}
        size="sm"
        className="hover:text-danger-text"
        onClick={() => {
          onClose(session);
        }}
      >
        <LogOut aria-hidden="true" />
      </IconButton>
    </li>
  );
}

export function OpenSessions() {
  const { t } = useTranslation(['settings', 'common']);
  // With one-day precision: it doesn't need to advance while it is being looked at.
  const [now] = useState(() => Date.now());
  const nameOf = useNameOf();
  // The one about to be closed stays set when the dialog closes: otherwise its title would
  // change while it goes away.
  const [closing, setClosing] = useState<OpenSession | null>(null);
  const [confirming, setConfirming] = useState(false);
  const [closingOthers, setClosingOthers] = useState(false);

  const sessions = useOpenSessions();
  // The list has already come back when this is called.
  const onFailure = (error: unknown) => {
    showToast(error instanceof ApiRequestError ? error.message : t('security.sessions.error'), {
      kind: 'error',
    });
  };
  // This one is signing out. The API has already deleted the cookie; the gateway also cuts it off.
  const closeOne = useCloseSession({ onFailure, onClosedHere: exitToSignIn });
  const closeOthers = useCloseOtherSessions({ onFailure });

  const list = sessions.data ?? [];
  const hasOthers = list.some((session) => !session.current);

  return (
    <section data-setting="sessions" aria-labelledby="open-sessions" className="py-4">
      <div className="flex items-center justify-between gap-6 pb-2 max-sm:flex-col max-sm:items-start">
        <div className="flex min-w-0 flex-col gap-0.5">
          <h4 id="open-sessions" className="text-base text-primary">
            {t('security.sessions.title')}
          </h4>
          <p className="text-sm text-muted text-pretty">{t('security.sessions.description')}</p>
        </div>
        {hasOthers ? (
          <Button
            variant="secondary"
            className="shrink-0"
            onClick={() => {
              setClosingOthers(true);
            }}
          >
            {t('security.sessions.logOutOthers')}
          </Button>
        ) : null}
      </div>

      {sessions.isPending ? (
        <div className="-mx-2 flex flex-col gap-0.5 pt-1" aria-hidden="true">
          <span className="h-14 animate-pulse rounded-ui bg-surface-raised" />
          <span className="h-14 animate-pulse rounded-ui bg-surface-raised" />
        </div>
      ) : sessions.isError ? (
        <div className="flex items-center gap-3 pt-1">
          <p role="alert" className="text-sm text-danger-text">
            {t('security.sessions.error')}
          </p>
          <Button
            variant="ghost"
            size="sm"
            onClick={() => {
              void sessions.refetch();
            }}
          >
            {t('common:actions.retry')}
          </Button>
        </div>
      ) : (
        <ul aria-label={t('security.sessions.title')} className="-mx-2 flex flex-col gap-0.5 pt-1">
          {list.map((session) => (
            <SessionRow
              key={session.id}
              session={session}
              now={now}
              onClose={(session) => {
                setClosing(session);
                setConfirming(true);
              }}
            />
          ))}
        </ul>
      )}

      <ConfirmDialog
        open={confirming}
        onOpenChange={setConfirming}
        title={
          closing?.current === true
            ? t('security.sessions.logOutTitle')
            : t('security.sessions.closeTitle', {
                device: closing === null ? '' : nameOf(closing),
              })
        }
        action={
          closing?.current === true ? t('security.sessions.logOut') : t('security.sessions.close')
        }
        onConfirm={() => {
          if (closing !== null) closeOne.mutate(closing);
          setConfirming(false);
        }}
      >
        <p>
          {closing?.current === true
            ? t('security.sessions.logOutText')
            : t('security.sessions.closeText')}
        </p>
      </ConfirmDialog>

      <ConfirmDialog
        open={closingOthers}
        onOpenChange={setClosingOthers}
        title={t('security.sessions.othersTitle')}
        action={t('security.sessions.logOutOthers')}
        onConfirm={() => {
          closeOthers.mutate();
          setClosingOthers(false);
        }}
      >
        <p>{t('security.sessions.othersText')}</p>
      </ConfirmDialog>
    </section>
  );
}
