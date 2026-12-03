/**
 * Server settings › Integrations › a bot › Commands (Klang 0.0.26, U8; docs/08, "Integraciones › un
 * bot › Comandos"; docs/04, "Comandos de apps"): the bot's commands in this server and, for the
 * app and for each one, **who can use it** by role and by channel (P3), with what it asks for by
 * default in words.
 *
 * Like the AutoMod's editor, each view takes the section's place with its back arrow: the bot's
 * list, and one command's (or "All commands") editor. The editor is a form: the API takes the
 * whole list at once, so it's saved with one button (the only violet), not with each click.
 * What someone can't change (a command they couldn't use themselves) shows with its lock; the
 * API decides again.
 */
import {
  COMMAND_LIMITS,
  CommandType,
  Permission,
  type CommandPermission,
  type GuildBot,
  type GuildCommand,
  type Server,
} from '@klang/shared';
import {
  Avatar,
  Badge,
  Button,
  IconButton,
  Menu,
  MenuContent,
  MenuItem,
  MenuTrigger,
  Tooltip,
  cn,
} from '@klang/ui';
import { ArrowLeft, Check, Plus, X } from '@klang/ui/icons';
import {
  Blocks,
  ChevronRight,
  Hash,
  Lock,
  MessageSquareText,
  SquareSlash,
  UserRound,
  Volume2,
} from 'lucide-react';
import { useState, type ReactNode, type SyntheticEvent } from 'react';
import { useTranslation } from 'react-i18next';

import { useFormatter } from '../i18n/format.js';
import { ApiRequestError } from '../lib/api.js';
import { useGuildBotCommands, useSaveCommandPermissions } from '../lib/applications.js';
import { hex } from '../lib/servers.js';

import { BotTag, isVerifiedBot } from './bot-tag.js';
import { permissionKeysOf } from './guild-bots.js';

/** What a command asks for by default, in words: "Default: anyone who can Manage server". */
function useDefaultLine(): (required: string | null) => string {
  const { t } = useTranslation('serverSettings');
  const f = useFormatter();
  return (required) => {
    if (required === null) return t('bots.commands.default.everyone');
    const bits = BigInt(required);
    if (bits === 0n || (bits & Permission.ADMINISTRATOR) !== 0n) {
      return t('bots.commands.default.admins');
    }
    const names = permissionKeysOf(bits).map((key) => t(`permissions.${key}.name` as const));
    return names.length === 0
      ? t('bots.commands.default.special')
      : t('bots.commands.default.permissions', { permissions: f.list(names) });
  };
}

/** How a command is written: `/dado`, or the name of a user or message command. */
function commandLabel(command: Pick<GuildCommand, 'type' | 'displayName'>): string {
  return command.type === CommandType.CHAT_INPUT ? `/${command.displayName}` : command.displayName;
}

function KindIcon({ type }: { readonly type: number | 'all' }) {
  const Icon =
    type === 'all'
      ? Blocks
      : type === CommandType.USER
        ? UserRound
        : type === CommandType.MESSAGE
          ? MessageSquareText
          : SquareSlash;
  return (
    <span
      data-still-icons
      className="flex size-8 shrink-0 items-center justify-center rounded-ui bg-surface-raised text-secondary shadow-raised"
    >
      <Icon aria-hidden="true" className="size-4" />
    </span>
  );
}

