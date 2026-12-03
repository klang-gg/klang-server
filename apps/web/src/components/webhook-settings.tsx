/**
 * Incoming webhooks' settings (Klang 0.0.23; docs/02, incoming webhooks; docs/08): Server
 * settings › Integrations, with every webhook the viewer can manage grouped by channel, and
 * Edit channel › Integrations, with that channel's. The same pieces in both.
 *
 * At the top, what a webhook is and where to read more; then creating one (its name and, in the
 * server's, its channel); then the list with the "3 / 50" counter, each row with its face, its
 * name, who created it and when, "Copy URL" and the pencil. The pencil opens the editor: the
 * avatar, the name, the channel, "Can mention @everyone" and, below a thread, regenerating the
 * URL and deleting it, each with its confirmation. GitHub's way in is said under the list.
 *
 * The URL is the webhook's only key: it's never shown whole, only copied. The lists are kept up
 * to date by `WEBHOOKS_UPDATE` (lib/webhooks.ts).
 */
import {
  Permission,
  WEBHOOK_NAME_MAX_LENGTH,
  webhookNameProblem,
  type Server,
  type ServerChannel,
  type Webhook,
} from '@klang/shared';
import {
  Avatar,
  Button,
  Dialog,
  DialogContent,
  IconButton,
  Switch,
  TextField,
  cn,
  showToast,
} from '@klang/ui';
import { Pencil } from '@klang/ui/icons';
import { Copy, ImageUp, Webhook as WebhookIcon } from 'lucide-react';
import { useRef, useState, type SyntheticEvent } from 'react';
import { useTranslation } from 'react-i18next';

import { useFormatter } from '../i18n/format.js';
import { SafeTrans } from '../i18n/safe-trans.js';
import { ApiRequestError } from '../lib/api.js';
import { copyWithNotice } from '../lib/menu-actions.js';
import { can } from '../lib/servers.js';
import {
  MAX_WEBHOOKS_PER_CHANNEL,
  MAX_WEBHOOKS_PER_GUILD,
  WEBHOOK_DOCS_URL,
  WEBHOOK_GITHUB_DOCS_URL,
  manageableWebhookChannels,
  useChannelWebhooks,
  useCreateWebhook,
  useDeleteWebhook,
  useGuildWebhooks,
  useRegenerateWebhook,
  useUpdateWebhook,
  useWebhookAvatar,
} from '../lib/webhooks.js';

import { ConfirmDialog } from './confirm-dialog.js';
import { ImageCropper } from './image-cropper.js';
import { NativeSelect } from './server-dialogs.js';

/** What the API says, already in the reader's language, or `fallback`. */
function messageOf(error: unknown, fallback: string): string {
  return error instanceof ApiRequestError ? error.message : fallback;
}

/** The name's problem, in words, or null if it's fine (the same rule as the API's). */
function useNameError() {
  const { t } = useTranslation('serverSettings');
  return (name: string): string | null => {
    const problem = webhookNameProblem(name);
    if (problem === null) return null;
    return t(`integrations.name.errors.${problem}`);
  };
}

/** An external link to the docs (docs.klang.gg, in English): in a new tab. */
function DocsLink({ href, children }: { readonly href: string; readonly children: string }) {
  return (
    <a
      href={href}
      target="_blank"
      rel="noopener noreferrer"
      className="font-medium text-primary underline decoration-line-strong underline-offset-2 outline-none transition-[text-decoration-color] duration-150 ease-out hover:decoration-current focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent-hover"
    >
      {children}
    </a>
  );
}

// --- Creating ---

