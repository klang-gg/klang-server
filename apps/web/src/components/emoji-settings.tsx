/**
 * Server settings › Emojis (docs/02, server emojis; October
 * 2026): uploading (dragging or choosing files, several at once), the list with its preview,
 * the name edited in place, who uploaded it and deleting. At the top, the tier's "12 / 25"
 * counter, and on reaching the cap, the notice to upgrade.
 *
 * The rows come from the server's emojis the client already has (they arrive with `READY` and
 * with `GUILD_EMOJIS_UPDATE`), so what someone else uploads shows up by itself; who uploaded
 * each one is requested when the section opens.
 */
import {
  EMOJI_MAX_BYTES,
  EMOJI_NAME_PATTERN,
  getEntitlements,
  type EmojiWithAuthor,
  type ServerEmoji,
  type Server,
} from '@klang/shared';
import { Avatar, Button, IconButton, cn } from '@klang/ui';
import { Lock } from '@klang/ui/icons';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Gem, ImageUp, Trash2 } from 'lucide-react';
import { useRef, useState, type DragEvent } from 'react';
import { useTranslation } from 'react-i18next';

import { useFormatter } from '../i18n/format.js';
import { SafeTrans } from '../i18n/safe-trans.js';
import {
  deleteEmoji,
  listEmojis,
  emojiNameFromFile,
  renameEmoji,
  uploadEmoji,
} from '../lib/emojis.js';

import { ConfirmDialog } from './confirm-dialog.js';
import { CustomEmoji } from './custom-emoji.js';

const uploadersKey = (guildId: string) => ['server-emojis', guildId] as const;

/** A name that doesn't clash with the existing ones (case-insensitive): `cat`, `cat_2`… */
function freeName(base: string, used: ReadonlySet<string>): string {
  if (!used.has(base.toLowerCase())) return base;
  for (let n = 2; ; n += 1) {
    const suffix = `_${String(n)}`;
    const name = `${base.slice(0, 32 - suffix.length)}${suffix}`;
    if (!used.has(name.toLowerCase())) return name;
  }
}

/** A file that didn't get in, with the reason. */
interface FailedUpload {
  readonly file: string;
  readonly reason: string;
}

function EmojiRow({
  server,
  emoji,
  uploader,
}: {
  readonly server: Server;
  readonly emoji: ServerEmoji;
  readonly uploader: EmojiWithAuthor['user'] | undefined;
}) {
  const { t } = useTranslation(['serverSettings', 'common']);
  const queryClient = useQueryClient();
  const [name, setName] = useState(emoji.name);
  const [deleting, setDeleting] = useState(false);
  const rename = useMutation({
    mutationFn: (next: string) => renameEmoji(server.id, emoji.id, next),
    onError: () => {
      setName(emoji.name);
    },
  });
  const remove = useMutation({
    mutationFn: () => deleteEmoji(server.id, emoji.id),
    onSuccess: () => {
      setDeleting(false);
      void queryClient.invalidateQueries({ queryKey: uploadersKey(server.id) });
    },
  });
  const valid = EMOJI_NAME_PATTERN.test(name);

  const save = (): void => {
    if (name === emoji.name) return;
    if (!valid) {
      setName(emoji.name);
      return;
    }
    rename.mutate(name);
  };

  return (
    <li
      data-emoji-row={emoji.name}
      data-animates-images
      className="flex items-center gap-4 border-b border-line py-2.5 last:border-b-0"
    >
      <span className="flex size-10 shrink-0 items-center justify-center rounded-ui bg-surface-ground ring-1 ring-inset ring-line">
        <CustomEmoji id={emoji.id} name={emoji.name} animated={emoji.animated} size="settings" />
      </span>
      <div className="flex min-w-0 flex-1 flex-col gap-1">
        {/* The name is edited in place: it reads as `:name:` and becomes a field on hover or
            focus. It's saved on leaving or with Enter; Escape leaves it as it was. */}
        <label className="flex h-8 w-fit max-w-full cursor-text items-center rounded-ui px-2 font-mono text-sm ring-1 ring-inset ring-transparent transition-[box-shadow,background-color] duration-150 ease-out hover:ring-line focus-within:bg-surface-ground focus-within:ring-2 focus-within:ring-accent-hover has-[[aria-invalid=true]]:ring-danger">
          <span aria-hidden="true" className="text-muted">
            :
          </span>
          <input
            value={name}
            maxLength={32}
            spellCheck={false}
            aria-label={t('emojis.nameOf', { name: emoji.name })}
            aria-invalid={!valid}
            disabled={rename.isPending}
            onChange={(event) => {
              setName(event.target.value);
            }}
            onBlur={save}
            onKeyDown={(event) => {
              if (event.key === 'Enter') event.currentTarget.blur();
              if (event.key === 'Escape') {
                event.preventDefault();
                setName(emoji.name);
              }
            }}
            className="min-w-[2ch] max-w-full bg-transparent text-primary outline-none [field-sizing:content] disabled:opacity-50"
          />
          <span aria-hidden="true" className="text-muted">
            :
          </span>
        </label>
        {rename.isError ? (
          <p role="alert" className="text-sm text-danger-text">
            {rename.error.message}
          </p>
        ) : !valid ? (
          <p className="text-sm text-muted">{t('emojis.nameRule')}</p>
        ) : null}
      </div>
      <div className="flex w-44 shrink-0 items-center gap-2 max-sm:hidden">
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
        label={t('emojis.delete', { name: emoji.name })}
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
        title={t('emojis.deleteTitle', { name: emoji.name })}
        action={t('emojis.deleteAction')}
        pending={remove.isPending}
        error={remove.isError ? remove.error.message : null}
        onConfirm={() => {
          remove.mutate();
        }}
      >
        {t('emojis.deleteExplanation')}
      </ConfirmDialog>
    </li>
  );
}

