/**
 * Settings › Developers (Klang 0.0.25; docs/07, point 1). For the accounts of the bots' closed
 * beta (N3), the way into the portal: what it's for, that it's a beta, where the docs and the
 * developer terms are, and how many applications you have; the portal itself lives at
 * `/developers`, in the app's panel.
 *
 * Since 0.0.26 (docs/07, "La Klang 0.0.26", point 6) the section is there for everyone: outside
 * the beta it says what bots are, links the docs and offers to ask to join, with the same request
 * (and the same states: pending, turned down, guest) as the closed screen of `/developers`.
 *
 * Since 0.0.31, where bots are off (`READY.instance.bots`: a self install unless its operator
 * turns them on), one sentence that says so, and nothing is asked.
 */
import { MAX_APPLICATIONS_PER_DEVELOPER } from '@klang/shared';
import { Button, Skeleton } from '@klang/ui';
import { useNavigate } from '@tanstack/react-router';
import { Bot, Code } from 'lucide-react';
import { useTranslation } from 'react-i18next';

import { useFormatter } from '../i18n/format.js';
import { ApiRequestError } from '../lib/api.js';
import {
  BOT_DOCS_URL,
  DEVELOPER_TERMS_PATH,
  developersView,
  useDeveloperStatus,
} from '../lib/applications.js';
import { useBotsOn, useSelfHosted } from '../lib/instance.js';
import { useCurrentUser } from '../lib/session.js';
import { closeSettings } from '../lib/subscription.js';

import { BetaRequest } from './beta-request.js';
import { OutsideLink } from './outside-link.js';

export function DeveloperSettings() {
  const { t } = useTranslation('developers');
  const { data: me } = useCurrentUser();
  const botsOn = useBotsOn();
  // A guest isn't asked: it can't create applications nor ask to join (docs/12, 11.4). Nor is
  // anyone where bots are off.
  const guest = me?.isAnonymous === true;
  const status = useDeveloperStatus(me != null && !guest && botsOn);
  const view = developersView(botsOn, guest, status);

  // Bots off here (a self install's default, 0.0.31): one sentence, no beta and no portal.
  if (view === 'off') {
    return (
      <p
        className="max-w-xl text-base text-secondary text-pretty"
        data-setting="developer-portal"
        data-bots-off=""
      >
        {t('unavailable')}
      </p>
    );
  }

  if (view === 'portal' && status.data) {
    return <PortalWayIn count={status.data.applicationCount} />;
  }

  if (view === 'error') {
    return (
      <p role="alert" className="text-sm text-danger-text" data-setting="developer-portal">
        {status.error instanceof ApiRequestError ? status.error.message : t('failed')}
      </p>
    );
  }
  if (view === 'loading') {
    return (
      <div aria-hidden="true" className="flex max-w-xl flex-col gap-6">
        <Skeleton className="h-4 w-96 max-w-full" />
        <Skeleton className="h-28 w-full" />
      </div>
    );
  }

  // Outside the beta: what bots are, how to ask to join and the docs.
  return (
    <div
      className="flex max-w-xl flex-col gap-6"
      data-setting="developer-portal"
      data-developers-closed=""
    >
      <p className="text-base text-secondary text-pretty">{t('settings.about')}</p>

      <div className="flex flex-col items-start gap-4 rounded-card bg-surface-raised p-4 shadow-raised">
        <div className="flex items-start gap-4">
          <span className="flex size-10 shrink-0 items-center justify-center rounded-card bg-surface-hover text-muted">
            <Bot aria-hidden="true" className="size-5" />
          </span>
          <div className="flex min-w-0 flex-col gap-0.5">
            <p className="text-base font-medium">{t('beta.closedTitle')}</p>
            <p className="text-sm text-muted text-pretty">{t('beta.closedText')}</p>
          </div>
        </div>
        {/* Asking to join (U15), or where the request stands: the same as in `/developers`. */}
        <BetaRequest status={status.data} align="start" />
      </div>

      <p className="text-sm">
        <OutsideLink href={BOT_DOCS_URL}>{t('beta.readDocs')}</OutsideLink>
      </p>
    </div>
  );
}

/** For the beta: the portal's card, with how many applications you have. */
function PortalWayIn({ count }: { readonly count: number }) {
  const { t } = useTranslation('developers');
  const selfHosted = useSelfHosted();
  const f = useFormatter();
  const navigate = useNavigate();

  return (
    <div className="flex max-w-xl flex-col gap-6" data-setting="developer-portal">
      <p className="text-base text-secondary text-pretty">{t('settings.text')}</p>

      <div className="flex items-center gap-4 rounded-card bg-surface-raised p-4 shadow-raised">
        <span className="flex size-10 shrink-0 items-center justify-center rounded-card bg-surface-hover text-muted">
          <Code aria-hidden="true" className="size-5" />
        </span>
        <div className="min-w-0 flex-1 leading-tight">
          <p className="text-base font-medium">{t('title')}</p>
          <p className="text-sm text-muted" data-tabular>
            {t('settings.count', {
              used: f.number(count),
              max: f.number(MAX_APPLICATIONS_PER_DEVELOPER),
            })}
          </p>
        </div>
        <Button
          onClick={() => {
            closeSettings();
            void navigate({ to: '/developers' });
          }}
        >
          {t('settings.open')}
        </Button>
      </div>

      <p className="text-sm text-muted text-pretty">
        {/* Klang Cloud's closed beta; a self install has none of its own to speak of (0.0.31). */}
        {selfHosted ? null : `${t('settings.beta')} `}
        <OutsideLink href={BOT_DOCS_URL}>{t('list.docs')}</OutsideLink>{' '}
        {/* Klang Cloud's developer terms; a self-hosted install has none (docs/14). */}
        {selfHosted ? null : (
          <OutsideLink href={DEVELOPER_TERMS_PATH}>{t('settings.terms')}</OutsideLink>
        )}
      </p>
    </div>
  );
}
