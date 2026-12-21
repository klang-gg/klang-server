/**
 * Server settings › Role panels (docs/02, role panels; docs/08): the list of the
 * server's panels and each one's editor, with its preview.
 *
 * Like the AutoMod one, the editor replaces the list, with its arrow to go back. It only
 * offers the roles the API is going to accept (below yours, without `@everyone` and without
 * anything of management or moderation: `rolesForPanel`) and the text channels where you
 * can write. Even so the API decides, which also checks each channel's overwrites: whatever it
 * says is shown below.
 */
import { selectUser, useGatewayStore } from '@klang/client/gateway-store';
import {
  ErrorCode,
  ROLE_PANEL_MAX_OPTIONS,
  MAX_ROLE_PANELS,
  ROLE_PANEL_DESCRIPTION_MAX_LENGTH,
  ROLE_PANEL_LABEL_MAX_LENGTH,
  ROLE_PANEL_TITLE_MAX_LENGTH,
  Permission,
  createRolePanelSchema,
  grantsDangerousPermissions,
  reactionText,
  type RolePanelMode,
  type StoredRolePanel,
  type Server,
} from '@klang/shared';
import {
  Button,
  IconButton,
  Input,
  Menu,
  MenuContent,
  MenuItem,
  MenuTrigger,
  Popover,
  PopoverContent,
  PopoverTrigger,
  TextAreaField,
  TextField,
  cn,
} from '@klang/ui';
import { ArrowLeft, Check, Lock, Pencil, Plus, X } from '@klang/ui/icons';
import { ListChecks, SmilePlus, TriangleAlert } from 'lucide-react';
import { useState, type SyntheticEvent } from 'react';
import { useTranslation } from 'react-i18next';

import { useFormatter } from '../i18n/format.js';
import { ApiRequestError } from '../lib/api.js';
import {
  rolesForPanel,
  serverModerationCeiling,
  useDeleteRolePanel,
  useSaveRolePanel,
  useRolePanels,
} from '../lib/role-panels.js';
import { hex, can } from '../lib/servers.js';
import { plainMessageText } from '../lib/timestamps.js';

import { ConfirmDialog } from './confirm-dialog.js';
import { EmojiPicker, preloadEmojiPicker } from './emoji-picker.js';
import { PollAnswerEmoji } from './poll-answer-emoji.js';
import { RolePanelCard, rolePanelButtons } from './role-panel.js';
import { NativeSelect } from './server-dialogs.js';

interface OptionDraft {
  /** Only for React's `key`: rows are removed from the middle. */
  readonly key: number;
  readonly roleId: string;
  readonly label: string;
  readonly emoji: string | null;
}

/** What's being edited: the form as is, unvalidated. */
interface PanelDraft {
  /** Without it, a new one. */
  readonly messageId: string | null;
  readonly channelId: string;
  readonly title: string;
  readonly description: string;
  readonly mode: RolePanelMode;
  readonly options: readonly OptionDraft[];
}

let nextKey = 0;

function newDraft(channelId: string): PanelDraft {
  return { messageId: null, channelId, title: '', description: '', mode: 'multiple', options: [] };
}

function draftOf(panel: StoredRolePanel): PanelDraft {
  return {
    messageId: panel.messageId,
    channelId: panel.channelId,
    title: panel.title,
    description: panel.description,
    mode: panel.mode,
    options: panel.options.map((option) => ({
      key: nextKey++,
      roleId: option.roleId,
      label: option.label ?? '',
      emoji: option.emoji,
    })),
  };
}

/** What's sent to the API, built from the form. */
function inputOf(d: PanelDraft) {
  return {
    title: d.title.trim(),
    description: d.description.trim(),
    mode: d.mode,
    options: d.options.map((option) => ({
      roleId: option.roleId,
      label: option.label.trim() === '' ? null : option.label.trim(),
      emoji: option.emoji,
    })),
  };
}

/** The channels where it can be published: text ones where the viewer can write. */
function publishableChannels(server: Server) {
  return server.channels
    .filter(
      (channel) =>
        channel.type === 'text' &&
        can(channel.permissions, Permission.VIEW_CHANNEL | Permission.SEND_MESSAGES),
    )
    .sort((a, b) => a.position - b.position);
}

function PanelTile() {
  return (
    <span
      data-still-icons
      className="flex size-10 shrink-0 items-center justify-center rounded-ui bg-surface-raised text-muted shadow-raised"
    >
      <ListChecks aria-hidden="true" className="size-5" />
    </span>
  );
}