export function EmojiSettings({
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
  const [progress, setProgress] = useState<{ done: number; total: number } | null>(null);
  const [failed, setFailed] = useState<readonly FailedUpload[]>([]);

  const uploaders = useQuery({
    queryKey: uploadersKey(server.id),
    queryFn: () => listEmojis(server.id),
  });
  const uploaderOf = new Map((uploaders.data ?? []).map((e) => [e.id, e.user]));

  const max = getEntitlements(server).maxEmojis;
  const count = server.emojis.length;
  const full = count >= max;

  const upload = async (files: readonly File[]): Promise<void> => {
    if (files.length === 0) return;
    setFailed([]);
    const used = new Set(server.emojis.map((e) => e.name.toLowerCase()));
    const failures: FailedUpload[] = [];
    // One by one: each one counts towards the cap, and the last error says which didn't get in.
    for (const [index, file] of files.entries()) {
      setProgress({ done: index, total: files.length });
      const name = freeName(emojiNameFromFile(file.name), used);
      try {
        await uploadEmoji(server.id, file, name);
        used.add(name.toLowerCase());
      } catch (error) {
        failures.push({
          file: file.name,
          reason: error instanceof Error ? error.message : t('emojis.errors.upload'),
        });
      }
    }
    setProgress(null);
    setFailed(failures);
    void queryClient.invalidateQueries({ queryKey: uploadersKey(server.id) });
  };

  const onDrop = (event: DragEvent<HTMLDivElement>): void => {
    event.preventDefault();
    setDragging(false);
    if (full || progress !== null) return;
    void upload([...event.dataTransfer.files]);
  };

  return (
    <div className="flex flex-col">
      <h3 className="pb-2 text-2xl font-semibold">{t('sections.emojis')}</h3>
      <p className="max-w-lg pb-6 text-sm text-secondary">{t('emojis.explanation')}</p>

      <div className="flex max-w-2xl flex-col gap-6">
        <div
          data-emoji-upload=""
          onDragOver={(event) => {
            if (full) return;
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
              {progress === null
                ? dragging
                  ? t('emojis.drop')
                  : t('emojis.drag')
                : t('emojis.uploading', { done: progress.done + 1, total: progress.total })}
            </p>
            <p className="text-sm text-muted">
              {t('emojis.formats', { size: f.fileSize(EMOJI_MAX_BYTES) })}
            </p>
          </div>
          <Button
            variant="secondary"
            size="sm"
            disabled={full || progress !== null}
            onClick={() => fileRef.current?.click()}
          >
            {t('emojis.upload')}
          </Button>
          <input
            ref={fileRef}
            type="file"
            name="server-emojis"
            accept="image/png,image/jpeg,image/webp,image/gif"
            multiple
            hidden
            onChange={(event) => {
              const files = [...(event.target.files ?? [])];
              event.target.value = '';
              void upload(files);
            }}
          />
        </div>

        {failed.length > 0 ? (
          <ul role="alert" className="flex flex-col gap-1 text-sm text-danger-text">
            {failed.map((failure) => (
              <li key={failure.file}>
                <SafeTrans
                  t={t}
                  i18nKey="emojis.notUploaded"
                  values={{ file: failure.file, reason: failure.reason }}
                  components={{ file: <span className="font-medium" /> }}
                />
              </li>
            ))}
          </ul>
        ) : null}

        <div className="flex flex-col gap-3">
          <div className="flex items-baseline justify-between gap-4">
            <p className="text-sm font-medium text-secondary">{t('emojis.list', { count })}</p>
            <p
              data-emoji-count=""
              data-tabular
              className={cn('text-sm', full ? 'font-medium text-primary' : 'text-muted')}
            >
              {t('emojis.counter', { used: f.number(count), max: f.number(max) })}
            </p>
          </div>

          {full ? (
            <div className="flex flex-wrap items-center gap-3 rounded-card bg-surface-raised px-4 py-3 shadow-raised">
              <span data-still-icons className="contents">
                <Lock aria-hidden="true" className="size-4 shrink-0 text-muted" />
              </span>
              <p className="min-w-0 flex-1 text-sm text-secondary">
                {count > max
                  ? t('emojis.aboveYou', { max: f.number(max) })
                  : max >= 100
                    ? t('emojis.hardLimit')
                    : t('emojis.full')}
              </p>
              {onUpgrade && max < 100 ? (
                <Button variant="secondary" size="sm" onClick={onUpgrade}>
                  <Gem aria-hidden="true" />
                  {t('emojis.upgrade')}
                </Button>
              ) : null}
            </div>
          ) : null}

          {count === 0 ? (
            <p className="py-6 text-center text-base text-secondary">{t('emojis.empty')}</p>
          ) : (
            <ul className="flex flex-col">
              <li
                aria-hidden="true"
                className="flex items-center gap-4 border-b border-line pb-2 text-xs font-medium text-muted"
              >
                <span className="w-10 shrink-0">{t('emojis.columns.image')}</span>
                <span className="min-w-0 flex-1 px-2">{t('emojis.columns.name')}</span>
                <span className="w-44 shrink-0 max-sm:hidden">{t('emojis.columns.author')}</span>
                <span className="w-8 shrink-0" />
              </li>
              {server.emojis.map((emoji) => (
                <EmojiRow
                  // With the name in the key: if someone else renames it, the field catches up.
                  key={`${emoji.id}-${emoji.name}`}
                  server={server}
                  emoji={emoji}
                  uploader={uploaderOf.get(emoji.id)}
                />
              ))}
            </ul>
          )}
        </div>
      </div>
    </div>
  );
}
