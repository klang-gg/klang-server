import {
  selectUser,
  useMembersCursor,
  useGatewayStore,
  useMembers,
} from '@klang/client/gateway-store';
import {
  MAX_BANNER_BYTES,
  Permission,
  getEntitlements,
  ticketChannelName,
  verificationLevelSchema,
  type GuildBot,
  type GuildMember,
  type GuildRole,
  type Server,
} from '@klang/shared';
import {
  Avatar,
  Button,
  Dialog,
  DialogClose,
  DialogContent,
  DialogTitle,
  IconButton,
  Input,
  Menu,
  MenuAtPoint,
  MenuContent,
  MenuItem,
  MenuLabel,
  MenuTrigger,
  Switch,
  Tabs,
  TabsContent,
  TabsList,
  TabsTrigger,
  TextField,
  cn,
  onRightClick,
} from '@klang/ui';
import { Ban, Check, Link2, Lock, Plus, SlidersHorizontal, Users, X } from '@klang/ui/icons';
import { useMutation } from '@tanstack/react-query';
import { useNavigate } from '@tanstack/react-router';
import {
  Bot,
  Compass,
  Crown,
  Gem,
  IdCard,
  ImageUp,
  ListChecks,
  MoreHorizontal,
  ScrollText,
  Shield,
  ShieldAlert,
  ShieldCheck,
  Smile,
  Sticker,
  Ticket,
  Trash2,
  UserRoundX,
  Webhook,
} from 'lucide-react';
import { Suspense, lazy, useMemo, useRef, useState, type SyntheticEvent } from 'react';
import { useTranslation } from 'react-i18next';

import { useFormatter } from '../i18n/format.js';
import { SafeTrans } from '../i18n/safe-trans.js';
import { removeServerBanner, uploadServerBanner, uploadServerIcon } from '../lib/avatar.js';
import { gateway } from '../lib/gateway.js';
import { useBotsOn, useDiscoveryOn } from '../lib/instance.js';
import { copyWithNotice, copyableRoleId } from '../lib/menu-actions.js';
import { PERMISSION_CATALOG } from '../lib/permission-catalog.js';
import {
  hex,
  can,
  useAssignRole,
  useAuditLog,
  useBan,
  useBans,
  useCreateRole,
  useDeleteRole,
  useDeleteServer,
  useInvites,
  useKick,
  useReorderRoles,
  useRevokeInvite,
  useUnban,
  useUpdateRole,
  useUpdateServer,
  type RoleChanges,
} from '../lib/servers.js';
import { isPlanLimit } from '../lib/subscription.js';
import { managesSomeWebhooks, useGuildWebhooks } from '../lib/webhooks.js';

import { AutomodSettings } from './automod-settings.js';
import { ServerBanner } from './banner.js';
import { BotTag, isVerifiedBot } from './bot-tag.js';
import { ConfirmDialog } from './confirm-dialog.js';
import { CustomInviteField } from './custom-invite-field.js';
import { ServerDiscoverySettings } from './discovery-settings.js';
import { EmojiSettings } from './emoji-settings.js';
import { GuildBotCommands } from './guild-bot-commands.js';
import { GuildBots } from './guild-bots.js';
import { ImageCropper } from './image-cropper.js';
import { RolePanelSettings } from './role-panel-settings.js';
import { NativeSelect } from './server-dialogs.js';
import { useLoadMembers } from './server-members.js';
import { ServerSafetySettings } from './server-safety-settings.js';
import { StickerSettings } from './sticker-settings.js';
import { TicketSettings } from './ticket-settings.js';
import { TransferOwnershipDialog } from './transfer-ownership-dialog.js';
import { VoiceStatusText } from './voice-status.js';
import { WebhookSettings } from './webhook-settings.js';

/** The role list with dragging, in its own chunk (see `sortable.tsx`). */
const SortableRoles = lazy(() =>
  import('./sortable.js').then((module) => ({ default: module.SortableRoles })),
);

/** Someone's height in the hierarchy. The owner is above everything. */
function heightOf(server: Server, userId: string | undefined): number {
  if (userId !== undefined && server.ownerId === userId) return Number.POSITIVE_INFINITY;
  return server.roles
    .filter((role) => server.me.roleIds.includes(role.id))
    .reduce((highest, role) => Math.max(highest, role.position), 0);
}

/** The same as what the API decides (`canManageRole`): only what is below can be touched. */
function canTouchRole(server: Server, userId: string | undefined, role: GuildRole): boolean {
  if (userId !== undefined && server.ownerId === userId) return true;
  return (
    can(server.permissions, Permission.MANAGE_ROLES) && heightOf(server, userId) > role.position
  );
}

const COLORS = [
  0, 0x6d4aff, 0x3b82f6, 0x06b6d4, 0x10b981, 0x84cc16, 0xf59e0b, 0xf97316, 0xef4444, 0xec4899,
  0x94a3b8,
];

function Section({
  title,
  children,
}: {
  readonly title: string;
  readonly children: React.ReactNode;
}) {
  return (
    <div className="flex flex-col">
      <h3 className="pb-6 text-2xl font-semibold">{title}</h3>
      {children}
    </div>
  );
}

// --- Overview ---

/**
 * The server's banner, with the preview at its real size: the width of the channel list,
 * with the name on top as it will be seen there.
 *
 * It is from Tier 1 upwards (docs/06). Without a tier uploading one isn't offered: it says
 * what it is and what is needed, without taking up room with an empty box. If there was one
 * and the server went down a tier, it is shown dimmed and it says it is still saved.
 */
function BannerInSettings({
  server,
  onUpgrade,
}: {
  readonly server: Server;
  readonly onUpgrade?: (() => void) | undefined;
}) {
  const { t } = useTranslation(['serverSettings', 'common']);
  const f = useFormatter();
  const fileRef = useRef<HTMLInputElement>(null);
  const withTier = getEntitlements(server).guildBanner;
  const banner = useMutation({
    mutationFn: (file: File | null) =>
      file === null ? removeServerBanner(server.id) : uploadServerBanner(server.id, file),
    // What comes back is already the new server: it is painted without waiting for `GUILD_UPDATE`.
    onSuccess: (meta) => {
      useGatewayStore.getState().onGuildUpdate(meta);
    },
  });
  const uploading = banner.isPending && banner.variables !== null;
  const removing = banner.isPending && banner.variables === null;

  const remove =
    server.bannerUrl === null ? null : (
      <Button
        variant="ghost"
        size="sm"
        disabled={banner.isPending}
        onClick={() => {
          banner.mutate(null);
        }}
      >
        {removing ? t('status.removing') : t('common:actions.remove')}
      </Button>
    );

  return (
    <div className="flex flex-col gap-3">
      <p className="text-sm font-medium text-secondary">{t('banner.title')}</p>

      {withTier || server.bannerUrl !== null ? (
        <div
          data-banner-preview=""
          className="relative aspect-video w-sidebar max-w-full overflow-hidden rounded-card bg-surface-ground ring-1 ring-inset ring-line"
        >
          {server.bannerUrl === null ? (
            <div className="flex size-full flex-col items-center justify-center gap-2 text-muted">
              <ImageUp aria-hidden="true" className="size-6" />
              <span className="text-sm">{t('banner.noBanner')}</span>
            </div>
          ) : (
            <div className={cn('absolute inset-0', !withTier && 'opacity-40 grayscale')}>
              <ServerBanner src={server.bannerUrl} />
              <p className="absolute left-4 right-4 top-3 truncate text-lg font-semibold tracking-tight text-white [text-shadow:0_1px_2px_rgb(0_0_0/0.45)]">
                {server.name}
              </p>
            </div>
          )}
        </div>
      ) : null}

      {withTier ? (
        <>
          <div className="flex flex-wrap items-center gap-2">
            <Button
              variant="secondary"
              size="sm"
              disabled={banner.isPending}
              onClick={() => fileRef.current?.click()}
            >
              <ImageUp aria-hidden="true" />
              {uploading
                ? t('status.uploading')
                : server.bannerUrl === null
                  ? t('banner.add')
                  : t('banner.change')}
            </Button>
            {remove}
          </div>
          <p className="text-sm text-muted">
            {t('banner.help', { size: f.fileSize(MAX_BANNER_BYTES) })}
          </p>
        </>
      ) : (
        <>
          <p className="flex gap-2 text-sm text-secondary">
            <Lock aria-hidden="true" className="mt-px size-4 shrink-0 text-muted" />
            {server.bannerUrl === null ? t('banner.noTier') : t('banner.savedWithoutTier')}
          </p>
          <div className="flex flex-wrap items-center gap-2">
            {onUpgrade ? (
              <Button variant="secondary" size="sm" onClick={onUpgrade}>
                <Gem aria-hidden="true" />
                {t('banner.upgrade')}
              </Button>
            ) : null}
            {remove}
          </div>
        </>
      )}

      {banner.isError ? (
        <p role="alert" className="text-sm text-danger-text">
          {isPlanLimit(banner.error) ? t('banner.planLimit') : banner.error.message}
        </p>
      ) : null}
      <input
        ref={fileRef}
        type="file"
        name="server-banner"
        accept="image/png,image/jpeg,image/webp,image/gif"
        hidden
        onChange={(event) => {
          const file = event.target.files?.[0];
          if (file) banner.mutate(file);
          event.target.value = '';
        }}
      />
    </div>
  );
}

