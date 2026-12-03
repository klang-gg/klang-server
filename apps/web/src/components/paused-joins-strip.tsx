/**
 * The strip for paused joins, below the channel list, only for whoever manages the server
 * (docs/02, raid protection; docs/08). While the pause lasts, above all the one the
 * raid alert sets on its own, whoever can resume it has it in sight with its button, without
 * going to Settings: it's what they need to be able to do in the middle of a raid, or if the
 * alert fired because of a community that was genuinely joining.
 */
import { Permission, type Server } from '@klang/shared';
import { Button } from '@klang/ui';
import { CirclePause, ShieldAlert } from 'lucide-react';
import { useTranslation } from 'react-i18next';

import { useJoinsPauseUntilText, useJoinsPaused } from '../lib/raid-protection.js';
import { can, useJoinsPause } from '../lib/servers.js';

export function PausedJoinsStrip({ server }: { readonly server: Server }) {
  const { t } = useTranslation('servers');
  const inForce = useJoinsPaused(server);
  const formatUntil = useJoinsPauseUntilText();
  const resume = useJoinsPause(server.id);
  const pause = server.joinsPause;

  if (!inForce || !pause || !can(server.permissions, Permission.MANAGE_GUILD)) return null;

  const Icon = pause.automatic ? ShieldAlert : CirclePause;
  return (
    <div
      role="status"
      data-pause-banner={pause.automatic ? 'alert' : 'manual'}
      data-still-icons
      className="mx-2 mb-2 flex shrink-0 flex-col gap-1.5 rounded-card bg-surface-raised px-3 py-2.5 shadow-raised ring-1 ring-inset ring-warning/40"
    >
      <p className="flex items-start gap-2 text-sm font-medium text-primary">
        <Icon aria-hidden="true" className="mt-px size-4 shrink-0 text-warning" />
        <span className="min-w-0 text-pretty">
          {pause.automatic ? t('sidebar.pause.byAlert') : t('sidebar.pause.paused')}
        </span>
      </p>
      <div className="flex items-center gap-2 pl-6">
        <p className="min-w-0 flex-1 truncate text-xs text-secondary">{formatUntil(pause.until)}</p>
        <Button
          variant="secondary"
          size="sm"
          disabled={resume.isPending}
          onClick={() => {
            resume.mutate('resume');
          }}
        >
          {t('sidebar.pause.resume')}
        </Button>
      </div>
    </div>
  );
}
