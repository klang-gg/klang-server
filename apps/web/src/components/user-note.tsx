/**
 * "Note" on the profile (docs/02, `user_notes`; docs/08, full profile): what you
 * jot down about someone, which only you see. As in Discord, it's a borderless text that
 * reads like one more row of the profile until you click it; then it's a well that grows
 * with what's written. It saves only when leaving the field (or with Ctrl/⌘+Enter), no button.
 */
import { NOTE_MAX_LENGTH } from '@klang/shared';
import { showToast, cn } from '@klang/ui';
import { useQueryClient } from '@tanstack/react-query';
import { useEffect, useId, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';

import { saveUserNote, useUserNote } from '../lib/user-notes.js';

/** From how many characters on we show how many are left: near the cap, not before. */
const WARN_FROM = NOTE_MAX_LENGTH - 56;

/**
 * Whoever mounts it gives it a `key` with the person's id: that way, when moving to another
 * person, the draft doesn't keep what was written about the previous one.
 */
export function UserNote({ userId }: { readonly userId: string }) {
  const { t } = useTranslation('people');
  const queryClient = useQueryClient();
  const note = useUserNote(userId);
  const id = useId();
  // What's being typed, or null if it's not being edited (then the saved one shows).
  // It also goes in a ref because saving has to read it on unmount.
  const [draft, setDraft] = useState<string | null>(null);
  const pending = useRef<string | null>(null);

  const write = (text: string | null) => {
    pending.current = text;
    setDraft(text);
  };

  const save = () => {
    const text = pending.current;
    if (text === null) return;
    write(null);
    void saveUserNote(queryClient, userId, text).then((ok) => {
      if (!ok) showToast(t('profile.noteSaveFailed'), { kind: 'error' });
    });
  };

  // Closing the profile (or moving to another person) with the note half-written saves it
  // anyway: when the field is removed from the page, the browser doesn't always report that
  // it loses focus. If it fails, the toast shows anyway: it doesn't depend on the profile
  // still being open.
  useEffect(() => {
    const box = pending;
    return () => {
      const text = box.current;
      if (text === null) return;
      box.current = null;
      void saveUserNote(queryClient, userId, text).then((ok) => {
        if (!ok) showToast(t('profile.noteSaveFailed'), { kind: 'error' });
      });
    };
  }, [queryClient, userId, t]);

  if (note.isError) return null;

  const loading = note.isPending;
  const value = draft ?? note.data ?? '';
  const near = draft !== null && draft.length >= WARN_FROM;

  return (
    <div className="flex flex-col gap-1" data-user-note="">
      <label htmlFor={id} className="text-xs font-medium text-muted">
        {t('profile.note')}
      </label>
      <textarea
        id={id}
        value={value}
        rows={1}
        maxLength={NOTE_MAX_LENGTH}
        // While the saved one is arriving, no typing: it would be overwritten when it arrives.
        readOnly={loading}
        aria-busy={loading || undefined}
        // What's left is read when reaching the field, not on every key (docs/08: numbers
        // that move aren't announced on their own).
        aria-describedby={near ? `${id}-private ${id}-count` : `${id}-private`}
        placeholder={loading ? '' : t('profile.noteHelp')}
        onFocus={() => {
          if (!loading && pending.current === null) write(note.data ?? '');
        }}
        onChange={(event) => {
          write(event.target.value);
        }}
        onBlur={save}
        onKeyDown={(event) => {
          // Enter makes another line, as in Discord; Ctrl/⌘+Enter and Escape accept it.
          // In the dialog, Escape also closes it, and what's written is saved anyway.
          if (
            (event.key === 'Enter' && (event.ctrlKey || event.metaKey)) ||
            event.key === 'Escape'
          ) {
            event.preventDefault();
            event.currentTarget.blur();
          }
        }}
        className={cn(
          // Aligned with the other rows: the well sticks out on all four sides (negative
          // margins the size of the padding), so the text sits where "Member since"'s does
          // and doesn't move when focused.
          '-mx-2 -my-1 block w-[calc(100%+1rem)] resize-none rounded-ui bg-transparent px-2 py-1',
          'text-lg text-primary sm:text-base',
          '[field-sizing:content] max-h-[calc(8lh+0.5rem)] min-h-[calc(1lh+0.5rem)]',
          'outline-none transition-[background-color,box-shadow] duration-150 ease-out',
          'placeholder:text-muted hover:bg-surface-hover',
          'focus:bg-surface-ground focus:ring-2 focus:ring-accent-hover',
          loading && 'cursor-default',
        )}
      />
      <span id={`${id}-private`} className="sr-only">
        {t('profile.notePrivate')}
      </span>
      {near ? (
        <p
          id={`${id}-count`}
          className={cn(
            'self-end text-xs tabular-nums',
            draft.length >= NOTE_MAX_LENGTH ? 'text-secondary' : 'text-muted',
          )}
        >
          <span aria-hidden="true">
            {draft.length}/{NOTE_MAX_LENGTH}
          </span>
          <span className="sr-only">
            {t('profile.noteCharactersLeft', { count: NOTE_MAX_LENGTH - draft.length })}
          </span>
        </p>
      ) : null}
    </div>
  );
}
