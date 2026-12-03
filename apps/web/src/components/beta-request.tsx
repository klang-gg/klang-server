/**
 * Asking to join the bots beta (Klang 0.0.25, U15; docs/02, `bot_beta_requests`;
 * docs/08, "Bots"): what the closed screen of `/developers` offers under its text. A guest or an
 * account without a confirmed email is told why it can't ask; otherwise "Request access" (the
 * screen's only violet) opens a short form. Sent, it shows the date and that it's pending; turned
 * down, the reason and from when it can ask again. Approved, the bell says so and the screen turns
 * into the portal (`DeveloperStatus` is asked again when that notification arrives).
 */
import {
  BOT_BETA_REQUEST_LINK_MAX_LENGTH,
  BOT_BETA_REQUEST_TEXT_MAX_LENGTH,
  BOT_BETA_REQUEST_TEXT_MIN_LENGTH,
  botBetaRequestLinkSchema,
  type DeveloperStatus,
} from '@klang/shared';
import { Button, Dialog, DialogContent, TextAreaField, TextField, cn } from '@klang/ui';
import { Hourglass, Send } from 'lucide-react';
import { useState, type ReactNode, type SyntheticEvent } from 'react';
import { useTranslation } from 'react-i18next';

import { useFormatter } from '../i18n/format.js';
import { SafeTrans } from '../i18n/safe-trans.js';
import { ApiRequestError } from '../lib/api.js';
import { betaRequestState, useRequestBetaAccess } from '../lib/applications.js';
import { useCurrentUser } from '../lib/session.js';
import { openSettings } from '../lib/subscription.js';

/** A quiet well under the closed screen's text: where the request stands. */
function StatusCard({
  icon,
  title,
  children,
}: {
  readonly icon: ReactNode;
  readonly title: string;
  readonly children?: ReactNode;
}) {
  return (
    <div
      data-beta-request-status=""
      className="flex w-full max-w-md items-start gap-3 rounded-card bg-surface-ground p-4 text-left ring-1 ring-inset ring-line"
    >
      <span className="flex size-8 shrink-0 items-center justify-center rounded-full bg-surface-raised text-secondary shadow-raised">
        {icon}
      </span>
      <div className="flex min-w-0 flex-col gap-1">
        <p className="text-base font-medium text-primary text-pretty">{title}</p>
        {children}
      </div>
    </div>
  );
}

function RequestDialog({
  open,
  onOpenChange,
  email,
}: {
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
  readonly email: string;
}) {
  const { t } = useTranslation(['developers', 'common']);
  const send = useRequestBetaAccess();
  const [text, setText] = useState('');
  const [link, setLink] = useState('');
  const [consent, setConsent] = useState(false);
  const [touched, setTouched] = useState({ text: false, link: false });

  const textTooShort = text.trim().length < BOT_BETA_REQUEST_TEXT_MIN_LENGTH;
  const linkInvalid = link.trim() !== '' && !botBetaRequestLinkSchema.safeParse(link).success;
  const textError = touched.text && text.trim() !== '' && textTooShort;
  const ready = !textTooShort && !linkInvalid && consent;

  const submit = (event: SyntheticEvent): void => {
    event.preventDefault();
    setTouched({ text: true, link: true });
    if (!ready || send.isPending) return;
    send.mutate(
      { text: text.trim(), link: link.trim(), contactConsent: true },
      {
        onSuccess: () => {
          onOpenChange(false);
        },
      },
    );
  };

  return (
    <Dialog
      open={open}
      onOpenChange={(value: boolean) => {
        if (!value) send.reset();
        onOpenChange(value);
      }}
    >
      <DialogContent
        title={t('request.title')}
        footer={
          <>
            <Button
              variant="ghost"
              onClick={() => {
                onOpenChange(false);
              }}
            >
              {t('common:actions.cancel')}
            </Button>
            <Button type="submit" form="beta-request" disabled={!ready || send.isPending}>
              {send.isPending ? t('request.sending') : t('request.send')}
            </Button>
          </>
        }
      >
        <form id="beta-request" onSubmit={submit} className="flex flex-col gap-5">
          <p className="text-base text-secondary text-pretty">{t('request.intro')}</p>
          <TextAreaField
            label={t('request.what')}
            value={text}
            autoFocus
            maxLength={BOT_BETA_REQUEST_TEXT_MAX_LENGTH}
            placeholder={t('request.whatPlaceholder')}
            hint={t('request.whatHint')}
            error={textError ? t('request.tooShort') : undefined}
            onChange={(event) => {
              setText(event.target.value);
            }}
            onBlur={() => {
              setTouched((now) => ({ ...now, text: true }));
            }}
          />
          <TextField
            label={t('request.link')}
            value={link}
            type="url"
            inputMode="url"
            autoComplete="url"
            spellCheck={false}
            maxLength={BOT_BETA_REQUEST_LINK_MAX_LENGTH}
            placeholder="https://"
            hint={t('request.linkHint')}
            error={touched.link && linkInvalid ? t('request.linkInvalid') : undefined}
            onChange={(event) => {
              setLink(event.target.value);
            }}
            onBlur={() => {
              setTouched((now) => ({ ...now, link: true }));
            }}
          />
          <label className="flex cursor-pointer items-start gap-3 rounded-card bg-surface-ground p-3 ring-1 ring-inset ring-line">
            <input
              type="checkbox"
              checked={consent}
              data-beta-request-consent=""
              onChange={(event) => {
                setConsent(event.target.checked);
              }}
              className="mt-0.5 size-4 shrink-0 cursor-pointer accent-accent"
            />
            <span className="text-sm text-secondary text-pretty">
              <SafeTrans
                t={t}
                i18nKey="request.consent"
                values={{ email }}
                components={{
                  email: <strong data-private="details" className="font-medium text-primary" />,
                }}
              />
            </span>
          </label>
          {send.error ? (
            <p role="alert" className="text-sm text-danger-text">
              {send.error instanceof ApiRequestError ? send.error.message : t('failed')}
            </p>
          ) : null}
        </form>
      </DialogContent>
    </Dialog>
  );
}

