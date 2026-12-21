/**
 * Transferring a server's ownership (docs/02, ownership transfer), as in Discord: from
 * Server settings › Overview (choosing whom) or from a member's menu (already chosen), and
 * always with your password, and the 2FA code if you have it, like deleting the account. The
 * API decides again who can receive it; here it's only offered to whom it would
 * work: someone inside, with a registered account, who isn't you.
 */
import { selectUser, useGatewayStore, useMembers } from '@klang/client/gateway-store';
import {
  ErrorCode,
  type OwnershipTransferRefusal,
  type PublicUser,
  type Server,
} from '@klang/shared';
import { Avatar, Button, Dialog, DialogContent, Input, TextField, showToast } from '@klang/ui';
import { UserRoundPlus } from '@klang/ui/icons';
import { Crown } from 'lucide-react';
import { useState, type SyntheticEvent } from 'react';
import { useTranslation } from 'react-i18next';

import { useFormatter } from '../i18n/format.js';
import { ApiRequestError } from '../lib/api.js';
import { gateway } from '../lib/gateway.js';
import { entryChannel, useTransferOwnership } from '../lib/servers.js';

import { InviteDialog } from './invite-dialog.js';
import { useLoadMembers } from './server-members.js';

/** Whom it goes to: their user and the name they have in this server. */
interface Target {
  readonly user: PublicUser;
  readonly name: string;
}

/** How many members the picker shows at once: the search finds the rest. */
const PICKER_LIMIT = 50;

/**
 * The members it could go to, filtered by what's typed: not you, not guests. With nobody
 * yet, the way to have someone: inviting them (docs/08, empty states invite to act).
 */
function Picker({
  server,
  onPick,
  onInvite,
}: {
  readonly server: Server;
  readonly onPick: (target: Target) => void;
  readonly onInvite: (() => void) | null;
}) {
  const { t } = useTranslation(['serverSettings', 'servers']);
  const f = useFormatter();
  const me = useGatewayStore(selectUser);
  useLoadMembers(server.id);
  const members = useMembers(server.id);
  const [search, setSearch] = useState('');
  const q = search.trim().toLowerCase();
  const candidates = Object.values(members)
    // Neither a guest nor a bot can own a server (the API refuses them too: `ownershipTransferRefusal`).
    .filter(
      (member) => member.user.id !== me?.id && !member.user.isAnonymous && member.user.bot !== true,
    )
    .filter(
      (member) =>
        q === '' ||
        (member.nickname ?? member.user.displayName).toLowerCase().includes(q) ||
        member.user.username.toLowerCase().includes(q),
    )
    .sort((a, b) => f.compare(a.nickname ?? a.user.displayName, b.nickname ?? b.user.displayName))
    .slice(0, PICKER_LIMIT);

  return (
    <div className="flex flex-col gap-3">
      <Input
        type="search"
        autoFocus
        value={search}
        placeholder={t('transfer.search')}
        aria-label={t('transfer.search')}
        onChange={(event) => {
          setSearch(event.target.value);
          // Whoever isn't loaded is asked for: that way anyone can be found.
          if (event.target.value.trim() !== '') {
            void gateway.searchMembers(server.id, event.target.value.trim());
          }
        }}
      />
      {candidates.length === 0 && q === '' ? (
        <div className="flex flex-col items-center gap-2 px-2 py-6 text-center">
          <p className="text-base font-medium text-primary text-balance">{t('transfer.nobody')}</p>
          <p className="text-sm text-muted text-pretty">{t('transfer.nobodyHint')}</p>
          {onInvite ? (
            <Button className="mt-2" onClick={onInvite}>
              <UserRoundPlus aria-hidden="true" />
              {t('servers:sidebar.menu.invite')}
            </Button>
          ) : null}
        </div>
      ) : candidates.length === 0 ? (
        <p className="py-6 text-center text-sm text-muted">{t('transfer.noMatch')}</p>
      ) : (
        <ul
          aria-label={t('transfer.candidates')}
          className="-mx-2 flex max-h-72 flex-col overflow-y-auto"
        >
          {candidates.map((member) => {
            const name = member.nickname ?? member.user.displayName;
            return (
              <li key={member.user.id}>
                <button
                  type="button"
                  onClick={() => {
                    onPick({ user: member.user, name });
                  }}
                  className="flex w-full items-center gap-3 rounded-ui px-2 py-1.5 text-left outline-none transition-colors duration-100 ease-out hover:bg-surface-hover focus-visible:bg-surface-hover focus-visible:outline-2 focus-visible:outline-accent-hover"
                >
                  <Avatar
                    name={member.user.displayName}
                    src={member.user.avatarUrl}
                    accentColor={member.user.accentColor}
                    size="sm"
                  />
                  <span className="min-w-0 flex-1 leading-tight">
                    <span className="block truncate text-base font-medium text-primary">
                      {name}
                    </span>
                    <span className="block truncate text-sm text-muted">
                      {member.user.username}
                    </span>
                  </span>
                </button>
              </li>
            );
          })}
        </ul>
      )}
    </div>
  );
}

