/**
 * Server settings › Stickers (docs/02, server stickers; 24
 * October 2026), modelled on Settings › Emojis: at the top the well to drag or choose an image;
 * on dropping it, the new sticker's card with its preview, the name (taken from the file), the
 * related emoji (required, with the usual picker) and the description (optional: the
 * alternative text). Below, the list with the "3 / 5" counter, each row with its image, the
 * name and the description edited in place, the emoji changed with the picker, who uploaded
 * it and the bin.
 *
 * One by one and not several at once, unlike emojis: each sticker asks for its emoji. The rows
 * come from the stickers the client already has (they arrive with `READY` and with
 * `GUILD_STICKERS_UPDATE`); the description and who uploaded it are requested when the
 * section opens.
 */
import {
  STICKER_DESCRIPTION_MAX_LENGTH,
  STICKER_MAX_SIDE,
  STICKER_MAX_BYTES,
  STICKER_NAME_MAX_LENGTH,
  STICKER_NAME_MIN_LENGTH,
  getEntitlements,
  type Server,
  type StickerWithAuthor,
  type ServerSticker,
} from '@klang/shared';
import {
  Avatar,
  Button,
  IconButton,
  Input,
  Popover,
  PopoverContent,
  PopoverTrigger,
  cn,
} from '@klang/ui';
import { Lock } from '@klang/ui/icons';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Gem, ImageUp, SmilePlus, Trash2 } from 'lucide-react';
import { useEffect, useId, useRef, useState, type DragEvent, type SyntheticEvent } from 'react';
import { useTranslation } from 'react-i18next';

import { useFormatter } from '../i18n/format.js';
import {
  deleteSticker,
  editSticker,
  listStickers,
  stickerNameFromFile,
  prepareStickerFile,
  uploadSticker,
  type StickerFile,
} from '../lib/stickers.js';

import { ConfirmDialog } from './confirm-dialog.js';
import { EmojiPicker, preloadEmojiPicker } from './emoji-picker.js';
import { StickerImage } from './sticker.js';

const detailsKey = (guildId: string) => ['server-stickers', guildId] as const;

/** What fits in a name: from 2 to 30, not counting the spaces at the ends. */
function isValidName(name: string): boolean {
  const trimmed = name.trim();
  return trimmed.length >= STICKER_NAME_MIN_LENGTH && trimmed.length <= STICKER_NAME_MAX_LENGTH;
}

/** The related emoji's button, which opens the usual picker (without server ones). */
function EmojiButton({
  emoji,
  label,
  disabled = false,
  onPick,
}: {
  readonly emoji: string | null;
  readonly label: string;
  readonly disabled?: boolean;
  readonly onPick: (emoji: string) => void;
}) {
  const [open, setOpen] = useState(false);
  return (
    <Popover modal open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <IconButton
          label={label}
          tooltip="top"
          disabled={disabled}
          onPointerEnter={preloadEmojiPicker}
          onFocus={preloadEmojiPicker}
          data-sticker-emoji={emoji ?? ''}
          className="rounded-ui bg-surface-ground ring-1 ring-inset ring-line"
        >
          {emoji === null ? (
            <SmilePlus aria-hidden="true" />
          ) : (
            <span aria-hidden="true" className="text-lg leading-none">
              {emoji}
            </span>
          )}
        </IconButton>
      </PopoverTrigger>
      <PopoverContent>
        <EmojiPicker
          unicodeOnly
          onSelect={(picked) => {
            if (picked.kind !== 'unicode') return;
            onPick(picked.emoji);
            setOpen(false);
          }}
        />
      </PopoverContent>
    </Popover>
  );
}

