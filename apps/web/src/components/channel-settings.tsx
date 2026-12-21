import { useMembers } from '@klang/client/gateway-store';
import { SLOWMODE_OPTIONS, Permission, type Server, type ServerChannel } from '@klang/shared';
import {
  Avatar,
  Button,
  Dialog,
  DialogClose,
  DialogContent,
  DialogTitle,
  IconButton,
  Input,
  Popover,
  PopoverContent,
  PopoverTrigger,
  Tabs,
  TabsContent,
  TabsList,
  TabsTrigger,
  TextField,
  cn,
  Tooltip,
} from '@klang/ui';
import { Check, Plus, ShieldCheck, SlidersHorizontal, X, type Icon } from '@klang/ui/icons';
import { Minus, Trash2, Webhook } from 'lucide-react';
import { useRef, useState, type RefObject, type SyntheticEvent } from 'react';
import { useTranslation } from 'react-i18next';

import { useFormatter } from '../i18n/format.js';
import {
  blankOverwrite,
  memberCandidates,
  memberName,
  revertOverwrite,
} from '../lib/channel-overwrites.js';
import { gateway } from '../lib/gateway.js';
import { channelPermissionCatalog } from '../lib/permission-catalog.js';
import {
  hex,
  can,
  useDeleteChannel,
  useDeleteOverwrite,
  useOverwrites,
  useSetOverwrite,
  useUpdateChannel,
  type Overwrite,
} from '../lib/servers.js';

import { ConfirmDialog } from './confirm-dialog.js';
import { NativeSelect } from './server-dialogs.js';
import { useLoadMembers } from './server-members.js';
import { WebhookSettings } from './webhook-settings.js';

type OverwriteState = 'deny' | 'neutral' | 'allow';

function stateOf(overwrite: Overwrite | undefined, bit: bigint): OverwriteState {
  if (!overwrite) return 'neutral';
  if ((BigInt(overwrite.allow) & bit) !== 0n) return 'allow';
  if ((BigInt(overwrite.deny) & bit) !== 0n) return 'deny';
  return 'neutral';
}

/**
 * Three states, like three buttons together: deny, whatever the role says, allow.
 *
 * A real radio group underneath, so the keyboard goes through it with the arrows.
 */
function TriState({
  name,
  value,
  onChange,
  disabled,
}: {
  readonly name: string;
  readonly value: OverwriteState;
  readonly onChange: (value: OverwriteState) => void;
  readonly disabled: boolean;
}) {
  const { t } = useTranslation('serverSettings');
  const options: { value: OverwriteState; label: string; Icon: Icon; active: string }[] = [
    {
      value: 'deny',
      label: t('channel.triState.deny'),
      Icon: X,
      active: 'bg-danger text-on-danger',
    },
    {
      value: 'neutral',
      label: t('channel.triState.neutral'),
      Icon: Minus,
      active: 'bg-surface-hover text-primary',
    },
    {
      value: 'allow',
      label: t('channel.triState.allow'),
      Icon: Check,
      active: 'bg-success text-white',
    },
  ];

  return (
    <div
      role="radiogroup"
      aria-label={name}
      className="flex shrink-0 overflow-hidden rounded-ui ring-1 ring-inset ring-line"
    >
      {options.map(({ value: option, label, Icon, active }) => (
        <Tooltip key={option} label={label} side="top">
          <button
            type="button"
            role="radio"
            aria-checked={value === option}
            aria-label={label}
            disabled={disabled}
            onClick={() => {
              onChange(option);
            }}
            className={cn(
              'flex size-8 items-center justify-center outline-none transition-colors duration-150 ease-out focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-accent-hover disabled:cursor-not-allowed disabled:opacity-40',
              value === option ? active : 'text-muted hover:bg-surface-hover hover:text-primary',
            )}
          >
            <Icon aria-hidden="true" className="size-4" />
          </button>
        </Tooltip>
      ))}
    </div>
  );
}

const PICKER_ROW = cn(
  'flex h-8 w-full items-center gap-2.5 rounded-ui px-2.5 text-left text-base text-primary outline-none',
  'transition-[background-color] duration-150 ease-out',
  'hover:bg-surface-hover focus-visible:bg-surface-hover',
);