function Overview({
  server,
  onDeleted,
  onUpgrade,
}: {
  readonly server: Server;
  readonly onDeleted: () => void;
  readonly onUpgrade?: (() => void) | undefined;
}) {
  const { t } = useTranslation(['serverSettings', 'common']);
  const me = useGatewayStore(selectUser);
  const update = useUpdateServer(server.id);
  const deleteServer = useDeleteServer();
  const fileRef = useRef<HTMLInputElement>(null);
  const [name, setName] = useState(server.name);
  const [welcomeChannel, setWelcomeChannel] = useState(server.systemChannelId ?? '');
  const [sendWelcome, setSendWelcome] = useState(server.welcomeMessages);
  const [uploading, setUploading] = useState(false);
  const [toCrop, setToCrop] = useState<File | null>(null);
  const [iconError, setIconError] = useState<string | null>(null);
  const [saved, setSaved] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [transferring, setTransferring] = useState(false);

  const textChannels = server.channels.filter((c) => c.type === 'text');
  const isOwner = server.ownerId === me?.id;

  const uploadIcon = async (file: File): Promise<void> => {
    setIconError(null);
    setUploading(true);
    try {
      await uploadServerIcon(server.id, file);
    } catch (error) {
      setIconError(error instanceof Error ? error.message : t('overview.iconError'));
    } finally {
      setUploading(false);
    }
  };

  const submit = (event: SyntheticEvent): void => {
    event.preventDefault();
    setSaved(false);
    update.mutate(
      {
        name: name.trim(),
        systemChannelId: welcomeChannel === '' ? null : welcomeChannel,
        welcomeMessages: sendWelcome,
      },
      {
        onSuccess: () => {
          setSaved(true);
        },
      },
    );
  };

  return (
    <Section title={t('sections.overview')}>
      <div className="flex max-w-lg flex-col gap-8">
        <div className="flex items-center gap-5">
          <button
            type="button"
            onClick={() => fileRef.current?.click()}
            className="group/icon relative rounded-[22px] outline-none focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent-hover"
            aria-label={t('overview.changeIcon')}
          >
            <Avatar
              name={server.name}
              src={server.iconUrl}
              shape="square"
              size="xl"
              animate="always"
            />
            <span className="absolute inset-0 flex items-center justify-center rounded-[22px] bg-black/50 text-white opacity-0 transition-opacity duration-150 ease-out group-hover/icon:opacity-100 group-focus-visible/icon:opacity-100">
              <ImageUp aria-hidden="true" className="size-6" />
            </span>
          </button>
          <div className="flex flex-col gap-1.5">
            <Button
              variant="secondary"
              size="sm"
              disabled={uploading}
              onClick={() => fileRef.current?.click()}
            >
              <ImageUp aria-hidden="true" />
              {uploading ? t('status.uploading') : t('overview.changeIcon')}
            </Button>
            <p className="text-sm text-muted">
              {getEntitlements(server).animatedGuildIcon
                ? t('overview.animatedIcon')
                : t('overview.staticIcon')}
            </p>
            {iconError ? (
              <p role="alert" className="text-sm text-danger-text">
                {iconError}
              </p>
            ) : null}
          </div>
          <input
            ref={fileRef}
            type="file"
            name="server-icon"
            accept={
              getEntitlements(server).animatedGuildIcon
                ? 'image/png,image/jpeg,image/webp,image/gif'
                : 'image/png,image/jpeg,image/webp'
            }
            hidden
            onChange={(event) => {
              const file = event.target.files?.[0];
              // A GIF goes as is: cropping it on a canvas would take away its animation,
              // which is what a GIF is uploaded for (and it is only accepted with a tier).
              if (file?.type === 'image/gif') void uploadIcon(file);
              else if (file) setToCrop(file);
              event.target.value = '';
            }}
          />
        </div>

        <Dialog
          open={toCrop !== null}
          onOpenChange={(open) => {
            if (!open) setToCrop(null);
          }}
        >
          <DialogContent
            title={t('overview.cropTitle')}
            description={t('overview.cropText')}
            size="md"
          >
            {toCrop ? (
              <ImageCropper
                key={`${toCrop.name}-${String(toCrop.lastModified)}`}
                file={toCrop}
                onCancel={() => {
                  setToCrop(null);
                }}
                onDone={(cropped) => {
                  setToCrop(null);
                  void uploadIcon(cropped);
                }}
              />
            ) : null}
          </DialogContent>
        </Dialog>

        <BannerInSettings server={server} onUpgrade={onUpgrade} />

        <form onSubmit={submit} className="flex flex-col gap-5">
          <TextField
            label={t('overview.name')}
            value={name}
            required
            maxLength={100}
            onChange={(event) => {
              setName(event.target.value);
            }}
          />
          <NativeSelect
            label={t('overview.welcome')}
            value={welcomeChannel}
            onChange={setWelcomeChannel}
          >
            <option value="">{t('overview.none')}</option>
            {textChannels.map((c) => (
              <option key={c.id} value={c.id}>
                #{c.name}
              </option>
            ))}
          </NativeSelect>
          <label className="flex items-center gap-4">
            <span className="min-w-0 flex-1">
              <span className="block text-base font-medium">{t('overview.autoWelcome.title')}</span>
              <span className="block text-sm text-muted">
                {sendWelcome && welcomeChannel === ''
                  ? t('overview.autoWelcome.noChannel')
                  : t('overview.autoWelcome.description')}
              </span>
            </span>
            <Switch
              checked={sendWelcome}
              label={t('overview.autoWelcome.title')}
              onCheckedChange={setSendWelcome}
            />
          </label>
          <div className="flex items-center gap-3">
            <Button type="submit" disabled={update.isPending || name.trim().length < 2}>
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

        {/* What only the owner does: hand it over (docs/02, ownership transfer) and delete it. */}
        {isOwner ? (
          <section
            aria-labelledby="transfer-ownership-title"
            className="flex flex-col gap-3 rounded-card p-4 ring-1 ring-inset ring-line"
          >
            <h4 id="transfer-ownership-title" className="text-base font-semibold">
              {t('overview.transfer.title')}
            </h4>
            <p className="text-sm text-secondary">{t('overview.transfer.text')}</p>
            <Button
              variant="secondary"
              size="sm"
              className="self-start"
              onClick={() => {
                setTransferring(true);
              }}
            >
              <Crown aria-hidden="true" />
              {t('overview.transfer.button')}
            </Button>
          </section>
        ) : null}
        {isOwner ? (
          <section className="flex flex-col gap-3 rounded-card p-4 ring-1 ring-inset ring-danger/40">
            <h4 className="text-base font-semibold">{t('overview.delete.title')}</h4>
            <p className="text-sm text-secondary">{t('overview.delete.text')}</p>
            <Button
              variant="danger"
              size="sm"
              className="self-start"
              onClick={() => {
                setDeleting(true);
              }}
            >
              <Trash2 aria-hidden="true" />
              {t('overview.delete.button')}
            </Button>
          </section>
        ) : null}
      </div>

      <ConfirmDialog
        open={deleting}
        onOpenChange={setDeleting}
        title={t('overview.delete.confirmTitle', { name: server.name })}
        action={t('overview.delete.confirmAction')}
        typeToConfirm={server.name}
        pending={deleteServer.isPending}
        onConfirm={() => {
          deleteServer.mutate(server.id, { onSuccess: onDeleted });
        }}
      >
        <p>{t('overview.delete.confirmText')}</p>
      </ConfirmDialog>
      {isOwner ? (
        <TransferOwnershipDialog
          server={server}
          open={transferring}
          onOpenChange={setTransferring}
        />
      ) : null}
    </Section>
  );
}

// --- Roles ---

type Draft = Required<Pick<RoleChanges, 'name' | 'color' | 'hoist' | 'mentionable'>> & {
  permissions: bigint;
};

function draftOf(role: GuildRole): Draft {
  return {
    name: role.name,
    color: role.color,
    hoist: role.hoist,
    mentionable: role.mentionable,
    permissions: BigInt(role.permissions),
  };
}

/**
 * A role's editor. Changes pile up and are saved together: toggling five permissions isn't
 * five permission changes broadcast to the whole server.
 */
