/**
 * The AutoMod alert in its alerts channel (docs/02, AutoMod; docs/08): a system row, like a
 * pin's or a call's, with who, where, which rule and what matched, and below it the text that
 * was sent, in a quiet box.
 *
 * The text goes **as is**, as text: it's what was stopped or flagged, not a message to be read
 * in the conversation, so neither mentions with their pill nor clickable links (a blocked link
 * mustn't be one click away in the moderators' channel).
 */
import { useGatewayStore } from '@klang/client/gateway-store';
import type { Message } from '@klang/shared';
import { Tooltip } from '@klang/ui';
import { ShieldAlert } from 'lucide-react';
import type { ReactNode } from 'react';
import { useTranslation } from 'react-i18next';

import { useFormatter } from '../i18n/format.js';
import { SafeTrans } from '../i18n/safe-trans.js';
import { channelById } from '../lib/channel-mentions.js';
import type { OpenProfile } from '../lib/profile-card.js';

export function AutomodAlertRow({
  message,
  time,
  onViewProfile,
  actions,
  nickname = null,
}: {
  readonly message: Message;
  /** Their nickname in this server, if they have one (docs/02, nicknames): it wins over their name. */
  readonly nickname?: string | null;
  readonly time: string;
  readonly onViewProfile: OpenProfile;
  /** Deleting the alert, for whoever manages messages: it shows on hover. */
  readonly actions?: ReactNode;
}) {
  const { t } = useTranslation('chat');
  const f = useFormatter();
  const alert = message.automod;
  // Only the name of the channel where it happened, and only if the viewer can see it (if not,
  // it isn't said).
  const channelName = useGatewayStore((state) =>
    alert === null ? null : (channelById(state.servers, alert.channelId)?.channel.name ?? null),
  );
  if (message.deletedAt !== null || alert === null) return null;

  const author = message.author;
  // The keys are the placeholders of the i18n strings.
  const parts = {
    author: author ? (
      <button
        type="button"
        onClick={(event) => {
          onViewProfile(author, event.currentTarget);
        }}
        className="font-semibold text-primary outline-none hover:underline focus-visible:underline"
      />
    ) : (
      <span className="font-semibold text-primary" />
    ),
    channel: <span className="font-medium text-primary" />,
    rule: <span className="font-medium text-primary" />,
  };

  return (
    <div
      data-automod-alert={alert.ruleType}
      className="reveal relative flex items-start gap-3 py-1 pl-[18px] pr-4"
    >
      <span
        aria-hidden="true"
        data-still-icons
        className="flex size-6 shrink-0 items-center justify-center text-muted"
      >
        <ShieldAlert className="size-4" />
      </span>
      <div className="flex min-w-0 flex-1 flex-col gap-1.5">
        <p className="text-base text-secondary">
          <SafeTrans
            t={t}
            i18nKey={
              // What was checked: a message, or a voice channel's status (docs/05).
              alert.source === 'voice_status'
                ? alert.blocked
                  ? 'automod.blockedStatus'
                  : 'automod.flaggedStatus'
                : alert.blocked
                  ? 'automod.locked'
                  : 'automod.flagged'
            }
            values={{
              name: author
                ? (nickname ?? author.displayName)
                : (message.webhook?.name ?? t('automod.someone')),
              channel: channelName === null ? t('automod.hiddenChannel') : `#${channelName}`,
            }}
            components={parts}
          />{' '}
          <Tooltip
            label={f.date(message.createdAt, {
              year: 'numeric',
              month: 'numeric',
              day: 'numeric',
              hour: 'numeric',
              minute: '2-digit',
              second: '2-digit',
            })}
            side="top"
          >
            <time dateTime={message.createdAt} data-tabular className="text-xs text-muted">
              {time}
            </time>
          </Tooltip>
        </p>
        <p className="text-sm text-muted">
          <SafeTrans
            t={t}
            i18nKey="automod.rule"
            values={{ rule: alert.ruleName }}
            components={parts}
          />
          {alert.match === null ? null : (
            <>
              {'. '}
              {t(`automod.match.${alert.ruleType}`, { match: alert.match })}
            </>
          )}
        </p>
        {message.content === '' ? null : (
          <p className="line-clamp-6 max-w-[72ch] whitespace-pre-wrap break-words rounded-card bg-surface-raised px-3 py-2 text-sm text-secondary shadow-raised">
            {message.content}
          </p>
        )}
      </div>
      {actions}
    </div>
  );
}
