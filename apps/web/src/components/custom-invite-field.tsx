import {
  ErrorCode,
  CUSTOM_INVITE_MAX_LENGTH,
  INVITE_PATH,
  inviteLink,
  getEntitlements,
  invalidCustomInviteReason,
  type InvalidCustomInviteReason,
  type Server,
} from '@klang/shared';
import { Button, cn } from '@klang/ui';
import { Check, Copy, Lock } from '@klang/ui/icons';
import { Gem } from 'lucide-react';
import { useId, useState, type SyntheticEvent } from 'react';
import { useTranslation } from 'react-i18next';

import { ApiRequestError } from '../lib/api.js';
import {
  useCustomInvite,
  useSetCustomInvite,
  useRemoveCustomInvite,
} from '../lib/custom-invite.js';
import { toClipboard } from '../lib/menu-actions.js';

/**
 * The `customInvite.error` i18n key for each reason. The reasons come from @klang/shared and
 * travel in the API's `details.reason`, so they're mapped to the keys explicitly.
 */
const REASON_KEY = {
  length: 'length',
  characters: 'characters',
  hyphens: 'hyphens',
  reserved: 'reserved',
  looksGenerated: 'looksGenerated',
} as const satisfies Record<InvalidCustomInviteReason, string>;

/** Which `customInvite` i18n key describes an API error, if it has one of its own. */
function errorKeyOf(error: Error): 'taken' | 'reserved' | 'looksGenerated' | 'tier' | null {
  if (!(error instanceof ApiRequestError)) return null;
  if (error.code === ErrorCode.CUSTOM_INVITE_TAKEN) return 'taken';
  if (error.code === ErrorCode.CUSTOM_INVITE_RESERVED) {
    const reason = (error.details as { reason?: unknown } | null)?.reason;
    // `comoGenerado` from a 0.0.20 or 0.0.21 API (docs/17, the values).
    return reason === 'looksGenerated' || reason === 'comoGenerado' ? 'looksGenerated' : 'reserved';
  }
  if (error.code === ErrorCode.PLAN_LIMIT_REACHED) return 'tier';
  return null;
}

/**
 * The custom invite link (Tier 2, docs/06), at the top of Server settings › Invites:
 * `app.klang.gg/invite/` in front of the field, save, copy and remove.
 *
 * Without Tier 2, the same pattern as the banner in Overview: it says what it is and what's
 * needed, with the lock and "Upgrade server". If there was one and the server dropped
 * tier, it's shown dimmed and it says it's still kept; removing it is always possible.
 */