function RoleEditor({
  server,
  role,
  onDeleted,
}: {
  readonly server: Server;
  readonly role: GuildRole;
  readonly onDeleted: () => void;
}) {
  const { t } = useTranslation(['serverSettings', 'common']);
  const me = useGatewayStore(selectUser);
  const update = useUpdateRole(server.id);
  const deleteRole = useDeleteRole(server.id);
  const [draft, setDraft] = useState(() => draftOf(role));
  const [deleting, setDeleting] = useState(false);

  const original = draftOf(role);
  const dirty =
    draft.name !== original.name ||
    draft.color !== original.color ||
    draft.hoist !== original.hoist ||
    draft.mentionable !== original.mentionable ||
    draft.permissions !== original.permissions;

  const editable = canTouchRole(server, me?.id, role);
  const managed = role.applicationId !== undefined;
  /** A colour outside the palette: chosen with the last circle. */
  const custom = !COLORS.includes(draft.color);
  const myPermissions = BigInt(server.permissions);
  const allPowerful =
    server.ownerId === me?.id || (myPermissions & Permission.ADMINISTRATOR) !== 0n;

  const save = (): void => {
    update.mutate({
      roleId: role.id,
      ...(role.isEveryone
        ? {}
        : {
            name: draft.name.trim(),
            color: draft.color,
            hoist: draft.hoist,
            mentionable: draft.mentionable,
          }),
      permissions: draft.permissions.toString(),
    });
  };

  return (
    <div className="flex min-w-0 flex-col gap-8 pb-20">
      {!editable ? (
        <p className="flex items-center gap-2 rounded-card bg-surface-raised p-3 text-sm text-secondary">
          <Lock aria-hidden="true" className="size-4 shrink-0" />
          {t('roles.aboveYou')}
        </p>
      ) : null}
      {/* A bot's managed role (docs/04, "Bots"): its permissions are changed like any other's,
          with the same rules; it's never given to anyone nor deleted while the bot is in. */}
      {managed ? (
        <div
          data-managed-role=""
          className="flex items-start gap-3 rounded-card bg-surface-raised p-3 text-sm text-secondary"
        >
          <span
            data-still-icons
            className="flex size-8 shrink-0 items-center justify-center rounded-full bg-surface-hover text-muted"
          >
            <Bot aria-hidden="true" className="size-4" />
          </span>
          <span className="flex min-w-0 flex-col gap-0.5">
            <span className="font-medium text-primary">{t('roles.managed.title')}</span>
            <span className="text-pretty">{t('roles.managed.text')}</span>
          </span>
        </div>
      ) : null}

      {role.isEveryone ? (
        <p className="text-base text-secondary">{t('roles.everyone')}</p>
      ) : (
        <div className="flex flex-col gap-5">
          <TextField
            label={t('roles.name')}
            value={draft.name}
            disabled={!editable}
            maxLength={100}
            onChange={(event) => {
              setDraft({ ...draft, name: event.target.value });
            }}
          />

          <fieldset className="flex flex-col gap-2" disabled={!editable}>
            <legend className="pb-1.5 text-sm font-medium text-secondary">
              {t('roles.color')}
            </legend>
            <div className="flex flex-wrap items-center gap-2">
              {COLORS.map((color) => (
                <button
                  key={color}
                  type="button"
                  aria-label={
                    color === 0 ? t('roles.noColor') : t('roles.colorHex', { hex: hex(color) })
                  }
                  aria-pressed={draft.color === color}
                  onClick={() => {
                    setDraft({ ...draft, color });
                  }}
                  style={{ backgroundColor: color === 0 ? 'var(--surface-hover)' : hex(color) }}
                  className={cn(
                    'flex size-8 items-center justify-center rounded-full outline-none transition-transform duration-150 ease-out hover:scale-110 active:scale-95 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent-hover disabled:hover:scale-100',
                    draft.color === color &&
                      'ring-2 ring-primary ring-offset-2 ring-offset-surface-overlay',
                  )}
                >
                  {color === 0 ? <X aria-hidden="true" className="size-4 text-muted" /> : null}
                </button>
              ))}
              {/* Any other colour, as in the profile: the rainbow until one that isn't in the
                  palette is chosen, and then that colour, marked. */}
              <label
                style={custom ? { backgroundColor: hex(draft.color) } : undefined}
                className={cn(
                  'relative flex size-8 cursor-pointer items-center justify-center overflow-hidden rounded-full transition-transform duration-150 ease-out hover:scale-110 has-[:focus-visible]:outline-2 has-[:focus-visible]:outline-offset-2 has-[:focus-visible]:outline-accent-hover has-[:disabled]:cursor-default has-[:disabled]:hover:scale-100',
                  custom
                    ? 'ring-2 ring-primary ring-offset-2 ring-offset-surface-overlay'
                    : 'bg-[conic-gradient(from_0deg,#ef4444,#f59e0b,#10b981,#06b6d4,#6d4aff,#ec4899,#ef4444)]',
                )}
              >
                <span className="sr-only">{t('roles.customColor')}</span>
                <input
                  type="color"
                  value={draft.color === 0 ? '#6d4aff' : hex(draft.color)}
                  onChange={(event) => {
                    // 0 is "no colour": pure black is saved as the closest black.
                    const color = Number.parseInt(event.target.value.slice(1), 16) || 0x010101;
                    setDraft({ ...draft, color });
                  }}
                  className="absolute inset-0 cursor-pointer opacity-0"
                />
              </label>
            </div>
          </fieldset>

          <div className="flex flex-col gap-1">
            <label className="flex items-center gap-4 py-2">
              <span className="min-w-0 flex-1">
                <span className="block text-base font-medium">{t('roles.hoist')}</span>
                <span className="block text-sm text-muted">{t('roles.hoistHelp')}</span>
              </span>
              <Switch
                checked={draft.hoist}
                disabled={!editable}
                label={t('roles.hoist')}
                onCheckedChange={(hoist) => {
                  setDraft({ ...draft, hoist });
                }}
              />
            </label>
            <label className="flex items-center gap-4 py-2">
              <span className="min-w-0 flex-1">
                <span className="block text-base font-medium">{t('roles.mentionable')}</span>
                <span className="block text-sm text-muted">
                  {t('roles.mentionableHelp', {
                    name: draft.name || t('roles.unnamedRole'),
                  })}
                </span>
              </span>
              <Switch
                checked={draft.mentionable}
                disabled={!editable}
                label={t('roles.mentionable')}
                onCheckedChange={(mentionable) => {
                  setDraft({ ...draft, mentionable });
                }}
              />
            </label>
          </div>
        </div>
      )}

      {PERMISSION_CATALOG.map((group) => (
        <section key={group.title} className="flex flex-col">
          <h4 className="pb-1 text-xs font-medium text-muted">
            {t(`permissions.groups.${group.title}` as const)}
          </h4>
          {group.permissions.map((permission) => {
            const has = (draft.permissions & permission.bit) !== 0n;
            // Nobody grants what they don't have: the API would reject it (assertNoEscala).
            const grantable = allPowerful || (myPermissions & permission.bit) !== 0n;
            const permissionName = t(`permissions.${permission.key}.name` as const);

            return (
              <label
                key={permission.key}
                className="flex items-center gap-4 border-b border-line py-3 last:border-b-0"
              >
                <span className="min-w-0 flex-1">
                  <span className="block text-base font-medium">{permissionName}</span>
                  <span className="block text-sm text-muted">
                    {t(`permissions.${permission.key}.explanation` as const)}
                  </span>
                </span>
                <Switch
                  checked={has}
                  disabled={!editable || !grantable}
                  label={permissionName}
                  onCheckedChange={(on) => {
                    setDraft({
                      ...draft,
                      permissions: on
                        ? draft.permissions | permission.bit
                        : draft.permissions & ~permission.bit,
                    });
                  }}
                />
              </label>
            );
          })}
        </section>
      ))}

      {!role.isEveryone && !managed && editable ? (
        <Button
          variant="ghost"
          className="self-start text-danger-text hover:bg-danger hover:text-on-danger"
          onClick={() => {
            setDeleting(true);
          }}
        >
          <Trash2 aria-hidden="true" />
          {t('roles.delete')}
        </Button>
      ) : null}

      {/* What hasn't been saved can't be overlooked: a bar fixed at the bottom while there
          are changes. */}
      {dirty ? (
        <div className="sticky bottom-0 -mx-2 mt-auto flex animate-[rise-in_220ms_var(--ease-out)] items-center gap-3 rounded-card bg-surface-raised p-3 shadow-overlay">
          <p className="min-w-0 flex-1 text-sm text-secondary">{t('roles.unsaved')}</p>
          <Button
            variant="ghost"
            size="sm"
            onClick={() => {
              setDraft(original);
            }}
          >
            {t('common:actions.undo')}
          </Button>
          <Button size="sm" disabled={update.isPending} onClick={save}>
            {update.isPending ? t('status.saving') : t('common:actions.saveChanges')}
          </Button>
        </div>
      ) : null}
      {update.isError ? (
        <p role="alert" className="text-sm text-danger-text">
          {t('roles.saveError')}
        </p>
      ) : null}

      <ConfirmDialog
        open={deleting}
        onOpenChange={setDeleting}
        title={t('roles.confirmDeleteTitle', { name: role.name })}
        action={t('roles.delete')}
        pending={deleteRole.isPending}
        onConfirm={() => {
          deleteRole.mutate(role.id, {
            onSuccess: () => {
              setDeleting(false);
              onDeleted();
            },
          });
        }}
      >
        <p>{t('roles.confirmDeleteText')}</p>
      </ConfirmDialog>
    </div>
  );
}

