/**
 * A voice channel's status (docs/05, voice channel status; docs/08): how it reads on one
 * line and the short field with which it's set, changed or removed.
 *
 * The field lives where the status is read (under the channel in the list, or in the call
 * bar) and not in a dialog: it's a sentence, and writing it in place is what interrupts the
 * least. Enter saves, Escape leaves without saving, and so does leaving the field; the X
 * removes it. What's shown changes when the event arrives, the same for everyone.
 */
import {
  VOICE_STATUS_MAX_LENGTH,
  ErrorCode,
  voiceStatusLength,
  parseAutomodBlock,
  tokenizeCustomEmojis,
  type ServerChannel,
} from '@klang/shared';
import { IconButton, cn } from '@klang/ui';
import { Pencil, X } from '@klang/ui/icons';
import { useEffect, useId, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';

import { ApiRequestError } from '../lib/api.js';
import { canEditVoiceStatus, useSetVoiceStatus, useChannelVoice } from '../lib/voice-status.js';

import { CustomEmoji } from './custom-emoji.js';

/** From how many characters the counter shows up: far from the cap it says nothing. */
const WARN_FROM = VOICE_STATUS_MAX_LENGTH - 20;
/** How long a menu takes to close and give focus back (its exit is 140 ms, docs/08). */
const MENU_FOCUS_MS = 400;

/**
 * A status's text, on one line: as is, except for server emojis, which are painted with their
 * image like in a message. No links or mentions: it's plain text.
 */
export function VoiceStatusText({ text }: { readonly text: string }) {
  // The index as key: the pieces aren't reordered, they're their place in the text.
  return (
    <>
      {tokenizeCustomEmojis(text).map((piece, index) =>
        piece.type === 'emoji' ? (
          <CustomEmoji key={index} id={piece.id} name={piece.name} animated={piece.animated} />
        ) : (
          <span key={index}>{piece.text}</span>
        ),
      )}
    </>
  );
}

/** Why it couldn't be saved, in the reader's language. */
function whyNot(error: unknown, t: (key: 'channelStatus.locked', v: object) => string) {
  if (!(error instanceof ApiRequestError)) return null;
  const block = error.code === ErrorCode.AUTOMOD_BLOCKED ? parseAutomodBlock(error.details) : null;
  // The AutoMod text for messages says "Not sent": a status is set, not sent.
  return block ? t('channelStatus.locked', { rule: block.ruleName }) : error.message;
}

/**
 * The field. `onDone` is called on save, on leaving without saving (Escape, or focus going
 * away) and on removing it.
 */
export function VoiceStatusField({
  channel,
  onDone,
  onFrame = false,
  className,
}: {
  readonly channel: Pick<ServerChannel, 'id' | 'name' | 'voiceStatus'>;
  readonly onDone: () => void;
  /**
   * Whether it sits on the frame (the channel list), which is already the colour of the
   * wells: there the field takes the panel's colour, or in light mode it would get lost in the
   * background. In the call bar, which is a card, it's the usual well.
   */
  readonly onFrame?: boolean;
  readonly className?: string;
}) {
  const { t } = useTranslation('voice');
  const [value, setValue] = useState(channel.voiceStatus ?? '');
  const set = useSetVoiceStatus(channel.id);
  const input = useRef<HTMLInputElement>(null);
  const box = useRef<HTMLDivElement>(null);
  const helpId = useId();
  const length = voiceStatusLength(value.trim());
  const tooLong = length > VOICE_STATUS_MAX_LENGTH;
  const error = whyNot(set.error, t);

  // When opened from a menu, the menu gives focus back to where it was when it closes, and it
  // does so when its exit animation ends: the field asks for it as soon as it mounts and, if
  // it's taken away in that first instant, gets it back (`onBlur`). After that, leaving the
  // field is up to whoever is typing.
  const mountedAt = useRef(Date.now());
  useEffect(() => {
    let second = 0;
    const first = requestAnimationFrame(() => {
      second = requestAnimationFrame(() => {
        input.current?.focus();
        input.current?.select();
      });
    });
    return () => {
      cancelAnimationFrame(first);
      cancelAnimationFrame(second);
    };
  }, []);

  const save = (text: string | null): void => {
    const trimmed = text?.trim() ?? '';
    if ((channel.voiceStatus ?? '') === trimmed) {
      onDone();
      return;
    }
    set.mutate(trimmed === '' ? null : trimmed, { onSuccess: onDone });
  };

  const hasSomething = value !== '' || channel.voiceStatus !== undefined;

  return (
    <div ref={box} className={cn('flex flex-col gap-1', className)}>
      <div className="relative">
        <input
          ref={input}
          type="text"
          value={value}
          aria-label={t('channelStatus.label')}
          aria-describedby={helpId}
          aria-invalid={tooLong || error !== null ? true : undefined}
          placeholder={t('channelStatus.placeholder')}
          // One line and no browser autocomplete: it's a sentence about right now.
          autoComplete="off"
          enterKeyHint="done"
          data-voice-status-input
          onChange={(event) => {
            setValue(event.target.value);
            if (set.isError) set.reset();
          }}
          onKeyDown={(event) => {
            if (event.key === 'Enter' && !event.nativeEvent.isComposing) {
              event.preventDefault();
              if (!tooLong && !set.isPending) save(value);
            } else if (event.key === 'Escape') {
              // So it doesn't also close what's around it (a dialog, the search).
              event.preventDefault();
              event.stopPropagation();
              onDone();
            }
          }}
          onBlur={(event) => {
            // Leaving the field is leaving without saving, except to press its own X.
            if (box.current?.contains(event.relatedTarget)) return;
            if (Date.now() - mountedAt.current < MENU_FOCUS_MS) {
              requestAnimationFrame(() => input.current?.focus());
              return;
            }
            if (!set.isPending) onDone();
          }}
          className={cn(
            'h-8 w-full rounded-ui pl-2.5 text-lg text-primary sm:text-sm',
            onFrame ? 'bg-surface-base' : 'bg-surface-ground',
            hasSomething ? 'pr-9' : 'pr-2.5',
            'ring-1 ring-inset ring-line outline-none transition-[box-shadow] duration-150 ease-out',
            'placeholder:text-muted focus-visible:ring-2 focus-visible:ring-accent-hover',
            'aria-[invalid=true]:ring-danger',
          )}
        />
        {hasSomething ? (
          <span className="absolute right-0.5 top-1/2 -translate-y-1/2">
            <IconButton
              label={t('channelStatus.remove')}
              size="xs"
              tooltip={false}
              disabled={set.isPending}
              onClick={() => {
                if (channel.voiceStatus === undefined) {
                  setValue('');
                  input.current?.focus();
                } else {
                  save(null);
                }
              }}
            >
              <X aria-hidden="true" />
            </IconButton>
          </span>
        ) : null}
      </div>
      <div className="flex items-start gap-2 px-0.5 text-xs">
        {error === null ? (
          <p id={helpId} className="min-w-0 flex-1 text-muted">
            {t('channelStatus.help')}
          </p>
        ) : (
          <p id={helpId} role="alert" className="min-w-0 flex-1 text-danger-text">
            {error}
          </p>
        )}
        {length >= WARN_FROM ? (
          <span
            data-tabular
            aria-live="polite"
            className={cn('shrink-0', tooLong ? 'text-danger-text' : 'text-muted')}
          >
            {length}/{VOICE_STATUS_MAX_LENGTH}
          </span>
        ) : null}
      </div>
    </div>
  );
}

/**
 * The status in the call bar (above your card): in a server voice channel, the one it has
 * and, if you can, a way to set it or change it right there. With no status and no way to set
 * it, nothing: the bar doesn't gain an empty row.
 */
export function CallBarVoiceStatus({
  guildId,
  channel,
}: {
  readonly guildId: string;
  readonly channel: ServerChannel;
}) {
  const { t } = useTranslation('voice');
  const voice = useChannelVoice(guildId, channel.id);
  const [editing, setEditing] = useState(false);
  const canEdit = canEditVoiceStatus(channel, voice);
  const status = channel.voiceStatus;

  if (editing && canEdit) {
    return (
      <VoiceStatusField
        channel={channel}
        onDone={() => {
          setEditing(false);
        }}
        className="border-b border-line px-2.5 py-2"
      />
    );
  }
  if (status === undefined && !canEdit) return null;

  const content = (
    <>
      {canEdit ? <Pencil aria-hidden="true" className="size-3.5 shrink-0" /> : null}
      <span className="min-w-0 flex-1 truncate">
        {status === undefined ? t('channelStatus.add') : <VoiceStatusText text={status} />}
      </span>
    </>
  );

  return (
    <div className="border-b border-line px-1.5 py-1">
      {canEdit ? (
        <button
          type="button"
          data-call-bar-status
          title={status}
          aria-label={
            status === undefined
              ? t('channelStatus.add')
              : `${t('channelStatus.change')}. ${t('channelStatus.description', { status })}`
          }
          onClick={() => {
            setEditing(true);
          }}
          className={cn(
            'flex h-7 w-full items-center gap-2 rounded-ui px-1 text-left text-xs outline-none',
            'transition-[background-color,color] duration-150 ease-out',
            'hover:bg-surface-hover hover:text-secondary focus-visible:outline-2 focus-visible:outline-accent-hover',
            status === undefined ? 'text-muted' : 'text-secondary',
          )}
        >
          {content}
        </button>
      ) : (
        <p
          data-call-bar-status
          title={status}
          className="flex h-7 items-center gap-2 px-1 text-xs text-secondary"
        >
          <span className="sr-only">{t('channelStatus.label')}: </span>
          {content}
        </p>
      )}
    </div>
  );
}
