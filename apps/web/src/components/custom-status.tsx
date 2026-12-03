/**
 * The custom status (Klang 0.0.28, P1; docs/08, "El estado personalizado"): a line with an
 * optional emoji under the name in lists, under the username in the profile, and the dialog
 * that sets it, from your card and from Settings › Profile.
 *
 * Each piece subscribes to **one** person's status (`useCustomStatus`), like the game: someone
 * changing theirs repaints their line and nothing else. One that expires disappears by itself,
 * even if the gateway's notice is late (lib/custom-status.ts).
 */
import {
  CUSTOM_STATUS_EXPIRY_CHOICES,
  CUSTOM_STATUS_TEXT_MAX_LENGTH,
  type CustomStatus,
  type CustomStatusEmoji,
  type CustomStatusExpiry,
  type PublicUser,
  type UpdateMyUserInput,
} from '@klang/shared';
import {
  Button,
  Dialog,
  DialogContent,
  IconButton,
  Input,
  Popover,
  PopoverContent,
  PopoverTrigger,
  cn,
} from '@klang/ui';
import { X } from '@klang/ui/icons';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { SmilePlus } from 'lucide-react';
import { useId, useState, type SyntheticEvent } from 'react';
import { useTranslation } from 'react-i18next';

import { api } from '../lib/api.js';
import { useCustomStatus, useGatewayStore } from '../lib/gateway-store.js';
import { currentUserKey } from '../lib/session.js';

import { CustomEmoji } from './custom-emoji.js';
import { EmojiPicker, preloadEmojiPicker } from './emoji-picker.js';

/** The emoji of a status: the character, or the server's image. Its name is read out. */
export function StatusEmoji({
  emoji,
  large = false,
}: {
  readonly emoji: CustomStatusEmoji;
  readonly large?: boolean;
}) {
  if (emoji.id !== undefined) {
    return (
      <CustomEmoji
        id={emoji.id}
        name={emoji.name}
        animated={emoji.animated === true}
        size={large ? 'reaction' : 'inline'}
        className={large ? undefined : 'size-[1.15em] align-[-0.2em]'}
      />
    );
  }
  return (
    <span role="img" aria-label={emoji.name} className="shrink-0 leading-none">
      {emoji.name}
    </span>
  );
}

/** A status in one line: its emoji and its text, cut with the whole text in its tooltip. */
export function CustomStatusLine({
  status,
  className,
}: {
  readonly status: CustomStatus;
  readonly className?: string | undefined;
}) {
  return (
    <span
      data-custom-status=""
      title={status.text ?? undefined}
      className={cn('flex min-w-0 items-center gap-1 text-xs text-muted', className)}
    >
      {status.emoji ? <StatusEmoji emoji={status.emoji} /> : null}
      {status.text === null ? null : <span className="truncate">{status.text}</span>}
    </span>
  );
}

/** Under someone's name in a row, if they have one. */
export function UserCustomStatusLine({
  userId,
  className,
}: {
  readonly userId: string;
  readonly className?: string | undefined;
}) {
  const status = useCustomStatus(userId);
  return status ? <CustomStatusLine status={status} className={className} /> : null;
}

/**
 * In the profile (card, full profile, a DM's column), under the username: a bit larger, and
 * wrapping instead of cut, since there's room.
 */
export function ProfileCustomStatus({ userId }: { readonly userId: string }) {
  const status = useCustomStatus(userId);
  if (!status) return null;
  return (
    <p
      data-profile-custom-status=""
      className="mt-2 flex min-w-0 items-start gap-1.5 text-sm text-primary"
    >
      {status.emoji ? (
        <span className="flex h-5 shrink-0 items-center">
          <StatusEmoji emoji={status.emoji} large />
        </span>
      ) : null}
      {status.text === null ? null : (
        <span className="min-w-0 break-words text-pretty">{status.text}</span>
      )}
    </p>
  );
}

/** What each expiry is called in the menu. */
const EXPIRY_KEY = {
  '30m': 'customStatus.expiry.30m',
  '1h': 'customStatus.expiry.1h',
  '4h': 'customStatus.expiry.4h',
  today: 'customStatus.expiry.today',
  never: 'customStatus.expiry.never',
} as const satisfies Record<CustomStatusExpiry, string>;

/** The person's time zone, for "today" (it ends at their midnight, not the server's). */
function timeZone(): string | undefined {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone;
  } catch {
    return undefined;
  }
}

/** Sets or removes your custom status (`PATCH /users/@me`), and paints it at once. */
export function useSetCustomStatus() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (customStatus: UpdateMyUserInput['customStatus']) =>
      api.patch<PublicUser>('/api/v1/users/@me', { customStatus }),
    onSuccess: (user) => {
      queryClient.setQueryData(currentUserKey, user);
      // The USER_UPDATE arrives in a moment through the gateway; this tab doesn't wait for it.
      useGatewayStore.getState().onUserUpdate(user);
    },
  });
}

/**
 * Setting your custom status: the emoji (the usual picker: Unicode or one of your servers'), the
 * text and when it clears, in the usual well of buttons. "Save" is the accent; with one already
 * set, "Remove status" on the left.
 */
export function CustomStatusDialog({
  open,
  onOpenChange,
  userId,
}: {
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
  readonly userId: string;
}) {
  const current = useCustomStatus(userId);
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      {open ? (
        // Mounted on opening, so it starts from what's set now.
        <CustomStatusForm
          current={current}
          onDone={() => {
            onOpenChange(false);
          }}
        />
      ) : null}
    </Dialog>
  );
}

