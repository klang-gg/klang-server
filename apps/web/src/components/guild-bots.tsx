/**
 * Server settings › Integrations › Bots (Klang 0.0.25; docs/07, point 5; docs/12, 1.4 and 11.4):
 * whoever manages the server (`MANAGE_GUILD`) sees which bots it has, who added each one and
 * when, and what its role lets it do; and removes one with one click and a confirmation. It
 * leaves with its managed role, and the audit log says `bot_remove`.
 *
 * Quiet like the webhooks above it: no accent (nothing here calls for you), the permissions in
 * the role editor's words, and the counter "2 / 25" next to the list's label. The list is kept
 * up to date by `GUILD_MEMBER_ADD`/`REMOVE` (lib/applications.ts).
 */
import { MAX_BOTS_PER_GUILD, Permission, type GuildBot, type Server } from '@klang/shared';
import { Avatar, Button, cn } from '@klang/ui';
import { Bot, Shield } from 'lucide-react';
import { useState } from 'react';
import { useTranslation } from 'react-i18next';

import { useFormatter } from '../i18n/format.js';
import { ApiRequestError } from '../lib/api.js';
import { BOT_DOCS_URL, useGuildBots, useRemoveBot } from '../lib/applications.js';
import { PERMISSION_CATALOG, type PermissionKey } from '../lib/permission-catalog.js';

import { BotTag, isVerifiedBot } from './bot-tag.js';
import { ConfirmDialog } from './confirm-dialog.js';

/** How many permissions a row shows before "+N". */
const SHOWN_PERMISSIONS = 6;

/** A role's Klang permissions, in the role editor's order; an administrator, only that. */
export function permissionKeysOf(bits: bigint): readonly PermissionKey[] {
  if ((bits & Permission.ADMINISTRATOR) !== 0n) return ['administrator'];
  return PERMISSION_CATALOG.flatMap((group) => group.permissions)
    .filter((permission) => (bits & permission.bit) !== 0n)
    .map((permission) => permission.key);
}

function BotRow({
  guildId,
  bot,
  onOpenCommands,
}: {
  readonly guildId: string;
  readonly bot: GuildBot;
  /** Integrations › this bot › Commands (U8): who can use each of its commands. */
  readonly onOpenCommands: (bot: GuildBot) => void;
}) {
  const { t } = useTranslation(['serverSettings', 'common']);
  const f = useFormatter();
  const remove = useRemoveBot(guildId);
  const [confirming, setConfirming] = useState(false);
  const keys = permissionKeysOf(BigInt(bot.permissions));
  const shown = keys.slice(0, SHOWN_PERMISSIONS);
  const rest = keys.length - shown.length;
  const date = f.date(bot.installedAt, { day: 'numeric', month: 'short', year: 'numeric' });
  const name = bot.bot.displayName;

  return (
    <li
      data-guild-bot={bot.applicationId}
      data-animates-images
      // On a phone the button goes under the text: beside it, the name and the permissions
      // would be squeezed into a column of a few letters.
      className="grid grid-cols-[auto_minmax(0,1fr)_auto] items-start gap-3 border-b border-line py-3 last:border-b-0 max-sm:grid-cols-[auto_minmax(0,1fr)]"
    >
      <Avatar name={name} src={bot.bot.avatarUrl} accentColor={bot.bot.accentColor} size="lg" />
      <div className="flex min-w-0 flex-1 flex-col gap-1.5">
        <div className="min-w-0 leading-tight">
          <p className="flex min-w-0 items-center gap-1.5">
            <span className="truncate text-base font-semibold">{name}</span>
            <BotTag verified={isVerifiedBot(bot.bot)} />
          </p>
          <p className="truncate text-sm text-muted">
            {bot.installer
              ? t('bots.addedBy', { name: bot.installer.displayName, date })
              : t('bots.addedOn', { date })}
          </p>
        </div>
        {bot.suspended ? <p className="text-sm text-secondary">{t('bots.suspended')}</p> : null}
        <ul aria-label={t('bots.permissionsOf', { name })} className="flex flex-wrap gap-1">
          {keys.length === 0 ? (
            <li className="text-sm text-muted">{t('bots.noPermissions')}</li>
          ) : (
            shown.map((key) => (
              <li
                key={key}
                className={cn(
                  'flex h-6 items-center whitespace-nowrap gap-1 rounded-full bg-surface-raised px-2 text-sm ring-1 ring-inset ring-line',
                  key === 'administrator' ? 'text-primary' : 'text-secondary',
                )}
              >
                {key === 'administrator' ? (
                  <Shield aria-hidden="true" className="size-3 text-warning" />
                ) : null}
                {t(`permissions.${key}.name` as const)}
              </li>
            ))
          )}
          {rest > 0 ? (
            <li className="flex h-6 items-center px-1 text-sm text-muted" data-tabular>
              {t('bots.morePermissions', { count: rest })}
            </li>
          ) : null}
        </ul>
      </div>
      <div className="flex items-center gap-2 max-sm:col-start-2 max-sm:justify-self-start">
        <Button
          variant="secondary"
          size="sm"
          aria-label={t('bots.commands.openLabel', { name })}
          onClick={() => {
            onOpenCommands(bot);
          }}
        >
          {t('bots.commands.open')}
        </Button>
        <Button
          variant="secondary"
          size="sm"
          className="hover:bg-danger hover:text-on-danger"
          aria-label={t('bots.remove.label', { name })}
          onClick={() => {
            setConfirming(true);
          }}
        >
          {t('bots.remove.action')}
        </Button>
      </div>

      <ConfirmDialog
        open={confirming}
        onOpenChange={setConfirming}
        title={t('bots.remove.title', { name })}
        action={t('bots.remove.confirm')}
        pending={remove.isPending}
        error={
          remove.error
            ? remove.error instanceof ApiRequestError
              ? remove.error.message
              : t('bots.failed')
            : null
        }
        onConfirm={() => {
          remove.mutate(bot.applicationId, {
            onSuccess: () => {
              setConfirming(false);
            },
          });
        }}
      >
        <p>{t('bots.remove.text', { name })}</p>
      </ConfirmDialog>
    </li>
  );
}