function Roles({ server }: { readonly server: Server }) {
  const { t } = useTranslation('serverSettings');
  const me = useGatewayStore(selectUser);
  const create = useCreateRole(server.id);
  const sorted = useMemo(
    () => [...server.roles].sort((a, b) => b.position - a.position),
    [server.roles],
  );
  const [selected, setSelected] = useState<string | null>(sorted[0]?.id ?? null);
  const role = sorted.find((r) => r.id === selected) ?? sorted[0];
  const reorder = useReorderRoles(server.id);
  const movable = sorted.filter((r) => !r.isEveryone);
  const everyone = sorted.find((r) => r.isEveryone);
  // The right click on a role (and its key): copy its ID, as with people, channels and servers.
  const { t: tMenus } = useTranslation(['menus', 'common']);
  const [roleMenu, setRoleMenu] = useState<{ roleId: string; x: number; y: number } | null>(null);
  const menuRole = roleMenu === null ? undefined : sorted.find((r) => r.id === roleMenu.roleId);

  const roleButton = (r: GuildRole) => (
    <button
      type="button"
      aria-pressed={role?.id === r.id}
      data-role-row={r.id}
      onClick={() => {
        setSelected(r.id);
      }}
      {...onRightClick((x, y) => {
        setRoleMenu({ roleId: r.id, x, y });
      })}
      className={cn(
        'flex h-9 w-full items-center gap-2 rounded-ui px-2.5 text-left text-base font-medium outline-none focus-visible:outline-2 focus-visible:outline-accent-hover',
        role?.id === r.id ? 'bg-surface-selected' : 'hover:bg-surface-raised',
      )}
    >
      <span
        aria-hidden="true"
        className="size-2.5 shrink-0 rounded-full"
        style={{ backgroundColor: r.color ? hex(r.color) : 'var(--text-muted)' }}
      />
      <span className="min-w-0 flex-1 truncate">{r.isEveryone ? '@everyone' : r.name}</span>
      {r.applicationId !== undefined ? (
        // A bot's managed role: never given nor deleted while the bot is in (docs/04, "Bots").
        <span data-still-icons className="contents">
          <Lock
            aria-label={t('roles.managed.locked')}
            data-managed-lock=""
            className="size-3.5 shrink-0 text-muted"
          />
        </span>
      ) : canTouchRole(server, me?.id, r) ? null : (
        // It says how the role is, it isn't a button: still even though the row is one (docs/08).
        <span data-still-icons className="contents">
          <Lock aria-label={t('roles.locked')} className="size-3.5 shrink-0 text-muted" />
        </span>
      )}
    </button>
  );

  return (
    <Section title={t('sections.roles')}>
      <div className="grid gap-6 md:grid-cols-[200px_minmax(0,1fr)]">
        <div className="flex flex-col gap-1">
          <Button
            variant="secondary"
            size="sm"
            className="mb-2"
            disabled={create.isPending}
            onClick={() => {
              create.mutate(
                { name: t('roles.newRoleName') },
                {
                  onSuccess: (created) => {
                    setSelected(created.id);
                  },
                },
              );
            }}
          >
            <Plus aria-hidden="true" />
            {t('roles.create')}
          </Button>
          {/* They are dragged to change who outranks whom. @everyone goes apart, at the very
              bottom: it is always the last and doesn't move. */}
          <Suspense
            fallback={
              <ul className="flex flex-col gap-0.5">
                {movable.map((r) => (
                  <li key={r.id}>{roleButton(r)}</li>
                ))}
              </ul>
            }
          >
            <SortableRoles
              roles={movable}
              editable={(r) => canTouchRole(server, me?.id, r)}
              renderRole={roleButton}
              onReorder={(items) => {
                if (items.length === 0) return;
                useGatewayStore.getState().onRolesReordered(server.id, items);
                reorder.mutate(items);
              }}
            />
          </Suspense>
          {everyone ? <div className="mt-px">{roleButton(everyone)}</div> : null}
        </div>

        {role ? (
          <RoleEditor
            // When switching role, or when the saved role arrives, the draft starts from scratch.
            key={`${role.id}:${role.permissions}:${role.name}:${String(role.color)}:${String(role.hoist)}:${String(role.mentionable)}`}
            server={server}
            role={role}
            onDeleted={() => {
              setSelected(null);
            }}
          />
        ) : null}
      </div>

      {roleMenu && menuRole ? (
        <MenuAtPoint
          x={roleMenu.x}
          y={roleMenu.y}
          label={tMenus('role.label', {
            name: menuRole.isEveryone ? '@everyone' : menuRole.name,
          })}
          onClose={() => {
            setRoleMenu(null);
          }}
        >
          <MenuItem
            onSelect={() => {
              copyWithNotice(
                copyableRoleId(menuRole, server.id),
                tMenus('common:notices.idCopied'),
              );
            }}
          >
            <IdCard aria-hidden="true" />
            {tMenus('role.copyId')}
          </MenuItem>
        </MenuAtPoint>
      ) : null}
    </Section>
  );
}

// --- Members ---

function MemberRow({
  server,
  member,
  onKick,
  onBan,
  onTransfer,
}: {
  readonly server: Server;
  readonly member: GuildMember;
  readonly onKick: (member: GuildMember) => void;
  readonly onBan: (member: GuildMember) => void;
  readonly onTransfer: (member: GuildMember) => void;
}) {
  const { t } = useTranslation('serverSettings');
  const me = useGatewayStore(selectUser);
  const assign = useAssignRole(server.id);
  const theirs = server.roles.filter((r) => member.roleIds.includes(r.id));
  const assignable = server.roles.filter(
    (r) =>
      !r.isEveryone &&
      r.applicationId === undefined &&
      !member.roleIds.includes(r.id) &&
      canTouchRole(server, me?.id, r),
  );
  const isOwner = server.ownerId === member.user.id;
  const isMe = me?.id === member.user.id;
  const canKick = !isOwner && !isMe && can(server.permissions, Permission.KICK_MEMBERS);
  const canBan = !isOwner && !isMe && can(server.permissions, Permission.BAN_MEMBERS);
  // Only the owner, to someone else with a registered account (the API decides it again).
  const canTransfer =
    server.ownerId === me?.id && !isMe && !member.user.isAnonymous && member.user.bot !== true;

  return (
    <li
      data-animates-images
      className="flex items-start gap-3 border-b border-line py-3 last:border-b-0"
    >
      <Avatar
        name={member.user.displayName}
        src={member.user.avatarUrl}
        accentColor={member.user.accentColor}
        size="lg"
      />
      <div className="flex min-w-0 flex-1 flex-col gap-1.5">
        <p className="truncate leading-tight">
          <span className="text-base font-semibold">
            {member.nickname ?? member.user.displayName}
          </span>{' '}
          {member.user.bot === true ? (
            <>
              <BotTag className="align-[1px]" verified={isVerifiedBot(member.user)} />{' '}
            </>
          ) : null}
          <span className="text-sm text-muted">{member.user.username}</span>
        </p>
        <ul className="flex flex-wrap items-center gap-1">
          {theirs.map((r) => (
            <li
              key={r.id}
              className="flex h-6 items-center gap-1.5 rounded-full bg-surface-raised pl-2 pr-1 text-sm ring-1 ring-inset ring-line"
            >
              <span
                aria-hidden="true"
                className="size-2 rounded-full"
                style={{ backgroundColor: r.color ? hex(r.color) : 'var(--text-muted)' }}
              />
              {r.name}
              {canTouchRole(server, me?.id, r) && r.applicationId === undefined ? (
                <button
                  type="button"
                  aria-label={t('members.removeRole', {
                    role: r.name,
                    name: member.user.displayName,
                  })}
                  onClick={() => {
                    assign.mutate({ userId: member.user.id, roleId: r.id, remove: true });
                  }}
                  className="flex size-4 items-center justify-center rounded-full text-muted hover:bg-surface-hover hover:text-primary"
                >
                  <X aria-hidden="true" className="size-3" />
                </button>
              ) : (
                <span className="w-1" />
              )}
            </li>
          ))}
          {assignable.length > 0 ? (
            <li>
              <Menu>
                <MenuTrigger asChild>
                  <button
                    type="button"
                    aria-label={t('members.giveRoleTo', { name: member.user.displayName })}
                    className="flex size-6 items-center justify-center rounded-full text-muted ring-1 ring-inset ring-line hover:bg-surface-hover hover:text-primary"
                  >
                    <Plus aria-hidden="true" className="size-3.5" />
                  </button>
                </MenuTrigger>
                <MenuContent align="start">
                  <MenuLabel>{t('members.addRole')}</MenuLabel>
                  {assignable.map((r) => (
                    <MenuItem
                      key={r.id}
                      onSelect={() => {
                        assign.mutate({ userId: member.user.id, roleId: r.id, remove: false });
                      }}
                    >
                      <span
                        aria-hidden="true"
                        className="size-3 rounded-full"
                        style={{ backgroundColor: r.color ? hex(r.color) : 'var(--text-muted)' }}
                      />
                      {r.name}
                    </MenuItem>
                  ))}
                </MenuContent>
              </Menu>
            </li>
          ) : null}
        </ul>
      </div>

      {canKick || canBan || canTransfer ? (
        <Menu>
          <MenuTrigger asChild>
            <IconButton
              tooltip={false}
              label={t('members.optionsFor', { name: member.user.displayName })}
              size="sm"
            >
              <MoreHorizontal aria-hidden="true" />
            </IconButton>
          </MenuTrigger>
          <MenuContent>
            {canTransfer ? (
              <MenuItem
                onSelect={() => {
                  onTransfer(member);
                }}
              >
                <Crown aria-hidden="true" />
                {t('members.transfer')}
              </MenuItem>
            ) : null}
            {canKick ? (
              <MenuItem
                danger
                onSelect={() => {
                  onKick(member);
                }}
              >
                <UserRoundX aria-hidden="true" />
                {t('members.kick')}
              </MenuItem>
            ) : null}
            {canBan ? (
              <MenuItem
                danger
                onSelect={() => {
                  onBan(member);
                }}
              >
                <Ban aria-hidden="true" />
                {t('members.ban')}
              </MenuItem>
            ) : null}
          </MenuContent>
        </Menu>
      ) : null}
    </li>
  );
}

function Members({ server }: { readonly server: Server }) {
  const { t } = useTranslation('serverSettings');
  const f = useFormatter();
  useLoadMembers(server.id);
  const members = useMembers(server.id);
  const cursor = useMembersCursor(server.id);
  const kick = useKick(server.id);
  const ban = useBan(server.id);
  const [search, setSearch] = useState('');
  const [toKick, setToKick] = useState<GuildMember | null>(null);
  const [toBan, setToBan] = useState<GuildMember | null>(null);
  const [toTransfer, setToTransfer] = useState<GuildMember | null>(null);

  const q = search.trim().toLowerCase();
  const list = Object.values(members)
    .filter(
      (m) =>
        q === '' ||
        (m.nickname ?? m.user.displayName).toLowerCase().includes(q) ||
        m.user.username.toLowerCase().includes(q),
    )
    .sort((a, b) => f.compare(a.nickname ?? a.user.displayName, b.nickname ?? b.user.displayName));

  return (
    <Section title={t('sections.members')}>
      <div className="flex flex-col gap-4">
        <Input
          type="search"
          value={search}
          placeholder={t('members.search', { count: server.memberCount })}
          aria-label={t('members.searchMembers')}
          onChange={(event) => {
            setSearch(event.target.value);
            // Whatever isn't loaded is requested: that way anyone can be found.
            if (event.target.value.trim() !== '') {
              void gateway.searchMembers(server.id, event.target.value.trim());
            }
          }}
        />
        <ul className="flex flex-col">
          {list.map((member) => (
            <MemberRow
              key={member.user.id}
              server={server}
              member={member}
              onKick={setToKick}
              onBan={setToBan}
              onTransfer={setToTransfer}
            />
          ))}
        </ul>
        {typeof cursor === 'string' && q === '' ? (
          <Button
            variant="secondary"
            className="self-center"
            onClick={() => {
              gateway.requestMembers({ guildId: server.id, after: cursor });
            }}
          >
            {t('status.loadMore')}
          </Button>
        ) : null}
      </div>

      <ConfirmDialog
        open={toKick !== null}
        onOpenChange={(open) => {
          if (!open) setToKick(null);
        }}
        title={t('members.kickUser', { name: toKick?.user.displayName ?? '' })}
        action={t('members.kick')}
        pending={kick.isPending}
        error={kick.isError ? t('members.hierarchyError') : null}
        onConfirm={() => {
          if (toKick)
            kick.mutate(toKick.user.id, {
              onSuccess: () => {
                setToKick(null);
              },
            });
        }}
      >
        <p>{t('members.kickText')}</p>
      </ConfirmDialog>
      <ConfirmDialog
        open={toBan !== null}
        onOpenChange={(open) => {
          if (!open) setToBan(null);
        }}
        title={t('members.banUser', { name: toBan?.user.displayName ?? '' })}
        action={t('members.ban')}
        pending={ban.isPending}
        error={ban.isError ? t('members.hierarchyError') : null}
        onConfirm={() => {
          if (toBan) {
            ban.mutate(
              { userId: toBan.user.id },
              {
                onSuccess: () => {
                  setToBan(null);
                },
              },
            );
          }
        }}
      >
        <p>{t('members.banText')}</p>
      </ConfirmDialog>
      <TransferOwnershipDialog
        server={server}
        target={
          toTransfer === null
            ? null
            : { user: toTransfer.user, name: toTransfer.nickname ?? toTransfer.user.displayName }
        }
        open={toTransfer !== null}
        onOpenChange={(open) => {
          if (!open) setToTransfer(null);
        }}
      />
    </Section>
  );
}

