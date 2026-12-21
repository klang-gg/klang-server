/**
 * Settings › Security: your password and two-step verification (TOTP), for anyone with a
 * registered account (phase 9, docs/09).
 *
 * Changing the password goes through our API (credentials.ts), like the email and the
 * username in Settings › Account, with the same dialog. The verification is done entirely
 * by Better Auth's `twoFactor` plugin, as in the staff panel: entering the password
 * returns the `otpauth://` URI and the backup codes, and it isn't enabled until it is
 * confirmed with a code from the app. Removing it or generating new codes asks for the
 * password again. An anonymous account has no password: it is invited to register.
 *
 * Below, the open sessions, to log out the ones you don't recognise (open-sessions.tsx).
 */
import { changePassword, passwordProblem } from '@klang/client/credentials';
import {
  PASSWORD_MAX_LENGTH,
  PASSWORD_MIN_LENGTH,
  type BackupCodes,
  type ChangePassword,
  type TwoFactorConfirmation,
} from '@klang/shared';
import { Button, QrCode, Dialog, DialogContent, TextField } from '@klang/ui';
import { Check, Copy, ShieldCheck } from '@klang/ui/icons';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { useState, type SyntheticEvent } from 'react';
import { useTranslation } from 'react-i18next';

import { translate } from '../i18n/index.js';
import { api } from '../lib/api.js';
import { authClient } from '../lib/auth-client.js';
import { toClipboard } from '../lib/menu-actions.js';
import { authSessionKey as sessionKey, useCurrentUser } from '../lib/session.js';

import { CredentialChangeDialog, useCredentialConfirmation } from './credential-change-dialog.js';
import { OpenSessions } from './open-sessions.js';
import { SettingsRow } from './privacy-settings.js';

/** Whether the account has the verification enabled. It comes from the Better Auth session. */
export function useTwoFactor() {
  return useQuery({
    queryKey: sessionKey,
    queryFn: async () => {
      const { data } = await authClient.getSession();
      return data?.user.twoFactorEnabled === true;
    },
  });
}

/**
 * The reason behind a Better Auth error, phrased for whoever reads it. It is called on
 * failure, not on render: `traducir` gives the text in the language of that moment.
 */
function reason(error: { status: number }, fromPassword: boolean): string {
  if (error.status === 429) return translate('common.tooManyAttempts', { ns: 'settings' });
  return fromPassword
    ? translate('common.wrongPassword', { ns: 'settings' })
    : translate('security.invalidCode', { ns: 'settings' });
}

function CopyText({ text, label }: { readonly text: string; readonly label: string }) {
  const { t } = useTranslation('common');
  const [copied, setCopied] = useState(false);
  return (
    <Button
      variant="secondary"
      size="sm"
      onClick={() => {
        void toClipboard(text).then((done) => {
          if (!done) return;
          setCopied(true);
          setTimeout(() => {
            setCopied(false);
          }, 2000);
        });
      }}
    >
      {copied ? <Check aria-hidden="true" /> : <Copy aria-hidden="true" />}
      {copied ? t('actions.copied') : label}
    </Button>
  );
}

/** The backup codes, with what to do with them. */
function BackupCodes({ codes }: { readonly codes: readonly string[] }) {
  const { t } = useTranslation('settings');
  return (
    <div className="flex flex-col gap-3">
      <p className="text-sm text-secondary">{t('security.backupCodes.explanation')}</p>
      <ul
        aria-label={t('security.backupCodes.title')}
        className="grid grid-cols-2 gap-x-6 gap-y-1.5 rounded-card bg-surface-ground px-4 py-3 font-mono text-sm tabular-nums text-primary ring-1 ring-inset ring-line sm:grid-cols-3"
      >
        {codes.map((code) => (
          <li key={code}>{code}</li>
        ))}
      </ul>
      <div>
        <CopyText text={codes.join('\n')} label={t('security.backupCodes.copy')} />
      </div>
    </div>
  );
}