// --- The list ---

function PanelRow({
  server,
  panel,
  editable,
  onEdit,
}: {
  readonly server: Server;
  readonly panel: StoredRolePanel;
  readonly editable: boolean;
  readonly onEdit: () => void;
}) {
  const { t } = useTranslation('serverSettings');
  const channel = server.channels.find((c) => c.id === panel.channelId);
  const unavailable = panel.options.filter((option) => !option.available).length;
  const summary = [
    t('rolePanels.overview.channel', {
      channel: channel ? `#${channel.name}` : t('rolePanels.deletedChannel'),
    }),
    t('rolePanels.overview.roles', { count: panel.options.length }),
    panel.mode === 'single' ? t('rolePanels.overview.one') : t('rolePanels.overview.multiple'),
  ].join(' ');
  return (
    <li
      data-settings-role-panel={panel.title}
      className="flex items-center gap-4 border-b border-line py-3 last:border-b-0"
    >
      <PanelTile />
      <div className="flex min-w-0 flex-1 flex-col gap-0.5">
        <p className="truncate text-base font-medium">{panel.title}</p>
        <p className="truncate text-sm text-muted">{summary}</p>
        {unavailable > 0 ? (
          // Shape and colour: the triangle and the amber of warnings (docs/08).
          <p className="flex items-center gap-1.5 text-sm text-warning">
            <span data-still-icons className="contents">
              <TriangleAlert aria-hidden="true" className="size-3.5 shrink-0" />
            </span>
            {t('rolePanels.disabled', { count: unavailable })}
          </p>
        ) : null}
      </div>
      {editable ? (
        <IconButton label={t('rolePanels.edit', { title: panel.title })} size="sm" onClick={onEdit}>
          <Pencil aria-hidden="true" />
        </IconButton>
      ) : (
        <span data-still-icons className="contents">
          <Lock aria-label={t('rolePanels.locked')} className="size-4 shrink-0 text-muted" />
        </span>
      )}
    </li>
  );
}

function PanelList({
  server,
  panels,
  onEdit,
}: {
  readonly server: Server;
  readonly panels: readonly StoredRolePanel[];
  readonly onEdit: (draft: PanelDraft) => void;
}) {
  const { t } = useTranslation('serverSettings');
  const f = useFormatter();
  const me = useGatewayStore(selectUser);
  const full = panels.length >= MAX_ROLE_PANELS;
  const channels = publishableChannels(server);
  const isOwner = server.ownerId === me?.id;
  // The same the API checks to touch a published one: above all its roles (the ones that
  // still exist). A dangerous one isn't in the list, but it can be touched if it's below: the
  // height is checked, not the permissions.
  const top = isOwner
    ? Number.POSITIVE_INFINITY
    : server.roles
        .filter((role) => server.me.roleIds.includes(role.id))
        .reduce((max, role) => Math.max(max, role.position), 0);
  const editable = (panel: StoredRolePanel) =>
    panel.options.every((option) => {
      const role = server.roles.find((r) => r.id === option.roleId);
      return role === undefined || role.position < top;
    });

  return (
    <div className="flex max-w-2xl flex-col gap-6">
      <div className="flex flex-col gap-3">
        <div className="flex items-baseline justify-between gap-4">
          <p className="text-sm font-medium text-secondary">
            {t('rolePanels.list', { count: panels.length })}
          </p>
          <p
            data-role-panel-count=""
            data-tabular
            className={cn('text-sm', full ? 'font-medium text-primary' : 'text-muted')}
          >
            {t('rolePanels.counter', {
              used: f.number(panels.length),
              max: f.number(MAX_ROLE_PANELS),
            })}
          </p>
        </div>
        {panels.length === 0 ? (
          <p className="py-4 text-base text-secondary">{t('rolePanels.empty')}</p>
        ) : (
          <ul className="flex flex-col">
            {panels.map((panel) => (
              <PanelRow
                key={panel.messageId}
                server={server}
                panel={panel}
                editable={editable(panel)}
                onEdit={() => {
                  onEdit(draftOf(panel));
                }}
              />
            ))}
          </ul>
        )}
      </div>

      {full ? (
        <p className="flex items-center gap-2 rounded-card bg-surface-raised px-4 py-3 text-sm text-secondary shadow-raised">
          <span data-still-icons className="contents">
            <Lock aria-hidden="true" className="size-4 shrink-0 text-muted" />
          </span>
          {t('rolePanels.full', { max: f.number(MAX_ROLE_PANELS) })}
        </p>
      ) : channels.length === 0 ? (
        <p className="text-sm text-muted">{t('rolePanels.noChannels')}</p>
      ) : (
        <Button
          variant="secondary"
          className="self-start"
          data-create-role-panel=""
          onClick={() => {
            onEdit(newDraft(channels[0]?.id ?? ''));
          }}
        >
          <Plus aria-hidden="true" />
          {t('rolePanels.create')}
        </Button>
      )}
    </div>
  );
}

