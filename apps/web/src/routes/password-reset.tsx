import { Button, TextField } from '@klang/ui';
import { useMutation } from '@tanstack/react-query';
import { Link, useNavigate } from '@tanstack/react-router';
import { type SyntheticEvent, useState } from 'react';
import { useTranslation } from 'react-i18next';

import { AuthCard } from '../components/auth-card.js';
import { authClient, authErrorMessage } from '../lib/auth-client.js';
import { API_URL } from '../lib/env.js';
import { resetPasswordRoute } from '../router.js';

/** Asks for the email with the link to get back in. */
export function ForgotPassword() {
  const { t } = useTranslation('auth');
  const [email, setEmail] = useState('');

  const request = useMutation({
    mutationFn: async () => {
      await authClient.requestPasswordReset({
        email,
        redirectTo: `${window.location.origin}/auth/reset-password`,
      });
    },
  });

  const submit = (event: SyntheticEvent): void => {
    event.preventDefault();
    request.mutate();
  };

  if (request.isSuccess) {
    return (
      <AuthCard
        title={t('recover.sentTitle')}
        description={t('recover.sentDescription')}
        footer={
          <Link to="/auth/login" className="self-start text-secondary hover:text-primary">
            {t('recover.backToLogIn')}
          </Link>
        }
      >
        <p className="rounded-card bg-surface-raised p-4 text-sm text-muted shadow-raised">
          {t('recover.inDevelopment', { api: API_URL })}
        </p>
      </AuthCard>
    );
  }

  return (
    <AuthCard
      title={t('recover.title')}
      description={t('recover.description')}
      footer={
        <Link to="/auth/login" className="self-start text-secondary hover:text-primary">
          {t('recover.backToLogIn')}
        </Link>
      }
    >
      <form onSubmit={submit} className="flex flex-col gap-4">
        <TextField
          label={t('fields.email')}
          type="email"
          autoComplete="email"
          value={email}
          onChange={(event) => {
            setEmail(event.target.value);
          }}
          required
        />
        <Button type="submit" size="lg" className="mt-2" disabled={request.isPending}>
          {request.isPending ? t('recover.sending') : t('recover.sendLink')}
        </Button>
      </form>
    </AuthCard>
  );
}

/** Sets the new password with the token that came in the link. */
export function ResetPassword() {
  const { t } = useTranslation('auth');
  const { token } = resetPasswordRoute.useSearch();
  const [password, setPassword] = useState('');
  const navigate = useNavigate();

  const reset = useMutation({
    mutationFn: async () => {
      const { error } = await authClient.resetPassword({ newPassword: password, token });
      if (error) {
        throw new Error(authErrorMessage(error, 'invalidLink'));
      }
    },
    onSuccess: async () => {
      await navigate({ to: '/auth/login' });
    },
  });

  const submit = (event: SyntheticEvent): void => {
    event.preventDefault();
    reset.mutate();
  };

  return (
    <AuthCard title={t('reset.title')} description={t('reset.description')}>
      <form onSubmit={submit} className="flex flex-col gap-4">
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

        {reset.isError ? (
          <p role="alert" className="text-sm text-danger-text">
            {reset.error.message}
          </p>
        ) : null}

        <Button type="submit" size="lg" className="mt-2" disabled={reset.isPending}>
          {reset.isPending ? t('reset.saving') : t('reset.save')}
        </Button>
      </form>
    </AuthCard>
  );
}