/**
 * Asks for the password before something sensitive. The button says what is going to
 * happen (docs/08): "Turn off two-factor", not "Accept".
 */
function AskPassword({
  open,
  onOpenChange,
  title,
  explanation,
  action,
  dangerous,
  onPassword,
}: {
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
  readonly title: string;
  readonly explanation: string;
  readonly action: string;
  readonly dangerous: boolean;
  readonly onPassword: (password: string) => Promise<string | null>;
}) {
  const { t } = useTranslation(['settings', 'common']);
  const [password, setPassword] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);

  const change = (value: boolean): void => {
    if (!value) {
      setPassword('');
      setError(null);
    }
    onOpenChange(value);
  };

  const submit = async (event: SyntheticEvent): Promise<void> => {
    event.preventDefault();
    setSubmitting(true);
    try {
      const failure = await onPassword(password);
      if (failure) setError(failure);
      else change(false);
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <Dialog open={open} onOpenChange={change}>
      <DialogContent title={title} size="sm">
        <form onSubmit={(e) => void submit(e)} className="flex flex-col gap-4">
          <p className="text-base text-secondary">{explanation}</p>
          <TextField
            label={t('common.yourPassword')}
            type="password"
            autoComplete="current-password"
            autoFocus
            value={password}
            onChange={(e) => {
              setPassword(e.target.value);
              setError(null);
            }}
            error={error ?? undefined}
          />
          <div className="flex justify-end gap-2 pt-2">
            <Button
              type="button"
              variant="ghost"
              onClick={() => {
                change(false);
              }}
            >
              {t('common:actions.cancel')}
            </Button>
            <Button
              type="submit"
              variant={dangerous ? 'danger' : 'primary'}
              disabled={submitting || password === ''}
            >
              {action}
            </Button>
          </div>
        </form>
      </DialogContent>
    </Dialog>
  );
}