/** One row of the list: the whole row opens its editor; locked, it only says why. */
function CommandRow({
  icon,
  title,
  lines,
  custom,
  editable,
  onOpen,
  id,
}: {
  readonly icon: ReactNode;
  readonly title: string;
  readonly lines: readonly string[];
  readonly custom: boolean;
  readonly editable: boolean;
  readonly onOpen: () => void;
  readonly id: string;
}) {
  const { t } = useTranslation('serverSettings');
  const body = (
    <>
      {icon}
      <span className="flex min-w-0 flex-1 flex-col">
        <span className="flex min-w-0 items-center gap-2">
          <span className="truncate text-base font-medium text-primary">{title}</span>
          {custom ? (
            <Badge variant="outline" className="shrink-0">
              {t('bots.commands.custom')}
            </Badge>
          ) : null}
        </span>
        {lines.map((line) => (
          <span key={line} className="truncate text-sm text-muted">
            {line}
          </span>
        ))}
      </span>
    </>
  );
  return (
    <li data-command-row={id} className="border-b border-line last:border-b-0">
      {editable ? (
        <button
          type="button"
          onClick={onOpen}
          aria-label={t('bots.commands.edit', { command: title })}
          className="group/row -mx-2 flex w-[calc(100%+1rem)] items-center gap-3 rounded-ui px-2 py-3 text-left outline-none transition-colors duration-150 ease-out hover:bg-surface-hover focus-visible:outline-2 focus-visible:outline-accent-hover"
        >
          {body}
          <ChevronRight aria-hidden="true" className="size-4 shrink-0 text-muted" />
        </button>
      ) : (
        <div className="flex items-center gap-3 py-3">
          {body}
          <Tooltip label={t('bots.commands.locked')} side="left">
            <span
              data-still-icons
              tabIndex={0}
              className="shrink-0 rounded-ui text-muted outline-none focus-visible:outline-2 focus-visible:outline-accent-hover"
            >
              <Lock aria-label={t('bots.commands.locked')} className="size-4" />
            </span>
          </Tooltip>
        </div>
      )}
    </li>
  );
}

/** Deny or allow, like a channel's overwrites: a radio group of two, red and green with a shape. */
function AllowDeny({
  name,
  allowed,
  onChange,
}: {
  readonly name: string;
  readonly allowed: boolean;
  readonly onChange: (allowed: boolean) => void;
}) {
  const { t } = useTranslation('serverSettings');
  const options = [
    {
      value: false,
      label: t('bots.commands.editor.deny'),
      Icon: X,
      on: 'bg-danger text-on-danger',
    },
    {
      value: true,
      label: t('bots.commands.editor.allow'),
      Icon: Check,
      on: 'bg-success text-white',
    },
  ];
  return (
    <div
      role="radiogroup"
      aria-label={name}
      className="flex shrink-0 overflow-hidden rounded-ui ring-1 ring-inset ring-line"
    >
      {options.map(({ value, label, Icon, on }) => (
        <Tooltip key={label} label={label} side="top">
          <button
            type="button"
            role="radio"
            aria-checked={allowed === value}
            aria-label={label}
            onClick={() => {
              onChange(value);
            }}
            className={cn(
              'flex size-8 items-center justify-center outline-none transition-colors duration-150 ease-out focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-accent-hover',
              allowed === value ? on : 'text-muted hover:bg-surface-hover hover:text-primary',
            )}
          >
            <Icon aria-hidden="true" className="size-4" />
          </button>
        </Tooltip>
      ))}
    </div>
  );
}

/** A role's or a channel's entry, as the editor paints it. */
interface Target {
  readonly id: string;
  readonly type: 'role' | 'channel';
  readonly label: string;
  readonly icon: ReactNode;
}

