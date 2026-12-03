import {
  ErrorCode,
  GUILD_NAME_MAX_LENGTH,
  templateBlocks,
  discordTemplateCode,
  isLanguage,
  type ServerTemplate,
} from '@klang/shared';
import { Button, Dialog, DialogContent, IconButton, TextField, cn } from '@klang/ui';
import { ArrowLeft, Check, Users, X, type Icon } from '@klang/ui/icons';
import { Link, useNavigate } from '@tanstack/react-router';
import { BookOpen, Hash, ImagePlus, Megaphone, Volume2 } from 'lucide-react';
import { useEffect, useRef, useState, type CSSProperties, type SyntheticEvent } from 'react';
import { useTranslation } from 'react-i18next';

import { ApiRequestError } from '../lib/api.js';
import { uploadServerIcon } from '../lib/avatar.js';
import { selectUser, useGatewayStore } from '../lib/gateway-store.js';
import {
  useCreateServer,
  useDiscordImport,
  useJoinServer,
  useServerErrorMessages,
  useDiscordTemplatePreview,
} from '../lib/servers.js';

import { DiscordImportEntry, TemplateLinkForm, DiscordImportPreview } from './discord-import.js';
import { ImageCropper } from './image-cropper.js';

/** An invite's code, whether it's pasted as a code or as a whole link. */
export function inviteCodeOf(text: string): string {
  const trimmed = text.trim().replace(/\/+$/, '');
  return trimmed.split('/').at(-1) ?? trimmed;
}

/**
 * Each one's title and text, in `createServer.templates.<key>` (`servers`). The value is what
 * the API receives (`ServerTemplate`), so the key is mapped explicitly.
 */
const TEMPLATES: readonly {
  readonly value: ServerTemplate;
  readonly key: 'blank' | 'friends' | 'study' | 'community';
  readonly Icon: Icon;
}[] = [
  { value: 'scratch', key: 'blank', Icon: Hash },
  { value: 'friends', key: 'friends', Icon: Users },
  { value: 'study', key: 'study', Icon: BookOpen },
  { value: 'community', key: 'community', Icon: Megaphone },
];

const ICON_FORMATS = 'image/png,image/jpeg,image/webp,image/gif';

type View = 'create' | 'crop' | 'join' | 'discord' | 'discordPreview';

/** The failures when reading the template already say in their text what happened and what to do. */
const DISCORD_FAILURES = new Set<number>([
  ErrorCode.UNKNOWN_DISCORD_TEMPLATE,
  ErrorCode.DISCORD_UNAVAILABLE,
  ErrorCode.INVALID_DISCORD_TEMPLATE,
]);

/**
 * The channels it's born with, as they'll look in the list: in the app's language, which is
 * the one they're created in (`useCreateServer` sends it).
 */
function TemplateChannels({ template }: { readonly template: ServerTemplate }) {
  const { t, i18n } = useTranslation('servers');
  // Like `activeLanguage`: `resolvedLanguage` isn't there yet while the language loads separately.
  const current = i18n.resolvedLanguage ?? i18n.language;
  const language = isLanguage(current) ? current : null;
  const channels = templateBlocks(template, language).flatMap((block) => block.channels);
  return (
    <div className="flex flex-col gap-2">
      <p className="text-xs font-medium text-muted">{t('createServer.comesWith')}</p>
      {/* `key`: when changing template the channels come in again, not changing in jumps.
          Always two rows tall: so the dialog doesn't grow and shrink when choosing. */}
      <ul
        key={template}
        className="flex min-h-[62px] flex-wrap content-start gap-1.5"
        aria-label={t('createServer.channelsCreated')}
      >
        {channels.map((channel, index) => (
          <li
            key={`${channel.type}-${channel.name}`}
            className="flex h-7 animate-[pop-in_160ms_var(--ease-out)_both] items-center gap-1.5 rounded-ui bg-surface-ground px-2 text-sm text-secondary ring-1 ring-inset ring-line"
            style={{ animationDelay: `${String(Math.min(index, 9) * 25)}ms` }}
          >
            {channel.type === 'text' ? (
              <Hash aria-hidden="true" className="size-3.5 text-muted" />
            ) : (
              <Volume2 aria-hidden="true" className="size-3.5 text-muted" />
            )}
            {channel.name}
          </li>
        ))}
      </ul>
    </div>
  );
}

