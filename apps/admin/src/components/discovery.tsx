/**
 * Discovery on a server's page (docs/02, discovery): how it shows up, what it shows and
 * what the staff can do. Removing it is moderation (anyone on the staff, with a reason);
 * featuring it is what the platform shows on its front page (admins only). Both stay in
 * the staff's audit log.
 */
import { type AdminServerDetail, type DiscoveryHiddenReason } from '@klang/shared';
import { Button, Dialog, DialogContent } from '@klang/ui';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { EyeOff, Star } from 'lucide-react';
import { useState } from 'react';
import { useTranslation } from 'react-i18next';

import { api } from '../lib/api.js';
import { formatDate } from '../lib/format.js';
import { routes } from '../lib/queries.js';

import { Field, Tag, Section } from './common.js';
import { DecisionDialog } from './decision-dialog.js';

/** Why it doesn't show up, `servers:discovery.whyNot.<key>`. */
const WHY_NOT_LISTED = {
  off: 'notListed',
  tooFewMembers: 'fewMembers',
  hiddenByStaff: 'hiddenByStaff',
  nsfw: 'adultChannels',
  suspended: 'suspended',
} as const satisfies Record<DiscoveryHiddenReason, string>;

/** The categories with a text, `servers:discovery.categories.<category>`. */
const CATEGORIES = [
  'gaming',
  'music',
  'entertainment',
  'tech',
  'study',
  'anime',
  'art',
  'community',
] as const;

type Action = 'hide' | 'unhide' | 'feature' | 'unfeature';

/** Remove or put back, with the reason that stays in the staff's audit log. */
function ReasonDialog({
  open,
  action,
  name,
  onClose,
  onDone,
  pending,
  error,
}: {
  readonly open: boolean;
  readonly action: 'hide' | 'unhide';
  readonly name: string;
  readonly onClose: () => void;
  readonly onDone: (reason: string) => void;
  readonly pending: boolean;
  readonly error: Error | null;
}) {
  const { t } = useTranslation(['servers', 'common']);
  const [reason, setReason] = useState('');
  const removing = action === 'hide';
  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (!next) onClose();
      }}
    >
      <DialogContent
        title={removing ? t('discovery.hideTitle', { name }) : t('discovery.unhideTitle', { name })}
        description={removing ? t('discovery.hideText') : t('discovery.unhideText')}
        footer={
          <>
            <Button variant="ghost" onClick={onClose}>
              {t('common:cancel')}
            </Button>
            <Button
              variant={removing ? 'danger' : 'primary'}
              disabled={reason.trim().length < 3 || pending}
              onClick={() => {
                onDone(reason.trim());
              }}
            >
              {removing ? t('discovery.hide') : t('discovery.unhide')}
            </Button>
          </>
        }
      >
        <label className="flex flex-col gap-1.5">
          <span className="text-sm font-medium text-secondary">{t('discovery.reason')}</span>
          <textarea
            value={reason}
            onChange={(e) => {
              setReason(e.target.value);
            }}
            rows={3}
            maxLength={500}
            className="resize-none rounded-ui bg-surface-ground px-3 py-2 text-base text-primary outline-none ring-1 ring-inset ring-line focus:ring-accent-hover/60"
            placeholder={
              removing ? t('discovery.hidePlaceholder') : t('discovery.unhidePlaceholder')
            }
          />
        </label>
        {error ? (
          <p role="alert" className="mt-2 text-sm text-danger-text">
            {error.message}
          </p>
        ) : null}
      </DialogContent>
    </Dialog>
  );
}