/**
 * What the "+" offers (docs/08, the Permissions list): the roles without an overwrite here and,
 * below, the members, the loaded ones filtering as one types and the gateway asked for the rest
 * (whoever already has one isn't offered). Mounted only while it's open: that's when the first
 * page of members is asked for, if nobody had.
 */
function AddTargetPicker({
  server,
  roles,
  taken,
  searchRef,
  onPick,
}: {
  readonly server: Server;
  readonly roles: readonly Server['roles'][number][];
  readonly taken: ReadonlySet<string>;
  /** The search, which takes the focus on opening. */
  readonly searchRef: RefObject<HTMLInputElement | null>;
  readonly onPick: (targetId: string, targetType: Overwrite['targetType']) => void;
}) {
  const { t } = useTranslation('serverSettings');
  const f = useFormatter();
  useLoadMembers(server.id);
  const members = useMembers(server.id);
  const [search, setSearch] = useState('');
  const results = memberCandidates(Object.values(members), search, taken, f.compare);

  return (
    <>
      {roles.length > 0 ? (
        <section className="flex flex-col">
          <h4 className="px-2.5 pb-1 pt-1.5 text-xs font-medium text-muted">
            {t('sections.roles')}
          </h4>
          <ul className="flex max-h-44 flex-col overflow-y-auto">
            {roles.map((role) => (
              <li key={role.id}>
                <button
                  type="button"
                  className={PICKER_ROW}
                  onClick={() => {
                    onPick(role.id, 'role');
                  }}
                >
                  <span
                    aria-hidden="true"
                    className="size-3 shrink-0 rounded-full"
                    style={{
                      backgroundColor: role.color ? hex(role.color) : 'var(--text-muted)',
                    }}
                  />
                  <span className="truncate">{role.name}</span>
                </button>
              </li>
            ))}
          </ul>
        </section>
      ) : null}

      <section
        className={cn('flex flex-col', roles.length > 0 && 'mt-1 border-t border-line pt-1')}
      >
        <h4 className="px-2.5 pb-1 pt-1.5 text-xs font-medium text-muted">
          {t('sections.members')}
        </h4>
        <div className="px-1 pb-1">
          <Input
            type="search"
            value={search}
            placeholder={t('members.searchMembers')}
            aria-label={t('members.searchMembers')}
            ref={searchRef}
            onChange={(event) => {
              const text = event.target.value;
              setSearch(text);
              // What isn't loaded is asked for (it lands with the loaded ones): that way anyone
              // can be found. The gateway takes 32 characters at most.
              const query = text.trim().slice(0, 32);
              if (query !== '') void gateway.searchMembers(server.id, query);
            }}
          />
        </div>
        {search.trim() !== '' && results.length === 0 ? (
          <p className="px-2.5 py-1.5 text-sm text-muted">{t('channel.noMembersFound')}</p>
        ) : (
          <ul className="flex flex-col">
            {results.map((member) => {
              const name = memberName(member);
              return (
                <li key={member.user.id}>
                  <button
                    type="button"
                    className={PICKER_ROW}
                    onClick={() => {
                      onPick(member.user.id, 'member');
                    }}
                  >
                    <Avatar
                      size="xs"
                      name={name}
                      src={member.avatarUrl ?? member.user.avatarUrl}
                      accentColor={member.user.accentColor}
                    />
                    <span className="min-w-0 truncate">{name}</span>
                    <span className="min-w-0 flex-1 truncate text-sm text-muted">
                      {member.user.username}
                    </span>
                  </button>
                </li>
              );
            })}
          </ul>
        )}
      </section>
    </>
  );
}

/**
 * A channel's permissions: for each role (or person), what's granted or taken away here on
 * top of what their role says.
 *
 * Each click is saved right away: it's a setting, not a form, and what you see is always
 * what there is. If the API refuses it (a permission one doesn't have, someone above in the
 * hierarchy), the row goes back to what it had and the usual error shows.
 */
