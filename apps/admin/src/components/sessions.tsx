/**
 * An account's sessions in the panel (docs/18, ideas 11 and 12): each one as the person sees
 * it in Settings › Security (what it is, the IP, since when), with **how many other accounts
 * share its IP or its device now** next to it, and "Close all sessions" at the top.
 *
 * The counts are for all the staff; which accounts they are, only for admins and with a
 * reason that goes to the audit log (`shared_accounts_view`). Nothing is kept longer for this:
 * it's what the live sessions and the signup blocks already have.
 */
import type { AdminPerson, AdminUserDetail } from '@klang/shared';
import { Avatar, Button, Dialog, DialogContent, Logo, cn } from '@klang/ui';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { LogOut, Monitor, Smartphone } from 'lucide-react';
import { useState } from 'react';
import { useTranslation } from 'react-i18next';

import { api } from '../lib/api.js';
import { formatDate, formatNumber } from '../lib/format.js';
import { routes } from '../lib/queries.js';

type Session = AdminUserDetail['sessions'][number];

/** "Chrome on Windows", "Klang for desktop", from the user agent. Rough, on purpose. */
export function describeAgent(agent: string | null): {
  readonly kind: 'desktop-app' | 'computer' | 'phone';
  readonly browser: string | null;
  readonly os: string | null;
} {
  const ua = agent ?? '';
  const os = ua.includes('Windows')
    ? 'Windows'
    : // The phone app says "KlangMobile/0.0.1 (iOS 18.2)" (docs/19), with no iPhone in it.
      /iPhone|iPad|\biOS\b/.test(ua)
      ? 'iOS'
      : ua.includes('Mac OS X')
        ? 'macOS'
        : ua.includes('Android')
          ? 'Android'
          : ua.includes('Linux')
            ? 'Linux'
            : null;
  if (/Electron|Klang\//.test(ua)) return { kind: 'desktop-app', browser: null, os };
  const browser = ua.includes('Edg/')
    ? 'Edge'
    : ua.includes('Firefox/')
      ? 'Firefox'
      : ua.includes('Chrome/')
        ? 'Chrome'
        : ua.includes('Safari/')
          ? 'Safari'
          : null;
  return { kind: /Mobile|Android|iPhone/.test(ua) ? 'phone' : 'computer', browser, os };
}

function SharedChip({
  n,
  label,
  onOpen,
}: {
  readonly n: number;
  readonly label: string;
  readonly onOpen: (() => void) | null;
}) {
  const tone = n > 0 ? 'bg-warning/15 text-warning' : 'bg-surface-hover text-muted';
  const body = (
    <>
      <span data-tabular className="font-semibold">
        {formatNumber(n)}
      </span>{' '}
      {label}
    </>
  );
  if (onOpen && n > 0) {
    return (
      <button
        type="button"
        onClick={onOpen}
        className={cn(
          'inline-flex h-6 items-center gap-1 rounded-full px-2.5 text-xs outline-none hover:brightness-125 focus-visible:outline-2 focus-visible:outline-accent-hover',
          tone,
        )}
      >
        {body}
      </button>
    );
  }
  return (
    <span className={cn('inline-flex h-6 items-center gap-1 rounded-full px-2.5 text-xs', tone)}>
      {body}
    </span>
  );
}

export function Sessions({
  user,
  isAdmin,
}: {
  readonly user: AdminUserDetail;
  readonly isAdmin: boolean;
}) {
  const { t } = useTranslation(['decisions', 'users', 'common']);
  const queryClient = useQueryClient();
  const [closing, setClosing] = useState(false);
  const [looking, setLooking] = useState<{ session: Session; kind: 'ip' | 'device' } | null>(null);
  const [reason, setReason] = useState('');
  const [accounts, setAccounts] = useState<readonly AdminPerson[] | null>(null);

  const revoke = useMutation({
    mutationFn: () =>
      api.post(`${routes.A}/users/${user.id}/sessions/revoke`, { reason: reason.trim() }),
    onSuccess: () => {
      setClosing(false);
      setReason('');
      void queryClient.invalidateQueries({ queryKey: ['user', user.id] });
    },
  });
  const lookUp = useMutation({
    mutationFn: () =>
      api.post<{ items: AdminPerson[] }>(`${routes.A}/users/${user.id}/shared-accounts`, {
        sessionId: looking?.session.id,
        kind: looking?.kind,
        reason: reason.trim(),
      }),
    onSuccess: (data) => {
      setAccounts(data.items);
    },
  });
  const closeLookUp = () => {
    setLooking(null);
    setAccounts(null);
    setReason('');
    lookUp.reset();
  };

  return (
    <div data-sessions className="flex flex-col gap-3">
      <div className="flex flex-wrap items-center gap-3">
        <p className="min-w-0 flex-1 text-sm text-muted">
          {t('sessions.count', { count: user.sessions.length })}
        </p>
        {user.sessions.length > 0 && user.staffRole === null ? (
          <Button
            size="sm"
            variant="secondary"
            onClick={() => {
              setClosing(true);
            }}
          >
            <LogOut aria-hidden="true" />
            {t('sessions.closeAll')}
          </Button>
        ) : null}
      </div>

      {user.sessions.length === 0 ? (
        <p className="py-6 text-center text-sm text-muted">{t('users:page.noSessions')}</p>
      ) : (
        <ul className="flex flex-col divide-y divide-line overflow-hidden rounded-card bg-surface-raised shadow-raised">
          {user.sessions.map((s) => {
            const agent = describeAgent(s.userAgent);
            const shared = s.sharedCounts;
            return (
              <li
                key={s.id}
                data-session
                className="flex flex-wrap items-center gap-x-4 gap-y-2 px-4 py-3"
              >
                <span className="flex size-10 shrink-0 items-center justify-center rounded-ui bg-surface-hover">
                  {agent.kind === 'desktop-app' ? (
                    <Logo className="size-5" />
                  ) : agent.kind === 'phone' ? (
                    <Smartphone aria-hidden="true" className="size-5 text-secondary" />
                  ) : (
                    <Monitor aria-hidden="true" className="size-5 text-secondary" />
                  )}
                </span>
                <div className="min-w-0 flex-1 basis-48">
                  <p
                    className="truncate text-sm font-medium text-primary"
                    title={s.userAgent ?? undefined}
                  >
                    {agent.kind === 'desktop-app'
                      ? t('sessions.desktopApp', { os: agent.os ?? '' })
                      : agent.browser && agent.os
                        ? t('sessions.browserOn', { browser: agent.browser, os: agent.os })
                        : t('users:page.unknownBrowser')}
                  </p>
                  <p className="mt-0.5 flex flex-wrap gap-x-3 text-xs text-muted">
                    <span className="font-mono">{s.ipAddress ?? '—'}</span>
                    <span>{t('users:page.sessionSince', { date: formatDate(s.createdAt) })}</span>
                  </p>
                </div>
                {shared && shared.ip + shared.device + shared.signupBlocks === 0 ? (
                  <span className="text-xs text-muted">{t('sessions.noneShared')}</span>
                ) : shared ? (
                  <div className="flex flex-wrap items-center gap-1.5">
                    {shared.ip > 0 ? (
                      <SharedChip
                        n={shared.ip}
                        label={t('sessions.sameIp', { count: shared.ip })}
                        onOpen={
                          isAdmin
                            ? () => {
                                setLooking({ session: s, kind: 'ip' });
                              }
                            : null
                        }
                      />
                    ) : null}
                    {shared.device > 0 ? (
                      <SharedChip
                        n={shared.device}
                        label={t('sessions.sameDevice', { count: shared.device })}
                        onOpen={
                          isAdmin
                            ? () => {
                                setLooking({ session: s, kind: 'device' });
                              }
                            : null
                        }
                      />
                    ) : null}
                    {shared.signupBlocks > 0 ? (
                      <SharedChip
                        n={shared.signupBlocks}
                        label={t('sessions.signupBlocks', { count: shared.signupBlocks })}
                        onOpen={null}
                      />
                    ) : null}
                  </div>
                ) : null}
              </li>
            );
          })}
        </ul>
      )}
      <p className="text-xs text-muted text-pretty">
        {isAdmin ? t('sessions.noteAdmin') : t('sessions.noteModerator')}
      </p>

      <Dialog
        open={closing}
        onOpenChange={(next) => {
          if (!next) setClosing(false);
        }}
      >
        <DialogContent
          title={t('sessions.closeTitle', { name: user.displayName })}
          description={t('sessions.closeText', { count: user.sessions.length })}
          footer={
            <>
              <Button
                variant="ghost"
                onClick={() => {
                  setClosing(false);
                }}
              >
                {t('common:cancel')}
              </Button>
              <Button
                variant="danger"
                disabled={reason.trim().length < 3 || revoke.isPending}
                onClick={() => {
                  revoke.mutate();
                }}
              >
                {t('sessions.closeAction', { count: user.sessions.length })}
              </Button>
            </>
          }
        >
          <textarea
            value={reason}
            rows={3}
            maxLength={1000}
            aria-label={t('sessions.reason')}
            placeholder={t('sessions.reasonPlaceholder')}
            onChange={(event) => {
              setReason(event.target.value);
            }}
            className="w-full resize-none rounded-ui bg-surface-ground px-3 py-2 text-base text-primary outline-none ring-1 ring-inset ring-line placeholder:text-muted focus:ring-2 focus:ring-accent-hover/70"
          />
        </DialogContent>
      </Dialog>

      <Dialog
        open={looking !== null}
        onOpenChange={(next) => {
          if (!next) closeLookUp();
        }}
      >
        <DialogContent
          title={
            looking?.kind === 'device' ? t('sessions.lookDeviceTitle') : t('sessions.lookIpTitle')
          }
          description={
            accounts === null
              ? t('sessions.lookText')
              : t('sessions.lookFound', { count: accounts.length })
          }
          footer={
            accounts === null ? (
              <>
                <Button variant="ghost" onClick={closeLookUp}>
                  {t('common:cancel')}
                </Button>
                <Button
                  disabled={reason.trim().length < 10 || lookUp.isPending}
                  onClick={() => {
                    lookUp.mutate();
                  }}
                >
                  {t('sessions.lookAction')}
                </Button>
              </>
            ) : (
              <Button variant="secondary" onClick={closeLookUp}>
                {t('common:close')}
              </Button>
            )
          }
        >
          {accounts === null ? (
            <textarea
              value={reason}
              rows={3}
              maxLength={1000}
              aria-label={t('sessions.lookReason')}
              placeholder={t('sessions.lookReasonPlaceholder')}
              onChange={(event) => {
                setReason(event.target.value);
              }}
              className="w-full resize-none rounded-ui bg-surface-ground px-3 py-2 text-base text-primary outline-none ring-1 ring-inset ring-line placeholder:text-muted focus:ring-2 focus:ring-accent-hover/70"
            />
          ) : (
            <ul className="flex flex-col gap-0.5">
              {accounts.map((a) => (
                <li key={a.id}>
                  <Link
                    to="/users/$id"
                    params={{ id: a.id }}
                    className="flex h-11 items-center gap-3 rounded-ui px-2 hover:bg-surface-hover"
                  >
                    <Avatar size="sm" name={a.displayName} src={a.avatarUrl} />
                    <span className="min-w-0 flex-1 truncate text-sm">
                      <span className="font-medium">{a.displayName}</span>{' '}
                      <span className="text-muted">@{a.username}</span>
                    </span>
                  </Link>
                </li>
              ))}
            </ul>
          )}
          {lookUp.error ? (
            <p role="alert" className="mt-2 text-sm text-danger-text">
              {lookUp.error.message}
            </p>
          ) : null}
        </DialogContent>
      </Dialog>
    </div>
  );
}