function EntryList({
  title,
  hint,
  empty,
  addLabel,
  entries,
  targets,
  onChange,
}: {
  readonly title: string;
  readonly hint: string;
  readonly empty: string;
  readonly addLabel: string;
  readonly entries: readonly CommandPermission[];
  /** What can be added, in order; also how each entry is named. */
  readonly targets: readonly Target[];
  readonly onChange: (entries: readonly CommandPermission[]) => void;
}) {
  const { t } = useTranslation('serverSettings');
  const byId = new Map(targets.map((target) => [target.id, target]));
  const remaining = targets.filter((target) => !entries.some((entry) => entry.id === target.id));
  return (
    <section className="flex flex-col gap-3">
      <div className="flex flex-col gap-1">
        <h4 className="text-lg font-semibold">{title}</h4>
        <p className="text-sm text-secondary text-pretty">{hint}</p>
      </div>
      {entries.length === 0 ? (
        <p className="text-sm text-muted">{empty}</p>
      ) : (
        <ul className="flex flex-col">
          {entries.map((entry) => {
            const target = byId.get(entry.id);
            const label = target?.label ?? t('bots.commands.editor.unknownChannel');
            return (
              <li
                key={entry.id}
                data-permission-entry={entry.id}
                className="flex items-center gap-3 border-b border-line py-2 last:border-b-0"
              >
                <span className="flex min-w-0 flex-1 items-center gap-2">
                  {target?.icon ?? (
                    <Hash aria-hidden="true" className="size-4 shrink-0 text-muted" />
                  )}
                  <span className="truncate text-base">{label}</span>
                </span>
                <AllowDeny
                  name={label}
                  allowed={entry.allowed}
                  onChange={(allowed) => {
                    onChange(
                      entries.map((other) =>
                        other.id === entry.id ? { ...other, allowed } : other,
                      ),
                    );
                  }}
                />
                <IconButton
                  label={t('bots.commands.editor.remove', { name: label })}
                  size="sm"
                  onClick={() => {
                    onChange(entries.filter((other) => other.id !== entry.id));
                  }}
                >
                  <X aria-hidden="true" />
                </IconButton>
              </li>
            );
          })}
        </ul>
      )}
      {remaining.length > 0 ? (
        <Menu>
          <MenuTrigger asChild>
            <Button variant="ghost" size="sm" className="self-start">
              <Plus aria-hidden="true" />
              {addLabel}
            </Button>
          </MenuTrigger>
          <MenuContent align="start" className="max-h-72 overflow-y-auto">
            {remaining.map((target) => (
              <MenuItem
                key={target.id}
                onSelect={() => {
                  // A new entry allows: that's what's usually wanted (a role, a channel).
                  onChange([...entries, { id: target.id, type: target.type, allowed: true }]);
                }}
              >
                {target.icon}
                <span className="min-w-0 truncate">{target.label}</span>
              </MenuItem>
            ))}
          </MenuContent>
        </Menu>
      ) : null}
    </section>
  );
}