/** The Bots block of Integrations. Only for whoever has `MANAGE_GUILD` (the API decides again). */
export function GuildBots({
  server,
  onOpenCommands,
}: {
  readonly server: Server;
  readonly onOpenCommands: (bot: GuildBot) => void;
}) {
  const { t } = useTranslation('serverSettings');
  const f = useFormatter();
  const list = useGuildBots(server.id);
  const bots = list.data ?? [];
  const full = bots.length >= MAX_BOTS_PER_GUILD;

  return (
    <section aria-labelledby="guild-bots-title" className="flex max-w-2xl flex-col gap-3">
      <div className="flex flex-col gap-1">
        <h4 id="guild-bots-title" className="text-lg font-semibold">
          {t('bots.title')}
        </h4>
        <p className="max-w-lg text-sm text-secondary text-pretty">
          {t('bots.explanation')}{' '}
          <a
            href={BOT_DOCS_URL}
            target="_blank"
            rel="noopener noreferrer"
            className="font-medium text-primary underline decoration-line-strong underline-offset-2 outline-none transition-[text-decoration-color] duration-150 ease-out hover:decoration-current focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent-hover"
          >
            {t('bots.learnMore')}
          </a>
        </p>
      </div>

      <div className="flex items-baseline justify-between gap-4 pt-2">
        <p className="text-sm font-medium text-secondary">{t('bots.list')}</p>
        <p
          data-bot-count=""
          data-tabular
          className={cn('text-sm', full ? 'font-medium text-primary' : 'text-muted')}
        >
          {t('integrations.counter', {
            used: f.number(bots.length),
            max: f.number(MAX_BOTS_PER_GUILD),
          })}
        </p>
      </div>

      {list.isPending ? (
        <p className="text-sm text-muted">{t('status.loading')}</p>
      ) : list.error ? (
        <p role="alert" className="text-sm text-danger-text">
          {list.error instanceof ApiRequestError ? list.error.message : t('bots.failed')}
        </p>
      ) : bots.length === 0 ? (
        <div className="flex flex-col items-center gap-2 py-8 text-center">
          <span className="flex size-10 items-center justify-center rounded-full bg-surface-raised text-muted shadow-raised">
            <Bot aria-hidden="true" className="size-5" />
          </span>
          <p className="max-w-sm text-base text-secondary">{t('bots.empty')}</p>
        </div>
      ) : (
        <ul className="flex flex-col">
          {bots.map((bot) => (
            <BotRow
              key={bot.applicationId}
              guildId={server.id}
              bot={bot}
              onOpenCommands={onOpenCommands}
            />
          ))}
        </ul>
      )}
    </section>
  );
}