/**
 * Under the closed screen's text: asking, or where the request stands. `status` is undefined for
 * a guest (the web doesn't ask the API for one). Centred on `/developers`; `align="start"` in
 * Settings › Developers, where everything goes from the left (Klang 0.0.26).
 */
export function BetaRequest({
  status,
  align = 'center',
}: {
  readonly status: DeveloperStatus | undefined;
  readonly align?: 'center' | 'start';
}) {
  const { t } = useTranslation('developers');
  const f = useFormatter();
  const { data: me } = useCurrentUser();
  const [open, setOpen] = useState(false);
  const state = betaRequestState(me, status?.request);

  switch (state.kind) {
    case 'guest':
      return <p className="max-w-md text-sm text-muted text-pretty">{t('request.guest')}</p>;
    case 'unverified':
      return (
        <div
          className={cn('flex flex-col gap-3', align === 'center' ? 'items-center' : 'items-start')}
        >
          <p className="max-w-md text-sm text-muted text-pretty">{t('request.unverified')}</p>
          <Button
            variant="secondary"
            size="sm"
            onClick={() => {
              openSettings('account', 'email');
            }}
          >
            {t('request.openAccount')}
          </Button>
        </div>
      );
    case 'pending':
      return (
        <StatusCard
          icon={<Hourglass aria-hidden="true" className="size-4" />}
          title={t('request.pending', { date: f.date(state.request.createdAt) })}
        >
          <p className="text-sm text-secondary text-pretty">{t('request.pendingText')}</p>
        </StatusCard>
      );
    case 'rejected':
      return (
        <StatusCard
          icon={<Hourglass aria-hidden="true" className="size-4" />}
          title={t('request.rejected')}
        >
          {state.request.reason === null ? null : (
            <p className="border-l-2 border-line pl-2 text-sm text-secondary text-pretty">
              {state.request.reason}
            </p>
          )}
          <p className="text-sm text-muted text-pretty">
            {t('request.retry', { date: f.date(state.retryAt) })}
          </p>
        </StatusCard>
      );
    case 'canAsk':
      return (
        <>
          <Button
            data-request-access=""
            onClick={() => {
              setOpen(true);
            }}
          >
            <Send aria-hidden="true" />
            {t('request.action')}
          </Button>
          <RequestDialog open={open} onOpenChange={setOpen} email={me?.email ?? ''} />
        </>
      );
  }
}