/** Who can use a command (or, with `command: null`, all of them), as a form. */
function PermissionsEditor({
  server,
  bot,
  command,
  initial,
  onExit,
}: {
  readonly server: Server;
  readonly bot: GuildBot;
  /** `null`: the app's entries, "All commands". */
  readonly command: GuildCommand | null;
  readonly initial: readonly CommandPermission[];
  readonly onExit: () => void;
}) {
  const { t } = useTranslation(['serverSettings', 'common']);
  const f = useFormatter();
  const defaultLine = useDefaultLine();
  const save = useSaveCommandPermissions(server.id, bot.applicationId);
  const [entries, setEntries] = useState<readonly CommandPermission[]>(initial);
  const roles = entries.filter((entry) => entry.type === 'role');
  const channels = entries.filter((entry) => entry.type === 'channel');
  const dirty =
    entries.length !== initial.length ||
    entries.some((entry) => {
      const before = initial.find((other) => other.id === entry.id);
      return before?.allowed !== entry.allowed || before.type !== entry.type;
    });
  const full = entries.length >= COMMAND_LIMITS.permissionsPerCommand;

  const roleTargets: Target[] = [...server.roles]
    .sort((a, b) => b.position - a.position)
    .map((role) => ({
      id: role.id,
      type: 'role',
      label: role.isEveryone ? '@everyone' : `@${role.name}`,
      icon: (
        <span
          aria-hidden="true"
          className="size-3 shrink-0 rounded-full"
          style={{ backgroundColor: role.color ? hex(role.color) : 'var(--text-muted)' }}
        />
      ),
    }));
  const channelTargets: Target[] = [
    {
      id: server.id,
      type: 'channel',
      label: t('bots.commands.editor.allChannels'),
      icon: <Blocks aria-hidden="true" className="size-4 shrink-0 text-muted" />,
    },
    ...server.channels
      .filter((channel) => channel.type === 'text' || channel.type === 'voice')
      .map((channel) => ({
        id: channel.id,
        type: 'channel' as const,
        label: channel.type === 'voice' ? channel.name : `#${channel.name}`,
        icon:
          channel.type === 'voice' ? (
            <Volume2 aria-hidden="true" className="size-4 shrink-0 text-muted" />
          ) : (
            <Hash aria-hidden="true" className="size-4 shrink-0 text-muted" />
          ),
      })),
  ];

  const submit = (event: SyntheticEvent): void => {
    event.preventDefault();
    if (!dirty) return;
    save.mutate(
      { commandId: command?.id ?? bot.applicationId, permissions: entries },
      { onSuccess: onExit },
    );
  };
  const title = command === null ? t('bots.commands.all') : commandLabel(command);

  return (
    <form
      onSubmit={submit}
      className="flex max-w-2xl flex-col gap-8"
      data-command-permissions-editor={command?.id ?? 'all'}
    >
      <div className="flex items-center gap-3">
        <IconButton
          label={t('bots.commands.backToList', { name: bot.bot.displayName })}
          size="sm"
          onClick={onExit}
        >
          <ArrowLeft aria-hidden="true" />
        </IconButton>
        <div className="flex min-w-0 flex-1 flex-col">
          <p className="truncate text-xs font-medium text-muted">{bot.bot.displayName}</p>
          <h3 className="truncate text-2xl font-semibold">{title}</h3>
        </div>
        <p
          data-tabular
          className={cn('shrink-0 text-sm', full ? 'font-medium text-primary' : 'text-muted')}
        >
          {t('integrations.counter', {
            used: f.number(entries.length),
            max: f.number(COMMAND_LIMITS.permissionsPerCommand),
          })}
        </p>
      </div>

      <p className="-mt-4 text-sm text-secondary text-pretty">
        {command === null
          ? t('bots.commands.allExplanation')
          : `${defaultLine(command.defaultMemberPermissions)}. ${t('bots.commands.editor.explanation')}`}
      </p>

      <EntryList
        title={t('bots.commands.editor.roles')}
        hint={t('bots.commands.editor.rolesHint')}
        empty={t('bots.commands.editor.noRoles')}
        addLabel={t('bots.commands.editor.addRole')}
        entries={roles}
        targets={
          full ? roleTargets.filter((target) => roles.some((r) => r.id === target.id)) : roleTargets
        }
        onChange={(next) => {
          setEntries([...next, ...channels]);
        }}
      />
      <EntryList
        title={t('bots.commands.editor.channels')}
        hint={t('bots.commands.editor.channelsHint')}
        empty={t('bots.commands.editor.noChannels')}
        addLabel={t('bots.commands.editor.addChannel')}
        entries={channels}
        targets={
          full
            ? channelTargets.filter((target) => channels.some((c) => c.id === target.id))
            : channelTargets
        }
        onChange={(next) => {
          setEntries([...roles, ...next]);
        }}
      />

      <div className="flex flex-wrap items-center gap-3">
        <Button type="submit" disabled={!dirty || save.isPending}>
          {t('bots.commands.editor.save')}
        </Button>
        <Button variant="ghost" onClick={onExit}>
          {t('common:actions.cancel')}
        </Button>
        {entries.length > 0 ? (
          <Button
            variant="ghost"
            className="ml-auto"
            onClick={() => {
              setEntries([]);
            }}
          >
            {t('bots.commands.editor.reset')}
          </Button>
        ) : null}
      </div>
      {save.isError ? (
        <p role="alert" className="text-sm text-danger-text">
          {save.error instanceof ApiRequestError
            ? save.error.message
            : t('bots.commands.saveFailed')}
        </p>
      ) : null}
    </form>
  );
}

