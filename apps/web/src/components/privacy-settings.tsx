/**
 * Your data and your account (GDPR, phase 9; docs/02, GDPR): downloading a copy, deleting
 * the account and, if deletion has been requested, the screen to recover it.
 */
import {
  ErrorCode,
  DELETION_GRACE_DAYS,
  FRIEND_REQUESTS_FROM,
  type FriendRequestsFrom,
  type DeletionRequested,
  type PresenceAudience,
  type WhoCanDm,
  type DeletionBlockingServer,
  type Server,
} from '@klang/shared';
import { Button, Dialog, DialogContent, Switch, TextField, cn } from '@klang/ui';
import { Check, Download } from '@klang/ui/icons';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { History, Trash2, UserRoundX } from 'lucide-react';
import { useId, useState, type ReactNode, type SyntheticEvent } from 'react';
import { useTranslation } from 'react-i18next';

import { SafeTrans } from '../i18n/safe-trans.js';
import {
  downloadMyData,
  startDeletion,
  longDate,
  exitToSignIn,
  useAccountDeletion,
} from '../lib/account.js';
import { ApiRequestError, api } from '../lib/api.js';
import { authClient } from '../lib/auth-client.js';
import { useClearGameHistory } from '../lib/games.js';
import { useGatewayStore } from '../lib/gateway-store.js';
import { useSelfHosted } from '../lib/instance.js';
import { useCurrentUser, useUpdateSettings } from '../lib/session.js';
import { usePlan } from '../lib/subscription.js';

import { InstanceLegalNotice } from './auth-card.js';
import { ConfirmDialog } from './confirm-dialog.js';
import { TransferOwnershipDialog } from './transfer-ownership-dialog.js';

const DAY_MS = 86_400_000;

function messageOf(error: unknown, fallback: string): string {
  return error instanceof ApiRequestError ? error.message : fallback;
}

/** A settings row: what it is on the left and the action on the right. */
export function SettingsRow({
  title,
  children,
  action,
  setting,
}: {
  readonly title: string;
  readonly children: ReactNode;
  readonly action: ReactNode;
  /** Its key in the Settings search index, to highlight it on arrival. */
  readonly setting?: string;
}) {
  return (
    <div
      data-setting={setting}
      className="flex items-center justify-between gap-6 py-4 max-sm:flex-col max-sm:items-start"
    >
      <div className="flex min-w-0 flex-col gap-0.5">
        <p className="text-base text-primary">{title}</p>
        <div className="text-sm text-muted text-pretty">{children}</div>
      </div>
      <div className="shrink-0">{action}</div>
    </div>
  );
}

/**
 * "Show what you’re playing" (docs/03, games). The server enforces it: off, the gateway doesn't
 * hand out the game even if it receives it, and the desktop app stops looking.
 */
function ShowCurrentGame() {
  const show = useGatewayStore((state) => state.settings?.showActivity);
  const update = useUpdateSettings();
  const { t } = useTranslation('settings');

  return (
    <SettingsRow
      title={t('privacy.showGame.title')}
      setting="show-game"
      action={
        <Switch
          label={t('privacy.showGame.title')}
          checked={show ?? true}
          disabled={show === undefined}
          onCheckedChange={(value) => {
            update.mutate({ showActivity: value });
          }}
        />
      }
    >
      {t('privacy.showGame.description')}
    </SettingsRow>
  );
}

/**
 * "Show what you’ve played" (docs/02, `user_recent_games`), right below "Show what
 * you’re playing", and with it "Clear my game history", which asks for confirmation. Off, the
 * gateway records nothing and the profile doesn't show it; the server decides.
 */
