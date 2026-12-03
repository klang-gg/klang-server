/**
 * Signing in to the panel: username (or email) and password, and then the 2FA code. If the
 * account doesn't have 2FA yet, the frame sends it to set it up.
 */
import { Button, TextField } from '@klang/ui';
import { useQueryClient } from '@tanstack/react-query';
import { useNavigate } from '@tanstack/react-router';
import { ShieldCheck } from 'lucide-react';
import { useState, type SyntheticEvent } from 'react';
import { useTranslation } from 'react-i18next';

import { LanguageSelect } from '../components/language-select.js';
import { authClient } from '../lib/auth.js';

/** The card of the screens before entering, with the language selector below it. */
function AuthCard({ children }: { readonly children: React.ReactNode }) {
  const { t } = useTranslation(['auth', 'common']);
  return (
    <main className="flex min-h-dvh flex-col items-center justify-center bg-surface-ground p-6">
      <div className="w-full max-w-sm rounded-card bg-surface-base p-6 shadow-panel">
        <div className="mb-6 flex items-center gap-2">
          <span className="flex size-8 items-center justify-center rounded-ui bg-accent text-on-accent">
            <ShieldCheck aria-hidden="true" className="size-4" />
          </span>
          <div className="leading-tight">
            <h1 className="text-base font-semibold">{t('common:brand.title')}</h1>
            <p className="text-xs text-muted">{t('card.subtitle')}</p>
          </div>
        </div>
        {children}
      </div>
      <LanguageSelect className="mt-3 w-full max-w-sm" />
    </main>
  );
}

export { AuthCard };

export function SignIn() {
  const { t } = useTranslation('auth');
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const [login, setLogin] = useState('');
  const [password, setPassword] = useState('');
  const [code, setCode] = useState('');
  const [needsCode, setNeedsCode] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);

  const signedIn = async (): Promise<void> => {
    await queryClient.invalidateQueries();
    void navigate({ to: '/' });
  };

  const signIn = async (event: SyntheticEvent): Promise<void> => {
    event.preventDefault();
    setError(null);
    setSubmitting(true);
    try {
      const response = login.includes('@')
        ? await authClient.signIn.email({ email: login, password })
        : await authClient.signIn.username({ username: login, password });
      if (response.error) {
        setError(t('signIn.wrong'));
        return;
      }
      // With 2FA set up, Better Auth doesn't give the session until the code.
      if ((response.data as { twoFactorRedirect?: boolean } | null)?.twoFactorRedirect) {
        setNeedsCode(true);
        return;
      }
      await signedIn();
    } finally {
      setSubmitting(false);
    }
  };

  const verify = async (event: SyntheticEvent): Promise<void> => {
    event.preventDefault();
    setError(null);
    setSubmitting(true);
    try {
      const response = await authClient.twoFactor.verifyTotp({ code: code.trim() });
      if (response.error) {
        setError(t('signIn.badCode'));
        return;
      }
      await signedIn();
    } finally {
      setSubmitting(false);
    }
  };

  if (needsCode) {
    return (
      <AuthCard>
        <form onSubmit={(e) => void verify(e)} className="flex flex-col gap-4">
          <TextField
            label={t('signIn.code')}
            hint={t('signIn.codeHint')}
            inputMode="numeric"
            autoComplete="one-time-code"
            autoFocus
            value={code}
            onChange={(e) => {
              setCode(e.target.value);
            }}
            error={error ?? undefined}
          />
          <Button type="submit" disabled={submitting || code.trim().length < 6}>
            {t('signIn.enter')}
          </Button>
        </form>
      </AuthCard>
    );
  }

  return (
    <AuthCard>
      <form onSubmit={(e) => void signIn(e)} className="flex flex-col gap-4">
        <TextField
          label={t('signIn.login')}
          autoComplete="username"
          autoFocus
          value={login}
          onChange={(e) => {
            setLogin(e.target.value);
          }}
        />
        <TextField
          label={t('signIn.password')}
          type="password"
          autoComplete="current-password"
          value={password}
          onChange={(e) => {
            setPassword(e.target.value);
          }}
          error={error ?? undefined}
        />
        <Button type="submit" disabled={submitting || login === '' || password === ''}>
          {t('continue')}
        </Button>
      </form>
    </AuthCard>
  );
}
