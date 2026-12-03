import { looksLikeBetaCode } from '@klang/shared';
import { Button, TextField } from '@klang/ui';
import { Users } from '@klang/ui/icons';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { Link, useNavigate } from '@tanstack/react-router';
import { useState } from 'react';
import { useTranslation } from 'react-i18next';

import { TermsNotice, BrandMark } from '../components/auth-card.js';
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
import { currentUserKey, useCurrentUser } from '../lib/session.js';

export function Welcome() {
  const { t } = useTranslation('auth');
  const { data: user, isPending } = useCurrentUser();
  const queryClient = useQueryClient();
  const navigate = useNavigate();

  // Closed beta (phase 9): signing in without registering also creates an account, so
  // it asks for the code too.
  const beta = useClosedBeta();
  // A self-hosted install's closed registration is by invite, not a beta (docs/14).
  const selfHosted = useSelfHosted();
  const [code, setCode] = useState(storedBetaCode);

  const signInAsGuest = useMutation({
    mutationFn: async () => {
      const { error } = await authClient.signIn.anonymous({
        fetchOptions: { headers: beta.closed ? betaHeaders(code) : {} },
      });
      if (error) throwSignUpError(error, 'logInFailed');
    },
    onSuccess: async () => {
      await queryClient.invalidateQueries({ queryKey: currentUserKey });
      // You land on the friends list, which is where everything starts: sending someone
      // who just arrived to their own profile leaves them nothing to do.
      await navigate({ to: '/messages' });
    },
  });

  if (isPending) return null;

  if (user) {
    return (
      <section className="m-auto flex max-w-md animate-[rise-in_420ms_var(--ease-out)_both] flex-col items-center gap-5 px-6 py-12 text-center">
        <BrandMark />
        <div className="flex flex-col gap-2">
          <h1 className="text-3xl font-semibold">
            {t('landing.hello', { name: user.displayName })}
          </h1>
          <p className="text-lg text-secondary">
            {user.isAnonymous ? t('landing.guest') : t('landing.scheduled')}
          </p>
        </div>
        <div className="flex flex-wrap justify-center gap-2 pt-2">
          <Button asChild>
            <Link to="/messages">
              <Users aria-hidden="true" />
              {t('landing.goToFriends')}
            </Link>
          </Button>
          {user.isAnonymous ? (
            <Button asChild variant="secondary">
              <Link to="/auth/register">{t('landing.claimAccount')}</Link>
            </Button>
          ) : null}
        </div>
      </section>
    );
  }

  return (
    <section className="flex animate-[rise-in_500ms_var(--ease-out)_both] flex-col gap-10">
      <div className="flex flex-col gap-6">
        <BrandMark className="size-14 rounded-[18px] [&_svg]:size-7" />
        <div className="flex flex-col gap-4">
          <h1 className="text-4xl font-semibold">{t('landing.title')}</h1>
          <p className="text-lg text-secondary">
            {beta.closed
              ? t(selfHosted ? 'landing.inviteOnlyExplanation' : 'landing.betaExplanation')
              : t('landing.explanation')}
          </p>
        </div>
      </div>

      <div className="flex flex-col gap-3">
        {beta.closed ? (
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
              signInAsGuest.reset();
            }}
            hint={t('landing.codeHint')}
            error={
              signInAsGuest.error instanceof BetaCodeError ? signInAsGuest.error.message : undefined
            }
          />
        ) : null}
        <Button
          size="lg"
          className={beta.closed ? 'mt-1' : undefined}
          onClick={() => {
            signInAsGuest.mutate();
          }}
          disabled={
            signInAsGuest.isPending || beta.loading || (beta.closed && !looksLikeBetaCode(code))
          }
        >
          {signInAsGuest.isPending ? t('landing.joining') : t('landing.continueAsGuest')}
        </Button>
        <Button asChild size="lg" variant="secondary">
          <Link to="/auth/login">{t('landing.haveAccount')}</Link>
        </Button>
      </div>

      {signInAsGuest.isError && !(signInAsGuest.error instanceof BetaCodeError) ? (
        <p role="alert" className="text-sm text-danger-text">
          {signInAsGuest.error.message}
        </p>
      ) : null}

      <TermsNotice atEntry />
    </section>
  );
}