function ShowRecentGames() {
  const show = useGatewayStore((state) => state.settings?.showRecentGames);
  const me = useGatewayStore((state) => state.user?.id);
  const update = useUpdateSettings();
  const clear = useClearGameHistory();
  const queryClient = useQueryClient();
  const [confirming, setConfirming] = useState(false);
  const { t } = useTranslation('settings');

  return (
    <>
      <SettingsRow
        title={t('privacy.showRecent.title')}
        setting="show-recent-games"
        action={
          <Switch
            label={t('privacy.showRecent.title')}
            checked={show ?? true}
            disabled={show === undefined}
            onCheckedChange={(value) => {
              update.mutate(
                { showRecentGames: value },
                {
                  onSuccess: () => {
                    // Your profile shows it or stops showing it from now on.
                    if (me) void queryClient.invalidateQueries({ queryKey: ['users', me] });
                  },
                },
              );
            }}
          />
        }
      >
        {t('privacy.showRecent.description')}
        <span className="mt-2 block">
          <Button
            variant="secondary"
            size="sm"
            onClick={() => {
              clear.reset();
              setConfirming(true);
            }}
          >
            <History aria-hidden="true" />
            {t('privacy.clearHistory.button')}
          </Button>
        </span>
        {clear.isSuccess ? (
          <span role="status" className="mt-1 block text-secondary">
            {t('privacy.clearHistory.done')}
          </span>
        ) : null}
      </SettingsRow>

      <ConfirmDialog
        open={confirming}
        onOpenChange={setConfirming}
        title={t('privacy.clearHistory.title')}
        action={t('privacy.clearHistory.confirm')}
        pending={clear.isPending}
        error={clear.isError ? messageOf(clear.error, t('privacy.clearHistory.error')) : null}
        onConfirm={() => {
          clear.mutate(undefined, {
            onSuccess: () => {
              setConfirming(false);
            },
          });
        }}
      >
        <p>{t('privacy.clearHistory.text')}</p>
      </ConfirmDialog>
    </>
  );
}

/**
 * "Show me in server insights" (docs/02, stats). Off, your name
 * doesn't show in the rankings or lists of any server's stats; you still count in the totals.
 * The API enforces it when reading.
 */
function ShowInServerStats() {
  const shown = useGatewayStore((state) => state.settings?.showInServerStats);
  const update = useUpdateSettings();
  const { t } = useTranslation('settings');
  return (
    <SettingsRow
      title={t('privacy.showInStats.title')}
      setting="appear-in-stats"
      action={
        <Switch
          label={t('privacy.showInStats.title')}
          checked={shown ?? true}
          disabled={shown === undefined}
          onCheckedChange={(value) => {
            update.mutate({ showInServerStats: value });
          }}
        />
      }
    >
      {t('privacy.showInStats.description')}
    </SettingsRow>
  );
}
const DM_OPTIONS = ['everyone', 'mutual_servers', 'friends'] as const;
// The values are i18n keys under `privacy.directMessages.options`.
const OPTION_KEY = {
  everyone: 'everyone',
  mutual_servers: 'servers',
  friends: 'friends',
} as const satisfies Record<WhoCanDm, string>;

/**
 * "Who can send you direct messages" (docs/02, who can message you). The API
 * enforces it, when opening a DM and on every message. Three options in sight, not a dropdown:
 * it's a privacy decision and what there is must be visible.
 */
