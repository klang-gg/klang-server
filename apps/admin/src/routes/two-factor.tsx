/**
 * Setting up 2FA: required to enter the panel. The password is confirmed, the QR is scanned
 * with the authenticator app (or the secret is typed), the recovery codes are saved and it's
 * confirmed with a code.
 */
import { Button, TextField } from '@klang/ui';
import { useQueryClient } from '@tanstack/react-query';
import { useNavigate } from '@tanstack/react-router';
import QRCode from 'qrcode';
import { useEffect, useState, type SyntheticEvent } from 'react';
import { useTranslation } from 'react-i18next';

import { authClient } from '../lib/auth.js';
import { useMe } from '../lib/queries.js';

import { AuthCard } from './sign-in.js';

export function SetUpTwoFactor() {
  const { t } = useTranslation('auth');
  const me = useMe();
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const [password, setPassword] = useState('');
  const [enrolment, setEnrolment] = useState<{ uri: string; codes: string[] } | null>(null);
  const [qr, setQr] = useState<string | null>(null);
  const [code, setCode] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);

  useEffect(() => {
    if (!enrolment) return;
    void QRCode.toDataURL(enrolment.uri, { margin: 1, width: 220 }).then(setQr);
  }, [enrolment]);

  useEffect(() => {
    if (me.data?.twoFactorEnabled) void navigate({ to: '/' });
  }, [me.data, navigate]);

  const start = async (event: SyntheticEvent): Promise<void> => {
    event.preventDefault();
    setError(null);
    setSubmitting(true);
    try {
      const response = await authClient.twoFactor.enable({ password });
      if (response.error) {
        setError(t('twoFactor.wrongPassword'));
        return;
      }
      // With TOTP (the only thing we configure) the response carries the URI and the codes.
      if (!('totpURI' in response.data)) {
        setError(t('twoFactor.failed'));
        return;
      }
      setEnrolment({ uri: response.data.totpURI, codes: response.data.backupCodes });
    } finally {
      setSubmitting(false);
    }
  };

  const confirm = async (event: SyntheticEvent): Promise<void> => {
    event.preventDefault();
    setError(null);
    setSubmitting(true);
    try {
      const response = await authClient.twoFactor.verifyTotp({ code: code.trim() });
      if (response.error) {
        setError(t('twoFactor.badCode'));
        return;
      }
      await queryClient.invalidateQueries();
      void navigate({ to: '/' });
    } finally {
      setSubmitting(false);
    }
  };

  if (!enrolment) {
    return (
      <AuthCard>
        <h2 className="mb-1 text-lg font-semibold">{t('twoFactor.title')}</h2>
        <p className="mb-4 text-sm text-secondary">{t('twoFactor.text')}</p>
        <form onSubmit={(e) => void start(e)} className="flex flex-col gap-4">
          <TextField
            label={t('twoFactor.password')}
            type="password"
            autoComplete="current-password"
            autoFocus
            value={password}
            onChange={(e) => {
              setPassword(e.target.value);
            }}
            error={error ?? undefined}
          />
          <Button type="submit" disabled={submitting || password === ''}>
            {t('continue')}
          </Button>
        </form>
      </AuthCard>
    );
  }

  const secret = new URL(enrolment.uri).searchParams.get('secret') ?? '';
  return (
    <AuthCard>
      <h2 className="mb-1 text-lg font-semibold">{t('twoFactor.scanTitle')}</h2>
      <p className="mb-4 text-sm text-secondary">{t('twoFactor.scanText')}</p>
      <div className="mb-4 flex justify-center rounded-card bg-white p-3">
        {qr ? <img src={qr} alt={t('twoFactor.qrAlt')} className="size-[220px]" /> : null}
      </div>
      <p className="mb-4 break-all rounded-ui bg-surface-ground px-3 py-2 font-mono text-xs text-secondary">
        {secret}
      </p>
      <details className="mb-4 text-sm">
        <summary className="cursor-pointer text-secondary">{t('twoFactor.recoveryCodes')}</summary>
        <p className="mt-2 text-xs text-muted">{t('twoFactor.recoveryText')}</p>
        <ul className="mt-2 grid grid-cols-2 gap-1 font-mono text-xs">
          {enrolment.codes.map((c) => (
            <li key={c} className="rounded-ui bg-surface-ground px-2 py-1">
              {c}
            </li>
          ))}
        </ul>
      </details>
      <form onSubmit={(e) => void confirm(e)} className="flex flex-col gap-4">
        <TextField
          label={t('twoFactor.appCode')}
          inputMode="numeric"
          autoComplete="one-time-code"
          value={code}
          onChange={(e) => {
            setCode(e.target.value);
          }}
          error={error ?? undefined}
        />
        <Button type="submit" disabled={submitting || code.trim().length < 6}>
          {t('twoFactor.activate')}
        </Button>
      </form>
    </AuthCard>
  );
}