// --- The editor ---

function Block({
  title,
  right,
  children,
}: {
  readonly title: string;
  readonly right?: React.ReactNode;
  readonly children: React.ReactNode;
}) {
  return (
    <section className="flex flex-col gap-4">
      <div className="flex items-baseline justify-between gap-4">
        <h4 className="text-lg font-semibold">{title}</h4>
        {right}
      </div>
      {children}
    </section>
  );
}

/** "Several" or "one", like Privacy's list of options: the chosen one lit and with its check. */
function ModePicker({
  mode,
  onChange,
}: {
  readonly mode: RolePanelMode;
  readonly onChange: (mode: RolePanelMode) => void;
}) {
  const { t } = useTranslation('serverSettings');
  const options = [
    {
      value: 'multiple',
      title: t('rolePanels.modeMultiple'),
      hint: t('rolePanels.modeMultipleHint'),
    },
    {
      value: 'single',
      title: t('rolePanels.modeOne'),
      hint: t('rolePanels.modeOneHint'),
    },
  ] as const;
  return (
    <fieldset className="flex flex-col gap-1.5">
      <legend className="pb-1.5 text-sm font-medium text-secondary">{t('rolePanels.mode')}</legend>
      {options.map((option) => {
        const chosen = mode === option.value;
        return (
          <label
            key={option.value}
            className={cn(
              'flex min-h-11 cursor-pointer items-center gap-3 rounded-ui px-3 py-2',
              'transition-[background-color] duration-150 ease-out',
              'has-[input:focus-visible]:outline-2 has-[input:focus-visible]:outline-offset-2 has-[input:focus-visible]:outline-accent-hover',
              chosen ? 'bg-surface-selected' : 'hover:bg-surface-raised',
            )}
          >
            <input
              type="radio"
              name="panel-mode"
              value={option.value}
              checked={chosen}
              onChange={() => {
                onChange(option.value);
              }}
              className="sr-only"
            />
            <span className="flex min-w-0 flex-1 flex-col gap-0.5">
              <span className="text-base font-medium">{option.title}</span>
              <span className="text-sm text-muted">{option.hint}</span>
            </span>
            <span data-still-icons className="flex size-4 shrink-0">
              {chosen ? <Check aria-hidden="true" className="size-4" strokeWidth={2.5} /> : null}
            </span>
          </label>
        );
      })}
    </fieldset>
  );
}

/**
 * The reasons with a sentence of their own in the editor (`rolePanels.notAllowed`). The values
 * are the API's `details.reason` values, mapped to their i18n keys in `REASON_KEY`.
 */
type ShownReason =
  | 'role_deleted'
  | 'everyone'
  | 'dangerous'
  | 'above_moderation'
  | 'above_manager'
  | 'manager_lacks_permission';

const REASON_KEY = {
  role_deleted: 'roleDeleted',
  everyone: 'everyone',
  dangerous: 'dangerous',
  above_moderation: 'aboveModeration',
  above_manager: 'aboveYou',
  manager_lacks_permission: 'noPermission',
} as const satisfies Record<ShownReason, string>;

/** Why it couldn't be published or saved, as a sentence: whatever the API says. */
function useFailureReason(server: Server) {
  const { t } = useTranslation('serverSettings');
  return (error: Error): string => {
    if (error instanceof ApiRequestError && error.code === ErrorCode.ROLE_NOT_GRANTABLE_BY_PANEL) {
      const details = (error.details ?? {}) as { roleId?: unknown; reason?: unknown };
      const role = server.roles.find((r) => r.id === details.roleId);
      const reason = details.reason;
      if (
        role &&
        (reason === 'dangerous' ||
          reason === 'above_moderation' ||
          reason === 'above_manager' ||
          reason === 'everyone' ||
          reason === 'manager_lacks_permission')
      ) {
        return t(`rolePanels.notAllowed.${REASON_KEY[reason]}`, { role: role.name });
      }
    }
    return error.message;
  };
}

