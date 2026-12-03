import { GUILD_NAME_MAX_LENGTH, type ImportPreview } from '@klang/shared';
import { TextField, cn } from '@klang/ui';
import { ChevronRight } from '@klang/ui/icons';
import { Hash, Import, Lock, ShieldCheck, TriangleAlert, Volume2 } from 'lucide-react';
import type { SyntheticEvent } from 'react';
import { useTranslation } from 'react-i18next';

/**
 * "Import from Discord" inside "Create your server" (docs/00; design in docs/08, creating a
 * server): the row that leads to this view, the link form and the preview of what's going
 * to be created and what isn't.
 */

/** The bottom row of "Create your server": it leads to pasting the link. */
export function DiscordImportEntry({ onSelect }: { readonly onSelect: () => void }) {
  const { t } = useTranslation('servers');
  return (
    <button
      type="button"
      onClick={onSelect}
      className={cn(
        'flex w-full items-center gap-3 rounded-card px-3 py-2.5 text-left ring-1 ring-inset ring-line outline-none',
        'transition-[background-color,transform] duration-150 ease-out hover:bg-surface-raised active:scale-[0.98]',
        'focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent-hover',
      )}
    >
      <span className="flex size-8 shrink-0 items-center justify-center rounded-ui bg-surface-ground text-muted">
        <Import aria-hidden="true" className="size-4" />
      </span>
      <span className="min-w-0 flex-1 leading-tight">
        <span className="block text-base font-medium">{t('import.entry.title')}</span>
        <span className="block truncate pt-0.5 text-sm text-muted">{t('import.entry.text')}</span>
      </span>
      <ChevronRight aria-hidden="true" className="size-4 shrink-0 text-muted" />
    </button>
  );
}

/** Pasting the template's link. */
export function TemplateLinkForm({
  link,
  onLinkChange,
  error,
  onSubmit,
}: {
  readonly link: string;
  readonly onLinkChange: (link: string) => void;
  readonly error: string | null;
  readonly onSubmit: (event: SyntheticEvent) => void;
}) {
  const { t } = useTranslation('servers');
  return (
    <form id="discord-import-link" onSubmit={onSubmit} className="flex flex-col gap-4">
      <TextField
        label={t('import.link')}
        value={link}
        placeholder="https://discord.new/…"
        autoComplete="off"
        spellCheck={false}
        autoFocus
        onChange={(event) => {
          onLinkChange(event.target.value);
        }}
        hint={error === null ? t('import.hint') : undefined}
        error={error ?? undefined}
      />
      <p className="text-sm text-muted">{t('import.whatComesOver')}</p>
    </form>
  );
}

/** Some names as chips: the first ones, and how many more there are. */
function NameChips({
  names,
  prefix = '',
}: {
  readonly names: readonly string[];
  readonly prefix?: string;
}) {
  const { t } = useTranslation('servers');
  const VISIBLE = 8;
  const rest = names.length - VISIBLE;
  return (
    <ul className="flex flex-wrap gap-1 pt-1.5">
      {names.slice(0, VISIBLE).map((name, index) => (
        <li
          // There can be two with the same name (two "#general" in different categories).
          key={`${String(index)}-${name}`}
          className="max-w-full truncate rounded-ui bg-surface-raised px-1.5 py-0.5 text-xs text-secondary"
        >
          {prefix}
          {name}
        </li>
      ))}
      {rest > 0 ? (
        <li className="px-1 py-0.5 text-xs text-muted">{t('import.andMore', { count: rest })}</li>
      ) : null}
    </ul>
  );
}

