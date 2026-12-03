/**
 * Settings › Account: your sign-in details. The username and the email, each in its row with
 * "Change", and each change in a dialog that asks for your password (and your app's code if
 * you have two-step verification). The password is changed in Settings › Security, next to
 * two-step verification, which is where people look for it.
 *
 * An anonymous account has neither password nor email: it's invited to sign up, which already
 * lets it choose its name.
 */
import {
  USERNAME_MAX_LENGTH,
  USERNAME_MIN_LENGTH,
  normalizeUsername,
  usernameSchema,
  type ChangeEmail,
  type ChangeUsername,
  type PublicUser,
} from '@klang/shared';
import { Button, TextField } from '@klang/ui';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { useState } from 'react';
import { useTranslation } from 'react-i18next';

import { api } from '../lib/api.js';
import { authClient, authErrorMessage } from '../lib/auth-client.js';
import { useEmailOn } from '../lib/instance.js';
import { currentUserKey, useCurrentUser } from '../lib/session.js';

import { CredentialChangeDialog, useCredentialConfirmation } from './credential-change-dialog.js';
import { SettingsRow } from './privacy-settings.js';
import { useTwoFactor } from './security-settings.js';
import { StaffDecisions } from './staff-decisions.js';

type Change = 'username' | 'email';

function ChangeUsernameDialog({
  user,
  open,
  onOpenChange,
  hasTwoFactor,
  onDone,
}: {
  readonly user: PublicUser;
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
  readonly hasTwoFactor: boolean;
  readonly onDone: (text: string) => void;
}) {
  const { t } = useTranslation('settings');
  const queryClient = useQueryClient();
  const confirmation = useCredentialConfirmation(hasTwoFactor);
  const [username, setUsername] = useState(user.username);

  const validation = usernameSchema.safeParse(username);
  // `usernameSchema`'s messages are in English. Its three rules are `refine`, and their
  // `issue.code` is `custom` in all of them: which one failed is found by checking the value
  // with the same constants, and in the same order the schema checks them.
  const normalized = normalizeUsername(username);
  const localError =
    username === '' || validation.success
      ? undefined
      : normalized.length < USERNAME_MIN_LENGTH
        ? t('account.username.errors.tooShort', { count: USERNAME_MIN_LENGTH })
        : normalized.length > USERNAME_MAX_LENGTH
          ? t('account.username.errors.tooLong', { count: USERNAME_MAX_LENGTH })
          : t('account.username.errors.characters');

  const change = useMutation({
    mutationFn: (input: ChangeUsername) => api.put<PublicUser>('/api/v1/users/@me/username', input),
    onSuccess: (me) => {
      queryClient.setQueryData(currentUserKey, me);
      onDone(t('account.username.done', { username: me.username }));
      close(false);
    },
    onError: confirmation.fail,
  });

  function close(value: boolean): void {
    if (!value) {
      confirmation.reset();
      setUsername(user.username);
      change.reset();
    }
    onOpenChange(value);
  }

  return (
    <CredentialChangeDialog
      open={open}
      onOpenChange={close}
      title={t('account.username.changeTitle')}
      description={t('account.username.explanation')}
      action={change.isPending ? t('common.changing') : t('account.username.action')}
      submitting={change.isPending}
      errors={confirmation.errors}
      needsCode={confirmation.needsCode}
      password={confirmation.password}
      onPassword={confirmation.onPassword}
      code={confirmation.code}
      onCode={confirmation.onCode}
      ready={confirmation.ready && validation.success}
      onSubmit={() => {
        change.mutate({ username, ...confirmation.credentials() });
      }}
    >
      <TextField
        label={t('account.username.title')}
        autoComplete="username"
        autoCapitalize="none"
        spellCheck={false}
        autoFocus
        value={username}
        onChange={(event) => {
          setUsername(event.target.value);
          confirmation.clearError('username');
        }}
        hint={t('account.username.hint')}
        error={localError ?? confirmation.errors.fields['username']}
      />
    </CredentialChangeDialog>
  );
}

function ChangeEmailDialog({
  open,
  onOpenChange,
  hasTwoFactor,
  onDone,
}: {
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
  readonly hasTwoFactor: boolean;
  readonly onDone: (text: string) => void;
}) {
  const { t } = useTranslation('settings');
  const confirmation = useCredentialConfirmation(hasTwoFactor);
  const [email, setEmail] = useState('');

  const change = useMutation({
    mutationFn: (input: ChangeEmail) => api.post('/api/v1/users/@me/email', input),
    onSuccess: (_response, input) => {
      onDone(t('account.email.done', { email: input.email.trim() }));
      close(false);
    },
    onError: confirmation.fail,
  });

  function close(value: boolean): void {
    if (!value) {
      confirmation.reset();
      setEmail('');
      change.reset();
    }
    onOpenChange(value);
  }

  return (
    <CredentialChangeDialog
      open={open}
      onOpenChange={close}
      title={t('account.email.changeTitle')}
      description={t('account.email.explanation')}
      action={change.isPending ? t('account.email.sending') : t('account.email.action')}
      submitting={change.isPending}
      errors={confirmation.errors}
      needsCode={confirmation.needsCode}
      password={confirmation.password}
      onPassword={confirmation.onPassword}
      code={confirmation.code}
      onCode={confirmation.onCode}
      ready={confirmation.ready && email.includes('@')}
      onSubmit={() => {
        change.mutate({ email: email.trim(), ...confirmation.credentials() });
      }}
    >
      <TextField
        label={t('account.email.new')}
        type="email"
        autoComplete="email"
        autoFocus
        value={email}
        onChange={(event) => {
          setEmail(event.target.value);
          confirmation.clearError('email');
        }}
        error={confirmation.errors.fields['email']}
      />
    </CredentialChangeDialog>
  );
}

