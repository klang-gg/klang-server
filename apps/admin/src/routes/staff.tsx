/** The platform's staff (admins only): who's in it, with what role and whether they have 2FA. */
import type { StaffRole } from '@klang/shared';
import { Button } from '@klang/ui';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { useTranslation } from 'react-i18next';

import { PageHeader, Loading, Tag, LoadError, PersonLink, Section } from '../components/common.js';
import { api } from '../lib/api.js';
import { formatDate } from '../lib/format.js';
import { routes, useStaff, useMe } from '../lib/queries.js';

export function Staff() {
  const { t } = useTranslation(['users', 'common']);
  const staff = useStaff();
  const me = useMe();
  const queryClient = useQueryClient();
  const [newId, setNewId] = useState('');
  const change = useMutation({
    mutationFn: ({ userId, role }: { userId: string; role: StaffRole | null }) =>
      api.put(`${routes.A}/staff/${userId}`, { role }),
    onSuccess: () => {
      setNewId('');
      void queryClient.invalidateQueries({ queryKey: ['staff'] });
    },
  });

  return (
    <>
      <PageHeader title={t('staff.title')} description={t('staff.description')} />
      {staff.isPending ? (
        <Loading />
      ) : staff.error ? (
        <LoadError error={staff.error} />
      ) : (
        <ul aria-label={t('staff.title')} className="mb-6 flex flex-col gap-1">
          {staff.data.map((m) => {
            const isMe = m.user.id === me.data?.user.id;
            return (
              <li
                key={m.user.id}
                className="flex flex-wrap items-center gap-x-3 gap-y-2 rounded-card bg-surface-raised px-4 py-2.5 shadow-raised"
              >
                {/* On mobile, the person on their own line and the controls below. */}
                <span className="flex min-w-0 flex-1 basis-full sm:basis-0">
                  <PersonLink person={m.user} />
                </span>
                {m.twoFactorEnabled ? null : <Tag tone="warning">{t('staff.noTwoFactor')}</Tag>}
                <span className="hidden text-xs text-muted md:block">
                  {t('staff.since', { date: formatDate(m.createdAt) })}
                </span>
                {isMe ? (
                  <>
                    <Tag tone="accent">{t(`common:roles.${m.role}`)}</Tag>
                    <Tag>{t('staff.you')}</Tag>
                  </>
                ) : (
                  <>
                    <select
                      aria-label={t('staff.roleOf', { name: m.user.displayName })}
                      value={m.role}
                      disabled={change.isPending}
                      onChange={(e) => {
                        change.mutate({ userId: m.user.id, role: e.target.value as StaffRole });
                      }}
                      className="h-8 rounded-ui bg-surface-ground px-2 text-sm ring-1 ring-inset ring-line"
                    >
                      <option value="moderator">{t('common:roles.moderator')}</option>
                      <option value="admin">{t('common:roles.admin')}</option>
                    </select>
                    <Button
                      size="sm"
                      variant="ghost"
                      disabled={change.isPending}
                      onClick={() => {
                        change.mutate({ userId: m.user.id, role: null });
                      }}
                    >
                      {t('common:remove')}
                    </Button>
                  </>
                )}
              </li>
            );
          })}
        </ul>
      )}

      <Section title={t('staff.addTitle')} className="max-w-xl">
        <p className="mb-3 text-sm text-secondary">{t('staff.addText')}</p>
        <form
          className="flex gap-2"
          onSubmit={(e) => {
            e.preventDefault();
            change.mutate({ userId: newId.trim(), role: 'moderator' });
          }}
        >
          <input
            value={newId}
            onChange={(e) => {
              setNewId(e.target.value);
            }}
            inputMode="numeric"
            placeholder={t('staff.accountId')}
            aria-label={t('staff.accountId')}
            className="h-9 flex-1 rounded-ui bg-surface-ground px-3 text-sm outline-none ring-1 ring-inset ring-line focus:ring-accent-hover/60"
          />
          <Button type="submit" disabled={!/^\d{1,20}$/.test(newId.trim()) || change.isPending}>
            {t('common:add')}
          </Button>
        </form>
        {change.error ? <LoadError error={change.error} /> : null}
      </Section>
    </>
  );
}