function PanelEditor({
  server,
  initial,
  onExit,
}: {
  readonly server: Server;
  readonly initial: PanelDraft;
  readonly onExit: () => void;
}) {
  const { t } = useTranslation(['serverSettings', 'common', 'chat']);
  const f = useFormatter();
  const me = useGatewayStore(selectUser);
  const save = useSaveRolePanel(server.id);
  const remove = useDeleteRolePanel(server.id);
  const failureReason = useFailureReason(server);
  const [d, setD] = useState(initial);
  const [emojiFor, setEmojiFor] = useState<number | null>(null);
  const [deleting, setDeleting] = useState(false);
  const change = (patch: Partial<PanelDraft>): void => {
    setD((current) => ({ ...current, ...patch }));
  };
  const changeOption = (key: number, patch: Partial<OptionDraft>): void => {
    setD((current) => ({
      ...current,
      options: current.options.map((o) => (o.key === key ? { ...o, ...patch } : o)),
    }));
  };

  const isNew = d.messageId === null;
  const channels = publishableChannels(server);
  const channel = server.channels.find((c) => c.id === d.channelId);
  const possible = rolesForPanel(server, me?.id);
  const remaining = possible.filter((role) => !d.options.some((o) => o.roleId === role.id));
  const input = inputOf(d);
  // Why one of the roles set no longer fits (when editing an old one: the role has been
  // deleted or given something dangerous afterwards), or null. It's said in its row and
  // prevents saving.
  const possibleIds = new Set(possible.map((role) => role.id));
  const ceiling = serverModerationCeiling(server.roles);
  const problemOf = (roleId: string): ShownReason | null => {
    if (possibleIds.has(roleId)) return null;
    const role = server.roles.find((r) => r.id === roleId);
    if (!role) return 'role_deleted';
    if (role.isEveryone) return 'everyone';
    if (grantsDangerousPermissions(BigInt(role.permissions))) return 'dangerous';
    return role.position >= ceiling ? 'above_moderation' : 'above_manager';
  };
  const hasProblems = d.options.some((option) => problemOf(option.roleId) !== null);
  // The same the API will check: "Publish the panel" doesn't light up with what won't be valid.
  const valid =
    !hasProblems && createRolePanelSchema.safeParse({ ...input, channelId: d.channelId }).success;
  const full = d.options.length >= ROLE_PANEL_MAX_OPTIONS;

  const submit = (event: SyntheticEvent): void => {
    event.preventDefault();
    if (!valid || save.isPending) return;
    save.mutate(
      d.messageId === null
        ? { messageId: null, panel: { ...input, channelId: d.channelId } }
        : { messageId: d.messageId, panel: input },
      { onSuccess: onExit },
    );
  };

  // The preview, as it'll look in the channel: with your roles checked.
  const buttons = rolePanelButtons(
    {
      title: input.title,
      description: input.description,
      mode: d.mode,
      options: input.options.map((o) => ({ ...o, available: true })),
    },
    server.roles,
    server.me.roleIds,
    t('chat:rolePanel.deletedRole'),
  );

  return (
    <form onSubmit={submit} className="flex max-w-2xl flex-col gap-8" data-role-panel-editor="">
      <div className="flex items-center gap-3">
        <IconButton label={t('rolePanels.back')} size="sm" onClick={onExit}>
          <ArrowLeft aria-hidden="true" />
        </IconButton>
        <div className="flex min-w-0 flex-col">
          <p className="text-xs font-medium text-muted">{t('sections.rolePanels')}</p>
          <h3 className="truncate text-2xl font-semibold">
            {isNew ? t('rolePanels.new') : initial.title}
          </h3>
        </div>
      </div>

      <div className="flex flex-col gap-5">
        {isNew ? (
          <NativeSelect
            label={t('rolePanels.channel')}
            value={d.channelId}
            onChange={(value) => {
              change({ channelId: value });
            }}
          >
            {channels.map((c) => (
              <option key={c.id} value={c.id}>
                #{c.name}
              </option>
            ))}
          </NativeSelect>
        ) : (
          <div className="flex flex-col gap-1">
            <p className="text-sm font-medium text-secondary">{t('rolePanels.channel')}</p>
            <p className="text-base">
              {channel ? `#${channel.name}` : t('rolePanels.deletedChannel')}
            </p>
            <p className="text-sm text-muted">{t('rolePanels.fixedChannel')}</p>
          </div>
        )}
        <TextField
          label={t('rolePanels.title')}
          value={d.title}
          maxLength={ROLE_PANEL_TITLE_MAX_LENGTH}
          placeholder={t('rolePanels.titleExample')}
          onChange={(event) => {
            change({ title: event.target.value.replace(/[\r\n]+/g, ' ') });
          }}
        />
        <TextAreaField
          label={t('rolePanels.description')}
          value={d.description}
          maxLength={ROLE_PANEL_DESCRIPTION_MAX_LENGTH}
          hint={t('rolePanels.descriptionHint')}
          onChange={(event) => {
            change({ description: event.target.value });
          }}
        />
        <ModePicker
          mode={d.mode}
          onChange={(mode) => {
            change({ mode });
          }}
        />
      </div>

      <Block
        title={t('rolePanels.buttons')}
        right={
          <p
            data-tabular
            className={cn('text-sm', full ? 'font-medium text-primary' : 'text-muted')}
          >
            {t('rolePanels.counter', {
              used: f.number(d.options.length),
              max: f.number(ROLE_PANEL_MAX_OPTIONS),
            })}
          </p>
        }
      >
        <p className="text-sm text-muted">{t('rolePanels.buttonsHint')}</p>
        {d.options.length === 0 ? null : (
          <ul className="flex flex-col gap-1.5">
            {d.options.map((option) => {
              const role = server.roles.find((r) => r.id === option.roleId);
              const name = role?.name ?? t('chat:rolePanel.deletedRole');
              const problem = problemOf(option.roleId);
              return (
                <li key={option.key} data-role-panel-option={name} className="flex flex-col">
                  <div className="flex items-center gap-1.5">
                    <Popover
                      // Modal: opened from a dialog, the dialog's scroll lock took the wheel away
                      // from the emoji list, which goes in its own layer outside it.
                      modal
                      open={emojiFor === option.key}
                      onOpenChange={(value: boolean) => {
                        setEmojiFor(value ? option.key : null);
                      }}
                    >
                      <PopoverTrigger asChild>
                        <IconButton
                          label={t('rolePanels.emojiOf', { role: name })}
                          tooltip="top"
                          onPointerEnter={preloadEmojiPicker}
                          onFocus={preloadEmojiPicker}
                          className="rounded-full"
                        >
                          {option.emoji === null ? (
                            <SmilePlus aria-hidden="true" />
                          ) : (
                            <PollAnswerEmoji emoji={option.emoji} />
                          )}
                        </IconButton>
                      </PopoverTrigger>
                      <PopoverContent>
                        {/* With one set, removing it goes right here: in the row, a single X
                          (the role's) is understood without hesitation. */}
                        {option.emoji === null ? null : (
                          <div className="flex justify-end px-2 pt-2">
                            <Button
                              variant="ghost"
                              size="sm"
                              onClick={() => {
                                changeOption(option.key, { emoji: null });
                                setEmojiFor(null);
                              }}
                            >
                              {t('rolePanels.removeEmoji')}
                            </Button>
                          </div>
                        )}
                        <EmojiPicker
                          onSelect={(picked) => {
                            changeOption(option.key, {
                              emoji:
                                picked.kind === 'unicode' ? picked.emoji : reactionText(picked),
                            });
                            setEmojiFor(null);
                          }}
                        />
                      </PopoverContent>
                    </Popover>
                    <span className="flex w-36 shrink-0 items-center gap-2 truncate text-base font-medium max-sm:w-24">
                      <span
                        aria-hidden="true"
                        className="size-2.5 shrink-0 rounded-full"
                        style={{
                          backgroundColor: role?.color ? hex(role.color) : 'var(--text-muted)',
                        }}
                      />
                      <span className="truncate">{name}</span>
                    </span>
                    <Input
                      aria-label={t('rolePanels.labelFor', { role: name })}
                      placeholder={name}
                      value={option.label}
                      maxLength={ROLE_PANEL_LABEL_MAX_LENGTH}
                      onChange={(event) => {
                        changeOption(option.key, {
                          label: event.target.value.replace(/[\r\n]+/g, ' '),
                        });
                      }}
                      className="min-w-0 flex-1"
                    />
                    <IconButton
                      label={t('rolePanels.removeRole', { role: name })}
                      tooltip="top"
                      size="sm"
                      onClick={() => {
                        change({ options: d.options.filter((o) => o.key !== option.key) });
                      }}
                    >
                      <X aria-hidden="true" />
                    </IconButton>
                  </div>
                  {problem === null ? null : (
                    // Shape and colour: the triangle and the amber of warnings (docs/08).
                    <p className="flex items-center gap-1.5 pb-1 pl-10 text-sm text-warning">
                      <span data-still-icons className="contents">
                        <TriangleAlert aria-hidden="true" className="size-3.5 shrink-0" />
                      </span>
                      {t(`rolePanels.notAllowed.${REASON_KEY[problem]}`, { role: name })}
                    </p>
                  )}
                </li>
              );
            })}
          </ul>
        )}
        {possible.length === 0 ? (
          <p className="text-sm text-secondary">{t('rolePanels.noRoles')}</p>
        ) : remaining.length > 0 && !full ? (
          <Menu>
            <MenuTrigger asChild>
              <Button variant="ghost" size="sm" className="self-start" data-add-role="">
                <Plus aria-hidden="true" />
                {t('rolePanels.addRole')}
              </Button>
            </MenuTrigger>
            <MenuContent align="start" className="max-h-72 overflow-y-auto">
              {remaining.map((role) => (
                <MenuItem
                  key={role.id}
                  onSelect={() => {
                    change({
                      options: [
                        ...d.options,
                        { key: nextKey++, roleId: role.id, label: '', emoji: null },
                      ],
                    });
                  }}
                >
                  <span
                    aria-hidden="true"
                    className="size-2.5 shrink-0 rounded-full"
                    style={{ backgroundColor: role.color ? hex(role.color) : 'var(--text-muted)' }}
                  />
                  {role.name}
                </MenuItem>
              ))}
            </MenuContent>
          </Menu>
        ) : null}
      </Block>

      <Block title={t('rolePanels.preview')}>
        {input.title === '' && buttons.length === 0 ? (
          <p className="text-sm text-muted">{t('rolePanels.previewEmpty')}</p>
        ) : (
          <div data-role-panel-preview="">
            <RolePanelCard
              title={input.title === '' ? t('rolePanels.titleExample') : input.title}
              // As text: the Markdown shows in the channel, with its mentions.
              description={input.description === '' ? null : plainMessageText(input.description)}
              mode={d.mode}
              buttons={buttons}
            />
          </div>
        )}
      </Block>

      <div className="flex flex-wrap items-center gap-3">
        <Button type="submit" disabled={!valid || save.isPending}>
          {isNew ? t('rolePanels.publish') : t('rolePanels.save')}
        </Button>
        <Button variant="ghost" onClick={onExit}>
          {t('common:actions.cancel')}
        </Button>
        {isNew ? null : (
          <Button
            variant="ghost"
            className="ml-auto text-danger-text"
            onClick={() => {
              setDeleting(true);
            }}
          >
            {t('rolePanels.delete')}
          </Button>
        )}
      </div>
      {save.isError ? (
        <p role="alert" className="text-sm text-danger-text">
          {failureReason(save.error)}
        </p>
      ) : null}

      <ConfirmDialog
        open={deleting}
        onOpenChange={setDeleting}
        title={t('rolePanels.deleteTitle', { title: initial.title })}
        action={t('rolePanels.delete')}
        pending={remove.isPending}
        error={remove.isError ? remove.error.message : null}
        onConfirm={() => {
          if (d.messageId === null) return;
          remove.mutate(d.messageId, {
            onSuccess: () => {
              setDeleting(false);
              onExit();
            },
          });
        }}
      >
        <p>{t('rolePanels.deleteText')}</p>
      </ConfirmDialog>
    </form>
  );
}

export function RolePanelSettings({ server }: { readonly server: Server }) {
  const { t } = useTranslation('serverSettings');
  const panels = useRolePanels(server.id, true);
  const [editing, setEditing] = useState<PanelDraft | null>(null);

  if (editing !== null) {
    return (
      <PanelEditor
        // Another panel, another form: nothing typed in one carries over to the next.
        key={editing.messageId ?? 'new'}
        server={server}
        initial={editing}
        onExit={() => {
          setEditing(null);
        }}
      />
    );
  }

  return (
    <div className="flex flex-col">
      <h3 className="pb-2 text-2xl font-semibold">{t('sections.rolePanels')}</h3>
      <p className="max-w-lg pb-6 text-sm text-secondary">{t('rolePanels.explanation')}</p>
      {panels.isPending ? (
        <p className="text-sm text-muted">{t('status.loading')}</p>
      ) : panels.isError ? (
        <p role="alert" className="text-sm text-danger-text">
          {panels.error.message}
        </p>
      ) : (
        <PanelList server={server} panels={panels.data} onEdit={setEditing} />
      )}
    </div>
  );
}