/** A field edited in place: it's saved on leaving or with Enter; Escape leaves it. */
function InlineField({
  value,
  label,
  placeholder,
  max,
  isValid,
  disabled,
  className,
  onSave,
}: {
  readonly value: string;
  readonly label: string;
  readonly placeholder?: string;
  readonly max: number;
  readonly isValid: (text: string) => boolean;
  readonly disabled: boolean;
  readonly className?: string;
  readonly onSave: (text: string) => void;
}) {
  const [text, setText] = useState(value);
  const ok = isValid(text);
  return (
    <input
      value={text}
      maxLength={max}
      spellCheck={false}
      placeholder={placeholder}
      aria-label={label}
      aria-invalid={!ok}
      disabled={disabled}
      onChange={(event) => {
        setText(event.target.value);
      }}
      onBlur={() => {
        if (text.trim() === value) {
          setText(value);
          return;
        }
        if (!ok) {
          setText(value);
          return;
        }
        onSave(text.trim());
      }}
      onKeyDown={(event) => {
        if (event.key === 'Enter') event.currentTarget.blur();
        if (event.key === 'Escape') {
          event.preventDefault();
          setText(value);
        }
      }}
      className={cn(
        'h-8 w-full min-w-0 rounded-ui bg-transparent px-2 outline-none ring-1 ring-inset ring-transparent transition-[box-shadow,background-color] duration-150 ease-out placeholder:text-muted hover:ring-line focus:bg-surface-ground focus:ring-2 focus:ring-accent-hover aria-[invalid=true]:ring-danger disabled:opacity-50',
        className,
      )}
    />
  );
}

function StickerRow({
  server,
  sticker,
  details,
}: {
  readonly server: Server;
  readonly sticker: ServerSticker;
  readonly details: StickerWithAuthor | undefined;
}) {
  const { t } = useTranslation(['serverSettings', 'common']);
  const queryClient = useQueryClient();
  const [deleting, setDeleting] = useState(false);
  const edit = useMutation({
    mutationFn: (change: { name?: string; emoji?: string; description?: string | null }) =>
      editSticker(server.id, sticker.id, change),
    onSettled: () => {
      void queryClient.invalidateQueries({ queryKey: detailsKey(server.id) });
    },
  });
  const remove = useMutation({
    mutationFn: () => deleteSticker(server.id, sticker.id),
    onSuccess: () => {
      setDeleting(false);
      void queryClient.invalidateQueries({ queryKey: detailsKey(server.id) });
    },
  });
  const uploader = details?.user;
  const description = details?.description ?? '';

  return (
    <li
      data-sticker-row={sticker.name}
      data-animates-images
      className="flex items-center gap-4 border-b border-line py-2.5 last:border-b-0"
    >
      <span className="flex size-16 shrink-0 items-center justify-center rounded-ui bg-surface-ground ring-1 ring-inset ring-line">
        <StickerImage
          id={sticker.id}
          alt={details?.description ?? sticker.name}
          animated={sticker.animated}
          size="settings"
        />
      </span>
      <div className="flex min-w-0 flex-1 flex-col gap-0.5">
        <InlineField
          // With the name in the key: if someone else changes it, the field catches up.
          key={`name-${sticker.name}`}
          value={sticker.name}
          label={t('stickers.nameOf', { name: sticker.name })}
          max={STICKER_NAME_MAX_LENGTH}
          isValid={isValidName}
          disabled={edit.isPending}
          className="text-base font-medium text-primary"
          onSave={(name) => {
            edit.mutate({ name });
          }}
        />
        <InlineField
          key={`description-${description}-${String(details === undefined)}`}
          value={description}
          label={t('stickers.descriptionOf', { name: sticker.name })}
          placeholder={t('stickers.noDescription')}
          max={STICKER_DESCRIPTION_MAX_LENGTH}
          isValid={() => true}
          disabled={edit.isPending || details === undefined}
          className="text-sm text-secondary"
          onSave={(text) => {
            edit.mutate({ description: text === '' ? null : text });
          }}
        />
        {edit.isError ? (
          <p role="alert" className="px-2 text-sm text-danger-text">
            {edit.error.message}
          </p>
        ) : null}
      </div>
      <EmojiButton
        emoji={sticker.emoji}
        label={t('stickers.emojiOf', { name: sticker.name })}
        disabled={edit.isPending}
        onPick={(emoji) => {
          if (emoji !== sticker.emoji) edit.mutate({ emoji });
        }}
      />
      <div className="flex w-40 shrink-0 items-center gap-2 max-md:hidden">
        {uploader ? (
          <>
            <Avatar
              name={uploader.displayName}
              src={uploader.avatarUrl}
              accentColor={uploader.accentColor}
              size="sm"
            />
            <span className="truncate text-sm text-secondary">{uploader.displayName}</span>
          </>
        ) : null}
      </div>
      <IconButton
        label={t('stickers.delete', { name: sticker.name })}
        size="sm"
        onClick={() => {
          setDeleting(true);
        }}
      >
        <Trash2 aria-hidden="true" />
      </IconButton>
      <ConfirmDialog
        open={deleting}
        onOpenChange={setDeleting}
        title={t('stickers.deleteTitle', { name: sticker.name })}
        action={t('stickers.deleteAction')}
        pending={remove.isPending}
        error={remove.isError ? remove.error.message : null}
        onConfirm={() => {
          remove.mutate();
        }}
      >
        {t('stickers.deleteExplanation')}
      </ConfirmDialog>
    </li>
  );
}