// --- Invites, bans and audit log ---

/** When something happened: the date and the time, in the language's format. */
const WHEN: Intl.DateTimeFormatOptions = { dateStyle: 'medium', timeStyle: 'short' };

/**
 * On top, the server's custom invite link (Tier 2); below, the regular invites that are
 * still alive.
 */
function Invites({
  server,
  onUpgrade,
}: {
  readonly server: Server;
  readonly onUpgrade?: (() => void) | undefined;
}) {
  const { t } = useTranslation(['serverSettings', 'common']);
  const f = useFormatter();
  const invites = useInvites(server.id, true);
  const revoke = useRevokeInvite(server.id);
  const members = useMembers(server.id);

  return (
    <Section title={t('sections.invites')}>
      <div className="mb-8 max-w-lg">
        <CustomInviteField server={server} onUpgrade={onUpgrade} />
      </div>
      <p className="pb-2 text-sm font-medium text-secondary">{t('invites.active')}</p>
      {invites.isPending ? (
        <p className="text-sm text-muted">{t('status.loading')}</p>
      ) : (invites.data ?? []).length === 0 ? (
        <p className="text-base text-secondary">{t('invites.empty')}</p>
      ) : (
        <ul className="flex flex-col">
          {(invites.data ?? []).map((inv) => {
            const channel = server.channels.find((c) => c.id === inv.channelId);
            const inviter = inv.inviterId === null ? null : members[inv.inviterId];
            const place = channel ? `#${channel.name}` : t('invites.deletedChannel');
            return (
              <li
                key={inv.code}
                className="flex items-center gap-4 border-b border-line py-3 last:border-b-0"
              >
                <span
                  data-private="invite"
                  data-hidden-label={t('common:streamer.inviteHidden')}
                  className="font-mono text-base"
                >
                  {inv.code}
                </span>
                <span className="min-w-0 flex-1 truncate text-sm text-muted">
                  {inviter
                    ? t('invites.placeAndAuthor', {
                        place,
                        author: inviter.user.displayName,
                      })
                    : place}
                </span>
                <span data-tabular className="text-sm text-secondary">
                  {t('invites.uses', {
                    count: inv.uses,
                    max: inv.maxUses === 0 ? '∞' : f.number(inv.maxUses),
                  })}
                </span>
                <span className="w-36 text-right text-sm text-muted">
                  {inv.expiresAt === null
                    ? t('invites.neverExpires')
                    : t('invites.until', { date: f.date(inv.expiresAt, WHEN) })}
                </span>
                <IconButton
                  label={t('invites.revoke', { code: inv.code })}
                  size="sm"
                  disabled={revoke.isPending}
                  onClick={() => {
                    revoke.mutate(inv.code);
                  }}
                >
                  <Trash2 aria-hidden="true" />
                </IconButton>
              </li>
            );
          })}
        </ul>
      )}
    </Section>
  );
}

function Bans({ server }: { readonly server: Server }) {
  const { t } = useTranslation('serverSettings');
  const f = useFormatter();
  const bans = useBans(server.id, true);
  const unban = useUnban(server.id);

  return (
    <Section title={t('sections.bans')}>
      {bans.isPending ? (
        <p className="text-sm text-muted">{t('status.loading')}</p>
      ) : (bans.data ?? []).length === 0 ? (
        <p className="text-base text-secondary">{t('bans.empty')}</p>
      ) : (
        <ul className="flex flex-col">
          {(bans.data ?? []).map((ban) => (
            <li
              key={ban.user.id}
              data-animates-images
              className="flex items-center gap-3 border-b border-line py-3 last:border-b-0"
            >
              <Avatar
                name={ban.user.displayName}
                src={ban.user.avatarUrl}
                accentColor={ban.user.accentColor}
              />
              <span className="min-w-0 flex-1 leading-tight">
                <span className="block truncate text-base font-medium">{ban.user.displayName}</span>
                <span className="block truncate text-sm text-muted">
                  {ban.reason ?? t('bans.noReason')} · {f.date(ban.createdAt, WHEN)}
                </span>
              </span>
              <Button
                variant="secondary"
                size="sm"
                disabled={unban.isPending}
                onClick={() => {
                  unban.mutate(ban.user.id);
                }}
              >
                {t('bans.remove')}
              </Button>
            </li>
          ))}
        </ul>
      )}
    </Section>
  );
}

/**
 * Each audit log action, with its sentence in `auditLog.actions.<key>`: the whole sentence
 * (who, what and to what), which each language orders its own way.
 */
const ACTIONS = {
  guild_update: 'guildUpdate',
  channel_create: 'channelCreate',
  channel_update: 'channelUpdate',
  channel_delete: 'channelDelete',
  overwrite_update: 'overwriteUpdate',
  role_create: 'roleCreate',
  role_update: 'roleUpdate',
  role_delete: 'roleDelete',
  member_role_update: 'memberRoleUpdate',
  member_kick: 'memberKick',
  member_ban: 'memberBan',
  member_unban: 'memberUnban',
  invite_create: 'inviteCreate',
  invite_delete: 'inviteDelete',
  emoji_create: 'emojiCreate',
  emoji_update: 'emojiUpdate',
  emoji_delete: 'emojiDelete',
  sticker_create: 'stickerCreate',
  sticker_update: 'stickerUpdate',
  sticker_delete: 'stickerDelete',
  member_timeout: 'memberTimeout',
  automod_rule_create: 'automodRuleCreate',
  automod_rule_update: 'automodRuleUpdate',
  automod_rule_delete: 'automodRuleDelete',
  automod_block: 'automodBlock',
  guild_import: 'guildImport',
  role_panel_create: 'rolePanelCreate',
  role_panel_update: 'rolePanelUpdate',
  role_panel_delete: 'rolePanelDelete',
  voice_channel_status_update: 'voiceChannelStatusUpdate',
  ticket_panel_create: 'ticketPanelCreate',
  ticket_panel_update: 'ticketPanelUpdate',
  ticket_panel_delete: 'ticketPanelDelete',
  ticket_open: 'ticketOpen',
  ticket_claim: 'ticketClaim',
  ticket_close: 'ticketClose',
  ticket_reopen: 'ticketReopen',
  ticket_delete: 'ticketDelete',
  ticket_member_add: 'ticketMemberAdd',
  ticket_member_remove: 'ticketMemberRemove',
  ticket_transfer: 'ticketTransfer',
  member_update: 'memberUpdate',
  // Raid protection (docs/02).
  guild_safety_update: 'guildSafetyUpdate',
  guild_joins_pause: 'guildJoinsPause',
  guild_joins_resume: 'guildJoinsResume',
  guild_raid_alert: 'guildRaidAlert',
  // Transferring the ownership (docs/02): to whom, in the target.
  guild_owner_transfer: 'guildOwnerTransfer',
  // Incoming webhooks (docs/02): the target is the webhook; its name goes in `changes`.
  webhook_create: 'webhookCreate',
  webhook_update: 'webhookUpdate',
  webhook_delete: 'webhookDelete',
  // Threads (docs/02): the target is the thread; its name goes in `changes.threadName`.
  thread_update: 'threadRename',
  thread_delete: 'threadDelete',
  // Bots (docs/02, 0.0.25): the target is the bot.
  bot_add: 'botAdd',
  bot_remove: 'botRemove',
} as const;

/**
 * The ones that aren't told by the action alone: removing a timeout is `member_timeout` to
 * null, and the one the AutoMod puts carries its rule in `changes.rule`. A nickname
 * (docs/02, nicknames) is told differently if it is one's own and if it was removed.
 */
type SentenceKey =
  | ActionKey
  | 'threadLock'
  | 'threadUnlock'
  | 'memberTimeoutRemove'
  | 'memberTimeoutAutomod'
  | 'memberRolePanelAdd'
  | 'memberRolePanelRemove'
  | 'voiceChannelStatusRemove'
  | 'automodBlockStatus'
  | 'ticketCloseOpenerLeft'
  | 'automodBlockNickname'
  | 'automodBlockNicknameSelf'
  | 'memberUpdateRemove'
  | 'memberUpdateSelf'
  | 'memberUpdateSelfRemove'
  | 'guildJoinsPauseIndefinite'
  | 'webhookToken'
  | 'automodBlockWebhook'
  | 'commandPermissionsUpdate'
  | 'commandPermissionsUpdateAll';