function ChannelPermissions({
  server,
  channel,
}: {
  readonly server: Server;
  readonly channel: ServerChannel;
}) {
  const { t } = useTranslation('serverSettings');
  const overwrites = useOverwrites(channel.id, true);
  const set = useSetOverwrite(channel.id);
  const remove = useDeleteOverwrite(channel.id);
  const members = useMembers(server.id);
  const everyone = server.roles.find((r) => r.isEveryone);

  // What was just touched wins over what arrived, until the new one arrives.
  const [local, setLocal] = useState<Record<string, Overwrite>>({});
  const [selected, setSelected] = useState<string | null>(everyone?.id ?? null);
  const [adding, setAdding] = useState(false);
  const searchRef = useRef<HTMLInputElement>(null);

  const list = overwrites.data ?? [];
  const byId = new Map(list.map((o) => [o.targetId, local[o.targetId] ?? o]));
  for (const [id, o] of Object.entries(local)) if (!byId.has(id)) byId.set(id, o);

  // @everyone is always there, even without an overwrite: it's how a channel is closed.
  const targets = [
    ...(everyone ? [everyone.id] : []),
    ...[...byId.keys()].filter((id) => id !== everyone?.id),
  ];

  const isRole = (id: string): boolean => server.roles.some((r) => r.id === id);

  const withoutOverwrite = server.roles.filter((r) => !r.isEveryone && !byId.has(r.id));
  const current = selected === null ? undefined : byId.get(selected);
  const myPermissions = BigInt(server.permissions);
  const isAdmin = (myPermissions & Permission.ADMINISTRATOR) !== 0n;

  const add = (targetId: string, targetType: Overwrite['targetType']): void => {
    // Blank until a permission changes: nothing is saved for adding it.
    setLocal((before) => ({ ...before, [targetId]: blankOverwrite(targetId, targetType) }));
    setSelected(targetId);
    setAdding(false);
  };

  const change = (bit: bigint, state: OverwriteState): void => {
    if (selected === null) return;
    const previous = byId.get(selected);
    let allow = BigInt(previous?.allow ?? '0') & ~bit;
    let deny = BigInt(previous?.deny ?? '0') & ~bit;
    if (state === 'allow') allow |= bit;
    if (state === 'deny') deny |= bit;

    const next: Overwrite = {
      targetId: selected,
      targetType: previous?.targetType ?? (isRole(selected) ? 'role' : 'member'),
      allow: allow.toString(),
      deny: deny.toString(),
    };
    setLocal((before) => ({ ...before, [selected]: next }));
    set.mutate(next, {
      onError: () => {
        setLocal((before) => revertOverwrite(before, next, previous));
      },
    });
  };

  return (
    <div className="grid min-h-0 gap-6 md:grid-cols-[200px_minmax(0,1fr)]">
      <div className="flex flex-col gap-1">
        <div className="flex items-center justify-between pb-1">
          <p className="text-xs font-medium text-muted">{t('channel.rolesAndMembers')}</p>
          <Popover
            // Modal: opened from a dialog, whose scroll lock would take the wheel away from it.
            modal
            open={adding}
            onOpenChange={setAdding}
          >
            <PopoverTrigger asChild>
              <IconButton label={t('channel.addRoleOrMember')} size="xs">
                <Plus aria-hidden="true" />
              </IconButton>
            </PopoverTrigger>
            <PopoverContent
              side="bottom"
              align="start"
              label={t('channel.addRoleOrMember')}
              className="flex w-64 flex-col p-1"
              // The search takes the focus, not the first role. Here and not with `autoFocus`:
              // before the popover's focus trap starts, the dialog's would take it back.
              onOpenAutoFocus={(event) => {
                event.preventDefault();
                searchRef.current?.focus();
              }}
            >
              <AddTargetPicker
                server={server}
                roles={withoutOverwrite}
                taken={new Set(byId.keys())}
                searchRef={searchRef}
                onPick={add}
              />
            </PopoverContent>
          </Popover>
        </div>
        {targets.map((id) => {
          const role = server.roles.find((r) => r.id === id);
          const member = role ? undefined : members[id];
          const name = role
            ? role.isEveryone
              ? '@everyone'
              : role.name
            : member
              ? memberName(member)
              : t('channel.someone');
          return (
            <button
              key={id}
              type="button"
              aria-pressed={selected === id}
              onClick={() => {
                setSelected(id);
              }}
              className={cn(
                'flex h-9 items-center gap-2 rounded-ui px-2.5 text-left text-base font-medium outline-none focus-visible:outline-2 focus-visible:outline-accent-hover',
                selected === id ? 'bg-surface-selected' : 'hover:bg-surface-raised',
              )}
            >
              {role ? (
                <span
                  aria-hidden="true"
                  className="size-2.5 shrink-0 rounded-full"
                  style={{ backgroundColor: role.color ? hex(role.color) : 'var(--text-muted)' }}
                />
              ) : (
                <Avatar
                  size="xs"
                  name={name}
                  src={member ? (member.avatarUrl ?? member.user.avatarUrl) : null}
                  accentColor={member?.user.accentColor ?? null}
                />
              )}
              <span className="truncate">{name}</span>
            </button>
          );
        })}
      </div>

      <div className="flex min-w-0 flex-col gap-6">
        {overwrites.isPending ? (
          <p className="text-sm text-muted">{t('status.loading')}</p>
        ) : (
          channelPermissionCatalog(channel.type).map((group) => (
            <section key={group.title} className="flex flex-col gap-1">
              <h4 className="pb-1 text-xs font-medium text-muted">
                {t(`permissions.groups.${group.title}` as const)}
              </h4>
              {group.permissions.map((permission) => (
                <div
                  key={permission.key}
                  className="flex items-center gap-4 border-b border-line py-2.5 last:border-b-0"
                >
                  <div className="min-w-0 flex-1">
                    <p className="text-base font-medium">
                      {t(`permissions.${permission.key}.name` as const)}
                    </p>
                    <p className="text-sm text-muted">
                      {t(`permissions.${permission.key}.explanation` as const)}
                    </p>
                  </div>
                  <TriState
                    name={t(`permissions.${permission.key}.name` as const)}
                    value={stateOf(current, permission.bit)}
                    // Nobody grants or takes away what they don't have: the API would reject it.
                    disabled={!isAdmin && (myPermissions & permission.bit) === 0n}
                    onChange={(state) => {
                      change(permission.bit, state);
                    }}
                  />
                </div>
              ))}
            </section>
          ))
        )}

        {selected !== null && selected !== everyone?.id && byId.has(selected) ? (
          <Button
            variant="ghost"
            className="self-start text-danger-text hover:bg-danger hover:text-on-danger"
            onClick={() => {
              remove.mutate(selected);
              setLocal(({ [selected]: _removed, ...rest }) => rest);
              setSelected(everyone?.id ?? null);
            }}
          >
            <Trash2 aria-hidden="true" />
            {isRole(selected) ? t('channel.removeRole') : t('channel.removeMember')}
          </Button>
        ) : null}

        {set.isError || remove.isError ? (
          <p role="alert" className="text-sm text-danger-text">
            {t('channel.saveError')}
          </p>
        ) : null}
      </div>
    </div>
  );
}

