/**
 * Pausing a server's joins from the panel (docs/02, pausing joins from the panel; docs/18,
 * idea 10). It's the raid pause, set by the staff: while it lasts, whoever manages the server
 * sees "Paused by the Klang team" and can't resume it. It doesn't notify the owner with a
 * decision (decided on 2 November): it takes nothing away from anyone in particular.
 *
 * The same card as Settings › Safety in the app (docs/08, raid protection): paused, the amber
 * ring with the pause icon, until when and "Resume joins"; not paused, one line and "Pause
 * joins" with its menu of durations. Each change asks for a reason, which goes to both logs.
 */
import type { AdminServerDetail } from '@klang/shared';
import { Button, Dialog, DialogContent, Menu, MenuContent, MenuItem, MenuTrigger } from '@klang/ui';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { ChevronDown, Pause, ShieldAlert } from 'lucide-react';
import { useState } from 'react';
import { useTranslation } from 'react-i18next';

import { api } from '../lib/api.js';
import { formatDate } from '../lib/format.js';
import { routes } from '../lib/queries.js';

import { Section } from './common.js';

const DURATIONS = [
  { seconds: 3600, name: 'hour' },
  { seconds: 21_600, name: 'sixHours' },
  { seconds: 86_400, name: 'day' },
  { seconds: null, name: 'untilResumed' },
] as const;

export function JoinPause({ server }: { readonly server: AdminServerDetail }) {
  const { t } = useTranslation(['decisions', 'common']);
  const queryClient = useQueryClient();
  const pause = server.joinsPause ?? null;
  const [asking, setAsking] = useState<
    { pause: true; seconds: number | null } | { pause: false } | null
  >(null);
  const [reason, setReason] = useState('');
  const save = useMutation({
    mutationFn: () =>
      asking?.pause
        ? api.put(`${routes.A}/guilds/${server.id}/join-pause`, {
            durationSeconds: asking.seconds,
            reason: reason.trim(),
          })
        : api.delete(`${routes.A}/guilds/${server.id}/join-pause`, { reason: reason.trim() }),
    onSuccess: () => {
      setAsking(null);
      setReason('');
      void queryClient.invalidateQueries({ queryKey: ['server', server.id] });
    },
  });

  const pauseMenu = (
    <Menu>
      <MenuTrigger asChild>
        <Button size="sm" variant="secondary">
          {pause ? t('joins.pauseAsStaff') : t('joins.pause')}
          <ChevronDown aria-hidden="true" />
        </Button>
      </MenuTrigger>
      <MenuContent align="end">
        {DURATIONS.map((d) => (
          <MenuItem
            key={d.name}
            onSelect={() => {
              setAsking({ pause: true, seconds: d.seconds });
            }}
          >
            {t(`joins.durations.${d.name}`)}
          </MenuItem>
        ))}
      </MenuContent>
    </Menu>
  );

  return (
    <Section title={t('joins.title')}>
      {pause?.staff ? (
        <div
          data-join-pause="staff"
          className="flex flex-wrap items-start gap-3 rounded-card bg-warning/[0.07] p-3 ring-1 ring-inset ring-warning/40"
        >
          <Pause aria-hidden="true" className="mt-0.5 size-4 shrink-0 text-warning" />
          <div className="min-w-0 flex-1 text-sm">
            <p className="font-semibold text-primary">{t('joins.pausedByStaff')}</p>
            <p className="mt-0.5 text-secondary">
              {pause.until
                ? t('joins.until', { date: formatDate(pause.until) })
                : t('joins.untilResumed')}
            </p>
            <p className="mt-0.5 text-xs text-muted">{t('joins.ownerCant')}</p>
          </div>
          <Button
            size="sm"
            variant="secondary"
            onClick={() => {
              setAsking({ pause: false });
            }}
          >
            {t('joins.resume')}
          </Button>
        </div>
      ) : pause ? (
        <div
          data-join-pause="server"
          className="flex flex-wrap items-start gap-3 rounded-card p-3 ring-1 ring-inset ring-line"
        >
          {pause.automatic ? (
            <ShieldAlert aria-hidden="true" className="mt-0.5 size-4 shrink-0 text-warning" />
          ) : (
            <Pause aria-hidden="true" className="mt-0.5 size-4 shrink-0 text-muted" />
          )}
          <div className="min-w-0 flex-1 text-sm">
            <p className="font-medium text-primary">
              {pause.automatic ? t('joins.pausedByAlert') : t('joins.pausedByOwner')}
            </p>
            <p className="mt-0.5 text-secondary">
              {pause.until
                ? t('joins.until', { date: formatDate(pause.until) })
                : t('joins.untilResumed')}
            </p>
          </div>
          {pauseMenu}
        </div>
      ) : (
        <div data-join-pause="off" className="flex flex-wrap items-center gap-3">
          <p className="min-w-0 flex-1 text-sm text-secondary">{t('joins.open')}</p>
          {pauseMenu}
        </div>
      )}

      <Dialog
        open={asking !== null}
        onOpenChange={(next) => {
          if (!next) setAsking(null);
        }}
      >
        <DialogContent
          title={
            asking?.pause ? t('joins.pauseTitle', { name: server.name }) : t('joins.resumeTitle')
          }
          description={asking?.pause ? t('joins.pauseText') : t('joins.resumeText')}
          footer={
            <>
              <Button
                variant="ghost"
                onClick={() => {
                  setAsking(null);
                }}
              >
                {t('common:cancel')}
              </Button>
              <Button
                variant={asking?.pause ? 'danger' : 'primary'}
                disabled={reason.trim().length < 3 || save.isPending}
                onClick={() => {
                  save.mutate();
                }}
              >
                {asking?.pause ? t('joins.pauseAction') : t('joins.resume')}
              </Button>
            </>
          }
        >
          <textarea
            value={reason}
            rows={3}
            maxLength={1000}
            aria-label={t('joins.reason')}
            placeholder={t('joins.reasonPlaceholder')}
            onChange={(event) => {
              setReason(event.target.value);
            }}
            className="w-full resize-none rounded-ui bg-surface-ground px-3 py-2 text-base text-primary outline-none ring-1 ring-inset ring-line placeholder:text-muted focus:ring-2 focus:ring-accent-hover/70"
          />
          {save.error ? (
            <p role="alert" className="mt-2 text-sm text-danger-text">
              {save.error.message}
            </p>
          ) : null}
        </DialogContent>
      </Dialog>
    </Section>
  );
}
