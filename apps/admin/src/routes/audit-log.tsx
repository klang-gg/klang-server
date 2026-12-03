/**
 * The staff's audit log (admins only): everything the staff has done or looked at. It's
 * append-only: the database rejects editing or deleting rows.
 *
 * From 0.0.22 with filters (docs/02, the staff audit log): who, what, on what and the reason's
 * text, each one by its index; the text, only over the last 90 days (it's said under the box).
 */
import { useState } from 'react';
import { useTranslation } from 'react-i18next';

import { AuditFiltersBar, AuditRows } from '../components/audit-log-list.js';
import { PageHeader, Loading, LoadError, LoadMore, Empty } from '../components/common.js';
import { useFilteredAuditLog, type AuditFilters } from '../lib/decisions.js';
import { useStaff } from '../lib/queries.js';

export function AuditLog() {
  const { t } = useTranslation(['users', 'decisions', 'common']);
  const [filters, setFilters] = useState<AuditFilters>({});
  const log = useFilteredAuditLog(filters);
  const staff = useStaff();
  const rows = log.data?.pages.flatMap((p) => p.items) ?? [];
  const filtered = Object.values(filters).some(Boolean);

  return (
    <>
      <PageHeader title={t('auditLog.title')} description={t('auditLog.description')} />
      <AuditFiltersBar value={filters} onChange={setFilters} staff={staff.data ?? []} />
      {log.isPending ? (
        <Loading />
      ) : log.error ? (
        <LoadError error={log.error} />
      ) : rows.length === 0 ? (
        <Empty>{filtered ? t('decisions:audit.noMatch') : t('common:empty')}</Empty>
      ) : (
        <AuditRows rows={rows} label={t('auditLog.label')} />
      )}
      <LoadMore
        hasMore={log.hasNextPage}
        loading={log.isFetchingNextPage}
        onLoad={() => {
          void log.fetchNextPage();
        }}
      />
    </>
  );
}