/** The new sticker's card: the preview and its fields, before uploading it. */
function NewSticker({
  server,
  file,
  initialName,
  onDone,
  onCancel,
}: {
  readonly server: Server;
  readonly file: StickerFile;
  readonly initialName: string;
  readonly onDone: () => void;
  readonly onCancel: () => void;
}) {
  const { t } = useTranslation(['serverSettings', 'common']);
  const id = useId();
  const [name, setName] = useState(initialName);
  const [emoji, setEmoji] = useState<string | null>(null);
  const [description, setDescription] = useState('');
  const [missingEmoji, setMissingEmoji] = useState(false);
  const [dimensions, setDimensions] = useState<{ width: number; height: number } | null>(null);
  // The preview comes from the file itself: a `blob:` released when the card closes. It's
  // created in the effect and not on mount: in development React mounts twice, and the first
  // one's cleanup released the URL the second was still using.
  const [url, setUrl] = useState<string | null>(null);
  useEffect(() => {
    const created = URL.createObjectURL(file.file);
    setUrl(created);
    return () => {
      URL.revokeObjectURL(created);
    };
  }, [file.file]);

  const upload = useMutation({
    mutationFn: () =>
      uploadSticker(server.id, file, {
        name: name.trim(),
        emoji: emoji ?? '',
        description: description.trim(),
      }),
    onSuccess: onDone,
  });

  const onSubmit = (event: SyntheticEvent): void => {
    event.preventDefault();
    if (emoji === null) {
      setMissingEmoji(true);
      return;
    }
    if (!isValidName(name)) return;
    upload.mutate();
  };

  return (
    <form
      data-new-sticker=""
      onSubmit={onSubmit}
      className="flex flex-col gap-4 rounded-card bg-surface-raised p-5 shadow-raised"
    >
      <p className="text-base font-semibold">{t('stickers.new.title')}</p>
      <div className="flex gap-5 max-sm:flex-col">
        <div className="flex flex-col items-center gap-1.5">
          <span className="flex size-40 shrink-0 items-center justify-center rounded-card bg-surface-ground ring-1 ring-inset ring-line">
            {url === null ? null : (
              <img
                src={url}
                alt=""
                onLoad={(event) => {
                  setDimensions({
                    width: event.currentTarget.naturalWidth,
                    height: event.currentTarget.naturalHeight,
                  });
                }}
                className="size-40 object-contain"
              />
            )}
          </span>
          {file.downscaled && dimensions ? (
            <p className="max-w-40 text-center text-xs text-muted">
              {t('stickers.new.scaledDown', { width: dimensions.width, height: dimensions.height })}
            </p>
          ) : null}
        </div>

        <div className="flex min-w-0 flex-1 flex-col gap-3">
          <div className="flex flex-col gap-1.5">
            <label htmlFor={`${id}-name`} className="text-sm font-medium text-secondary">
              {t('stickers.new.name')}
            </label>
            <Input
              id={`${id}-name`}
              name="sticker-name"
              value={name}
              maxLength={STICKER_NAME_MAX_LENGTH}
              aria-invalid={!isValidName(name)}
              onChange={(event) => {
                setName(event.target.value);
              }}
            />
            {isValidName(name) ? null : (
              <p className="text-sm text-muted">{t('stickers.nameRule')}</p>
            )}
          </div>

          <div className="flex flex-col gap-1.5">
            <span className="text-sm font-medium text-secondary">{t('stickers.new.emoji')}</span>
            <div className="flex items-center gap-3">
              <EmojiButton
                emoji={emoji}
                label={t('stickers.new.chooseEmoji')}
                onPick={(picked) => {
                  setEmoji(picked);
                  setMissingEmoji(false);
                }}
              />
              <p className={cn('text-sm', missingEmoji ? 'text-danger-text' : 'text-muted')}>
                {missingEmoji ? t('stickers.new.missingEmoji') : t('stickers.new.emojiHelp')}
              </p>
            </div>
          </div>

          <div className="flex flex-col gap-1.5">
            <label htmlFor={`${id}-description`} className="text-sm font-medium text-secondary">
              {t('stickers.new.description')}
            </label>
            <Input
              id={`${id}-description`}
              name="sticker-description"
              value={description}
              maxLength={STICKER_DESCRIPTION_MAX_LENGTH}
              placeholder={t('stickers.new.descriptionPlaceholder')}
              onChange={(event) => {
                setDescription(event.target.value);
              }}
            />
            <p className="text-sm text-muted">{t('stickers.new.descriptionHelp')}</p>
          </div>
        </div>
      </div>

      {upload.isError ? (
        <p role="alert" className="text-sm text-danger-text">
          {upload.error.message}
        </p>
      ) : null}

      <div className="flex justify-end gap-2">
        <Button type="button" variant="ghost" onClick={onCancel} disabled={upload.isPending}>
          {t('stickers.new.cancel')}
        </Button>
        <Button type="submit" variant="secondary" disabled={upload.isPending}>
          {upload.isPending ? t('stickers.new.uploading') : t('stickers.new.upload')}
        </Button>
      </div>
    </form>
  );
}