/** What each channel says about itself in the list: where it comes from, whether it's adult… */
function ChannelBadges({ channel }: { readonly channel: ImportPreview['channels'][number] }) {
  const { t } = useTranslation('servers');
  return (
    <span data-still-icons className="flex shrink-0 items-center gap-2 text-xs text-muted">
      {channel.convertedFrom ? <span>{t(`import.converted.${channel.convertedFrom}`)}</span> : null}
      {channel.nsfw ? <span>{t('import.nsfw')}</span> : null}
      {channel.slowmode > 0 ? <span>{t('import.slowmode')}</span> : null}
      {channel.private ? (
        <Lock aria-label={t('import.private')} role="img" className="size-3.5" />
      ) : null}
      {channel.approximate ? (
        <TriangleAlert
          aria-label={t('import.review')}
          role="img"
          className="size-3.5 text-warning"
        />
      ) : null}
    </span>
  );
}

/** How many roles are shown as chips: with more, the preview would be a wall. */
const VISIBLE_ROLES = 40;

/** A section's label with its number on the right. */
function SectionLabel({ text, count }: { readonly text: string; readonly count: number }) {
  return (
    <h3 className="flex items-baseline justify-between pb-2 text-sm font-medium text-secondary">
      {text}
      <span className="text-xs tabular-nums text-muted">{count}</span>
    </h3>
  );
}

/**
 * The preview: the name (the Discord server's, which can be changed), the channels as they'll
 * look in the list, the roles from top to bottom and, in a well, what isn't brought over and
 * why.
 */