/**
 * The icon's slot: empty it invites you to upload one, full it shows how it looks (with the
 * same shape it'll have in the rail) and lets you change or remove it.
 */
function IconSlot({
  preview,
  onPick,
  onRemove,
}: {
  readonly preview: string | null;
  readonly onPick: () => void;
  readonly onRemove: () => void;
}) {
  const { t } = useTranslation('servers');
  return (
    <div className="relative shrink-0">
      <button
        type="button"
        onClick={onPick}
        aria-label={preview ? t('createServer.icon.change') : t('createServer.icon.upload')}
        className={cn(
          'group/icon relative flex size-20 flex-col items-center justify-center gap-1 overflow-hidden rounded-[22px] outline-none',
          'transition-[background-color,color,transform] duration-150 ease-out active:scale-[0.97]',
          'focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent-hover',
          preview
            ? 'shadow-raised'
            : 'bg-surface-ground text-muted ring-1 ring-inset ring-line hover:bg-surface-raised hover:text-primary',
        )}
      >
        {preview ? (
          <>
            <img
              src={preview}
              alt=""
              className="size-full animate-[fade-in_200ms_var(--ease-out)] object-cover"
            />
            <span className="absolute inset-0 flex items-center justify-center bg-black/50 text-xs font-medium text-white opacity-0 transition-opacity duration-150 ease-out group-hover/icon:opacity-100 group-focus-visible/icon:opacity-100">
              {t('createServer.icon.changeShort')}
            </span>
          </>
        ) : (
          <>
            <ImagePlus aria-hidden="true" className="size-5" />
            <span className="text-xs font-medium">{t('createServer.icon.icon')}</span>
          </>
        )}
      </button>
      {preview ? (
        <IconButton
          tooltip={false}
          label={t('createServer.icon.remove')}
          size="sm"
          onClick={onRemove}
          className="absolute -right-2 -top-2 size-6 animate-[pop-in_160ms_var(--ease-out)] rounded-full bg-surface-overlay shadow-overlay [&_svg]:size-3.5"
        >
          <X aria-hidden="true" />
        </IconButton>
      ) : null}
    </div>
  );
}

/**
 * Creating a server or joining one: the two ways of having one, in the same dialog.
 *
 * It's created in one step: the name comes filled in ("Ana's server"), so opening and
 * pressing Enter already creates one. The icon and the template are optional and in sight for
 * whoever wants them; on choosing an image, the dialog switches to cropping it and comes back.
 * Joining with an invite is another view of the same dialog, not another place.
 *
 * Creating requires a registered account (docs/00). It isn't hidden from anonymous users:
 * they're told why they can't and how to be able to, which is what turns a "no" into a step.
 */