/** The new nickname of a `member_update` (`changes.nick.after`), or null if it was removed. */
function nicknameFromLog(changes: unknown): string | null {
  const after = (changes as { nick?: { after?: unknown } } | null)?.nick?.after;
  return typeof after === 'string' ? after : null;
}

/** A thread's name in its log entry (`changes.threadName`, docs/02, threads). */
function threadNameFromLog(changes: unknown, which: 'before' | 'after'): string {
  const diff = changes as { threadName?: { before?: unknown; after?: unknown } } | null;
  const value = diff?.threadName?.[which] ?? diff?.threadName?.before;
  return typeof value === 'string' ? value : '';
}

function sentenceKey(
  action: string,
  changes: unknown,
  /** Whether whoever did it is also who it was done to (their own nickname). */
  own: boolean,
): SentenceKey | undefined {
  const key = (ACTIONS as Partial<Record<string, ActionKey>>)[action];
  // Who can use a bot's commands (U8) goes as `guild_update` with `changes.commandPermissions`
  // (docs/02): the command, or none for all of them.
  if (key === 'guildUpdate') {
    const command = fromCommandPermissions(changes);
    if (command !== null)
      return command.command === null ? 'commandPermissionsUpdateAll' : 'commandPermissionsUpdate';
  }
  // A ticket that closed on its own because whoever opened it left the server (docs/02,
  // tickets) says so in `changes.ticket.after.reason`.
  if (key === 'ticketClose') {
    const diff = changes as { ticket?: { after?: { reason?: unknown } | null } } | null;
    return diff?.ticket?.after?.reason === 'opener_left' ? 'ticketCloseOpenerLeft' : key;
  }
  // Pausing "until they are resumed" takes `changes.until.after` to null (docs/02).
  if (key === 'guildJoinsPause') {
    const diff = changes as { until?: { after?: unknown } } | null;
    return typeof diff?.until?.after === 'string' ? key : 'guildJoinsPauseIndefinite';
  }
  if (key === 'memberUpdate') {
    const removed = nicknameFromLog(changes) === null;
    if (own) return removed ? 'memberUpdateSelfRemove' : 'memberUpdateSelf';
    return removed ? 'memberUpdateRemove' : key;
  }
  // What a role panel gives or takes carries the panel in `changes.panel` (docs/02).
  if (key === 'memberRoleUpdate') {
    const fromPanel = changes as { panel?: unknown; role?: { after?: unknown } } | null;
    if (fromPanel?.panel == null) return key;
    return fromPanel.role?.after == null ? 'memberRolePanelRemove' : 'memberRolePanelAdd';
  }
  // A voice channel's status (docs/05): removing it is setting it to null; and what the
  // AutoMod stops from a status carries the text in `status` and not in `message`.
  if (key === 'voiceChannelStatusUpdate') {
    const diff = changes as { status?: { after?: unknown } } | null;
    return diff?.status?.after == null ? 'voiceChannelStatusRemove' : key;
  }
  // Regenerating a webhook's URL is an edit with `changes.tokenRegenerated` (docs/02).
  // Locking or unlocking a thread is its update with `changes.locked` (docs/02, threads).
  if (key === 'threadRename') {
    const diff = changes as { locked?: { after?: unknown } } | null;
    if (diff?.locked?.after === true) return 'threadLock';
    if (diff?.locked?.after === false) return 'threadUnlock';
    return key;
  }
  if (key === 'webhookUpdate') {
    const diff = changes as { tokenRegenerated?: unknown } | null;
    return diff?.tokenRegenerated == null ? key : 'webhookToken';
  }
  if (key === 'automodBlock') {
    const diff = changes as { status?: unknown; nickname?: unknown; webhook?: unknown } | null;
    // A webhook's message: no actor, the webhook in `changes.webhook` (docs/02).
    if (diff?.webhook != null) return 'automodBlockWebhook';
    // A stopped nickname carries the text in `nickname` and who in the target (docs/02).
    if (diff?.nickname != null) return own ? 'automodBlockNicknameSelf' : 'automodBlockNickname';
    return diff?.status == null ? key : 'automodBlockStatus';
  }
  if (key !== 'memberTimeout') return key;
  const diff = changes as { until?: { after?: unknown }; rule?: unknown } | null;
  if (diff?.until?.after == null) return 'memberTimeoutRemove';
  return diff.rule == null ? key : 'memberTimeoutAutomod';
}

type ActionKey = (typeof ACTIONS)[keyof typeof ACTIONS];

/**
 * Who can use a bot's commands (U8; docs/02, `audit_logs`): the command it was about (`null`: all of
 * them) and the bot's name then. Read carefully, like the others: `null` if it isn't one.
 */
function fromCommandPermissions(
  changes: unknown,
): { command: { name: string; type: number } | null; applicationName: string } | null {
  const field = (value: unknown, key: string): unknown =>
    value !== null && typeof value === 'object' ? (value as Record<string, unknown>)[key] : null;
  const after = field(field(changes, 'commandPermissions'), 'after');
  if (after === null || typeof after !== 'object') return null;
  const command = field(after, 'command');
  const name = field(command, 'name');
  const type = field(command, 'type');
  const applicationName = field(after, 'applicationName');
  return {
    command: typeof name === 'string' ? { name, type: typeof type === 'number' ? type : 1 } : null,
    applicationName: typeof applicationName === 'string' ? applicationName : '',
  };
}

/**
 * The AutoMod's part that goes in `changes` (docs/02, AutoMod): the rule's name and, in a
 * block, the text that was stopped. It is read carefully: it is jsonb, and an old or odd
 * entry can't break the audit log.
 */
function fromAutomod(changes: unknown): { rule: string; text: string | null } {
  const field = (value: unknown, key: string): unknown =>
    value !== null && typeof value === 'object' ? (value as Record<string, unknown>)[key] : null;
  const rule = field(changes, 'rule');
  const name = field(field(rule, 'after'), 'name') ?? field(field(rule, 'before'), 'name');
  // What was stopped: a message, a voice channel's status (`estado`, docs/05) or a nickname.
  const stopped =
    field(changes, 'message') ?? field(changes, 'status') ?? field(changes, 'nickname');
  const text = field(field(stopped, 'after'), 'content');
  return {
    rule: typeof name === 'string' ? name : '',
    text: typeof text === 'string' && text !== '' ? text : null,
  };
}

/**
 * A role panel's part that goes in `changes`: its title (when publishing, editing or deleting
 * it) and the role it gave or took. Read carefully, like the AutoMod's.
 */
function fromPanel(changes: unknown): { title: string; roleId: string | null } {
  const field = (value: unknown, key: string): unknown =>
    value !== null && typeof value === 'object' ? (value as Record<string, unknown>)[key] : null;
  const panel = field(changes, 'panel');
  const title = field(field(panel, 'after'), 'title') ?? field(field(panel, 'before'), 'title');
  const role = field(changes, 'role');
  const roleId = field(role, 'after') ?? field(role, 'before');
  return {
    title: typeof title === 'string' ? title : '',
    roleId: typeof roleId === 'string' ? roleId : null,
  };
}

/**
 * A ticket's part that goes in `changes` (docs/02, tickets): its number (it is named by it
 * if its channel is gone) and who was added or removed. With the same care.
 */
function fromTicket(changes: unknown): { channel: string | null; userId: string | null } {
  const field = (value: unknown, key: string): unknown =>
    value !== null && typeof value === 'object' ? (value as Record<string, unknown>)[key] : null;
  const ticket = field(changes, 'ticket');
  const number =
    field(field(ticket, 'after'), 'number') ?? field(field(ticket, 'before'), 'number');
  const userId = field(field(ticket, 'after'), 'userId');
  return {
    channel: typeof number === 'number' ? `#${ticketChannelName(number)}` : null,
    userId: typeof userId === 'string' ? userId : null,
  };
}

/**
 * Raid protection's part that goes in `changes` (docs/02): until when joins were paused and,
 * from the alert, how many people joined and in how long. With the same care.
 */
function fromRaidProtection(changes: unknown): {
  until: string | null;
  joins: number | null;
  window: number | null;
} {
  const field = (value: unknown, key: string): unknown =>
    value !== null && typeof value === 'object' ? (value as Record<string, unknown>)[key] : null;
  const after = (key: string): unknown => field(field(changes, key), 'after');
  const until = after('until');
  const joins = after('joins');
  const windowSeconds = after('window');
  return {
    until: typeof until === 'string' ? until : null,
    joins: typeof joins === 'number' ? joins : null,
    window: typeof windowSeconds === 'number' ? windowSeconds : null,
  };
}

/**
 * What changed in the server's safety settings, under the sentence and quiet: "Verification
 * level: Verified email · Account age to join: 1 hour · Raid alert: off".
 */
function SafetyLogDetails({ changes }: { readonly changes: unknown }) {
  const { t } = useTranslation('serverSettings');
  const f = useFormatter();
  const field = (value: unknown, key: string): unknown =>
    value !== null && typeof value === 'object' ? (value as Record<string, unknown>)[key] : null;
  const after = (key: string): unknown => field(field(changes, key), 'after');

  const parts: string[] = [];
  const level = verificationLevelSchema.safeParse(after('verificationLevel'));
  if (level.success) {
    parts.push(
      t('auditLog.safety.level', {
        level: t(`safety.level.options.${level.data}.title`),
      }),
    );
  }
  const minAge = after('minAccountAgeSeconds');
  if (typeof minAge === 'number') {
    parts.push(
      t('auditLog.safety.accountAge', {
        accountAge: minAge === 0 ? t('safety.accountAge.noMinimum') : f.duration(minAge),
      }),
    );
  }
  const raidAlerts = after('raidAlerts');
  if (typeof raidAlerts === 'boolean') {
    parts.push(raidAlerts ? t('auditLog.safety.alertOn') : t('auditLog.safety.alertOff'));
  }
  if (parts.length === 0) return null;
  return <p className="truncate text-sm text-muted">{parts.join(' · ')}</p>;
}

