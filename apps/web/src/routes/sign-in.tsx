import { Button, TextField } from '@klang/ui';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { Link, useNavigate } from '@tanstack/react-router';
import { type SyntheticEvent, useState } from 'react';
import { useTranslation } from 'react-i18next';

import { AuthCard } from '../components/auth-card.js';
import { SafeTrans } from '../i18n/safe-trans.js';
import { authClient, authErrorMessage } from '../lib/auth-client.js';
import { useInstanceBeforeSignIn } from '../lib/beta.js';
import { useEmailOn } from '../lib/instance.js';
import { safeRedirect } from '../lib/redirect.js';
import { currentUserKey } from '../lib/session.js';
import { signInRoute } from '../router.js';

/**
 * The second step, if the account has two-factor authentication on (staff accounts
 * always do): the code from the authenticator app or, if it isn't at hand, one of the
 * backup codes.
 */
function AskForCode({ onSignedIn }: { readonly onSignedIn: () => Promise<void> }) {
  const { t } = useTranslation('auth');
  const [code, setCode] = useState('');
  const [backupMode, setBackupMode] = useState(false);

  const verify = useMutation({
    mutationFn: async () => {
      const { error } = backupMode
        ? await authClient.twoFactor.verifyBackupCode({ code: code.trim() })
        : await authClient.twoFactor.verifyTotp({ code: code.trim() });
      if (error) {
        throw new Error(authErrorMessage(error, backupMode ? 'invalidBackupCode' : 'invalidCode'));
      }
    },
    onSuccess: onSignedIn,
  });

  const submit = (event: SyntheticEvent): void => {
    event.preventDefault();
    verify.mutate();
  };

  return (
    <AuthCard
      title={t('twoFactor.title')}
      description={backupMode ? t('twoFactor.descriptionBackup') : t('twoFactor.descriptionApp')}
    >
      <form onSubmit={submit} className="flex flex-col gap-4">
        <TextField
          key={backupMode ? 'backup' : 'app'}
          label={backupMode ? t('twoFactor.backupCode') : t('twoFactor.verificationCode')}
          inputMode={backupMode ? 'text' : 'numeric'}
          autoComplete="one-time-code"
          autoFocus
          value={code}
          onChange={(event) => {
            setCode(event.target.value);
          }}
          required
        />

        {verify.isError ? (
          <p role="alert" className="text-sm text-danger-text">
            {verify.error.message}
          </p>
        ) : null}

        <Button
          type="submit"
          size="lg"
          className="mt-2"
          disabled={verify.isPending || code.trim().length < 6}
        >
          {verify.isPending ? t('twoFactor.checking') : t('twoFactor.connect')}
        </Button>
        <button
          type="button"
          onClick={() => {
            setBackupMode((value) => !value);
            setCode('');
            verify.reset();
          }}
          className="self-start text-sm text-secondary hover:text-primary"
        >
          {backupMode ? t('twoFactor.useApp') : t('twoFactor.noPhone')}
        </button>
      </form>
    </AuthCard>
  );
}

export function SignIn() {
  const { t } = useTranslation('auth');
  const [identifier, setIdentifier] = useState('');
  const [password, setPassword] = useState('');
  const [needsCode, setNeedsCode] = useState(false);
  const queryClient = useQueryClient();
  const navigate = useNavigate();
  // Where they wanted to go before being sent here. It already comes validated (router.tsx),
  // and it's validated again: it decides where the app navigates with your brand-new session.
  const redirect = safeRedirect(signInRoute.useSearch().redirect) ?? undefined;
  useInstanceBeforeSignIn();
  // Without email (a self install without a provider) there's no reset link to send.
  const emailOn = useEmailOn();

  const signedIn = async (): Promise<void> => {
    await queryClient.invalidateQueries({ queryKey: currentUserKey });
    await (redirect === undefined
      ? navigate({ to: '/' })
      : navigate({ href: redirect, replace: true }));
  };

  const signIn = useMutation({
    mutationFn: async () => {
      // The same field accepts both: if it has an at sign it's an email, and if not,
      // a username. Asking which of the two it is just gets in the way.
      const { data, error } = identifier.includes('@')
        ? await authClient.signIn.email({ email: identifier, password })
        : await authClient.signIn.username({ username: identifier, password });

      if (error) {
        // Here we don't say what's wrong with the data (no codes): only if there are too many
        // attempts or that they aren't recognised.
        throw new Error(authErrorMessage(error, 'credentialsNotRecognized', {}));
      }
      // With two-factor authentication, Better Auth doesn't open the session until the code.
      return (data as { twoFactorRedirect?: boolean } | null)?.twoFactorRedirect === true;
    },
    onSuccess: async (codeRequired) => {
      if (codeRequired) setNeedsCode(true);
      else await signedIn();
    },
  });

  const submit = (event: SyntheticEvent): void => {
    event.preventDefault();
    signIn.mutate();
  };

  if (needsCode) return <AskForCode onSignedIn={signedIn} />;

  return (
    <AuthCard
      title={t('connect.title')}
      description={t('connect.description')}
      footer={
        <>
          {emailOn && (
            <Link
              to="/auth/forgot-password"
              className="self-start text-secondary hover:text-primary"
            >
              {t('connect.forgotPassword')}
            </Link>
          )}
          <p className="text-muted">
            <SafeTrans
              t={t}
              i18nKey="connect.signedOut"
              components={{
                anchor: (
                  <Link
                    to="/auth/register"
                    search={redirect === undefined ? {} : { redirect }}
                    className="font-medium text-accent-text hover:underline"
                  />
                ),
              }}
            />
          </p>
        </>
      }
    >
      <form onSubmit={submit} className="flex flex-col gap-4">
        <TextField
          label={t('fields.usernameOrEmail')}
          autoComplete="username"
          value={identifier}
          onChange={(event) => {
            setIdentifier(event.target.value);
          }}
          required
        />
        <TextField
          label={t('fields.password')}
          type="password"
          autoComplete="current-password"
          value={password}
          onChange={(event) => {
            setPassword(event.target.value);
          }}
          required
        />

        {signIn.isError ? (
          <p role="alert" className="text-sm text-danger-text">
            {signIn.error.message}
          </p>
        ) : null}

        <Button type="submit" size="lg" className="mt-2" disabled={signIn.isPending}>
          {signIn.isPending ? t('connect.joining') : t('connect.connect')}
        </Button>
      </form>
    </AuthCard>
  );
}