/** Discord's values and, if the channel has another one (set by the API), that one too. */
function slowmodeOptions(current: number): readonly number[] {
  const values: readonly number[] = SLOWMODE_OPTIONS;
  return values.includes(current) ? values : [...values, current].sort((a, b) => a - b);
}

function Overview({
  server,
  channel,
  onDeleted,
}: {
  readonly server: Server;
  readonly channel: ServerChannel;
  readonly onDeleted: () => void;
}) {
  const { t } = useTranslation(['serverSettings', 'common']);
  const update = useUpdateChannel(channel.id);
  const remove = useDeleteChannel();
  const [name, setName] = useState(channel.name);
  const [topic, setTopic] = useState(channel.topic ?? '');
  const [parent, setParent] = useState(channel.parentId ?? '');
  const [slowmode, setSlowmode] = useState(String(channel.rateLimitPerUser ?? 0));
  const [confirming, setConfirming] = useState(false);
  const f = useFormatter();
  const [saved, setSaved] = useState(false);

  const categories = server.channels.filter((c) => c.type === 'category');
  const isCategory = channel.type === 'category';

  const submit = (event: SyntheticEvent): void => {
    event.preventDefault();
    setSaved(false);
    update.mutate(
      {
        name: name.trim(),
        ...(isCategory ? {} : { topic: topic.trim() === '' ? null : topic.trim() }),
        ...(isCategory ? {} : { parentId: parent === '' ? null : parent }),
        ...(isCategory ? {} : { rateLimitPerUser: Number(slowmode) }),
      },
      {
        onSuccess: () => {
          setSaved(true);
        },
      },
    );
  };

  return (
    <div className="flex flex-col gap-8">
      <form onSubmit={submit} className="flex max-w-lg flex-col gap-5">
        <TextField
          label={isCategory ? t('channel.categoryName') : t('channel.channelName')}
          value={name}
          required
          maxLength={100}
          onChange={(event) => {
            setName(event.target.value);
          }}
        />
        {isCategory ? null : (
          <label className="flex flex-col gap-1.5">
            <span className="text-sm font-medium text-secondary">{t('channel.topic')}</span>
            <textarea
              value={topic}
              maxLength={1024}
              rows={3}
              placeholder={t('channel.topicPlaceholder')}
              onChange={(event) => {
                setTopic(event.target.value);
              }}
              className="resize-none rounded-ui bg-surface-ground px-3 py-2 text-lg text-primary outline-none ring-1 ring-inset ring-line placeholder:text-muted focus-visible:ring-2 focus-visible:ring-accent-hover sm:text-base"
            />
          </label>
        )}
        {isCategory || categories.length === 0 ? null : (
          <NativeSelect label={t('channel.parentCategory')} value={parent} onChange={setParent}>
            <option value="">{t('channel.none')}</option>
            {categories.map((c) => (
              <option key={c.id} value={c.id}>
                {c.name}
              </option>
            ))}
          </NativeSelect>
        )}

        {isCategory ? null : (
          // Slowmode (docs/02): Discord's values. It also applies to a voice channel's chat.
          <div className="flex flex-col gap-1.5">
            <NativeSelect label={t('channel.slowmode')} value={slowmode} onChange={setSlowmode}>
              {slowmodeOptions(channel.rateLimitPerUser ?? 0).map((seconds) => (
                <option key={seconds} value={String(seconds)}>
                  {seconds === 0 ? t('channel.slowmodeOff') : f.duration(seconds)}
                </option>
              ))}
            </NativeSelect>
            <p className="text-sm text-muted">{t('channel.slowmodeHelp')}</p>
          </div>
        )}

        <div className="flex items-center gap-3">
          <Button type="submit" disabled={update.isPending || name.trim() === ''}>
            {update.isPending ? t('status.saving') : t('common:actions.saveChanges')}
          </Button>
          {saved ? (
            <output className="flex items-center gap-1.5 text-sm text-success">
              <Check aria-hidden="true" className="size-4" />
              {t('status.saved')}
            </output>
          ) : null}
        </div>
      </form>

      <section className="flex max-w-lg flex-col gap-3 rounded-card p-4 ring-1 ring-inset ring-danger/40">
        <h4 className="text-base font-semibold">
          {isCategory ? t('channel.deleteCategory') : t('channel.deleteChannel')}
        </h4>
        <p className="text-sm text-secondary">
          {isCategory ? t('channel.deleteCategoryText') : t('channel.deleteChannelText')}
        </p>
        <Button
          variant="danger"
          size="sm"
          className="self-start"
          onClick={() => {
            setConfirming(true);
          }}
        >
          <Trash2 aria-hidden="true" />
          {isCategory ? t('channel.deleteCategory') : t('channel.deleteChannel')}
        </Button>
      </section>

      <ConfirmDialog
        open={confirming}
        onOpenChange={setConfirming}
        title={
          isCategory
            ? t('channel.confirmCategoryTitle', { name: channel.name })
            : t('channel.confirmChannelTitle', { name: channel.name })
        }
        action={t('common:actions.delete')}
        pending={remove.isPending}
        onConfirm={() => {
          remove.mutate(channel.id, {
            onSuccess: () => {
              setConfirming(false);
              onDeleted();
            },
          });
        }}
      >
        <p>{isCategory ? t('channel.confirmCategoryText') : t('channel.confirmChannelText')}</p>
      </ConfirmDialog>
    </div>
  );
}

