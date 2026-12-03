/**
 * Installing a bot: `/oauth2/authorize?client_id=…&scope=bot&permissions=…` (Klang 0.0.25;
 * docs/07, point 2; docs/08, "Instalar un bot"). The link a developer shares, with the
 * parameters bot libraries already build, so the links of always work.
 *
 * Like the invite page, one card centered in the panel: the bot (its face, its name with the BOT
 * tag, its description and who made it), the server to add it to (only yours where you can
 * manage it), what it asks for in our words —each one can be unticked, and what you don't have
 * there can't be ticked: installing never escalates (docs/04)— and one action, "Authorize". Each
 * thing that stops it has its own sentence: the closed beta (N3), the 25 bots of a server, the 100
 * servers of a bot, a suspended application or a link that leads nowhere.
 */
import {
  ErrorCode,
  MAX_BOTS_PER_GUILD,
  UNVERIFIED_BOT_GUILD_LIMIT,
  type AuthorizeInfo,
  type GuildBot,
} from '@klang/shared';
import { Avatar, Button, Skeleton } from '@klang/ui';
import { Check } from '@klang/ui/icons';
import { useNavigate } from '@tanstack/react-router';
import { Bot, Link2Off, ShieldCheck, TriangleAlert } from 'lucide-react';
import { useId, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';

import { useFormatter } from '../i18n/format.js';
import { ApiRequestError } from '../lib/api.js';
import { BOT_DOCS_URL, useAuthorizeInfo, useInstallBot } from '../lib/applications.js';
import { parseDiscordBits, permissionsToGrant, requestedPermissions } from '../lib/bots.js';
import { useBotsOn } from '../lib/instance.js';

import { BotPermissionTicks } from './bot-permissions.js';
import { BotTag } from './bot-tag.js';
import { OutsideLink } from './outside-link.js';
import { NativeSelect } from './server-dialogs.js';

/** The card every state shares, so nothing jumps from loading to loaded (docs/08). */
function Card({ label, children }: { readonly label: string; readonly children: ReactNode }) {
  return (
    <article
      aria-label={label}
      data-authorize=""
      className="flex flex-col gap-5 rounded-overlay bg-surface-raised p-5 shadow-raised sm:p-6"
    >
      {children}
    </article>
  );
}

/** A state that stops the install: its icon in a circle, a title and what to do. */
function Stopped({
  icon: Icon,
  title,
  children,
}: {
  readonly icon: typeof Bot;
  readonly title: string;
  readonly children?: ReactNode;
}) {
  return (
    <div data-authorize-stopped="" className="flex flex-col items-center gap-3 py-4 text-center">
      <span className="flex size-12 items-center justify-center rounded-full bg-surface-hover text-muted">
        <Icon aria-hidden="true" className="size-[22px]" />
      </span>
      <h1 className="text-lg font-semibold text-balance">{title}</h1>
      {children === undefined ? null : (
        <div className="max-w-sm text-base text-secondary text-pretty">{children}</div>
      )}
    </div>
  );
}

/** Why the screen can't be shown, from the API's code, in a sentence of its own. */
function StoppedByError({ error }: { readonly error: unknown }) {
  const { t } = useTranslation('developers');
  const botsOn = useBotsOn();
  const code = error instanceof ApiRequestError ? error.code : null;
  // Bots off here (0.0.31): the same answer, and it isn't about any beta.
  if (code === ErrorCode.NOT_A_BOT_DEVELOPER && !botsOn) {
    return <Stopped icon={Bot} title={t('unavailable')} />;
  }
  if (code === ErrorCode.NOT_A_BOT_DEVELOPER) {
    return (
      <Stopped icon={Bot} title={t('authorize.beta.title')}>
        <p>{t('authorize.beta.text')}</p>
        <p className="pt-2">
          <OutsideLink href={BOT_DOCS_URL}>{t('beta.readDocs')}</OutsideLink>
        </p>
      </Stopped>
    );
  }
  if (code === ErrorCode.APPLICATION_SUSPENDED) {
    return (
      <Stopped icon={TriangleAlert} title={t('authorize.suspended.title')}>
        <p>{t('authorize.suspended.text')}</p>
      </Stopped>
    );
  }
  if (code === ErrorCode.UNKNOWN_APPLICATION || code === ErrorCode.INVALID_BODY) {
    return (
      <Stopped icon={Link2Off} title={t('authorize.invalid.title')}>
        <p>{t('authorize.invalid.text')}</p>
      </Stopped>
    );
  }
  return (
    <Stopped icon={TriangleAlert} title={t('authorize.failed.title')}>
      <p>{error instanceof ApiRequestError ? error.message : t('failed')}</p>
    </Stopped>
  );
}

function Loading() {
  return (
    <div aria-hidden="true" className="flex flex-col gap-5">
      <div className="flex items-center gap-3">
        <Skeleton className="size-16 rounded-full" />
        <div className="flex flex-col gap-2">
          <Skeleton className="h-5 w-40" />
          <Skeleton className="h-3.5 w-28" />
        </div>
      </div>
      <Skeleton className="h-10 w-full" />
      <Skeleton className="h-40 w-full" />
    </div>
  );
}

/** Installed: where it went, and the way there. */
function Installed({
  info,
  guildId,
  guildName,
}: {
  readonly info: AuthorizeInfo;
  readonly guildId: string;
  readonly guildName: string;
}) {
  const { t } = useTranslation('developers');
  const navigate = useNavigate();
  return (
    <div data-authorize-done="" className="flex flex-col items-center gap-3 py-4 text-center">
      <span className="relative">
        <Avatar
          name={info.application.bot.displayName}
          src={info.application.bot.avatarUrl}
          accentColor={info.application.bot.accentColor}
          size="xl"
          animate="always"
        />
        <span className="absolute -bottom-1 -right-1 flex size-7 items-center justify-center rounded-full bg-surface-raised">
          <span className="flex size-5 items-center justify-center rounded-full bg-success-fill text-on-success">
            <Check aria-hidden="true" className="size-3.5" strokeWidth={3} />
          </span>
        </span>
      </span>
      <h1 className="text-lg font-semibold text-balance">
        {t('authorize.done.title', { name: info.application.name, server: guildName })}
      </h1>
      <p className="max-w-sm text-base text-secondary text-pretty">{t('authorize.done.text')}</p>
      <Button
        className="mt-2 w-full"
        onClick={() => {
          void navigate({ to: '/servers/$guildId', params: { guildId } });
        }}
      >
        {t('authorize.done.go')}
      </Button>
    </div>
  );
}

function InstallForm({ info, query }: { readonly info: AuthorizeInfo; readonly query: string }) {
  const { t } = useTranslation(['developers', 'common']);
  const f = useFormatter();
  const install = useInstallBot();
  const errorId = useId();
  const fixed = info.disableGuildSelect && info.guildId !== null;
  const firstFree = info.guilds.find((guild) => !guild.botLimitReached)?.id ?? '';
  const [guildId, setGuildId] = useState(info.guildId ?? firstFree);
  const requested = parseDiscordBits(info.permissions);
  const [ticked, setTicked] = useState(requested);
  const [done, setDone] = useState<GuildBot | null>(null);
  const guild = info.guilds.find((g) => g.id === guildId);
  const grantable = guild ? BigInt(guild.grantablePermissions) : 0n;
  const { groups, withoutEquivalent } = requestedPermissions(requested);
  const { application } = info;
  const scope = new URLSearchParams(query).get('scope') ?? 'bot';

  if (done && guild) return <Installed info={info} guildId={guild.id} guildName={guild.name} />;

  // A bot at its cap: unverified at 100 servers (Klang 0.0.28, D.10), or at its own limit.
  const blocked =
    application.verificationRequired === true
      ? t('authorize.errors.needsVerification', { max: f.number(UNVERIFIED_BOT_GUILD_LIMIT) })
      : application.guildLimitReached
        ? t('authorize.errors.botFull')
        : guild?.botLimitReached === true
          ? t('authorize.errors.serverFull', { max: f.number(MAX_BOTS_PER_GUILD) })
          : null;

  return (
    <form
      className="flex flex-col gap-5"
      onSubmit={(event) => {
        event.preventDefault();
        if (!guild || blocked !== null || install.isPending) return;
        install.mutate(
          {
            clientId: application.compatId,
            guildId: guild.id,
            permissions: permissionsToGrant(requested, ticked, grantable).toString(),
            scope,
          },
          { onSuccess: setDone },
        );
      }}
    >
      {/* Who: the bot as it'll be seen, and who made it. */}
      <header className="flex items-center gap-4">
        <Avatar
          name={application.bot.displayName}
          src={application.bot.avatarUrl}
          accentColor={application.bot.accentColor}
          size="xl"
          animate="always"
          alt=""
        />
        <div className="min-w-0 flex-1">
          <p className="text-sm text-muted">{t('authorize.wantsToJoin')}</p>
          <h1 className="flex min-w-0 items-center gap-2">
            <span className="truncate text-2xl font-semibold">{application.name}</span>
            <BotTag verified={application.verified} />
          </h1>
          <p className="truncate text-sm text-secondary">
            {application.owner
              ? t('authorize.madeBy', { name: application.owner.username })
              : application.bot.username}
          </p>
        </div>
      </header>

      {application.description === '' ? null : (
        <p className="whitespace-pre-line break-words rounded-card bg-surface-ground px-4 py-3 text-base text-secondary ring-1 ring-inset ring-line">
          {application.description}
        </p>
      )}

      {/* Where. */}
      {info.guilds.length === 0 ? (
        <p className="rounded-card bg-surface-ground px-4 py-3 text-sm text-secondary ring-1 ring-inset ring-line">
          {t('authorize.noServers')}
        </p>
      ) : fixed && guild ? (
        <div className="flex flex-col gap-1.5">
          <span className="text-sm font-medium text-secondary">{t('authorize.server')}</span>
          <span className="flex h-10 items-center gap-2 rounded-ui bg-surface-ground px-3 ring-1 ring-inset ring-line">
            <Avatar name={guild.name} src={guild.iconUrl} shape="square" size="xs" />
            <span className="truncate text-base">{guild.name}</span>
          </span>
        </div>
      ) : (
        <NativeSelect label={t('authorize.server')} value={guildId} onChange={setGuildId}>
          {info.guilds.map((g) => (
            <option key={g.id} value={g.id} disabled={g.botLimitReached}>
              {g.botLimitReached
                ? t('authorize.serverFullOption', { name: g.name })
                : g.alreadyInstalled
                  ? t('authorize.alreadyThereOption', { name: g.name })
                  : g.name}
            </option>
          ))}
        </NativeSelect>
      )}
      {guild?.alreadyInstalled === true ? (
        <p className="-mt-3 text-sm text-muted">{t('authorize.alreadyThere')}</p>
      ) : null}

      {/* What: in our words, each one can be unticked. */}
      {guild ? (
        <section aria-labelledby="authorize-permissions" className="flex flex-col gap-2">
          <h2 id="authorize-permissions" className="text-sm font-medium text-secondary">
            {t('authorize.permissions', { server: guild.name })}
          </h2>
          {groups.length === 0 ? (
            <p className="rounded-card bg-surface-ground px-4 py-3 text-sm text-secondary ring-1 ring-inset ring-line">
              {t('authorize.noPermissions')}
            </p>
          ) : (
            <div className="max-h-80 overflow-y-auto rounded-card bg-surface-ground py-2 ring-1 ring-inset ring-line">
              <BotPermissionTicks
                groups={groups}
                value={ticked}
                onChange={setTicked}
                isDisabled={(option) => (grantable & option.bit) === 0n}
                noteFor={(option) =>
                  (grantable & option.bit) === 0n ? t('authorize.notYours') : null
                }
              />
            </div>
          )}
          {withoutEquivalent > 0 ? (
            <p className="text-sm text-muted" data-tabular>
              {t('authorize.withoutEquivalent', {
                count: withoutEquivalent,
                number: f.number(withoutEquivalent),
              })}
            </p>
          ) : null}
        </section>
      ) : null}

      {blocked === null ? null : (
        <p role="alert" className="flex items-start gap-2 text-sm text-secondary">
          <TriangleAlert aria-hidden="true" className="mt-0.5 size-4 shrink-0 text-warning" />
          {blocked}
        </p>
      )}
      {install.error ? (
        <p id={errorId} role="alert" className="text-sm text-danger-text">
          {install.error instanceof ApiRequestError ? install.error.message : t('failed')}
        </p>
      ) : null}

      <div className="flex flex-col gap-3 border-t border-line pt-4">
        <p className="flex items-start gap-2 text-sm text-muted text-pretty">
          <ShieldCheck aria-hidden="true" className="mt-0.5 size-4 shrink-0" />
          {t('authorize.removeAnytime')}
        </p>
        <Button
          type="submit"
          size="lg"
          className="w-full"
          aria-describedby={install.error ? errorId : undefined}
          disabled={!guild || blocked !== null || install.isPending}
        >
          {install.isPending ? t('authorize.authorizing') : t('authorize.action')}
        </Button>
      </div>
    </form>
  );
}

/**
 * The route's screen. The query is read raw from the address: the router runs its values
 * through `JSON.parse`, and a snowflake turned into a number loses its last digits.
 */
export function Authorize() {
  const { t } = useTranslation('developers');
  const [query] = useState(() =>
    typeof window === 'undefined' ? '' : window.location.search.replace(/^\?/, ''),
  );
  const info = useAuthorizeInfo(query, query !== '');

  return (
    <section className="m-auto flex w-full max-w-[460px] animate-[rise-in_420ms_var(--ease-out)_both] flex-col p-4">
      <Card label={t('authorize.label')}>
        {query === '' ? (
          <Stopped icon={Link2Off} title={t('authorize.invalid.title')}>
            <p>{t('authorize.invalid.text')}</p>
          </Stopped>
        ) : info.isPending ? (
          <Loading />
        ) : info.isError ? (
          <StoppedByError error={info.error} />
        ) : (
          <InstallForm info={info.data} query={query} />
        )}
      </Card>
    </section>
  );
}