export function TransferOwnershipDialog({
  server,
  target: chosen,
  open,
  onOpenChange,
  onTransferred,
}: {
  readonly server: Server;
  /** Already chosen (a member's menu); without it, it's chosen in the dialog. */
  readonly target?: Target | null | undefined;
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
  readonly onTransferred?: (() => void) | undefined;
}) {
  const { t } = useTranslation(['serverSettings', 'settings', 'common']);
  const transfer = useTransferOwnership(server.id);
  const [picked, setPicked] = useState<Target | null>(null);
  const [password, setPassword] = useState('');
  const [code, setCode] = useState('');
  const [needsCode, setNeedsCode] = useState(false);
  // Inviting from the empty picker: the invite dialog takes this one's place, and closing
  // it comes back here.
  const [inviting, setInviting] = useState(false);
  const inviteChannel = entryChannel(server);
  const target = chosen ?? picked;

  const reset = (): void => {
    setPicked(null);
    setPassword('');
    setCode('');
    setNeedsCode(false);
    transfer.reset();
  };
  const close = (value: boolean): void => {
    if (!value) reset();
    onOpenChange(value);
  };

  const submit = (event: SyntheticEvent): void => {
    event.preventDefault();
    if (!target) return;
    // `mutateAsync` and not `mutate`'s callbacks: when it goes through, whoever opened this may
    // stop seeing it (Server settings without anything left for the old owner unmounts it), and
    // React Query doesn't call those callbacks once unmounted. The notice has to show anyway.
    const name = target.name;
    transfer
      .mutateAsync({
        userId: target.user.id,
        password,
        ...(needsCode ? { code: code.trim() } : {}),
      })
      .then(
        () => {
          showToast(t('transfer.done', { name, server: server.name }));
          close(false);
          onTransferred?.();
        },
        (error: unknown) => {
          if (
            error instanceof ApiRequestError &&
            error.code === ErrorCode.INVALID_TWO_FACTOR_CODE
          ) {
            setNeedsCode(true);
          }
        },
      );
  };

  const error = transfer.error;
  const errorCode = error instanceof ApiRequestError ? error.code : null;
  const refusal =
    errorCode === ErrorCode.OWNERSHIP_TRANSFER_NOT_ALLOWED
      ? ((error as ApiRequestError).details as { reason?: OwnershipTransferRefusal } | null)?.reason
      : undefined;
  const passwordError =
    errorCode === ErrorCode.INVALID_CREDENTIALS ? t('settings:common.wrongPassword') : undefined;
  const codeError = errorCode === ErrorCode.INVALID_TWO_FACTOR_CODE ? error?.message : undefined;
  const generalError =
    error && passwordError === undefined && codeError === undefined
      ? refusal
        ? t(`transfer.refused.${refusal}`, { name: target?.name ?? '' })
        : error instanceof ApiRequestError && error.status === 429
          ? t('settings:common.tooManyAttempts')
          : error.message
      : null;
  /** When typing, the previous error stops applying. */
  const typing = (set: (value: string) => void) => (value: string) => {
    set(value);
    if (transfer.isError) transfer.reset();
  };
  const ready = password.length > 0 && (!needsCode || /^\d{6}$/.test(code.trim()));
  // What pays for the tier (docs/06) isn't the owner's: it stays with the server.
  const hasTier = server.tier > 0 || server.overture !== null;

  if (inviting && inviteChannel) {
    return (
      <InviteDialog
        server={server}
        channelId={inviteChannel.id}
        open={open}
        onOpenChange={(value) => {
          if (!value) setInviting(false);
        }}
      />
    );
  }

  return (
    <Dialog open={open} onOpenChange={close}>
      {target === null ? (
        <DialogContent
          title={t('transfer.title', { server: server.name })}
          description={t('transfer.pick')}
          size="sm"
        >
          <Picker
            server={server}
            onPick={setPicked}
            onInvite={
              inviteChannel
                ? () => {
                    setInviting(true);
                  }
                : null
            }
          />
        </DialogContent>
      ) : (
        <DialogContent
          title={t('transfer.title', { server: server.name })}
          size="sm"
          footer={
            <>
              <Button
                variant="ghost"
                onClick={() => {
                  // Back to choosing, if it was chosen here; otherwise, out.
                  if (chosen) close(false);
                  else reset();
                }}
              >
                {chosen ? t('common:actions.cancel') : t('common:actions.back')}
              </Button>
              <Button
                type="submit"
                form="transfer-ownership"
                variant="danger"
                disabled={!ready || transfer.isPending}
              >
                <Crown aria-hidden="true" />
                {transfer.isPending ? t('transfer.transferring') : t('transfer.button')}
              </Button>
            </>
          }
        >
          <form id="transfer-ownership" onSubmit={submit} className="flex flex-col gap-5">
            <div className="flex items-center gap-3 rounded-card bg-surface-raised p-3">
              <Avatar
                name={target.user.displayName}
                src={target.user.avatarUrl}
                accentColor={target.user.accentColor}
                size="md"
              />
              <span className="min-w-0 flex-1 leading-tight">
                <span className="block truncate text-base font-semibold text-primary">
                  {target.name}
                </span>
                <span className="block truncate text-sm text-muted">{target.user.username}</span>
              </span>
            </div>
            <ul className="flex flex-col gap-1.5 text-sm text-secondary">
              {[
                t('transfer.consequences.owner', { name: target.name }),
                t('transfer.consequences.you'),
                ...(hasTier ? [t('transfer.consequences.tier')] : []),
                t('transfer.consequences.undo', { name: target.name }),
              ].map((line) => (
                // Balanced, as each one is a line or two: with `pretty` the last one broke
                // early (in Spanish, `… tendría / que devolvértelo`).
                <li key={line} className="flex gap-2.5 text-balance">
                  <span
                    aria-hidden="true"
                    className="mt-[7px] size-1 shrink-0 rounded-full bg-muted"
                  />
                  {line}
                </li>
              ))}
            </ul>
            <TextField
              label={t('settings:common.yourPassword')}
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
                label={t('settings:common.verificationCode')}
                inputMode="numeric"
                autoComplete="one-time-code"
                autoFocus
                value={code}
                onChange={(event) => {
                  typing(setCode)(event.target.value);
                }}
                hint={t('settings:common.verificationCodeHint')}
                error={code.trim() === '' ? undefined : codeError}
              />
            ) : null}
            {generalError ? (
              <p role="alert" className="text-sm text-danger-text">
                {generalError}
              </p>
            ) : null}
          </form>
        </DialogContent>
      )}
    </Dialog>
  );
}
