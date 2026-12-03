/**
 * Internal notes (docs/02, `staff_notes`): the staff's thread on a report or a decision. They
 * are only appended —no editing, no deleting— and they expire after a year, which is said
 * under the box. The oldest first, like a conversation; the box goes under the last one.
 * Ctrl+Enter (⌘+Enter) adds it, like deciding.
 */
import { Avatar, Button } from '@klang/ui';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { Lock } from 'lucide-react';
import { useState } from 'react';
import { useTranslation } from 'react-i18next';

import { api } from '../lib/api.js';
import { useStaffNotes } from '../lib/decisions.js';
import { formatDate, formatNumber, timeAgo } from '../lib/format.js';
import { routes } from '../lib/queries.js';

export function StaffNotes({
  targetType,
  targetId,
}: {
  readonly targetType: 'report' | 'decision';
  readonly targetId: string;
}) {
  const { t } = useTranslation('decisions');
  const queryClient = useQueryClient();
  const notes = useStaffNotes(targetType, targetId);
  const [body, setBody] = useState('');
  const add = useMutation({
    mutationFn: () => api.post(`${routes.A}/notes`, { targetType, targetId, body: body.trim() }),
    onSuccess: () => {
      setBody('');
      void queryClient.invalidateQueries({ queryKey: ['notes', targetType, targetId] });
    },
  });
  const items = notes.data?.items ?? [];
  const canAdd = body.trim().length > 0 && !add.isPending;

  return (
    <section data-staff-notes className="flex flex-col gap-2">
      <h2 className="flex items-baseline gap-2 text-xs font-medium text-muted">
        {t('notes.title')}
        {items.length > 0 ? <span data-tabular>{formatNumber(items.length)}</span> : null}
      </h2>
      <div className="flex flex-col gap-3 rounded-card bg-surface-raised p-3 shadow-raised">
        {notes.isPending ? null : items.length === 0 ? (
          <p className="px-1 text-sm text-muted">{t('notes.empty')}</p>
        ) : (
          <ol className="flex flex-col gap-3">
            {items.map((note) => (
              <li key={note.id} className="flex gap-2.5">
                <Avatar
                  size="sm"
                  name={note.staff?.displayName ?? '?'}
                  src={note.staff?.avatarUrl ?? null}
                />
                <div className="min-w-0 flex-1">
                  <p className="text-xs">
                    <span className="font-semibold text-primary">
                      {note.staff?.displayName ?? t('notes.formerStaff')}
                    </span>{' '}
                    <span className="text-muted" title={formatDate(note.createdAt)}>
                      {timeAgo(note.createdAt)}
                    </span>
                  </p>
                  <p className="mt-0.5 whitespace-pre-wrap break-words text-base text-primary">
                    {note.body}
                  </p>
                </div>
              </li>
            ))}
          </ol>
        )}
        <div className="flex flex-col gap-2 border-t border-line pt-3">
          <textarea
            value={body}
            rows={2}
            maxLength={1000}
            aria-label={t('notes.label')}
            placeholder={t('notes.placeholder')}
            onChange={(event) => {
              setBody(event.target.value);
            }}
            onKeyDown={(event) => {
              if (event.key === 'Enter' && (event.ctrlKey || event.metaKey) && canAdd) {
                event.preventDefault();
                add.mutate();
              }
            }}
            className="w-full resize-none rounded-ui bg-surface-ground px-3 py-2 text-base text-primary outline-none ring-1 ring-inset ring-line placeholder:text-muted focus:ring-2 focus:ring-accent-hover/70"
          />
          <div className="flex items-center gap-3">
            <p className="flex min-w-0 flex-1 items-center gap-1.5 text-xs text-muted">
              <Lock aria-hidden="true" className="size-3 shrink-0" />
              {add.error ? (
                <span role="alert" className="text-danger-text">
                  {add.error.message}
                </span>
              ) : (
                t('notes.help')
              )}
            </p>
            <Button
              size="sm"
              variant="secondary"
              disabled={!canAdd}
              onClick={() => {
                add.mutate();
              }}
            >
              {t('notes.add')}
            </Button>
          </div>
        </div>
      </div>
    </section>
  );
}