export function StickerSettings({
  server,
  onUpgrade,
}: {
  readonly server: Server;
  readonly onUpgrade?: (() => void) | undefined;
}) {
  const { t } = useTranslation(['serverSettings', 'common']);
  const f = useFormatter();
  const queryClient = useQueryClient();
  const fileRef = useRef<HTMLInputElement>(null);
  const [dragging, setDragging] = useState(false);
  const [preparing, setPreparing] = useState(false);
  const [pending, setPending] = useState<{ file: StickerFile; name: string } | null>(null);
  const [failure, setFailure] = useState<string | null>(null);

  const details = useQuery({
    queryKey: detailsKey(server.id),
    queryFn: () => listStickers(server.id),
  });
  const detailsOf = new Map((details.data ?? []).map((s) => [s.id, s]));

  const max = getEntitlements(server).maxStickers;
  const count = server.stickers.length;
  const full = count >= max;
  const busy = preparing || pending !== null;

  const prepare = async (file: File | undefined): Promise<void> => {
    if (!file) return;
    setFailure(null);
    setPreparing(true);
    try {
      const ready = await prepareStickerFile(file);
      setPending({ file: ready, name: stickerNameFromFile(file.name) });
    } catch (error) {
      setFailure(error instanceof Error ? error.message : t('stickers.errors.format'));
    } finally {
      setPreparing(false);
    }
  };

  const onDrop = (event: DragEvent<HTMLDivElement>): void => {
    event.preventDefault();
    setDragging(false);
    if (full || busy) return;
    void prepare(event.dataTransfer.files[0]);
  };

  return (
    <div className="flex flex-col">
      <h3 className="pb-2 text-2xl font-semibold">{t('sections.stickers')}</h3>
      <p className="max-w-lg pb-6 text-sm text-secondary">{t('stickers.explanation')}</p>

      <div className="flex max-w-2xl flex-col gap-6">
        {pending === null ? (
          <div
            data-sticker-upload=""
            onDragOver={(event) => {
              if (full || busy) return;
              event.preventDefault();
              setDragging(true);
            }}
            onDragLeave={() => {
              setDragging(false);
            }}
            onDrop={onDrop}
            className={cn(
              'flex items-center gap-4 rounded-card bg-surface-ground px-5 py-4 ring-1 ring-inset transition-[box-shadow,background-color] duration-150 ease-out',
              dragging ? 'bg-accent-soft ring-2 ring-accent' : 'ring-line',
            )}
          >
            <span className="flex size-10 shrink-0 items-center justify-center rounded-ui bg-surface-raised text-muted shadow-raised">
              <ImageUp aria-hidden="true" className="size-5" />
            </span>
            <div className="flex min-w-0 flex-1 flex-col gap-0.5">
              <p className="text-base font-medium">
                {preparing
                  ? t('stickers.preparing')
                  : dragging
                    ? t('stickers.drop')
                    : t('stickers.drag')}
              </p>
              <p className="text-sm text-muted">
                {t('stickers.formats', {
                  size: f.fileSize(STICKER_MAX_BYTES),
                  side: STICKER_MAX_SIDE,
                })}
              </p>
            </div>
            <Button
              variant="secondary"
              size="sm"
              disabled={full || busy}
              onClick={() => fileRef.current?.click()}
            >
              {t('stickers.choose')}
            </Button>
            <input
              ref={fileRef}
              type="file"
              name="server-sticker"
              accept="image/png,image/apng,image/webp,image/gif"
              hidden
              onChange={(event) => {
                const file = event.target.files?.[0];
                event.target.value = '';
                void prepare(file);
              }}
            />
          </div>
        ) : (
          <NewSticker
            server={server}
            file={pending.file}
            initialName={pending.name}
            onCancel={() => {
              setPending(null);
            }}
            onDone={() => {
              setPending(null);
              void queryClient.invalidateQueries({ queryKey: detailsKey(server.id) });
            }}
          />
        )}

        {failure === null ? null : (
          <p role="alert" className="text-sm text-danger-text">
            {failure}
          </p>
        )}

        <div className="flex flex-col gap-3">
          <div className="flex items-baseline justify-between gap-4">
            <p className="text-sm font-medium text-secondary">{t('stickers.list')}</p>
            <p
              data-sticker-count=""
              data-tabular
              className={cn('text-sm', full ? 'font-medium text-primary' : 'text-muted')}
            >
              {t('stickers.counter', { used: f.number(count), max: f.number(max) })}
            </p>
          </div>

          {full ? (
            <div className="flex flex-wrap items-center gap-3 rounded-card bg-surface-raised px-4 py-3 shadow-raised">
              <span data-still-icons className="contents">
                <Lock aria-hidden="true" className="size-4 shrink-0 text-muted" />
              </span>
              <p className="min-w-0 flex-1 text-sm text-secondary">
                {count > max
                  ? t('stickers.aboveYou', { max: f.number(max) })
                  : max >= 30
                    ? t('stickers.hardLimit')
                    : t('stickers.full')}
              </p>
              {onUpgrade && max < 30 ? (
                <Button variant="secondary" size="sm" onClick={onUpgrade}>
                  <Gem aria-hidden="true" />
                  {t('stickers.upgrade')}
                </Button>
              ) : null}
            </div>
          ) : null}

          {count === 0 ? (
            <p className="py-6 text-center text-base text-secondary">{t('stickers.empty')}</p>
          ) : (
            <ul className="flex flex-col">
              <li
                aria-hidden="true"
                className="flex items-center gap-4 border-b border-line pb-2 text-xs font-medium text-muted"
              >
                <span className="w-16 shrink-0">{t('stickers.columns.image')}</span>
                <span className="min-w-0 flex-1 px-2">{t('stickers.columns.name')}</span>
                <span className="w-9 shrink-0 text-center">{t('stickers.columns.emoji')}</span>
                <span className="w-40 shrink-0 max-md:hidden">{t('stickers.columns.author')}</span>
                <span className="w-8 shrink-0" />
              </li>
              {server.stickers.map((sticker) => (
                <StickerRow
                  key={sticker.id}
                  server={server}
                  sticker={sticker}
                  details={detailsOf.get(sticker.id)}
                />
              ))}
            </ul>
          )}
        </div>
      </div>
    </div>
  );
}