/** A channel's settings, in the same template as the server's. */
export function ChannelSettingsDialog({
  server,
  channel,
  open,
  onOpenChange,
}: {
  readonly server: Server;
  readonly channel: ServerChannel;
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
}) {
  const { t } = useTranslation(['serverSettings', 'common']);
  const canManagePermissions = can(channel.permissions, Permission.MANAGE_ROLES);
  // Its webhooks (docs/02): only a text channel has them, and only whoever manages them there.
  const canManageWebhooks =
    channel.type === 'text' && can(channel.permissions, Permission.MANAGE_WEBHOOKS);
  // Channels inherit their category's overwrites and their own win (docs/04): it's said here,
  // which is where someone opens a channel thinking it starts from scratch.
  const category =
    channel.parentId === null ? undefined : server.channels.find((c) => c.id === channel.parentId);

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent bare size="xl" className="h-[min(680px,88dvh)]">
        <Tabs defaultValue="overview" orientation="vertical" className="flex min-h-0 flex-1">
          <nav className="flex w-56 shrink-0 flex-col gap-4 border-r border-line bg-surface-raised p-3 max-sm:w-auto">
            <div className="px-3 pt-2 max-sm:sr-only">
              <p className="text-xs font-medium text-muted">
                {channel.type === 'category' ? t('channel.category') : t('channel.channel')}
              </p>
              <DialogTitle className="truncate text-lg font-semibold">
                {channel.type === 'category' ? channel.name : `#${channel.name}`}
              </DialogTitle>
            </div>
            <TabsList aria-label={t('sections.name')}>
              <TabsTrigger value="overview">
                <SlidersHorizontal aria-hidden="true" />
                <span className="max-sm:sr-only">{t('channel.overview')}</span>
              </TabsTrigger>
              {canManagePermissions ? (
                <TabsTrigger value="permissions">
                  <ShieldCheck aria-hidden="true" />
                  <span className="max-sm:sr-only">{t('channel.permissions')}</span>
                </TabsTrigger>
              ) : null}
              {canManageWebhooks ? (
                <TabsTrigger value="integrations">
                  <Webhook aria-hidden="true" />
                  <span className="max-sm:sr-only">{t('channel.integrations')}</span>
                </TabsTrigger>
              ) : null}
            </TabsList>
          </nav>

          <div className="relative min-w-0 flex-1 overflow-y-auto py-7 pl-8 pr-16">
            <DialogClose asChild>
              <IconButton
                tooltip={false}
                label={t('common:actions.close')}
                size="sm"
                className="absolute right-4 top-4"
              >
                <X aria-hidden="true" />
              </IconButton>
            </DialogClose>

            <TabsContent value="overview">
              <h3 className="pb-6 text-2xl font-semibold">{t('channel.overview')}</h3>
              <Overview
                server={server}
                channel={channel}
                onDeleted={() => {
                  onOpenChange(false);
                }}
              />
            </TabsContent>

            {canManagePermissions ? (
              <TabsContent value="permissions">
                <h3 className="pb-2 text-2xl font-semibold">{t('channel.permissions')}</h3>
                <p className="max-w-prose pb-6 text-base text-secondary">
                  {t('channel.permissionsHelp', { permission: t('permissions.viewChannels.name') })}
                  {channel.type === 'category' ? ` ${t('channel.permissionsHelpCategory')}` : null}
                </p>
                {category ? (
                  <p className="-mt-3 max-w-prose pb-6 text-base font-medium text-primary">
                    {t('channel.inheritsFromCategory', { category: category.name })}
                  </p>
                ) : null}
                <ChannelPermissions server={server} channel={channel} />
              </TabsContent>
            ) : null}

            {canManageWebhooks ? (
              <TabsContent value="integrations">
                <WebhookSettings server={server} channel={channel} />
              </TabsContent>
            ) : null}
          </div>
        </Tabs>
      </DialogContent>
    </Dialog>
  );
}