/** The bot's commands here: the app's entry first, then each command, by kind and name. */
export function GuildBotCommands({
  server,
  bot,
  onBack,
}: {
  readonly server: Server;
  readonly bot: GuildBot;
  readonly onBack: () => void;
}) {
  const { t } = useTranslation('serverSettings');
  const defaultLine = useDefaultLine();
  const query = useGuildBotCommands(server.id, bot.applicationId);
  // Which one is being edited: a command's id, the app's (all its commands), or none.
  const [editing, setEditing] = useState<string | null>(null);
  const data = query.data;
  const entriesOf = (commandId: string): readonly CommandPermission[] =>
    data?.permissions.find((item) => item.commandId === commandId)?.entries ?? [];
  const name = bot.bot.displayName;

  if (data !== undefined && editing !== null) {
    const command =
      editing === bot.applicationId
        ? null
        : (data.commands.find((candidate) => candidate.id === editing) ?? null);
    if (command !== null || editing === bot.applicationId) {
      return (
        <PermissionsEditor
          key={editing}
          server={server}
          bot={bot}
          command={command}
          initial={entriesOf(editing)}
          onExit={() => {
            setEditing(null);
          }}
        />
      );
    }
  }

  const kindLine = (command: GuildCommand): string =>
    command.type === CommandType.USER
      ? t('bots.commands.kinds.user')
      : command.type === CommandType.MESSAGE
        ? t('bots.commands.kinds.message')
        : command.description;

  return (
    <section className="flex max-w-2xl flex-col gap-6" data-bot-commands={bot.applicationId}>
      <div className="flex items-center gap-3">
        <IconButton label={t('bots.commands.back')} size="sm" onClick={onBack}>
          <ArrowLeft aria-hidden="true" />
        </IconButton>
        <Avatar name={name} src={bot.bot.avatarUrl} accentColor={bot.bot.accentColor} size="md" />
        <div className="flex min-w-0 flex-col">
          <p className="text-xs font-medium text-muted">{t('bots.commands.title')}</p>
          <h3 className="flex min-w-0 items-center gap-2">
            <span className="truncate text-2xl font-semibold">{name}</span>
            <BotTag verified={isVerifiedBot(bot.bot)} />
          </h3>
        </div>
      </div>
      <p className="-mt-2 max-w-lg text-sm text-secondary text-pretty">
        {t('bots.commands.explanation', { name })}
      </p>

      {query.isPending ? (
        <p className="text-sm text-muted">{t('status.loading')}</p>
      ) : query.error || data === undefined ? (
        <p role="alert" className="text-sm text-danger-text">
          {query.error instanceof ApiRequestError ? query.error.message : t('bots.commands.failed')}
        </p>
      ) : data.commands.length === 0 ? (
        <p className="text-base text-secondary">{t('bots.commands.empty', { name })}</p>
      ) : (
        <ul className="flex flex-col">
          <CommandRow
            id="all"
            icon={<KindIcon type="all" />}
            title={t('bots.commands.all')}
            lines={[t('bots.commands.allDescription')]}
            custom={entriesOf(bot.applicationId).length > 0}
            editable={data.editableAll}
            onOpen={() => {
              setEditing(bot.applicationId);
            }}
          />
          {data.commands.map((command) => (
            <CommandRow
              key={command.id}
              id={command.id}
              icon={<KindIcon type={command.type} />}
              title={commandLabel(command)}
              lines={[kindLine(command), defaultLine(command.defaultMemberPermissions)].filter(
                (line) => line !== '',
              )}
              custom={entriesOf(command.id).length > 0}
              editable={command.editable}
              onOpen={() => {
                setEditing(command.id);
              }}
            />
          ))}
        </ul>
      )}
    </section>
  );
}