export function DiscordImportPreview({
  preview,
  name,
  onNameChange,
  error,
  onCreate,
}: {
  readonly preview: ImportPreview;
  readonly name: string;
  readonly onNameChange: (name: string) => void;
  readonly error: string | null;
  readonly onCreate: (event: SyntheticEvent) => void;
}) {
  const { t } = useTranslation('servers');
  const { t: tServerSettings } = useTranslation('serverSettings');
  const skippedTypes = preview.skipped.channels.filter((c) => c.reason === 'type');
  const noRoom = preview.skipped.channels.filter((c) => c.reason === 'limit');
  const approximate = preview.channels.filter((c) => c.approximate).length;
  const channels = preview.channels.filter((c) => c.type !== 'category');

  return (
    <form id="discord-import-create" onSubmit={onCreate} className="flex flex-col gap-6">
      <TextField
        label={t('createServer.name')}
        value={name}
        maxLength={GUILD_NAME_MAX_LENGTH}
        onChange={(event) => {
          onNameChange(event.target.value);
        }}
        error={
          name.trim().length > 0 && name.trim().length < 2
            ? t('createServer.nameTooShort')
            : undefined
        }
      />

      <section>
        <SectionLabel text={t('import.channels')} count={channels.length} />
        {preview.channels.length === 0 ? (
          <p className="text-sm text-muted">{t('import.noChannels')}</p>
        ) : (
          <ul
            aria-label={t('createServer.channelsCreated')}
            className="flex max-h-64 flex-col gap-0.5 overflow-y-auto rounded-card bg-surface-ground p-2 ring-1 ring-inset ring-line"
          >
            {preview.channels.map((channel, index) =>
              channel.type === 'category' ? (
                <li
                  key={channel.key}
                  className={cn(
                    'flex h-7 items-center gap-2 px-1 text-xs font-medium text-muted',
                    index > 0 && 'mt-2',
                  )}
                >
                  <span className="min-w-0 flex-1 truncate">{channel.name}</span>
                  <ChannelBadges channel={channel} />
                </li>
              ) : (
                <li
                  key={channel.key}
                  className={cn(
                    'flex h-7 items-center gap-1.5 rounded-ui px-2 text-sm text-secondary',
                    channel.parentKey !== null && 'ml-2',
                  )}
                >
                  {channel.type === 'text' ? (
                    <Hash aria-hidden="true" className="size-3.5 shrink-0 text-muted" />
                  ) : (
                    <Volume2 aria-hidden="true" className="size-3.5 shrink-0 text-muted" />
                  )}
                  <span className="min-w-0 flex-1 truncate">{channel.name}</span>
                  <ChannelBadges channel={channel} />
                </li>
              ),
            )}
          </ul>
        )}
        {approximate > 0 ? (
          <p data-still-icons className="flex items-start gap-2 pt-2 text-sm text-secondary">
            <TriangleAlert aria-hidden="true" className="mt-0.5 size-3.5 shrink-0 text-warning" />
            {t('import.approximated', { count: approximate })}
          </p>
        ) : null}
      </section>

      <section>
        <SectionLabel text={t('import.roles')} count={preview.roles.length} />
        {preview.roles.length === 0 ? (
          <p className="text-sm text-muted">{t('import.noRoles')}</p>
        ) : (
          <ul
            aria-label={t('import.rolesCreated')}
            className="flex flex-wrap content-start gap-1.5"
          >
            {/* The top ones, which are what shapes the server; of the rest, how many. */}
            {preview.roles.slice(0, VISIBLE_ROLES).map((role, index) => (
              <li
                key={`${String(index)}-${role.name}`}
                className="flex h-7 max-w-full items-center gap-1.5 rounded-ui bg-surface-ground px-2 text-sm text-secondary ring-1 ring-inset ring-line"
              >
                <span
                  aria-hidden="true"
                  className={cn('size-2.5 shrink-0 rounded-full', role.color === 0 && 'bg-muted')}
                  // The role's colour belongs to the server, like each person's (docs/08).
                  style={
                    role.color === 0
                      ? undefined
                      : { backgroundColor: `#${role.color.toString(16).padStart(6, '0')}` }
                  }
                />
                <span className="truncate">{role.name}</span>
                {role.admin ? (
                  <span data-still-icons className="contents">
                    <ShieldCheck
                      aria-label={t('import.administrator')}
                      role="img"
                      className="size-3.5 shrink-0 text-muted"
                    />
                  </span>
                ) : null}
              </li>
            ))}
            {preview.roles.length > VISIBLE_ROLES ? (
              <li className="flex h-7 items-center px-1 text-sm text-muted">
                {t('import.andMore', { count: preview.roles.length - VISIBLE_ROLES })}
              </li>
            ) : null}
          </ul>
        )}
      </section>

      {preview.discordVerificationLevel !== undefined &&
      preview.discordVerificationLevel !== 'none' ? (
        // Discord's verification level isn't applied (docs/02): it says which it was, so it can
        // be raised by hand once the community is in.
        <p
          data-discord-level={preview.discordVerificationLevel}
          className="text-sm text-secondary text-pretty"
        >
          {t('import.level', {
            level: tServerSettings(
              `safety.level.options.${preview.discordVerificationLevel}.title`,
            ),
          })}
        </p>
      ) : null}

      <section>
        <h3 className="pb-2 text-sm font-medium text-secondary">
          {t('import.whatDoesNotComeOver')}
        </h3>
        <ul className="flex flex-col gap-3 rounded-card bg-surface-ground p-3 text-sm text-secondary ring-1 ring-inset ring-line">
          <li>{t('import.alwaysLeftOut')}</li>
          {skippedTypes.length > 0 ? (
            <li>
              {t('import.typesLeftOut', { count: skippedTypes.length })}
              <NameChips names={skippedTypes.map((c) => c.name)} />
            </li>
          ) : null}
          {noRoom.length > 0 ? (
            <li>
              {t('import.channelsWithoutRoom', {
                count: noRoom.length,
                max: preview.limits.maxChannels,
              })}
              <NameChips names={noRoom.map((c) => c.name)} />
            </li>
          ) : null}
          {preview.skipped.roles.length > 0 ? (
            <li>
              {t('import.rolesWithoutRoom', {
                count: preview.skipped.roles.length,
                max: preview.limits.maxRoles,
              })}
              <NameChips names={preview.skipped.roles} prefix="@" />
            </li>
          ) : null}
          {preview.unsupportedPermissions.length > 0 ? <li>{t('import.permissions')}</li> : null}
          {preview.skipped.memberOverwrites > 0 ? (
            <li>{t('import.people', { count: preview.skipped.memberOverwrites })}</li>
          ) : null}
        </ul>
      </section>

      {error ? (
        <p role="alert" className="text-sm text-danger-text">
          {error}
        </p>
      ) : null}
    </form>
  );
}