/**
 * An incoming webhook's part that goes in `changes` (docs/02): its name (when creating,
 * renaming or deleting it, or the AutoMod's `webhook`) and its channel (when creating or moving
 * it). With the same care as the others.
 */
function fromWebhook(changes: unknown): { name: string | null; channelId: string | null } {
  const field = (value: unknown, key: string): unknown =>
    value !== null && typeof value === 'object' ? (value as Record<string, unknown>)[key] : null;
  const name =
    field(field(changes, 'name'), 'after') ??
    field(field(changes, 'name'), 'before') ??
    field(field(field(changes, 'webhook'), 'after'), 'name');
  const channelId = field(field(changes, 'channelId'), 'after');
  return {
    name: typeof name === 'string' ? name : null,
    channelId: typeof channelId === 'string' ? channelId : null,
  };
}

/** What changed in a webhook, under the sentence and quiet: "Moved to #deploys · New avatar". */
function WebhookLogDetails({
  changes,
  channelName,
}: {
  readonly changes: unknown;
  readonly channelName: (id: string) => string;
}) {
  const { t } = useTranslation('serverSettings');
  const field = (value: unknown, key: string): unknown =>
    value !== null && typeof value === 'object' ? (value as Record<string, unknown>)[key] : null;
  const change = (key: string) => field(changes, key);

  const parts: string[] = [];
  const name = change('name');
  const before = field(name, 'before');
  const after = field(name, 'after');
  if (typeof before === 'string' && typeof after === 'string') {
    parts.push(t('auditLog.webhook.renamed', { before, after }));
  }
  const movedTo = field(change('channelId'), 'after');
  if (typeof movedTo === 'string') {
    parts.push(
      t('auditLog.webhook.moved', { channel: channelName(movedTo) || t('auditLog.unknown') }),
    );
  }
  const everyone = field(change('canMentionEveryone'), 'after');
  if (typeof everyone === 'boolean') {
    parts.push(everyone ? t('auditLog.webhook.everyoneOn') : t('auditLog.webhook.everyoneOff'));
  }
  const avatar = field(change('avatar'), 'after');
  if (typeof avatar === 'boolean') {
    parts.push(avatar ? t('auditLog.webhook.avatarSet') : t('auditLog.webhook.avatarRemoved'));
  }
  if (parts.length === 0) return null;
  return <p className="truncate text-sm text-muted">{parts.join(' · ')}</p>;
}

/** The actions whose sentence names whom or what ("kicked …", "created the channel …"). */
const WITH_TARGET = new Set<SentenceKey>([
  'channelCreate',
  'channelUpdate',
  'overwriteUpdate',
  'roleCreate',
  'roleUpdate',
  'memberRoleUpdate',
  'memberKick',
  'memberBan',
  'memberUnban',
  'memberTimeout',
  'voiceChannelStatusUpdate',
  'memberUpdate',
  'botAdd',
  'botRemove',
  'commandPermissionsUpdate',
  'commandPermissionsUpdateAll',
]);

/** The new status set on a voice channel, under the sentence and quiet. */
function VoiceStatusLogDetails({ changes }: { readonly changes: unknown }) {
  const after = (changes as { status?: { after?: unknown } } | null)?.status?.after;
  if (typeof after !== 'string') return null;
  return (
    <p className="truncate text-sm text-muted" title={after}>
      <VoiceStatusText text={after} />
    </p>
  );
}

/**
 * Integrations: the bots first (docs/12, 1.4: who manages a server sees them and removes them
 * with one click), then the webhooks, each under its own heading. A bot's Commands (U8) take the
 * section's place, with their back arrow, like the AutoMod's editor. `manager`: the bots are
 * shown (`MANAGE_GUILD`, where bots are on).
 */
function Integrations({ server, manager }: { readonly server: Server; readonly manager: boolean }) {
  const { t } = useTranslation('serverSettings');
  const [commandsOf, setCommandsOf] = useState<GuildBot | null>(null);
  if (manager && commandsOf !== null) {
    return (
      <GuildBotCommands
        server={server}
        bot={commandsOf}
        onBack={() => {
          setCommandsOf(null);
        }}
      />
    );
  }
  return (
    <div className="flex flex-col gap-10">
      <h3 className="-mb-6 text-2xl font-semibold">{t('sections.integrations')}</h3>
      {manager ? <GuildBots server={server} onOpenCommands={setCommandsOf} /> : null}
      {managesSomeWebhooks(server) ? <WebhookSettings server={server} subsection /> : null}
    </div>
  );
}

function AuditLog({ server }: { readonly server: Server }) {
  const { t } = useTranslation('serverSettings');
  const f = useFormatter();
  const log = useAuditLog(server.id, true);
  const members = useMembers(server.id);
  const entries = (log.data?.pages ?? []).flat();
  // An edited webhook whose entry doesn't carry its name is named by the list, if the viewer
  // can see it (the API only gives the ones they manage).
  const withWebhooks = entries.some((entry) => entry.action.startsWith('webhook_'));
  const webhooks = useGuildWebhooks(server.id, withWebhooks && managesSomeWebhooks(server));
  const webhookName = (id: string | null, changes: unknown): string =>
    fromWebhook(changes).name ??
    webhooks.data?.find((webhook) => webhook.id === id)?.name ??
    t('auditLog.unknown');

  /** What it refers to: a channel, a role or a person, if known. */
  const target = (id: string | null): string => {
    if (id === null) return '';
    const channel = server.channels.find((c) => c.id === id);
    if (channel) return channel.type === 'category' ? channel.name : `#${channel.name}`;
    const role = server.roles.find((r) => r.id === id);
    if (role) return `@${role.name}`;
    const emoji = server.emojis.find((e) => e.id === id);
    if (emoji) return `:${emoji.name}:`;
    const sticker = server.stickers.find((s) => s.id === id);
    if (sticker) return sticker.name;
    const member = members[id];
    if (member) return member.user.displayName;
    return '';
  };

  return (
    <Section title={t('sections.auditLog')}>
      {log.isPending ? (
        <p className="text-sm text-muted">{t('status.loading')}</p>
      ) : entries.length === 0 ? (
        <p className="text-base text-secondary">{t('auditLog.empty')}</p>
      ) : (
        <ul className="flex flex-col">
          {entries.map((entry) => {
            const key = sentenceKey(
              entry.action,
              entry.changes,
              entry.actor !== null && entry.actor.id === entry.targetId,
            );
            const automod = fromAutomod(entry.changes);
            const panel = fromPanel(entry.changes);
            const ticket = fromTicket(entry.changes);
            const protection = fromRaidProtection(entry.changes);
            const webhook = fromWebhook(entry.changes);
            const commandPermissions = fromCommandPermissions(entry.changes);
            return (
              <li
                key={entry.id}
                data-animates-images
                className="flex items-center gap-3 border-b border-line py-3 last:border-b-0"
              >
                {entry.actor ? (
                  <Avatar
                    name={entry.actor.displayName}
                    src={entry.actor.avatarUrl}
                    accentColor={entry.actor.accentColor}
                  />
                ) : key === 'automodBlockWebhook' ? (
                  // A webhook's message has no actor: the webhook's face (its initial).
                  <Avatar name={webhookName(null, entry.changes)} />
                ) : key === 'guildRaidAlert' ? (
                  // The alert is raised by the system: its shield, not a "?" for someone who isn't there.
                  <span
                    data-still-icons
                    className="flex size-8 shrink-0 items-center justify-center rounded-full bg-surface-raised text-warning"
                  >
                    <ShieldAlert aria-hidden="true" className="size-4" />
                  </span>
                ) : (
                  <Avatar name="?" />
                )}
                <div className="min-w-0 flex-1">
                  <p className="text-base">
                    <SafeTrans
                      t={t}
                      i18nKey={
                        key === undefined
                          ? 'auditLog.actions.other'
                          : (`auditLog.actions.${key}` as const)
                      }
                      values={{
                        actor: entry.actor?.displayName ?? t('auditLog.someone'),
                        action: entry.action,
                        webhook:
                          key === 'webhookCreate' ||
                          key === 'webhookUpdate' ||
                          key === 'webhookToken' ||
                          key === 'webhookDelete' ||
                          key === 'automodBlockWebhook'
                            ? webhookName(
                                key === 'automodBlockWebhook' ? null : entry.targetId,
                                entry.changes,
                              )
                            : '',
                        rule: automod.rule || panel.title,
                        // A bot's command (U8): `/dado`, or a user or message command by its name.
                        command:
                          commandPermissions?.command == null
                            ? ''
                            : commandPermissions.command.type === 1
                              ? `/${commandPermissions.command.name}`
                              : commandPermissions.command.name,
                        // A thread's entry (docs/02, threads): its name then, and before a rename.
                        thread: threadNameFromLog(entry.changes, 'after'),
                        before: threadNameFromLog(entry.changes, 'before'),
                        nickname: nicknameFromLog(entry.changes) ?? '',
                        // Joins pause and the raid alert (docs/02).
                        until:
                          protection.until === null
                            ? ''
                            : f.date(protection.until, {
                                dateStyle: 'medium',
                                timeStyle: 'short',
                              }),
                        joins: protection.joins ?? 0,
                        window: f.duration(protection.window ?? 60),
                        role:
                          panel.roleId === null
                            ? ''
                            : target(panel.roleId) || t('auditLog.unknown'),
                        // If what was touched no longer exists (a deleted channel, someone who
                        // left), the sentences that name it would be left lame: it is said so.
                        // Who was added to or removed from a ticket, or had it passed to them.
                        person:
                          ticket.userId === null
                            ? ''
                            : target(ticket.userId) || t('auditLog.unknown'),
                        target:
                          // A webhook's entry targets the webhook: the channel it was created
                          // in is in `changes`.
                          key === 'webhookCreate'
                            ? target(webhook.channelId) || t('auditLog.unknown')
                            : target(entry.targetId) ||
                              // A bot that left is named as it was then (U8's entries).
                              (commandPermissions?.applicationName ?? '') ||
                              // A deleted ticket is named by its number, like its channel.
                              (ticket.channel ??
                                (key !== undefined &&
                                (key === 'memberTimeoutRemove' ||
                                  key === 'memberTimeoutAutomod' ||
                                  key === 'voiceChannelStatusRemove' ||
                                  key === 'automodBlockStatus' ||
                                  key === 'automodBlockNickname' ||
                                  key === 'memberUpdateRemove' ||
                                  (key !== 'memberRolePanelAdd' &&
                                    key !== 'memberRolePanelRemove' &&
                                    key !== 'ticketCloseOpenerLeft' &&
                                    WITH_TARGET.has(key)))
                                  ? t('auditLog.unknown')
                                  : '')),
                      }}
                      components={{
                        actor: <span className="font-semibold" />,
                        action: <span className="text-secondary" />,
                        target: <span className="font-medium" />,
                        rule: <span className="font-medium" />,
                        role: <span className="font-medium" />,
                        person: <span className="font-medium" />,
                        nickname: <span className="font-medium" />,
                        until: <span className="font-medium" />,
                        webhook: <span className="font-medium" />,
                        thread: <span className="font-medium" />,
                        command: <span className="font-medium" />,
                      }}
                    />
                  </p>
                  {key === 'guildSafetyUpdate' ? (
                    <SafetyLogDetails changes={entry.changes} />
                  ) : null}
                  {(key === 'automodBlock' ||
                    key === 'automodBlockStatus' ||
                    key === 'automodBlockNickname' ||
                    key === 'automodBlockNicknameSelf') &&
                  automod.text !== null ? (
                    <p className="truncate text-sm text-muted" title={automod.text}>
                      {automod.text}
                    </p>
                  ) : null}
                  {key === 'voiceChannelStatusUpdate' ? (
                    <VoiceStatusLogDetails changes={entry.changes} />
                  ) : null}
                  {key === 'webhookUpdate' ? (
                    <WebhookLogDetails changes={entry.changes} channelName={target} />
                  ) : null}
                  {key === 'automodBlockWebhook' && automod.text !== null ? (
                    <p className="truncate text-sm text-muted" title={automod.text}>
                      {automod.text}
                    </p>
                  ) : null}
                </div>
                <time dateTime={entry.createdAt} className="shrink-0 text-sm text-muted">
                  {f.date(entry.createdAt, WHEN)}
                </time>
              </li>
            );
          })}
        </ul>
      )}
      {log.hasNextPage ? (
        <Button
          variant="secondary"
          className="mt-4 self-center"
          disabled={log.isFetchingNextPage}
          onClick={() => {
            void log.fetchNextPage();
          }}
        >
          {t('status.loadMore')}
        </Button>
      ) : null}
    </Section>
  );
}