function ChangePasswordDialog({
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
  const [newPassword, setNewPassword] = useState('');
  // Yes by default: if you change it because someone knows it, this is what you want.
  const [logOutOthers, setLogOutOthers] = useState(true);

  // `passwordSchema`'s messages are in English: which rule failed comes from @klang/client.
  const problem = passwordProblem(newPassword);
  const valid = newPassword !== '' && problem === null;
  const localError =
    problem === 'long'
      ? t('security.password.errors.long', { count: PASSWORD_MAX_LENGTH })
      : problem === 'short'
        ? t('security.password.errors.short', { count: PASSWORD_MIN_LENGTH })
        : undefined;

  const change = useMutation({
    mutationFn: (input: ChangePassword) => changePassword(input),
    onSuccess: (_response, input) => {
      onDone(
        input.revokeOtherSessions === true
          ? t('security.password.doneAndLoggedOut')
          : t('security.password.done'),
      );
      close(false);
    },
    onError: confirmation.fail,
  });

  function close(value: boolean): void {
    if (!value) {
      confirmation.reset();
      setNewPassword('');
      setLogOutOthers(true);
      change.reset();
    }
    onOpenChange(value);
  }

  return (
    <CredentialChangeDialog
      open={open}
      onOpenChange={close}
      title={t('security.password.changeTitle')}
      description={t('security.password.explanation')}
      action={change.isPending ? t('common.changing') : t('security.password.action')}
      submitting={change.isPending}
      errors={confirmation.errors}
      needsCode={confirmation.needsCode}
      password={confirmation.password}
      onPassword={confirmation.onPassword}
      passwordLabel={t('security.password.current')}
      passwordFirst
      code={confirmation.code}
      onCode={confirmation.onCode}
      ready={confirmation.ready && valid}
      onSubmit={() => {
        change.mutate({
          newPassword,
          revokeOtherSessions: logOutOthers,
          ...confirmation.credentials(),
        });
      }}
    >
      <TextField
        label={t('security.password.new')}
        type="password"
        autoComplete="new-password"
        value={newPassword}
        onChange={(event) => {
          setNewPassword(event.target.value);
          confirmation.clearError('newPassword');
        }}
        hint={t('security.password.hint', { count: PASSWORD_MIN_LENGTH })}
        error={localError ?? confirmation.errors.fields['newPassword']}
      />
      <label className="flex cursor-pointer items-start gap-3 text-base">
        <input
          type="checkbox"
          checked={logOutOthers}
          onChange={(event) => {
            setLogOutOthers(event.target.checked);
          }}
          // Neutral: in this dialog the accent belongs to the change button (docs/08).
          className="mt-1 size-4 shrink-0 cursor-pointer accent-primary"
        />
        <span>
          {t('security.password.logOutOthers')}
          <span className="block text-sm text-muted">
            {t('security.password.logOutOthersHint')}
          </span>
        </span>
      </label>
    </CredentialChangeDialog>
  );
}

/**
 * Turning two-step verification off or getting new backup codes: the password **and** the
 * current code, through the API's routes (docs/09, 2FA). Better Auth's asked for the
 * password alone.
 */
function ConfirmTwoFactorDialog({
  open,
  onOpenChange,
  title,
  explanation,
  action,
  path,
  onDone,
}: {
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
  readonly title: string;
  readonly explanation: string;
  readonly action: string;
  readonly path:
    '/api/v1/users/@me/two-factor/disable' | '/api/v1/users/@me/two-factor/backup-codes';
  readonly onDone: (codes: readonly string[] | null) => void;
}) {
  const { t } = useTranslation('settings');
  const confirmation = useCredentialConfirmation(true);
  const run = useMutation({
    mutationFn: (input: TwoFactorConfirmation) => api.post<BackupCodes | null>(path, input),
    onSuccess: (result) => {
      onDone(result?.backupCodes ?? null);
      close(false);
    },
    onError: confirmation.fail,
  });

  function close(value: boolean): void {
    if (!value) {
      confirmation.reset();
      run.reset();
    }
    onOpenChange(value);
  }

  return (
    <CredentialChangeDialog
      open={open}
      onOpenChange={close}
      title={title}
      description={explanation}
      action={run.isPending ? t('common.changing') : action}
      submitting={run.isPending}
      errors={confirmation.errors}
      needsCode={confirmation.needsCode}
      password={confirmation.password}
      onPassword={confirmation.onPassword}
      passwordFirst
      code={confirmation.code}
      onCode={confirmation.onCode}
      ready={confirmation.ready}
      onSubmit={() => {
        run.mutate(confirmation.credentials());
      }}
    />
  );
}

/** The password row: "Change" and, once done, what happened. */
function PasswordRow({ hasTwoFactor }: { readonly hasTwoFactor: boolean }) {
  const { t } = useTranslation('settings');
  const [open, setOpen] = useState(false);
  const [done, setDone] = useState<string | null>(null);

  return (
    <>
      <SettingsRow
        title={t('security.password.title')}
        setting="password"
        action={
          <Button
            variant="secondary"
            aria-label={t('security.password.changeTitle')}
            onClick={() => {
              setDone(null);
              setOpen(true);
            }}
          >
            {t('common.change')}
          </Button>
        }
      >
        {t('security.password.description')}
        {done === null ? null : (
          <span role="status" className="mt-1 block text-secondary">
            {done}
          </span>
        )}
      </SettingsRow>
      <ChangePasswordDialog
        open={open}
        onOpenChange={setOpen}
        hasTwoFactor={hasTwoFactor}
        onDone={setDone}
      />
    </>
  );
}

type Step =
  | { readonly kind: 'idle' }
  | { readonly kind: 'scan'; readonly uri: string; readonly codes: readonly string[] }
  | { readonly kind: 'codes'; readonly codes: readonly string[]; readonly justEnabled: boolean };

/** Scan the QR (or type the secret) and confirm with the first code. */
function Scan({
  uri,
  onEnabled,
  onCancel,
}: {
  readonly uri: string;
  readonly onEnabled: () => void;
  readonly onCancel: () => void;
}) {
  const { t } = useTranslation(['settings', 'common']);
  const [code, setCode] = useState('');
  const secret = new URL(uri).searchParams.get('secret') ?? '';

  const confirm = useMutation({
    mutationFn: async () => {
      const { error } = await authClient.twoFactor.verifyTotp({ code: code.trim() });
      if (error) throw new Error(reason(error, false));
    },
    onSuccess: onEnabled,
  });

  const submit = (event: SyntheticEvent): void => {
    event.preventDefault();
    confirm.mutate();
  };

  return (
    <div className="flex flex-col gap-6 py-4">
      <ol className="flex flex-col gap-6">
        <li className="flex flex-col gap-3">
          <p className="text-base text-primary">{t('security.scan.title')}</p>
          <p className="text-sm text-muted">{t('security.scan.apps')}</p>
          <div className="flex flex-wrap items-center gap-6">
            <QrCode value={uri} label={t('security.scan.qr')} className="size-44 shrink-0" />
            <div className="flex min-w-0 flex-col gap-2">
              <span className="text-sm font-medium text-secondary">{t('security.scan.key')}</span>
              <code className="break-all font-mono text-sm text-primary">{secret}</code>
              <div className="flex flex-wrap gap-2">
                <CopyText text={secret} label={t('security.scan.copyKey')} />
                <Button asChild variant="ghost" size="sm">
                  <a href={uri}>{t('security.scan.open')}</a>
                </Button>
              </div>
            </div>
          </div>
        </li>
        <li>
          <form onSubmit={submit} className="flex max-w-sm flex-col gap-4">
            <TextField
              label={t('security.scan.code')}
              hint={t('security.scan.codeHint')}
              inputMode="numeric"
              autoComplete="one-time-code"
              value={code}
              onChange={(e) => {
                setCode(e.target.value);
                confirm.reset();
              }}
              error={confirm.isError ? confirm.error.message : undefined}
            />
            <div className="flex gap-2">
              <Button type="submit" disabled={confirm.isPending || code.trim().length < 6}>
                {confirm.isPending ? t('security.scan.checking') : t('security.scan.enable')}
              </Button>
              <Button type="button" variant="ghost" onClick={onCancel}>
                {t('common:actions.cancel')}
              </Button>
            </div>
          </form>
        </li>
      </ol>
    </div>
  );
}

export function SecuritySettings({ onGoToRegister }: { readonly onGoToRegister: () => void }) {
  const { t } = useTranslation(['settings', 'common']);
  const { data: user } = useCurrentUser();
  const twoFactor = useTwoFactor();
  const queryClient = useQueryClient();
  const [step, setStep] = useState<Step>({ kind: 'idle' });
  const [asking, setAsking] = useState<'enable' | 'codes' | 'disable' | null>(null);

  const refresh = (): void => {
    void queryClient.invalidateQueries({ queryKey: sessionKey });
  };

  if (user?.isAnonymous) {
    return (
      <div data-setting="password" className="flex max-w-xl flex-col gap-4 py-3">
        <p className="text-base text-primary">{t('security.guest.title')}</p>
        <p className="text-sm text-muted text-pretty">{t('security.guest.text')}</p>
        <div>
          <Button asChild variant="secondary">
            <Link to="/auth/register" onClick={onGoToRegister}>
              {t('common.claimAccount')}
            </Link>
          </Button>
        </div>
      </div>
    );
  }

  const enabled = twoFactor.data === true;

  return (
    <div className="flex max-w-xl flex-col divide-y divide-line">
      <PasswordRow hasTwoFactor={enabled} />

      <SettingsRow
        title={t('security.twoFactor.title')}
        setting="two-factor"
        action={
          enabled ? (
            <span className="flex items-center gap-1.5 text-sm font-medium text-secondary">
              <ShieldCheck aria-hidden="true" className="size-4" />
              {t('security.twoFactor.enabled')}
            </span>
          ) : step.kind === 'idle' ? (
            <Button
              disabled={twoFactor.isPending}
              onClick={() => {
                setAsking('enable');
              }}
            >
              {t('security.twoFactor.enable')}
            </Button>
          ) : null
        }
      >
        {t('security.twoFactor.description')}
      </SettingsRow>

      {step.kind === 'scan' ? (
        <Scan
          uri={step.uri}
          onCancel={() => {
            setStep({ kind: 'idle' });
          }}
          onEnabled={() => {
            setStep({ kind: 'codes', codes: step.codes, justEnabled: true });
            refresh();
          }}
        />
      ) : null}

      {step.kind === 'codes' ? (
        <div className="flex flex-col gap-4 py-4">
          <p className="text-base text-primary">
            {step.justEnabled
              ? t('security.backupCodes.justEnabled')
              : t('security.backupCodes.new')}
          </p>
          <BackupCodes codes={step.codes} />
          {step.justEnabled ? null : (
            <p className="text-sm text-muted">{t('security.backupCodes.oldOnesInvalid')}</p>
          )}
          <div>
            <Button
              variant="ghost"
              onClick={() => {
                setStep({ kind: 'idle' });
              }}
            >
              {t('security.backupCodes.saved')}
            </Button>
          </div>
        </div>
      ) : null}

      {enabled && step.kind === 'idle' ? (
        <>
          <SettingsRow
            title={t('security.backupCodes.title')}
            action={
              <Button
                variant="secondary"
                onClick={() => {
                  setAsking('codes');
                }}
              >
                {t('security.backupCodes.regenerate')}
              </Button>
            }
          >
            {t('security.backupCodes.description')}
          </SettingsRow>
          <SettingsRow
            title={t('security.remove.title')}
            action={
              <Button
                variant="outline"
                onClick={() => {
                  setAsking('disable');
                }}
              >
                {t('common:actions.remove')}
              </Button>
            }
          >
            {t('security.remove.description')}
          </SettingsRow>
        </>
      ) : null}

      <OpenSessions />

      <AskPassword
        open={asking === 'enable'}
        onOpenChange={(open) => {
          if (!open) setAsking(null);
        }}
        title={t('security.enable.dialogTitle')}
        explanation={t('security.enable.dialogExplanation')}
        action={t('common:actions.continue')}
        dangerous={false}
        onPassword={async (password) => {
          const { data, error } = await authClient.twoFactor.enable({ password });
          if (error) return reason(error, true);
          // With TOTP (the only thing we configure) the response carries the URI and the codes.
          if (!('totpURI' in data)) return t('security.enable.failed');
          setStep({ kind: 'scan', uri: data.totpURI, codes: data.backupCodes });
          return null;
        }}
      />
      <ConfirmTwoFactorDialog
        open={asking === 'codes'}
        onOpenChange={(open) => {
          if (!open) setAsking(null);
        }}
        title={t('security.backupCodes.dialogTitle')}
        explanation={t('security.backupCodes.dialogExplanation')}
        action={t('security.backupCodes.regenerate')}
        path="/api/v1/users/@me/two-factor/backup-codes"
        onDone={(codes) => {
          setStep({ kind: 'codes', codes: codes ?? [], justEnabled: false });
        }}
      />
      <ConfirmTwoFactorDialog
        open={asking === 'disable'}
        onOpenChange={(open) => {
          if (!open) setAsking(null);
        }}
        title={t('security.remove.dialogTitle')}
        explanation={t('security.remove.dialogExplanation')}
        action={t('security.remove.title')}
        path="/api/v1/users/@me/two-factor/disable"
        onDone={refresh}
      />
    </div>
  );
}