function CreateWebhook({
  channels,
  fixedChannel,
  full,
}: {
  /** Where one can be created. */
  readonly channels: readonly ServerChannel[];
  /** Edit channel › Integrations: always there. */
  readonly fixedChannel: ServerChannel | null;
  /** The cap has been reached: it's said under the list. */
  readonly full: boolean;
}) {
  const { t } = useTranslation('serverSettings');
  const nameError = useNameError();
  const create = useCreateWebhook();
  const [name, setName] = useState('');
  const [channelId, setChannelId] = useState(fixedChannel?.id ?? channels[0]?.id ?? '');
  const [touched, setTouched] = useState(false);
  const target = fixedChannel?.id ?? channelId;
  const error = touched && name.trim() !== '' ? nameError(name) : null;

  const submit = (event: SyntheticEvent): void => {
    event.preventDefault();
    setTouched(true);
    if (nameError(name) !== null || target === '') return;
    create.mutate(
      { channelId: target, name: name.trim() },
      {
        onSuccess: () => {
          setName('');
          setTouched(false);
          showToast(t('integrations.created'));
        },
      },
    );
  };

  return (
    <form
      onSubmit={submit}
      aria-label={t('integrations.create.title')}
      className="flex flex-col gap-3 rounded-card bg-surface-ground px-5 py-4 ring-1 ring-inset ring-line"
    >
      <div className="flex flex-wrap items-end gap-3">
        <div className="min-w-48 flex-1">
          <TextField
            label={t('integrations.name.label')}
            placeholder={t('integrations.name.placeholder')}
            value={name}
            maxLength={WEBHOOK_NAME_MAX_LENGTH}
            error={error ?? undefined}
            onChange={(event) => {
              setName(event.target.value);
            }}
            onBlur={() => {
              setTouched(true);
            }}
          />
        </div>
        {fixedChannel === null ? (
          <div className="min-w-40">
            <NativeSelect
              label={t('integrations.channel.label')}
              value={channelId}
              onChange={setChannelId}
            >
              {channels.map((channel) => (
                <option key={channel.id} value={channel.id}>
                  #{channel.name}
                </option>
              ))}
            </NativeSelect>
          </div>
        ) : null}
        <Button
          type="submit"
          disabled={full || create.isPending || name.trim() === '' || error !== null}
        >
          {create.isPending ? t('integrations.create.creating') : t('integrations.create.action')}
        </Button>
      </div>
      {create.error ? (
        <p role="alert" className="text-sm text-danger-text">
          {messageOf(create.error, t('integrations.failed'))}
        </p>
      ) : null}
    </form>
  );
}

// --- Editing ---