// --- The dialog ---

/**
 * A server's settings: each section only appears if you have permission to use it. A menu
 * full of sections that say "you can't" is noise.
 */
export function ServerSettingsDialog({
  server,
  open,
  onOpenChange,
  onUpgrade,
}: {
  readonly server: Server;
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
  /**
   * What you don't have without a tier (the banner, the custom invite link) leads here: it
   * swaps this dialog for the upgrade one.
   */
  readonly onUpgrade?: (() => void) | undefined;
}) {
  const { t } = useTranslation(['serverSettings', 'common']);
  const { t: tDiscovery } = useTranslation('discovery');
  const navigate = useNavigate();
  const p = (permission: bigint) => can(server.permissions, permission);
  // Optional in a self-hosted install (docs/14).
  const discoveryOn = useDiscoveryOn();
  const botsOn = useBotsOn();

  const sections = [
    p(Permission.MANAGE_GUILD) && {
      value: 'overview',
      name: t('sections.overview'),
      Icon: SlidersHorizontal,
    },
    p(Permission.MANAGE_GUILD_EXPRESSIONS) && {
      value: 'emojis',
      name: t('sections.emojis'),
      Icon: Smile,
    },
    // Next to the emojis and with their same permission (docs/04).
    p(Permission.MANAGE_GUILD_EXPRESSIONS) && {
      value: 'stickers',
      name: t('sections.stickers'),
      Icon: Sticker,
    },
    p(Permission.MANAGE_ROLES) && { value: 'roles', name: t('sections.roles'), Icon: Shield },
    // Next to Roles and with its same permission: a panel hands out roles (docs/02).
    p(Permission.MANAGE_ROLES) && {
      value: 'role-panels',
      name: t('sections.rolePanels'),
      Icon: ListChecks,
    },
    // Beside the role panels, with the manage server permission (docs/04).
    p(Permission.MANAGE_GUILD) && {
      value: 'tickets',
      name: t('sections.tickets'),
      Icon: Ticket,
    },
    (p(Permission.MANAGE_ROLES) || p(Permission.KICK_MEMBERS) || p(Permission.BAN_MEMBERS)) && {
      value: 'members',
      name: t('sections.members'),
      Icon: Users,
    },
    p(Permission.MANAGE_GUILD) && {
      value: 'automod',
      name: t('sections.automod'),
      Icon: ShieldAlert,
    },
    // Next to the AutoMod, with its same permission: raid protection (docs/02).
    p(Permission.MANAGE_GUILD) && {
      value: 'safety',
      name: t('sections.safety'),
      Icon: ShieldCheck,
    },
    p(Permission.MANAGE_GUILD) &&
      discoveryOn && {
        value: 'discovery',
        name: tDiscovery('settings.section'),
        Icon: Compass,
      },
    // Incoming webhooks (docs/02): whoever manages them in some channel; each one sees only
    // those channels' (the API filters them).
    // Since 0.0.25, also its bots, for whoever manages the server (docs/12, 11.4), where there
    // are bots (0.0.31: a self install has them off unless its operator turns them on).
    (managesSomeWebhooks(server) || (botsOn && p(Permission.MANAGE_GUILD))) && {
      value: 'integrations',
      name: t('sections.integrations'),
      Icon: Webhook,
    },
    p(Permission.MANAGE_GUILD) && {
      value: 'invites',
      name: t('sections.invites'),
      Icon: Link2,
    },
    p(Permission.BAN_MEMBERS) && { value: 'bans', name: t('sections.bans'), Icon: Ban },
    p(Permission.VIEW_AUDIT_LOG) && {
      value: 'audit-log',
      name: t('sections.auditLog'),
      Icon: ScrollText,
    },
  ].filter((s) => s !== false);
  // Without anything left to manage (the owner who just transferred it and has no roles, or
  // whoever lost theirs while it was open), there's no dialog: an empty one says nothing.
  if (sections.length === 0) return null;

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent bare size="xl" className="h-[min(720px,90dvh)]">
        <Tabs
          defaultValue={sections[0]?.value ?? 'overview'}
          orientation="vertical"
          className="flex min-h-0 flex-1"
        >
          <nav className="flex w-56 shrink-0 flex-col gap-4 border-r border-line bg-surface-raised p-3 max-sm:w-auto">
            <div className="px-3 pt-2 max-sm:sr-only">
              <p className="text-xs font-medium text-muted">{t('sections.serverSettings')}</p>
              <DialogTitle className="truncate text-lg font-semibold">{server.name}</DialogTitle>
            </div>
            <TabsList aria-label={t('sections.name')}>
              {sections.map(({ value, name, Icon }) => (
                <TabsTrigger key={value} value={value}>
                  <Icon aria-hidden="true" />
                  <span className="max-sm:sr-only">{name}</span>
                </TabsTrigger>
              ))}
            </TabsList>
          </nav>

          <div className="relative flex min-w-0 flex-1 flex-col overflow-y-auto py-7 pl-8 pr-16">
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
              <Overview
                server={server}
                onUpgrade={onUpgrade}
                onDeleted={() => {
                  onOpenChange(false);
                  void navigate({ to: '/messages' });
                }}
              />
            </TabsContent>
            <TabsContent value="emojis">
              <EmojiSettings server={server} onUpgrade={onUpgrade} />
            </TabsContent>
            <TabsContent value="stickers">
              <StickerSettings server={server} onUpgrade={onUpgrade} />
            </TabsContent>
            <TabsContent value="roles" className="flex-1">
              <Roles server={server} />
            </TabsContent>
            <TabsContent value="role-panels">
              <RolePanelSettings server={server} />
            </TabsContent>
            <TabsContent value="tickets">
              <TicketSettings server={server} onUpgrade={onUpgrade} />
            </TabsContent>
            <TabsContent value="members">
              <Members server={server} />
            </TabsContent>
            <TabsContent value="automod">
              <AutomodSettings server={server} />
            </TabsContent>
            <TabsContent value="safety">
              <ServerSafetySettings server={server} />
            </TabsContent>
            {discoveryOn ? (
              <TabsContent value="discovery">
                <ServerDiscoverySettings server={server} />
              </TabsContent>
            ) : null}
            <TabsContent value="integrations">
              {/* The bots first (docs/12, 1.4: who manages a server sees them and removes them
                  with one click), then the webhooks, each under its own heading. */}
              <Integrations server={server} manager={botsOn && p(Permission.MANAGE_GUILD)} />
            </TabsContent>
            <TabsContent value="invites">
              <Invites server={server} onUpgrade={onUpgrade} />
            </TabsContent>
            <TabsContent value="bans">
              <Bans server={server} />
            </TabsContent>
            <TabsContent value="audit-log">
              <AuditLog server={server} />
            </TabsContent>
          </div>
        </Tabs>
      </DialogContent>
    </Dialog>
  );
}