/** The "Account" section of the settings. */
export function AccountSettings({ onGoToRegister }: { readonly onGoToRegister: () => void }) {
  const { t } = useTranslation(['settings', 'common']);
  const { data: user } = useCurrentUser();
  const twoFactor = useTwoFactor();
  // Without email (a self install without a provider) an address can't be verified: no notice.
  const emailOn = useEmailOn();
  const [open, setOpen] = useState<Change | null>(null);
  const [done, setDone] = useState<{ readonly which: Change; readonly text: string } | null>(null);
  // Another link to verify the email. With the API's limit (10 every 15 min per IP), and the
  // notice below it, like the changes' one.
  const resend = useMutation({
    mutationFn: async (email: string) => {
      const { error } = await authClient.sendVerificationEmail({ email, callbackURL: '/messages' });
      if (error) {
        throw new Error(
          error.status === 429
            ? authErrorMessage(error, 'tooManyAttempts')
            : t('account.email.resendFailed'),
        );
      }
    },
    onSuccess: (_, email) => {
      setDone({ which: 'email', text: t('account.email.resent', { email }) });
    },
    onError: (error) => {
      setDone({ which: 'email', text: error.message });
    },
  });

  if (!user) return null;

  if (user.isAnonymous) {
    return (
      <div data-setting="username" className="flex max-w-xl flex-col gap-4 py-3">
        <p className="text-base text-primary">{t('account.guest.title')}</p>
        <p className="text-sm text-muted text-pretty">{t('account.guest.text')}</p>
        <div>
          <Button asChild variant="secondary">
            <Link to="/auth/register" onClick={onGoToRegister}>
              {t('common.claimAccount')}
            </Link>
          </Button>
        </div>
        {/* A guest account can have decisions too: the list is the same. */}
        <StaffDecisions />
      </div>
    );
  }

  const hasTwoFactor = twoFactor.data === true;
  const email = user.email;
  const openDialog = (which: Change) => () => {
    setDone(null);
    setOpen(which);
  };
  const dialogProps = (which: Change) => ({
    open: open === which,
    onOpenChange: (value: boolean) => {
      setOpen(value ? which : null);
    },
    hasTwoFactor,
    onDone: (text: string) => {
      setDone({ which, text });
    },
  });
  const notice = (which: Change) =>
    done?.which === which ? (
      <span role="status" className="mt-1 block text-secondary">
        {done.text}
      </span>
    ) : null;

  return (
    <>
      <div className="flex max-w-xl flex-col divide-y divide-line">
        <SettingsRow
          title={t('account.username.title')}
          setting="username"
          action={
            <Button
              variant="secondary"
              aria-label={t('account.username.changeTitle')}
              onClick={openDialog('username')}
            >
              {t('common.change')}
            </Button>
          }
        >
          {/* Covered in streamer mode (docs/00), like the email. */}
          <span
            data-private="details"
            data-hidden-label={t('common:streamer.hidden')}
            className="text-secondary"
          >
            @{user.username}
          </span>
          {notice('username')}
        </SettingsRow>
        <SettingsRow
          title={t('account.email.title')}
          setting="email"
          action={
            <Button
              variant="secondary"
              aria-label={t('account.email.changeTitle')}
              onClick={openDialog('email')}
            >
              {t('common.change')}
            </Button>
          }
        >
          <span
            data-private="details"
            data-hidden-label={t('common:streamer.hidden')}
            className="break-all text-secondary"
          >
            {user.email}
          </span>
          {user.emailVerified || email === null || !emailOn ? null : (
            <>
              <span className="text-muted"> {t('account.email.unverified')}</span>{' '}
              {/* The sign-up link expires after an hour: without this, whoever didn't open it in
                time stayed unverified forever. */}
              <button
                type="button"
                disabled={resend.isPending}
                onClick={() => {
                  resend.mutate(email);
                }}
                className="rounded-sm text-accent-text underline-offset-4 outline-none hover:underline focus-visible:outline-2 focus-visible:outline-accent-hover disabled:text-muted disabled:no-underline"
              >
                {resend.isPending ? t('account.email.sending') : t('account.email.resend')}
              </button>
            </>
          )}
          {notice('email')}
        </SettingsRow>

        <ChangeUsernameDialog key={user.username} user={user} {...dialogProps('username')} />
        <ChangeEmailDialog {...dialogProps('email')} />
      </div>
      <div className="max-w-xl">
        <StaffDecisions />
      </div>
    </>
  );
}