function EditWebhookDialog({
  server,
  webhook,
  open,
  onOpenChange,
}: {
  readonly server: Server;
  readonly webhook: Webhook;
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
}) {
  const { t } = useTranslation(['serverSettings', 'common']);
  const nameError = useNameError();
  const update = useUpdateWebhook();
  const avatar = useWebhookAvatar();
  const regenerate = useRegenerateWebhook();
  const remove = useDeleteWebhook();
  const fileRef = useRef<HTMLInputElement>(null);
  const [name, setName] = useState(webhook.name);
  const [channelId, setChannelId] = useState(webhook.channelId);
  const [everyone, setEveryone] = useState(webhook.canMentionEveryone);
  const [toCrop, setToCrop] = useState<File | null>(null);
  const [avatarError, setAvatarError] = useState<string | null>(null);
  const [confirming, setConfirming] = useState<'regenerate' | 'delete' | null>(null);

  const channels = manageableWebhookChannels(server);
  // It may sit in a channel the viewer no longer manages but can still see: it stays listed.
  const current = server.channels.find((c) => c.id === webhook.channelId);
  const options = current && !channels.includes(current) ? [current, ...channels] : channels;
  const target = server.channels.find((c) => c.id === channelId);
  const mayMentionEveryone =
    target !== undefined && can(target.permissions, Permission.MENTION_EVERYONE);
  // Turning it on needs the permission there; turning it off never does.
  const everyoneLocked = !mayMentionEveryone && !everyone;
  const error = nameError(name);
  const changed =
    name.trim() !== webhook.name ||
    channelId !== webhook.channelId ||
    everyone !== webhook.canMentionEveryone;

  const save = (event: SyntheticEvent): void => {
    event.preventDefault();
    if (error !== null || !changed) return;
    update.mutate(
      {
        id: webhook.id,
        changes: {
          ...(name.trim() === webhook.name ? {} : { name: name.trim() }),
          ...(channelId === webhook.channelId ? {} : { channelId }),
          ...(everyone === webhook.canMentionEveryone ? {} : { canMentionEveryone: everyone }),
        },
      },
      {
        onSuccess: () => {
          onOpenChange(false);
        },
      },
    );
  };

  const uploadAvatar = (file: File): void => {
    setAvatarError(null);
    avatar.mutate(
      { id: webhook.id, file },
      {
        onError: (failure) => {
          setAvatarError(messageOf(failure, t('integrations.avatar.failed')));
        },
      },
    );
  };

  const busy = update.isPending || avatar.isPending;

  return (
    <>
      <Dialog open={open} onOpenChange={onOpenChange}>
        <DialogContent
          title={t('integrations.edit.title')}
          size="md"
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
              <Button
                type="submit"
                form={`webhook-${webhook.id}`}
                disabled={busy || error !== null || !changed}
              >
                {update.isPending ? t('status.saving') : t('common:actions.saveChanges')}
              </Button>
            </>
          }
        >
          {toCrop ? (
            <ImageCropper
              key={`${toCrop.name}-${String(toCrop.lastModified)}`}
              file={toCrop}
              shape="circle"
              onCancel={() => {
                setToCrop(null);
              }}
              onDone={(cropped) => {
                setToCrop(null);
                uploadAvatar(cropped);
              }}
            />
          ) : (
            <form id={`webhook-${webhook.id}`} onSubmit={save} className="flex flex-col gap-6">
              <div className="flex items-center gap-5">
                <Avatar name={webhook.name} src={webhook.avatarUrl} size="xl" />
                <div className="flex min-w-0 flex-col gap-1.5">
                  <div className="flex flex-wrap gap-2">
                    <Button
                      variant="secondary"
                      size="sm"
                      disabled={avatar.isPending}
                      onClick={() => fileRef.current?.click()}
                    >
                      <ImageUp aria-hidden="true" />
                      {avatar.isPending ? t('status.uploading') : t('integrations.avatar.change')}
                    </Button>
                    {webhook.avatarUrl === null ? null : (
                      <Button
                        variant="ghost"
                        size="sm"
                        disabled={update.isPending}
                        onClick={() => {
                          update.mutate({ id: webhook.id, changes: { avatar: null } });
                        }}
                      >
                        {t('integrations.avatar.remove')}
                      </Button>
                    )}
                  </div>
                  <p className="text-sm text-muted">{t('integrations.avatar.hint')}</p>
                  {avatarError === null ? null : (
                    <p role="alert" className="text-sm text-danger-text">
                      {avatarError}
                    </p>
                  )}
                </div>
                <input
                  ref={fileRef}
                  type="file"
                  name="webhook-avatar"
                  accept="image/png,image/jpeg,image/webp"
                  hidden
                  onChange={(event) => {
                    const file = event.target.files?.[0];
                    if (file) setToCrop(file);
                    event.target.value = '';
                  }}
                />
              </div>

              <TextField
                label={t('integrations.name.label')}
                value={name}
                maxLength={WEBHOOK_NAME_MAX_LENGTH}
                error={error ?? undefined}
                hint={t('integrations.name.hint')}
                onChange={(event) => {
                  setName(event.target.value);
                }}
              />

              <NativeSelect
                label={t('integrations.channel.label')}
                value={channelId}
                onChange={setChannelId}
              >
                {options.map((channel) => (
                  <option key={channel.id} value={channel.id}>
                    #{channel.name}
                  </option>
                ))}
              </NativeSelect>

              <label className={cn('flex items-center gap-4', everyoneLocked && 'opacity-60')}>
                <span className="min-w-0 flex-1">
                  <span className="block text-base font-medium">
                    {t('integrations.everyone.title')}
                  </span>
                  <span className="block text-sm text-muted">
                    {everyoneLocked
                      ? t('integrations.everyone.noPermission', {
                          permission: t('permissions.mentionEveryone.name'),
                        })
                      : t('integrations.everyone.description')}
                  </span>
                </span>
                <Switch
                  checked={everyone}
                  disabled={everyoneLocked}
                  label={t('integrations.everyone.title')}
                  onCheckedChange={setEveryone}
                />
              </label>

              {update.error ? (
                <p role="alert" className="text-sm text-danger-text">
                  {messageOf(update.error, t('integrations.failed'))}
                </p>
              ) : null}

              <div className="flex flex-col gap-3 border-t border-line pt-5">
                <p className="text-sm text-muted">{t('integrations.secret')}</p>
                <div className="flex flex-wrap gap-2">
                  <Button
                    variant="secondary"
                    size="sm"
                    onClick={() => {
                      copyWithNotice(webhook.url, t('integrations.urlCopied'));
                    }}
                  >
                    <Copy aria-hidden="true" />
                    {t('integrations.copyUrl')}
                  </Button>
                  <Button
                    variant="secondary"
                    size="sm"
                    onClick={() => {
                      setConfirming('regenerate');
                    }}
                  >
                    {t('integrations.regenerate.action')}
                  </Button>
                  <Button
                    variant="danger"
                    size="sm"
                    className="ml-auto"
                    onClick={() => {
                      setConfirming('delete');
                    }}
                  >
                    {t('integrations.delete.action')}
                  </Button>
                </div>
              </div>
            </form>
          )}
        </DialogContent>
      </Dialog>

      <ConfirmDialog
        open={confirming === 'regenerate'}
        onOpenChange={(value) => {
          if (!value) setConfirming(null);
        }}
        title={t('integrations.regenerate.title')}
        action={t('integrations.regenerate.action')}
        dangerous={false}
        pending={regenerate.isPending}
        error={regenerate.error ? messageOf(regenerate.error, t('integrations.failed')) : null}
        onConfirm={() => {
          regenerate.mutate(webhook.id, {
            onSuccess: () => {
              setConfirming(null);
              showToast(t('integrations.regenerate.done'));
            },
          });
        }}
      >
        <p>{t('integrations.regenerate.text')}</p>
      </ConfirmDialog>

      <ConfirmDialog
        open={confirming === 'delete'}
        onOpenChange={(value) => {
          if (!value) setConfirming(null);
        }}
        title={t('integrations.delete.title', { name: webhook.name })}
        action={t('integrations.delete.action')}
        pending={remove.isPending}
        error={remove.error ? messageOf(remove.error, t('integrations.failed')) : null}
        onConfirm={() => {
          remove.mutate(webhook.id, {
            onSuccess: () => {
              setConfirming(null);
              onOpenChange(false);
            },
          });
        }}
      >
        <p>{t('integrations.delete.text')}</p>
      </ConfirmDialog>
    </>
  );
}

