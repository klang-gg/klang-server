import { Button, TextField } from '@klang/ui';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { Link, useNavigate } from '@tanstack/react-router';
import { type SyntheticEvent, useState } from 'react';
import { useTranslation } from 'react-i18next';

import { TermsNotice, AuthCard } from '../components/auth-card.js';
import { SafeTrans } from '../i18n/safe-trans.js';
import { ApiRequestError, api } from '../lib/api.js';
import { authClient } from '../lib/auth-client.js';
import {
  betaHeaders,
  storedBetaCode,
  BetaCodeError,
  storeBetaCode,
  throwSignUpError,
  useClosedBeta,
} from '../lib/beta.js';
import { useSelfHosted } from '../lib/instance.js';
import { safeRedirect } from '../lib/redirect.js';
import { currentUserKey, useCurrentUser } from '../lib/session.js';
import { signUpRoute } from '../router.js';

/**
 * Sign-up.
 *
 * If whoever arrives was already in as a guest, this does **not** create a new account:
 * it claims the one they already have, with the same id and everything they'd done. That's
 * why the text changes and why the path is a different endpoint.
 */
export function SignUp() {
  const { t } = useTranslation('auth');
  const { data: user } = useCurrentUser();
  const isClaiming = user?.isAnonymous === true;

  const [username, setUsername] = useState('');
  const [displayName, setDisplayName] = useState('');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  // Closed beta (phase 9): a new account asks for the code; registering the guest one doesn't.
  const beta = useClosedBeta();
  // A self-hosted install's closed registration is by invite, not a beta (docs/14).
  const selfHosted = useSelfHosted();
  const asksForCode = beta.closed && !isClaiming;
  const [code, setCode] = useState(storedBetaCode);

  const queryClient = useQueryClient();
  const navigate = useNavigate();
  // Where they wanted to go before being sent to sign in: validated in router.tsx and here
  // again, as when signing in (sign-in.tsx).
  const redirect = safeRedirect(signUpRoute.useSearch().redirect) ?? undefined;

  const register = useMutation({
    mutationFn: async () => {
      if (isClaiming) {
        await api.post('/api/v1/users/@me/claim', { username, displayName, email, password });
        return;
      }

      const { error } = await authClient.signUp.email({
        email,
        password,
        username,
        name: displayName,
        fetchOptions: { headers: asksForCode ? betaHeaders(code) : {} },
      });
      if (error) throwSignUpError(error, 'signUpFailed');
    },
    onSuccess: async () => {
      await queryClient.invalidateQueries({ queryKey: currentUserKey });
      await (redirect === undefined
        ? navigate({ to: '/' })
        : navigate({ href: redirect, replace: true }));
    },
  });

  const submit = (event: SyntheticEvent): void => {
    event.preventDefault();
    register.mutate();
  };

  const error = register.error;
  const fieldError = (field: 'username' | 'email'): string | undefined => {
    if (!(error instanceof ApiRequestError)) return undefined;
    if (field === 'username' && error.code === 2004) return error.message;
    if (field === 'email' && error.code === 2005) return error.message;
    return undefined;
  };
  const codeError = error instanceof BetaCodeError ? error.message : undefined;

  return (
    <AuthCard
      title={isClaiming ? t('signUp.guestTitle') : t('signUp.title')}
      description={isClaiming ? t('signUp.guestDescription') : t('signUp.description')}
      footer={
        isClaiming ? null : (
          <p className="text-muted">
            <SafeTrans
              t={t}
              i18nKey="signUp.haveAccount"
              components={{
                anchor: (
                  <Link
                    to="/auth/login"
                    search={redirect === undefined ? {} : { redirect }}
                    className="font-medium text-accent-text hover:underline"
                  />
                ),
              }}
            />
          </p>
        )
      }
    >
      <form onSubmit={submit} className="flex flex-col gap-4">
        {asksForCode ? (
          <TextField
            label={t('fields.inviteCode')}
            autoComplete="off"
            spellCheck={false}
            className="font-mono uppercase tracking-wider"
            placeholder="7K9QX-M2HPA"
            value={code}
            onChange={(event) => {
              setCode(event.target.value);
              storeBetaCode(event.target.value);
            }}
            hint={t(selfHosted ? 'signUp.inviteOnlyHint' : 'signUp.codeHint')}
            error={codeError}
            required
          />
        ) : null}
        <TextField
          label={t('fields.username')}
          autoComplete="username"
          value={username}
          onChange={(event) => {
            setUsername(event.target.value);
          }}
          hint={t('fields.usernameHint')}
          error={fieldError('username')}
          required
        />
        <TextField
          label={t('fields.displayName')}
          autoComplete="nickname"
          value={displayName}
          onChange={(event) => {
            setDisplayName(event.target.value);
          }}
          required
        />
        <TextField
          label={t('fields.email')}
          type="email"
          autoComplete="email"
          value={email}
          onChange={(event) => {
            setEmail(event.target.value);
          }}
          error={fieldError('email')}
          required
        />
        <TextField
          label={t('fields.password')}
          type="password"
          autoComplete="new-password"
          value={password}
          onChange={(event) => {
            setPassword(event.target.value);
          }}
          hint={t('fields.passwordHint')}
          required
        />

        {error && !fieldError('username') && !fieldError('email') && !codeError ? (
          <p role="alert" className="text-sm text-danger-text">
            {error.message}
          </p>
        ) : null}

        <Button type="submit" size="lg" className="mt-2" disabled={register.isPending}>
          {register.isPending
            ? t('signUp.saving')
            : isClaiming
              ? t('signUp.claimMyAccount')
              : t('signUp.signUp')}
        </Button>
        <TermsNotice />
      </form>
    </AuthCard>
  );
}