function CustomStatusForm({
  current,
  onDone,
}: {
  readonly current: CustomStatus | null;
  readonly onDone: () => void;
}) {
  const { t } = useTranslation(['people', 'common']);
  const id = useId();
  const [text, setText] = useState(current?.text ?? '');
  const [emoji, setEmoji] = useState<CustomStatusEmoji | null>(current?.emoji ?? null);
  const [expiry, setExpiry] = useState<CustomStatusExpiry>(
    current?.expiresAt === null ? 'never' : 'today',
  );
  const [picking, setPicking] = useState(false);
  const save = useSetCustomStatus();
  const valid = text.trim() !== '' || emoji !== null;
  const left = CUSTOM_STATUS_TEXT_MAX_LENGTH - text.length;

  const submit = (event: SyntheticEvent): void => {
    event.preventDefault();
    if (!valid || save.isPending) return;
    save.mutate(
      {
        text: text.trim() === '' ? null : text.trim(),
        emoji,
        expiresIn: expiry,
        ...(expiry === 'today' ? { timeZone: timeZone() } : {}),
      },
      { onSuccess: onDone },
    );
  };

  return (
    <DialogContent
      title={current ? t('customStatus.editTitle') : t('customStatus.title')}
      size="md"
      footer={
        <>
          {current ? (
            <Button
              variant="ghost"
              className="mr-auto"
              disabled={save.isPending}
              onClick={() => {
                save.mutate(null, { onSuccess: onDone });
              }}
            >
              {t('customStatus.remove')}
            </Button>
          ) : null}
          <Button variant="ghost" onClick={onDone}>
            {t('common:actions.cancel')}
          </Button>
          <Button type="submit" form={`${id}-form`} disabled={!valid || save.isPending}>
            {save.isPending ? t('common:actions.saving') : t('common:actions.save')}
          </Button>
        </>
      }
    >
      <form id={`${id}-form`} onSubmit={submit} className="flex flex-col gap-5">
        <div className="flex flex-col gap-1.5">
          <label htmlFor={`${id}-text`} className="pb-1 text-sm font-medium text-secondary">
            {t('customStatus.label')}
          </label>
          <div className="flex items-center gap-1.5">
            <Popover
              // Modal: inside a dialog, the dialog's scroll lock took the wheel from the list.
              modal
              open={picking}
              onOpenChange={setPicking}
            >
              <PopoverTrigger asChild>
                <IconButton
                  label={emoji ? t('customStatus.changeEmoji') : t('customStatus.chooseEmoji')}
                  tooltip="top"
                  onPointerEnter={preloadEmojiPicker}
                  onFocus={preloadEmojiPicker}
                  className="rounded-full"
                >
                  {emoji ? (
                    <span className="flex text-lg leading-none" aria-hidden="true">
                      <StatusEmoji emoji={emoji} large />
                    </span>
                  ) : (
                    <SmilePlus aria-hidden="true" />
                  )}
                </IconButton>
              </PopoverTrigger>
              <PopoverContent>
                <EmojiPicker
                  onSelect={(picked) => {
                    setEmoji(
                      picked.kind === 'unicode'
                        ? { name: picked.emoji }
                        : {
                            id: picked.id,
                            name: picked.name,
                            ...(picked.animated ? { animated: true } : {}),
                          },
                    );
                    setPicking(false);
                  }}
                />
              </PopoverContent>
            </Popover>
            <div className="relative min-w-0 flex-1">
              <Input
                id={`${id}-text`}
                value={text}
                maxLength={CUSTOM_STATUS_TEXT_MAX_LENGTH}
                placeholder={t('customStatus.placeholder')}
                autoComplete="off"
                autoFocus
                onChange={(event) => {
                  setText(event.target.value.replace(/[\r\n]+/g, ' '));
                }}
                className={cn('w-full', (text !== '' || emoji !== null) && 'pr-9')}
              />
              {text !== '' || emoji !== null ? (
                <IconButton
                  label={t('customStatus.clear')}
                  tooltip={false}
                  size="sm"
                  className="absolute right-1 top-1/2 -translate-y-1/2"
                  onClick={() => {
                    setText('');
                    setEmoji(null);
                  }}
                >
                  <X aria-hidden="true" />
                </IconButton>
              ) : null}
            </div>
          </div>
          {left <= 28 ? (
            <p data-tabular className="text-right text-xs text-muted">
              {t('profile.noteCharactersLeft', { count: left })}
            </p>
          ) : null}
        </div>

        <fieldset>
          <legend className="pb-1.5 text-sm font-medium text-secondary">
            {t('customStatus.clearAfter')}
          </legend>
          {/* The usual well of buttons, the chosen one lit. */}
          <div
            role="radiogroup"
            aria-label={t('customStatus.clearAfter')}
            className="grid grid-cols-3 gap-1 rounded-ui bg-surface-ground p-1 sm:grid-cols-5"
          >
            {CUSTOM_STATUS_EXPIRY_CHOICES.map((choice) => {
              const chosen = choice === expiry;
              return (
                <button
                  key={choice}
                  type="button"
                  role="radio"
                  aria-checked={chosen}
                  data-expiry={choice}
                  onClick={() => {
                    setExpiry(choice);
                  }}
                  className={cn(
                    'h-8 rounded-[6px] px-2 text-sm font-medium outline-none',
                    'transition-[background-color,color] duration-150 ease-out focus-visible:outline-2 focus-visible:outline-accent-hover',
                    chosen
                      ? 'bg-surface-selected text-primary shadow-raised'
                      : 'text-secondary hover:text-primary',
                  )}
                >
                  {t(EXPIRY_KEY[choice])}
                </button>
              );
            })}
          </div>
        </fieldset>

        {save.isError ? (
          <p role="alert" className="text-sm text-danger-text">
            {save.error.message}
          </p>
        ) : null}
      </form>
    </DialogContent>
  );
}