// --- The list ---

function WebhookRow({ server, webhook }: { readonly server: Server; readonly webhook: Webhook }) {
  const { t } = useTranslation('serverSettings');
  const f = useFormatter();
  const [editing, setEditing] = useState(false);
  const date = f.date(webhook.createdAt, { day: 'numeric', month: 'short', year: 'numeric' });

  return (
    <li
      data-webhook={webhook.id}
      data-animates-images
      className="flex items-center gap-3 border-b border-line py-3 last:border-b-0"
    >
      <Avatar name={webhook.name} src={webhook.avatarUrl} />
      <div className="min-w-0 flex-1 leading-tight">
        <p className="truncate text-base font-medium">{webhook.name}</p>
        <p className="truncate text-sm text-muted">
          {webhook.creator
            ? t('integrations.createdBy', { name: webhook.creator.displayName, date })
            : t('integrations.createdOn', { date })}
        </p>
      </div>
      <Button
        variant="secondary"
        size="sm"
        onClick={() => {
          copyWithNotice(webhook.url, t('integrations.urlCopied'));
        }}
      >
        <Copy aria-hidden="true" />
        {t('integrations.copyUrl')}
      </Button>
      <IconButton
        label={t('integrations.edit.label', { name: webhook.name })}
        size="sm"
        onClick={() => {
          setEditing(true);
        }}
      >
        <Pencil aria-hidden="true" />
      </IconButton>
      {editing ? (
        <EditWebhookDialog
          server={server}
          webhook={webhook}
          open={editing}
          onOpenChange={setEditing}
        />
      ) : null}
    </li>
  );
}

function WebhookList({
  server,
  webhooks,
  grouped,
}: {
  readonly server: Server;
  readonly webhooks: readonly Webhook[];
  /** In the server's settings: under each channel's name. */
  readonly grouped: boolean;
}) {
  if (!grouped) {
    return (
      <ul className="flex flex-col">
        {webhooks.map((webhook) => (
          <WebhookRow key={webhook.id} server={server} webhook={webhook} />
        ))}
      </ul>
    );
  }
  // In the order of the channel list, which is how people find them.
  const order = new Map(server.channels.map((channel, index) => [channel.id, index]));
  const byChannel = new Map<string, Webhook[]>();
  for (const webhook of webhooks) {
    byChannel.set(webhook.channelId, [...(byChannel.get(webhook.channelId) ?? []), webhook]);
  }
  const groups = [...byChannel].sort(
    ([a], [b]) => (order.get(a) ?? Infinity) - (order.get(b) ?? Infinity),
  );
  return (
    <div className="flex flex-col gap-5">
      {groups.map(([channelId, list]) => {
        const channel = server.channels.find((c) => c.id === channelId);
        return (
          <section key={channelId} aria-label={channel ? `#${channel.name}` : undefined}>
            <h4 className="pb-1 text-xs font-medium text-muted">
              {channel ? `#${channel.name}` : ''}
            </h4>
            <ul className="flex flex-col">
              {list.map((webhook) => (
                <WebhookRow key={webhook.id} server={server} webhook={webhook} />
              ))}
            </ul>
          </section>
        );
      })}
    </div>
  );
}