export function ServerDiscovery({
  server: s,
  isAdmin,
}: {
  readonly server: AdminServerDetail;
  readonly isAdmin: boolean;
}) {
  const { t } = useTranslation('servers');
  const queryClient = useQueryClient();
  const [asking, setAsking] = useState<'hide' | 'unhide' | null>(null);
  const category = CATEGORIES.find((c) => c === s.discovery.category);
  const d = s.discovery;
  const change = useMutation({
    mutationFn: ({ action, reason }: { action: Action; reason?: string }) =>
      api.post(
        `${routes.A}/guilds/${s.id}/discovery/${action}`,
        reason === undefined ? {} : { reason },
      ),
    onSuccess: () => {
      setAsking(null);
      void queryClient.invalidateQueries();
    },
  });

  return (
    <Section
      title={t('discovery.title')}
      className="lg:col-span-2"
      actions={
        <div className="flex flex-wrap items-center gap-2">
          {isAdmin ? (
            <Button
              variant="secondary"
              size="sm"
              disabled={change.isPending}
              onClick={() => {
                change.mutate({ action: d.featuredAt === null ? 'feature' : 'unfeature' });
              }}
            >
              <Star aria-hidden="true" />
              {d.featuredAt === null ? t('discovery.feature') : t('discovery.unfeature')}
            </Button>
          ) : null}
          <Button
            variant={d.hiddenAt === null ? 'danger' : 'secondary'}
            size="sm"
            onClick={() => {
              setAsking(d.hiddenAt === null ? 'hide' : 'unhide');
            }}
          >
            <EyeOff aria-hidden="true" />
            {d.hiddenAt === null ? t('discovery.hide') : t('discovery.unhide')}
          </Button>
        </div>
      }
    >
      <div className="mb-3 flex flex-wrap items-center gap-2 text-sm">
        {d.visible ? (
          <Tag tone="good">{t('discovery.visible')}</Tag>
        ) : (
          <Tag>{t('discovery.notVisible')}</Tag>
        )}
        {d.featuredAt ? <Tag tone="accent">{t('discovery.featured')}</Tag> : null}
        {d.hiddenAt ? <Tag tone="bad">{t('discovery.hiddenByStaff')}</Tag> : null}
        {d.reason ? (
          <span className="text-secondary">
            {t(`discovery.whyNot.${WHY_NOT_LISTED[d.reason]}`)}
          </span>
        ) : null}
      </div>
      {d.featuredAt !== null && !d.enabled ? (
        <p className="mb-3 text-sm text-warning">{t('discovery.featuredNotListed')}</p>
      ) : null}
      <dl className="grid gap-3 sm:grid-cols-2">
        <Field label={t('discovery.description')}>
          {d.description === null ? (
            <span className="text-muted">{t('discovery.noDescription')}</span>
          ) : (
            <span className="whitespace-pre-line">{d.description}</span>
          )}
        </Field>
        <Field label={t('discovery.categoryAndTags')}>
          {d.category === null
            ? t('discovery.noCategory')
            : category
              ? t(`discovery.categories.${category}`)
              : d.category}
          {d.tags.length > 0 ? ` · ${d.tags.join(', ')}` : ''}
        </Field>
        {d.featuredAt ? (
          <Field label={t('discovery.featuredSince')}>{formatDate(d.featuredAt)}</Field>
        ) : null}
        {d.hiddenAt ? (
          <Field label={t('discovery.hiddenSince')}>{formatDate(d.hiddenAt)}</Field>
        ) : null}
      </dl>
      {change.error && asking === null ? (
        <p role="alert" className="mt-2 text-sm text-danger-text">
          {change.error.message}
        </p>
      ) : null}

      {/* Removing it from Discovery is a decision with a notice to its owner (docs/18, decided
          on 2 November, point 2); putting it back, a reason for the log, and it lifts it. */}
      {asking === 'hide' ? (
        <DecisionDialog
          open
          mode="remove_piece"
          onClose={() => {
            setAsking(null);
          }}
          subject={{ kind: 'server', id: s.id, name: s.name }}
          piece={{
            kind: 'discovery_listing',
            endpoint: `/guilds/${s.id}/discovery/hide`,
            title: t('discovery.hideTitle', { name: s.name }),
            action: t('discovery.hide'),
            view: (
              <div className="rounded-ui bg-surface-ground p-3 text-sm ring-1 ring-inset ring-line">
                <p className="font-semibold text-primary">{s.name}</p>
                <p className="mt-0.5 whitespace-pre-line text-secondary">
                  {d.description ?? t('discovery.noDescription')}
                </p>
                <p className="mt-2 text-muted">{t('discovery.hideText')}</p>
              </div>
            ),
          }}
          onDone={() => {
            void queryClient.invalidateQueries();
          }}
        />
      ) : null}
      <ReasonDialog
        key={asking ?? 'closed'}
        open={asking === 'unhide'}
        action="unhide"
        name={s.name}
        pending={change.isPending}
        error={change.error}
        onClose={() => {
          setAsking(null);
        }}
        onDone={(reason) => {
          change.mutate({ action: 'unhide', reason });
        }}
      />
    </Section>
  );
}