export function CreateServerDialog({
  open,
  onOpenChange,
}: {
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
}) {
  const { t } = useTranslation('servers');
  const { whyCreateFailed: whyCantCreate, whyJoinFailed: whyCantJoin } = useServerErrorMessages();
  const me = useGatewayStore(selectUser);
  const create = useCreateServer();
  const join = useJoinServer();
  const discordPreview = useDiscordTemplatePreview();
  const importServer = useDiscordImport();
  const navigate = useNavigate();
  const picker = useRef<HTMLInputElement>(null);

  const [view, setView] = useState<View>('create');
  const [backwards, setBackwards] = useState(false);
  // `null` is "the default one": it's computed on render, so it works even if the name
  // arrives after opening.
  const [name, setName] = useState<string | null>(null);
  const [template, setTemplate] = useState<ServerTemplate>('scratch');
  const [toCrop, setToCrop] = useState<File | null>(null);
  const [icon, setIcon] = useState<{ readonly file: File; readonly url: string } | null>(null);
  const [imageError, setImageError] = useState<string | null>(null);
  const [code, setCode] = useState('');
  const [link, setLink] = useState('');
  const [badLink, setBadLink] = useState(false);
  // `null` is "the Discord server's", like the default name above.
  const [importedName, setImportedName] = useState<string | null>(null);

  const defaultName = (
    me
      ? t('createServer.defaultName', { name: me.displayName })
      : t('createServer.defaultNameAnonymous')
  ).slice(0, GUILD_NAME_MAX_LENGTH);
  const value = name ?? defaultName;

  // The icon's preview is an object URL: it's released when it changes or on leaving.
  const iconUrl = icon?.url;
  useEffect(
    () => () => {
      if (iconUrl) URL.revokeObjectURL(iconUrl);
    },
    [iconUrl],
  );

  const go = (target: View, back = false): void => {
    setBackwards(back);
    setView(target);
  };

  const reset = (): void => {
    setView('create');
    setName(null);
    setTemplate('scratch');
    setToCrop(null);
    setIcon(null);
    setImageError(null);
    setCode('');
    setLink('');
    setBadLink(false);
    setImportedName(null);
    create.reset();
    join.reset();
    discordPreview.reset();
    importServer.reset();
  };

  const change = (next: boolean): void => {
    if (!next) reset();
    onOpenChange(next);
  };

  const closeAndGo = (guildId: string): void => {
    change(false);
    void navigate({ to: '/servers/$guildId', params: { guildId } });
  };

  const onPickImage = (file: File | undefined): void => {
    if (!file) return;
    if (!ICON_FORMATS.split(',').includes(file.type)) {
      setImageError(t('createServer.icon.invalid'));
      return;
    }
    setImageError(null);
    setToCrop(file);
    go('crop');
  };

  const onCreate = (event: SyntheticEvent): void => {
    event.preventDefault();
    const trimmedName = value.trim();
    if (trimmedName.length < 2 || create.isPending) return;
    const upload = icon?.file;
    create
      .mutateAsync({ name: trimmedName, template })
      .then((server) => {
        // You go in right away and the icon uploads behind: it reaches everyone with
        // GUILD_UPDATE. Waiting for it here would make creating a server with an icon feel
        // slower than without.
        if (upload) void uploadServerIcon(server.id, upload).catch(() => undefined);
        closeAndGo(server.id);
      })
      .catch(() => {
        // The form renders the error (create.error).
      });
  };

  const onJoin = (event: SyntheticEvent): void => {
    event.preventDefault();
    if (code.trim() === '' || join.isPending) return;
    join
      .mutateAsync(inviteCodeOf(code))
      .then((server) => {
        closeAndGo(server.id);
      })
      .catch(() => {
        // The field renders it (join.error).
      });
  };

  const onShowWhatComes = (event: SyntheticEvent): void => {
    event.preventDefault();
    if (discordPreview.isPending) return;
    const templateCode = discordTemplateCode(link);
    if (templateCode === null) {
      setBadLink(true);
      return;
    }
    discordPreview
      .mutateAsync(templateCode)
      .then(() => {
        setImportedName(null);
        importServer.reset();
        go('discordPreview');
      })
      .catch(() => {
        // The field renders it (discordPreview.error).
      });
  };

  const preview = discordPreview.data;
  const importName = (importedName ?? preview?.name ?? '').slice(0, GUILD_NAME_MAX_LENGTH);

  const onImport = (event: SyntheticEvent): void => {
    event.preventDefault();
    const trimmedName = importName.trim();
    if (!preview || trimmedName.length < 2 || importServer.isPending) return;
    importServer
      .mutateAsync({ code: preview.code, name: trimmedName })
      .then((server) => {
        closeAndGo(server.id);
      })
      .catch(() => {
        // The preview renders it (importServer.error).
      });
  };

  /** Why not: Discord's says it through its code; creating's, as when creating one. */
  const whyCantImport = (error: unknown): string =>
    error instanceof ApiRequestError && DISCORD_FAILURES.has(error.code)
      ? error.message
      : whyCantCreate(error);

  /** When reading the template, a rate limit is the preview's, not creating's. */
  const whyCantRead = (error: unknown): string =>
    error instanceof ApiRequestError && error.code === ErrorCode.RATE_LIMITED
      ? t('import.tooManyAttempts')
      : whyCantImport(error);

  const titles: Record<View, { title: string; description: string }> = {
    create: {
      title: t('createServer.title'),
      description: t('createServer.description'),
    },
    crop: {
      title: t('createServer.cropTitle'),
      description: t('createServer.cropDescription'),
    },
    join: {
      title: t('join.title'),
      description: t('join.description'),
    },
    discord: {
      title: t('import.title'),
      description: t('import.description'),
    },
    discordPreview: {
      title: t('import.previewTitle'),
      description: t('import.previewDescription', { template: preview?.templateName ?? '' }),
    },
  };

  const footer =
    view === 'create' ? (
      <>
        <Button
          variant="ghost"
          className="mr-auto"
          onClick={() => {
            go('join');
          }}
        >
          {t('createServer.joinWithInvite')}
        </Button>
        {me?.isAnonymous ? null : (
          <Button
            type="submit"
            form="create-server"
            disabled={create.isPending || value.trim().length < 2}
          >
            {create.isPending ? t('status.creating') : t('createServer.create')}
          </Button>
        )}
      </>
    ) : view === 'join' ? (
      <>
        <Button
          variant="ghost"
          className="mr-auto"
          onClick={() => {
            go('create', true);
          }}
        >
          <ArrowLeft aria-hidden="true" />
          {t('createServer.back')}
        </Button>
        <Button type="submit" form="join-server" disabled={join.isPending || code.trim() === ''}>
          {join.isPending ? t('status.joining') : t('join.join')}
        </Button>
      </>
    ) : view === 'discord' ? (
      <>
        <Button
          variant="ghost"
          className="mr-auto"
          onClick={() => {
            go('create', true);
          }}
        >
          <ArrowLeft aria-hidden="true" />
          {t('createServer.back')}
        </Button>
        <Button
          type="submit"
          form="discord-import-link"
          disabled={discordPreview.isPending || link.trim() === ''}
        >
          {discordPreview.isPending ? t('import.reading') : t('import.seeWhatComesOver')}
        </Button>
      </>
    ) : view === 'discordPreview' ? (
      <>
        <Button
          variant="ghost"
          className="mr-auto"
          onClick={() => {
            go('discord', true);
          }}
        >
          <ArrowLeft aria-hidden="true" />
          {t('createServer.back')}
        </Button>
        <Button
          type="submit"
          form="discord-import-create"
          disabled={importServer.isPending || importName.trim().length < 2}
        >
          {importServer.isPending ? t('status.creating') : t('createServer.create')}
        </Button>
      </>
    ) : undefined;

  return (
    <Dialog open={open} onOpenChange={change}>
      <DialogContent
        title={titles[view].title}
        description={titles[view].description}
        size="md"
        footer={footer}
      >
        <input
          ref={picker}
          type="file"
          accept={ICON_FORMATS}
          className="hidden"
          aria-label={t('createServer.icon.choose')}
          onChange={(event) => {
            onPickImage(event.target.files?.[0]);
            // So that choosing the same image again opens the crop again.
            event.target.value = '';
          }}
        />

        <div
          key={view}
          className="animate-[view-in_220ms_var(--ease-out)]"
          style={{ '--from': backwards ? '-12px' : '12px' } as CSSProperties}
        >
          {view === 'crop' && toCrop ? (
            <ImageCropper
              key={`${toCrop.name}-${String(toCrop.lastModified)}`}
              file={toCrop}
              onCancel={() => {
                setToCrop(null);
                go('create', true);
              }}
              onDone={(cropped) => {
                setIcon({ file: cropped, url: URL.createObjectURL(cropped) });
                setToCrop(null);
                go('create', true);
              }}
            />
          ) : view === 'discord' ? (
            <TemplateLinkForm
              link={link}
              onLinkChange={(text) => {
                setLink(text);
                setBadLink(false);
                if (discordPreview.isError) discordPreview.reset();
              }}
              error={
                badLink
                  ? t('import.notALink')
                  : discordPreview.isError
                    ? whyCantRead(discordPreview.error)
                    : null
              }
              onSubmit={onShowWhatComes}
            />
          ) : view === 'discordPreview' && preview ? (
            <DiscordImportPreview
              preview={preview}
              name={importName}
              onNameChange={(text) => {
                setImportedName(text);
                if (importServer.isError) importServer.reset();
              }}
              error={importServer.isError ? whyCantImport(importServer.error) : null}
              onCreate={onImport}
            />
          ) : view === 'join' ? (
            <form id="join-server" onSubmit={onJoin} className="flex flex-col gap-3">
              <TextField
                label={t('join.code')}
                value={code}
                placeholder={`${window.location.origin}/invite/ab3k9xyz`}
                autoComplete="off"
                autoFocus
                onChange={(event) => {
                  setCode(event.target.value);
                  if (join.isError) join.reset();
                }}
                hint={join.isError ? undefined : t('join.hint')}
                error={join.isError ? whyCantJoin(join.error) : undefined}
              />
            </form>
          ) : me?.isAnonymous ? (
            <div className="flex flex-col items-start gap-4">
              <p className="text-base text-secondary">{t('createServer.guest')}</p>
              <Button
                asChild
                onClick={() => {
                  change(false);
                }}
              >
                <Link to="/auth/register">{t('createServer.claim')}</Link>
              </Button>
            </div>
          ) : (
            <form id="create-server" onSubmit={onCreate} className="flex flex-col gap-6">
              <div className="flex items-start gap-4">
                <IconSlot
                  preview={icon?.url ?? null}
                  onPick={() => {
                    picker.current?.click();
                  }}
                  onRemove={() => {
                    setIcon(null);
                  }}
                />
                <div className="min-w-0 flex-1 pt-1">
                  <TextField
                    label={t('createServer.name')}
                    value={value}
                    maxLength={GUILD_NAME_MAX_LENGTH}
                    onChange={(event) => {
                      setName(event.target.value);
                      if (create.isError) create.reset();
                    }}
                    onFocus={(event) => {
                      // The default one is selected whole: you type over it or leave it.
                      if (name === null) event.target.select();
                    }}
                    error={
                      value.trim().length > 0 && value.trim().length < 2
                        ? t('createServer.nameTooShort')
                        : undefined
                    }
                  />
                </div>
              </div>
              {imageError ? (
                <p role="alert" className="-mt-3 text-sm text-danger-text">
                  {imageError}
                </p>
              ) : null}

              <fieldset className="flex flex-col gap-2">
                <legend className="pb-2 text-sm font-medium text-secondary">
                  {t('createServer.startWith')}
                </legend>
                <div className="grid grid-cols-2 gap-2 max-[420px]:grid-cols-1">
                  {TEMPLATES.map(({ value: option, key: templateKey, Icon }) => {
                    const chosen = template === option;
                    return (
                      <label
                        key={option}
                        className={cn(
                          'relative flex cursor-pointer items-center gap-3 rounded-card px-3 py-2.5 ring-1 ring-inset',
                          'transition-[background-color,box-shadow,transform] duration-150 ease-out active:scale-[0.98]',
                          'has-[:focus-visible]:outline-2 has-[:focus-visible]:outline-accent-hover',
                          chosen
                            ? 'bg-surface-selected ring-line-strong/70'
                            : 'ring-line hover:bg-surface-raised',
                        )}
                      >
                        <input
                          type="radio"
                          name="template"
                          value={option}
                          className="sr-only"
                          checked={chosen}
                          onChange={() => {
                            setTemplate(option);
                          }}
                        />
                        <span
                          className={cn(
                            'flex size-8 shrink-0 items-center justify-center rounded-ui transition-colors duration-150 ease-out',
                            chosen
                              ? 'bg-surface-hover text-primary'
                              : 'bg-surface-ground text-muted',
                          )}
                        >
                          <Icon aria-hidden="true" className="size-4" />
                        </span>
                        <span className="min-w-0 flex-1 leading-tight">
                          <span className="block text-base font-medium">
                            {t(`createServer.templates.${templateKey}.title`)}
                          </span>
                          <span className="block truncate pt-0.5 text-sm text-muted">
                            {t(`createServer.templates.${templateKey}.text`)}
                          </span>
                        </span>
                        {chosen ? (
                          <span data-still-icons className="contents">
                            <Check
                              aria-hidden="true"
                              className="size-4 shrink-0 animate-[pop-in_160ms_var(--ease-out)] text-primary"
                            />
                          </span>
                        ) : null}
                      </label>
                    );
                  })}
                </div>
              </fieldset>

              <TemplateChannels template={template} />

              <DiscordImportEntry
                onSelect={() => {
                  go('discord');
                }}
              />

              {create.isError ? (
                <p role="alert" className="text-sm text-danger-text">
                  {whyCantCreate(create.error)}
                </p>
              ) : null}
            </form>
          )}
        </div>
      </DialogContent>
    </Dialog>
  );
}