/**
 * The section, in the server's settings (`channel` null: all the ones the viewer manages) or in
 * a channel's (`channel`: that one's).
 */
export function WebhookSettings({
  server,
  channel = null,
  subsection = false,
}: {
  readonly server: Server;
  readonly channel?: ServerChannel | null;
  /**
   * Inside Server settings › Integrations, under the Bots (0.0.25): its own heading,
   * "Webhooks", one level below the section's.
   */
  readonly subsection?: boolean;
}) {
  const { t } = useTranslation('serverSettings');
  const f = useFormatter();
  const guildList = useGuildWebhooks(server.id, channel === null);
  const channelList = useChannelWebhooks(server.id, channel?.id ?? '', channel !== null);
  const list = channel === null ? guildList : channelList;
  const webhooks = list.data ?? [];
  const max = channel === null ? MAX_WEBHOOKS_PER_GUILD : MAX_WEBHOOKS_PER_CHANNEL;
  const full = webhooks.length >= max;
  const channels = manageableWebhookChannels(server);

  return (
    <div className="flex flex-col">
      {subsection ? (
        <h4 className="pb-1 text-lg font-semibold">{t('integrations.webhooksTitle')}</h4>
      ) : (
        <h3 className="pb-2 text-2xl font-semibold">{t('integrations.title')}</h3>
      )}
      <p className="max-w-lg pb-6 text-sm text-secondary">
        {t('integrations.explanation')}{' '}
        <DocsLink href={WEBHOOK_DOCS_URL}>{t('integrations.learnMore')}</DocsLink>
      </p>

      <div className="flex max-w-2xl flex-col gap-6">
        <CreateWebhook channels={channels} fixedChannel={channel} full={full} />

        <div className="flex flex-col gap-3">
          <div className="flex items-baseline justify-between gap-4">
            <p className="text-sm font-medium text-secondary">{t('integrations.list')}</p>
            <p
              data-webhook-count=""
              data-tabular
              className={cn('text-sm', full ? 'font-medium text-primary' : 'text-muted')}
            >
              {t('integrations.counter', { used: f.number(webhooks.length), max: f.number(max) })}
            </p>
          </div>

          {full ? (
            <p className="rounded-card bg-surface-raised px-4 py-3 text-sm text-secondary shadow-raised">
              {channel === null ? t('integrations.full.guild') : t('integrations.full.channel')}
            </p>
          ) : null}

          {list.isPending ? (
            <p className="text-sm text-muted">{t('status.loading')}</p>
          ) : list.error ? (
            <p role="alert" className="text-sm text-danger-text">
              {messageOf(list.error, t('integrations.failed'))}
            </p>
          ) : webhooks.length === 0 ? (
            <div className="flex flex-col items-center gap-2 py-8 text-center">
              <span className="flex size-10 items-center justify-center rounded-full bg-surface-raised text-muted shadow-raised">
                <WebhookIcon aria-hidden="true" className="size-5" />
              </span>
              <p className="max-w-sm text-base text-secondary">
                {channel === null ? t('integrations.empty.guild') : t('integrations.empty.channel')}
              </p>
            </div>
          ) : (
            <WebhookList server={server} webhooks={webhooks} grouped={channel === null} />
          )}
        </div>

        <p className="max-w-lg text-sm text-muted">
          <SafeTrans
            t={t}
            i18nKey="integrations.github"
            components={{
              code: (
                <code className="rounded-sm bg-surface-raised px-1 py-px font-mono text-[0.9em] text-secondary ring-1 ring-inset ring-line" />
              ),
            }}
          />{' '}
          <DocsLink href={WEBHOOK_GITHUB_DOCS_URL}>{t('integrations.githubLink')}</DocsLink>
        </p>
      </div>
    </div>
  );
}