function WhoCanDmYouRow() {
  const { t } = useTranslation('settings');
  const current = useGatewayStore((state) => state.settings?.directMessagesFrom);
  const update = useUpdateSettings();
  const name = useId();
  const descriptionId = `${name}-description`;

  return (
    <fieldset
      data-setting="direct-messages"
      aria-describedby={descriptionId}
      className="flex flex-col py-4"
    >
      <legend className="float-left w-full text-base text-primary">
        {t('privacy.directMessages.title')}
      </legend>
      <p id={descriptionId} className="mt-0.5 text-sm text-muted text-pretty">
        {t('privacy.directMessages.description')}
      </p>
      <div className="mt-3 flex max-w-sm flex-col gap-1">
        {DM_OPTIONS.map((option) => {
          const active = (current ?? 'everyone') === option;
          return (
            <label
              key={option}
              className={cn(
                'relative flex h-11 cursor-pointer items-center gap-3 rounded-ui px-3 transition-colors duration-150 ease-out has-[:focus-visible]:outline-2 has-[:focus-visible]:outline-accent-hover',
                active ? 'bg-surface-selected' : 'hover:bg-surface-raised',
              )}
            >
              <input
                type="radio"
                name={name}
                value={option}
                checked={active}
                disabled={current === undefined}
                onChange={() => {
                  update.mutate({ directMessagesFrom: option });
                }}
                className="sr-only"
              />
              <span className="min-w-0 flex-1 text-base">
                {t(`privacy.directMessages.options.${OPTION_KEY[option]}`)}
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

const AUDIENCE_OPTIONS = ['everyone', 'friends', 'mutual_servers'] as const;
// The values are i18n keys under `privacy.presenceAudience.options`.
const AUDIENCE_KEY = {
  everyone: 'everyone',
  friends: 'friends',
  mutual_servers: 'servers',
} as const satisfies Record<PresenceAudience, string>;

/**
 * "Who can see your status" (Klang 0.0.28, R6; docs/03, who sees your status). The gateway
 * enforces it: whoever can't see you gets you offline, with no game and no custom status, in every
 * announcement, `READY` and members page. Three options in sight, like "Who can send you direct
 * messages", and the honest line: it isn't invisibility (your messages, voice and "is typing"
 * still show where you are).
 */
function WhoCanSeeStatusRow() {
  const { t } = useTranslation('settings');
  const current = useGatewayStore((state) => state.settings?.presenceAudience);
  const loaded = useGatewayStore((state) => state.settings !== null);
  const update = useUpdateSettings();
  const name = useId();
  const descriptionId = `${name}-description`;

  return (
    <fieldset
      data-setting="presence-audience"
      aria-describedby={descriptionId}
      className="flex flex-col py-4"
    >
      <legend className="float-left w-full text-base text-primary">
        {t('privacy.presenceAudience.title')}
      </legend>
      <p id={descriptionId} className="mt-0.5 text-sm text-muted text-pretty">
        {t('privacy.presenceAudience.description')}
      </p>
      <div className="mt-3 flex max-w-sm flex-col gap-1">
        {AUDIENCE_OPTIONS.map((option) => {
          const active = (current ?? 'everyone') === option;
          return (
            <label
              key={option}
              className={cn(
                'relative flex h-11 cursor-pointer items-center gap-3 rounded-ui px-3 transition-colors duration-150 ease-out has-[:focus-visible]:outline-2 has-[:focus-visible]:outline-accent-hover',
                active ? 'bg-surface-selected' : 'hover:bg-surface-raised',
              )}
            >
              <input
                type="radio"
                name={name}
                value={option}
                checked={active}
                disabled={!loaded}
                onChange={() => {
                  update.mutate({ presenceAudience: option });
                }}
                className="sr-only"
              />
              <span className="min-w-0 flex-1 text-base">
                {t(`privacy.presenceAudience.options.${AUDIENCE_KEY[option]}`)}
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
 * "Show mutual servers and friends on my profile" (Klang 0.0.28, R5). Off, the API gives what you
 * have in common with someone to nobody but you (`GET /users/:id/mutuals` comes back empty).
 */
function ShowMutuals() {
  const shown = useGatewayStore((state) => state.settings?.showMutuals);
  const loaded = useGatewayStore((state) => state.settings !== null);
  const update = useUpdateSettings();
  const { t } = useTranslation('settings');
  return (
    <SettingsRow
      title={t('privacy.showMutuals.title')}
      setting="show-mutuals"
      action={
        <Switch
          label={t('privacy.showMutuals.title')}
          checked={shown ?? true}
          disabled={!loaded}
          onCheckedChange={(value) => {
            update.mutate({ showMutuals: value });
          }}
        />
      }
    >
      {t('privacy.showMutuals.description')}
    </SettingsRow>
  );
}

// The values are i18n keys under `privacy.friendRequests.options`, in the screen's order.
const FRIEND_REQUEST_KEY = {
  everyone: 'everyone',
  friends_of_friends: 'friendsOfFriends',
  mutual_servers: 'servers',
  nobody: 'nobody',
} as const satisfies Record<FriendRequestsFrom, string>;

/**
 * "Who can send you friend requests" (Klang 0.0.28, R1; docs/02, "Perfil y privacidad"). The API
 * enforces it when someone asks, with its own reason. Four options in sight, like the DMs': it's
 * a privacy decision. The requests already waiting stay.
 */
function FriendRequestsRow() {
  const { t } = useTranslation('settings');
  const current = useGatewayStore((state) => state.settings?.friendRequestsFrom);
  const update = useUpdateSettings();
  const name = useId();
  const descriptionId = `${name}-description`;

  return (
    <fieldset
      data-setting="friend-requests"
      aria-describedby={descriptionId}
      className="flex flex-col py-4"
    >
      <legend className="float-left w-full text-base text-primary">
        {t('privacy.friendRequests.title')}
      </legend>
      <p id={descriptionId} className="mt-0.5 text-sm text-muted text-pretty">
        {t('privacy.friendRequests.description')}
      </p>
      <div className="mt-3 flex max-w-sm flex-col gap-1">
        {FRIEND_REQUESTS_FROM.map((option) => {
          const active = (current ?? 'everyone') === option;
          return (
            <label
              key={option}
              className={cn(
                'relative flex h-11 cursor-pointer items-center gap-3 rounded-ui px-3 transition-colors duration-150 ease-out has-[:focus-visible]:outline-2 has-[:focus-visible]:outline-accent-hover',
                active ? 'bg-surface-selected' : 'hover:bg-surface-raised',
              )}
            >
              <input
                type="radio"
                name={name}
                value={option}
                checked={active}
                disabled={current === undefined}
                onChange={() => {
                  update.mutate({ friendRequestsFrom: option });
                }}
                className="sr-only"
              />
              <span className="min-w-0 flex-1 text-base">
                {t(`privacy.friendRequests.options.${FRIEND_REQUEST_KEY[option]}`)}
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
 * "Message requests" (Klang 0.0.28, R2, on by default, Q4): the first DM of someone who isn't your
 * friend waits in Requests, without notifying. Only for new DMs: the ones you have stay where
 * they are when you change it.
 */
function MessageRequestsRow() {
  const on = useGatewayStore((state) => state.settings?.messageRequests);
  const update = useUpdateSettings();
  const { t } = useTranslation('settings');

  return (
    <SettingsRow
      title={t('privacy.messageRequests.title')}
      setting="message-requests"
      action={
        <Switch
          label={t('privacy.messageRequests.title')}
          checked={on ?? true}
          disabled={on === undefined}
          onCheckedChange={(value) => {
            update.mutate({ messageRequests: value });
          }}
        />
      }
    >
      {t('privacy.messageRequests.description')}
    </SettingsRow>
  );
}

/** The "Privacy" section of the settings. */
export function PrivacySettings() {
  const { t } = useTranslation('settings');
  const { data: user } = useCurrentUser();
  const selfHosted = useSelfHosted();
  const [deleting, setDeleting] = useState(false);

  const download = useMutation({
    // The file name, when there's no username (it isn't shown as text).
    mutationFn: () => downloadMyData(user?.username ?? 'account'),
  });

  if (!user) return null;

  const downloadError =
    download.error instanceof ApiRequestError && download.error.status === 429
      ? t('privacy.download.limit')
      : download.error
        ? messageOf(download.error, t('privacy.download.error'))
        : null;

  return (
    <div className="flex max-w-xl flex-col">
      <div className="flex flex-col divide-y divide-line">
        <WhoCanDmYouRow />
        <MessageRequestsRow />
        <FriendRequestsRow />
        <WhoCanSeeStatusRow />
        <ShowCurrentGame />
        <ShowRecentGames />
        <ShowInServerStats />
        <ShowMutuals />

        <SettingsRow
          title={t('privacy.download.title')}
          setting="download-data"
          action={
            <Button
              variant="secondary"
              disabled={download.isPending}
              onClick={() => {
                download.mutate();
              }}
            >
              <Download aria-hidden="true" />
              {download.isPending ? t('privacy.download.preparing') : t('privacy.download.button')}
            </Button>
          }
        >
          {t('privacy.download.description')}
          {download.isSuccess ? (
            <span role="status" className="mt-1 block text-secondary">
              {t('privacy.download.done')}
            </span>
          ) : null}
          {downloadError ? (
            <span role="alert" className="mt-1 block text-danger-text">
              {downloadError}
            </span>
          ) : null}
        </SettingsRow>

        <SettingsRow
          title={t('privacy.delete.title')}
          setting="delete-account"
          action={
            <Button
              variant="ghost"
              className="text-danger-text hover:bg-danger hover:text-on-danger"
              onClick={() => {
                setDeleting(true);
              }}
            >
              <Trash2 aria-hidden="true" />
              {t('privacy.delete.button')}
            </Button>
          }
        >
          {user.isAnonymous
            ? t('privacy.delete.guest')
            : t('privacy.delete.gracePeriod', { count: DELETION_GRACE_DAYS })}
        </SettingsRow>
      </div>

      {selfHosted ? (
        // A self-hosted install links to its operator's texts, if any (docs/14).
        <InstanceLegalNotice className="pt-6 text-sm text-muted" />
      ) : (
        <p className="pt-6 text-sm text-muted">
          <SafeTrans
            t={t}
            i18nKey="privacy.legal"
            components={{
              privacy: (
                <Link
                  to="/legal/privacy"
                  target="_blank"
                  className="text-secondary underline-offset-4 hover:text-primary hover:underline"
                />
              ),
              terms: (
                <Link
                  to="/legal/terms"
                  target="_blank"
                  className="text-secondary underline-offset-4 hover:text-primary hover:underline"
                />
              ),
            }}
          />
        </p>
      )}

      <DeleteAccountDialog open={deleting} onOpenChange={setDeleting} />
    </div>
  );
}

/**
 * Confirming the deletion. A registered account gives its password (and the 2FA code if it
 * has it: only asked for if the API says it's needed); an anonymous one types its username.
 * The button says what's going to happen.
 */
function DeleteAccountDialog({
  open,
  onOpenChange,
}: {
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
}) {
  const { t } = useTranslation(['settings', 'common']);
  const { data: user } = useCurrentUser();
  const plan = usePlan();
  const [password, setPassword] = useState('');
  const [code, setCode] = useState('');
  const [needsCode, setNeedsCode] = useState(false);
  const [username, setUsername] = useState('');
  const [done, setDone] = useState<DeletionRequested | null>(null);
  // Handing over a server that blocks the deletion (docs/02, ownership transfer), from
  // here: the ones already handed over leave the list.
  const servers = useGatewayStore((state) => state.servers);
  const [transferring, setTransferring] = useState<Server | null>(null);
  const [transferred, setTransferred] = useState<readonly string[]>([]);

  const remove = useMutation({
    mutationFn: () => {
      // The gateway is going to close this tab with 4011: it mustn't take it down before the
      // confirmation is seen.
      startDeletion();
      return api.post<DeletionRequested>(
        '/api/v1/users/@me/deletion',
        user?.isAnonymous
          ? { username: username.trim() }
          : { password, ...(needsCode ? { code: code.trim() } : {}) },
      );
    },
    onSuccess: (response) => {
      setDone(response);
    },
    onError: (error) => {
      if (error instanceof ApiRequestError && error.code === ErrorCode.INVALID_TWO_FACTOR_CODE) {
        setNeedsCode(true);
      }
    },
  });

  if (!user) return null;

  const close = (value: boolean): void => {
    // Once deleted, closing is leaving: there's no session behind any more.
    if (done) {
      exitToSignIn();
      return;
    }
    if (!value) {
      setPassword('');
      setCode('');
      setUsername('');
      remove.reset();
    }
    onOpenChange(value);
  };

  const submit = (event: SyntheticEvent): void => {
    event.preventDefault();
    remove.mutate();
  };

  const error = remove.error;
  const blockingServers =
    error instanceof ApiRequestError && error.code === ErrorCode.ACCOUNT_OWNS_SERVERS
      ? ((error.details as { servers?: DeletionBlockingServer[] } | null)?.servers ?? []).filter(
          (server) => !transferred.includes(server.id),
        )
      : null;
  const errorCode = error instanceof ApiRequestError ? error.code : null;
  // The API says in `details` which field fails, but in English words ("That isn’t your
  // password"): the password gets its own text, and the code, its error's.
  const passwordError =
    errorCode === ErrorCode.INVALID_CREDENTIALS ? t('common.wrongPassword') : undefined;
  const codeError = errorCode === ErrorCode.INVALID_TWO_FACTOR_CODE ? error?.message : undefined;
  const generalError =
    error &&
    blockingServers === null &&
    errorCode !== ErrorCode.INVALID_CREDENTIALS &&
    errorCode !== ErrorCode.INVALID_TWO_FACTOR_CODE
      ? error instanceof ApiRequestError && error.status === 429
        ? t('common.tooManyAttempts')
        : messageOf(error, t('deleted.error'))
      : null;
  /** When typing, the previous error stops applying. */
  const typing = (set: (value: string) => void) => (value: string) => {
    set(value);
    if (remove.isError) remove.reset();
  };

  const ready = user.isAnonymous
    ? username.trim().toLowerCase() === user.username.toLowerCase()
    : password.length > 0 && (!needsCode || /^\d{6}$/.test(code.trim()));
  const deletionDate = longDate(new Date(Date.now() + DELETION_GRACE_DAYS * DAY_MS).toISOString());

  if (done) {
    return (
      <Dialog open={open} onOpenChange={close}>
        <DialogContent
          title={
            done.scheduledFor ? t('deleted.done.titleScheduled') : t('deleted.done.titleImmediate')
          }
          size="sm"
          footer={
            <Button
              onClick={() => {
                close(false);
              }}
            >
              {t('deleted.done.gotIt')}
            </Button>
          }
        >
          <p className="text-base text-secondary text-pretty">
            {done.scheduledFor
              ? t('deleted.done.textScheduled', { date: longDate(done.scheduledFor) })
              : t('deleted.done.textImmediate')}
          </p>
        </DialogContent>
      </Dialog>
    );
  }

  return (
    <Dialog open={open} onOpenChange={close}>
      <DialogContent
        title={t('privacy.delete.title')}
        size="sm"
        footer={
          <>
            <Button
              variant="ghost"
              onClick={() => {
                close(false);
              }}
            >
              {t('common:actions.cancel')}
            </Button>
            <Button
              type="submit"
              form="delete-account"
              variant="danger"
              disabled={!ready || remove.isPending}
            >
              {remove.isPending ? t('deleted.deleting') : t('privacy.delete.button')}
            </Button>
          </>
        }
      >
        <form id="delete-account" onSubmit={submit} className="flex flex-col gap-5">
          <div className="flex flex-col gap-3 text-base text-secondary">
            <p className="text-pretty">
              {user.isAnonymous
                ? t('deleted.guest')
                : t('deleted.scheduled', { date: deletionDate })}
            </p>
            <ul className="flex flex-col gap-1.5 text-sm">
              <li className="flex gap-2.5">
                <span
                  aria-hidden="true"
                  className="mt-[7px] size-1 shrink-0 rounded-full bg-muted"
                />
                {t('deleted.consequences.messages')}
              </li>
              <li className="flex gap-2.5">
                <span
                  aria-hidden="true"
                  className="mt-[7px] size-1 shrink-0 rounded-full bg-muted"
                />
                {t('deleted.consequences.files')}
              </li>
              {plan === 'free' ? null : (
                <li className="flex gap-2.5">
                  <span
                    aria-hidden="true"
                    className="mt-[7px] size-1 shrink-0 rounded-full bg-muted"
                  />
                  {/* The plan's name is a proper noun: it isn't translated. */}
                  {t('deleted.consequences.subscription', {
                    plan: plan === 'pro' ? 'Pro' : 'Plus',
                  })}
                </li>
              )}
              <li className="flex gap-2.5">
                <span
                  aria-hidden="true"
                  className="mt-[7px] size-1 shrink-0 rounded-full bg-muted"
                />
                {t('deleted.consequences.servers')}
              </li>
            </ul>
          </div>

          {blockingServers && blockingServers.length > 0 ? (
            <div role="alert" className="flex flex-col gap-2 rounded-card bg-surface-raised p-4">
              <p className="text-sm text-primary text-pretty">
                {t('deleted.ownsServers', { count: blockingServers.length })}
              </p>
              <ul className="flex flex-col gap-1 text-sm text-secondary">
                {blockingServers.map((server) => {
                  const loaded = servers.find((candidate) => candidate.id === server.id);
                  return (
                    <li key={server.id} className="flex items-center justify-between gap-4">
                      <span className="min-w-0 truncate">{server.name}</span>
                      <span className="flex shrink-0 items-center gap-3">
                        <span className="tabular-nums text-muted">
                          {t('deleted.people', { count: server.memberCount })}
                        </span>
                        {/* The way out: hand it to someone, here, without leaving the dialog. */}
                        {loaded ? (
                          <Button
                            variant="secondary"
                            size="sm"
                            aria-label={t('deleted.transferServer', { server: server.name })}
                            onClick={() => {
                              setTransferring(loaded);
                            }}
                          >
                            {t('deleted.transfer')}
                          </Button>
                        ) : null}
                      </span>
                    </li>
                  );
                })}
              </ul>
            </div>
          ) : null}

          {user.isAnonymous ? (
            <TextField
              label={t('deleted.confirmUsername', { username: user.username })}
              autoComplete="off"
              autoFocus
              value={username}
              onChange={(event) => {
                typing(setUsername)(event.target.value);
              }}
            />
          ) : (
            <>
              <TextField
                label={t('common.yourPassword')}
                type="password"
                autoComplete="current-password"
                autoFocus
                value={password}
                onChange={(event) => {
                  typing(setPassword)(event.target.value);
                }}
                error={passwordError}
              />
              {needsCode ? (
                <TextField
                  label={t('common.verificationCode')}
                  inputMode="numeric"
                  autoComplete="one-time-code"
                  autoFocus
                  value={code}
                  onChange={(event) => {
                    typing(setCode)(event.target.value);
                  }}
                  hint={t('common.verificationCodeHint')}
                  error={code.trim() === '' ? undefined : codeError}
                />
              ) : null}
            </>
          )}

          {generalError ? (
            <p role="alert" className="text-sm text-danger-text">
              {generalError}
            </p>
          ) : null}
        </form>
        {transferring ? (
          <TransferOwnershipDialog
            server={transferring}
            open
            onOpenChange={(stillOpen) => {
              if (!stillOpen) setTransferring(null);
            }}
            onTransferred={() => {
              setTransferred((list) => [...list, transferring.id]);
            }}
          />
        ) : null}
      </DialogContent>
    </Dialog>
  );
}

/**
 * Whoever signs back in with deletion requested (docs/02): the account is still there until
 * the date, and here it's recovered. It takes up everything, like a sanction's: there's no
 * usable app behind it.
 */
export function AccountDeletionScreen() {
  const { t } = useTranslation('settings');
  const deletionFor = useAccountDeletion((s) => s.deletionScheduledFor);
  const recover = useMutation({
    mutationFn: () => api.delete('/api/v1/users/@me/deletion'),
    onSuccess: () => {
      window.location.assign('/messages');
    },
  });
  const signOut = useMutation({
    mutationFn: () => authClient.signOut(),
    onSettled: () => {
      window.location.assign('/');
    },
  });

  return (
    <main className="flex min-h-dvh items-center justify-center bg-surface-ground p-4 text-primary">
      <section
        aria-labelledby="deletion-title"
        className="flex w-full max-w-md animate-[rise-in_420ms_var(--ease-out)_both] flex-col gap-6 rounded-card bg-surface-base p-7 shadow-overlay"
      >
        <span className="flex size-12 items-center justify-center rounded-card bg-surface-raised text-secondary ring-1 ring-inset ring-line">
          <UserRoundX aria-hidden="true" className="size-6" />
        </span>
        <div className="flex flex-col gap-2">
          <h1 id="deletion-title" className="text-2xl font-semibold text-balance">
            {t('deleted.screen.title')}
          </h1>
          <p className="text-base text-secondary text-pretty">
            {deletionFor
              ? t('deleted.screen.withDate', { date: longDate(deletionFor) })
              : t('deleted.screen.withoutDate')}
          </p>
        </div>

        {recover.error ? (
          <p role="alert" className="text-sm text-danger-text">
            {messageOf(recover.error, t('deleted.screen.error'))}
          </p>
        ) : null}

        <div className="flex flex-col gap-2">
          <Button
            size="lg"
            disabled={recover.isPending || recover.isSuccess}
            onClick={() => {
              recover.mutate();
            }}
          >
            {recover.isPending || recover.isSuccess
              ? t('deleted.screen.recovering')
              : t('deleted.screen.recover')}
          </Button>
          <Button
            size="lg"
            variant="ghost"
            disabled={signOut.isPending}
            onClick={() => {
              signOut.mutate();
            }}
          >
            {t('dialog.logOut')}
          </Button>
        </div>
      </section>
    </main>
  );
}