export function CustomInviteField({
  server,
  onUpgrade,
}: {
  readonly server: Server;
  readonly onUpgrade?: (() => void) | undefined;
}) {
  const { t } = useTranslation(['serverSettings', 'common']);
  const id = useId();
  const hasTier = getEntitlements(server).customInvite;
  const invite = useCustomInvite(server.id, true);
  const set = useSetCustomInvite(server.id);
  const remove = useRemoveCustomInvite(server.id);
  // What's been typed; `null` while untouched, and then the saved one shows.
  const [draft, setDraft] = useState<string | null>(null);
  const [saved, setSaved] = useState(false);
  const [copied, setCopied] = useState(false);

  const current = invite.data?.code ?? null;
  const value = draft ?? current ?? '';
  const changed = value !== (current ?? '');
  // What's wrong is said while typing, with the same rules as the API.
  const invalidReason = changed && value !== '' ? invalidCustomInviteReason(value) : null;

  const save = (event: SyntheticEvent): void => {
    event.preventDefault();
    if (!changed || value === '' || invalidReason !== null) return;
    setSaved(false);
    set.mutate(value, {
      onSuccess: () => {
        setDraft(null);
        setSaved(true);
      },
    });
  };

  const copy = (): void => {
    if (current === null) return;
    void toClipboard(inviteLink(window.location.origin, current)).then((ok) => {
      if (!ok) return;
      setCopied(true);
      setTimeout(() => {
        setCopied(false);
      }, 1500);
    });
  };

  const removeButton =
    current === null ? null : (
      <Button
        variant="ghost"
        size="sm"
        disabled={remove.isPending}
        onClick={() => {
          setSaved(false);
          setDraft(null);
          set.reset();
          remove.mutate();
        }}
      >
        {remove.isPending ? t('status.removing') : t('common:actions.remove')}
      </Button>
    );

  const serverErrorKey = set.error ? errorKeyOf(set.error) : null;
  const error =
    invalidReason !== null
      ? t(`customInvite.error.${REASON_KEY[invalidReason]}`)
      : serverErrorKey === 'tier'
        ? t('customInvite.planLimit')
        : serverErrorKey !== null
          ? t(`customInvite.error.${serverErrorKey}`)
          : (set.error?.message ?? remove.error?.message ?? null);

  return (
    <section data-custom-invite="" className="flex flex-col gap-3">
      <label htmlFor={id} className="text-sm font-medium text-secondary">
        {t('customInvite.title')}
      </label>

      {hasTier || current !== null ? (
        <form onSubmit={save} className="flex flex-col gap-2">
          <div className="flex flex-wrap items-center gap-2">
            {/* In streamer mode, "Invite hidden" on top, like the other links. */}
            <div
              data-private="invite"
              data-hidden-label={t('common:streamer.inviteHidden')}
              className={cn(
                'flex h-10 min-w-0 flex-1 basis-72 items-center rounded-ui bg-surface-ground font-mono text-lg sm:text-base',
                'ring-1 ring-inset ring-line transition-[box-shadow] duration-150 ease-out',
                'hover:ring-line-strong/60 focus-within:ring-2 focus-within:ring-accent-hover',
                // With an error, red also with focus, like `Input`.
                error !== null && 'ring-danger focus-within:ring-danger',
                !hasTier && 'opacity-50',
              )}
            >
              {/* On mobile the domain and the code don't fit together: the path stays. */}
              <span aria-hidden="true" className="shrink-0 select-none pl-3 text-muted">
                <span className="max-sm:hidden">{window.location.host}</span>
                {INVITE_PATH}
              </span>
              <input
                id={id}
                value={value}
                disabled={!hasTier}
                maxLength={CUSTOM_INVITE_MAX_LENGTH}
                placeholder={t('customInvite.placeholder')}
                autoComplete="off"
                autoCapitalize="off"
                spellCheck={false}
                aria-invalid={error !== null ? true : undefined}
                aria-describedby={`${id}-help`}
                onChange={(event) => {
                  // It's saved in lowercase: it's typed that way already, no surprises on save.
                  setDraft(event.target.value.toLowerCase());
                  setSaved(false);
                  set.reset();
                }}
                className="h-full min-w-0 flex-1 bg-transparent pr-3 text-primary outline-none placeholder:text-muted disabled:cursor-not-allowed"
              />
            </div>
            {hasTier ? (
              <Button
                type="submit"
                disabled={!changed || value === '' || invalidReason !== null || set.isPending}
              >
                {set.isPending ? t('status.saving') : t('common:actions.save')}
              </Button>
            ) : null}
          </div>

          {error !== null ? (
            <p id={`${id}-help`} role="alert" className="text-sm text-danger-text">
              {error}
            </p>
          ) : saved ? (
            <output id={`${id}-help`} className="flex items-center gap-1.5 text-sm text-success">
              <Check aria-hidden="true" className="size-4" />
              {t('status.saved')}
            </output>
          ) : hasTier ? (
            <p id={`${id}-help`} className="text-sm text-muted">
              {t('customInvite.help')}
            </p>
          ) : (
            <p id={`${id}-help`} className="flex gap-2 text-sm text-secondary">
              <Lock aria-hidden="true" className="mt-px size-4 shrink-0 text-muted" />
              {t('customInvite.savedWithoutTier')}
            </p>
          )}

          {hasTier && current !== null ? (
            <div className="flex flex-wrap items-center gap-2">
              <Button variant="secondary" size="sm" onClick={copy}>
                {copied ? <Check aria-hidden="true" /> : <Copy aria-hidden="true" />}
                {copied ? t('common:actions.copied') : t('customInvite.copy')}
              </Button>
              {removeButton}
              <span data-tabular className="text-sm text-muted">
                {t('customInvite.uses', { count: invite.data?.uses ?? 0 })}
              </span>
            </div>
          ) : null}
        </form>
      ) : null}

      {hasTier ? null : (
        <>
          {current === null ? (
            <p className="flex gap-2 text-sm text-secondary">
              <Lock aria-hidden="true" className="mt-px size-4 shrink-0 text-muted" />
              {t('customInvite.noTier')}
            </p>
          ) : null}
          <div className="flex flex-wrap items-center gap-2">
            {onUpgrade ? (
              <Button variant="secondary" size="sm" onClick={onUpgrade}>
                <Gem aria-hidden="true" />
                {t('customInvite.upgrade')}
              </Button>
            ) : null}
            {removeButton}
          </div>
        </>
      )}
    </section>
  );
}
