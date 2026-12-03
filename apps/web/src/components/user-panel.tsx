import type { UserStatus } from '@klang/shared';
import {
  Avatar,
  IconButton,
  Menu,
  MenuContent,
  MenuItem,
  MenuRadioGroup,
  MenuRadioItem,
  MenuSeparator,
  MenuTrigger,
  Presence,
  cn,
} from '@klang/ui';
import { Settings, UserRound, X } from '@klang/ui/icons';
import { SmilePlus } from 'lucide-react';
import { useState } from 'react';
import { useTranslation } from 'react-i18next';

import { selectUser, useCustomStatus, useGatewayStore } from '../lib/gateway-store.js';
import { gateway } from '../lib/gateway.js';
import { openSettings } from '../lib/subscription.js';

import { GameBar, MyGameUnderName } from './activity.js';
import { CustomStatusDialog, CustomStatusLine, useSetCustomStatus } from './custom-status.js';
import { SettingsDialog } from './settings-dialog.js';
import { StreamerModeMenuItem } from './streamer-mode.js';
import { VoiceBar, VoiceButtons } from './voice.js';

/**
 * The statuses you can pick, the way you'd say them. "Invisible" is for you: the others see
 * you offline. The name of each one is `card.status.<value>`; here, only the key of the
 * line that explains what it does, translated when painted.
 */
const STATUSES: readonly {
  readonly value: UserStatus;
  readonly explanation?: 'card.explanation.dnd' | 'card.explanation.invisible';
}[] = [
  { value: 'online' },
  { value: 'idle' },
  { value: 'dnd', explanation: 'card.explanation.dnd' },
  { value: 'invisible', explanation: 'card.explanation.invisible' },
];

/**
 * Who you are, bottom left.
 *
 * It sits below the rail **and** the list, edge to edge of the frame: it belongs to neither
 * column, it's yours and goes with you wherever you go. It floats over the frame like a
 * card; since Phase 5 it's also where the voice bar lives.
 *
 * Clicking it opens your custom status (Klang 0.0.28: set it, edit it or clear it), your status
 * (online, idle, do not disturb, invisible) and, below, streamer
 * mode (turn it on or off without going to Settings) and your profile, which is where everyone
 * goes looking for it. The profile is edited in Settings ›
 * Profile: "Edit profile" opens settings there, and whoever goes into Settings looking for
 * it finds it too.
 */
export function UserPanel({ className }: { readonly className?: string | undefined }) {
  const { t } = useTranslation('people');
  const me = useGatewayStore(selectUser);
  const custom = useCustomStatus(me?.id);
  const clearStatus = useSetCustomStatus();
  const [editingStatus, setEditingStatus] = useState(false);

  if (!me) return null;

  // Your status is the one you picked, not the one the others see: invisible isn't
  // "offline" for whoever is using it. (The dot is, though: the empty ring.)
  const status: UserStatus = me.status === 'offline' ? 'online' : me.status;

  return (
    <div
      className={cn(
        // `contain-inline-size`: the card fits the column's width and doesn't decide it.
        // Without this, a long notice in the voice bar widened the whole column.
        'm-2 flex shrink-0 flex-col overflow-hidden rounded-card bg-surface-base shadow-raised contain-inline-size',
        className,
      )}
    >
      <GameBar />
      <VoiceBar />
      <div className="flex items-center gap-1 p-1.5">
        <Menu>
          <MenuTrigger asChild>
            <button
              type="button"
              aria-label={t('card.yourStatusAndProfile')}
              className="flex min-w-0 flex-1 items-center gap-2.5 rounded-ui p-1 text-left outline-none transition-colors duration-150 ease-out hover:bg-surface-hover focus-visible:outline-2 focus-visible:outline-accent-hover data-[state=open]:bg-surface-hover"
            >
              <Avatar
                name={me.displayName}
                src={me.avatarUrl}
                accentColor={me.accentColor}
                status={status}
              />

              <span className="min-w-0 flex-1 leading-tight">
                <span className="block truncate text-base font-semibold text-primary">
                  {me.displayName}
                </span>
                {/* While playing, the game instead of the status (the dot already says it). */}
                <MyGameUnderName userId={me.id} status={t(`card.status.${status}`)} />
              </span>
            </button>
          </MenuTrigger>
          <MenuContent side="top" align="start" className="w-72">
            {/* Your custom status first, as in Discord: what you say goes above how you're on. */}
            <MenuItem
              data-custom-status-item=""
              onSelect={() => {
                setEditingStatus(true);
              }}
            >
              <SmilePlus aria-hidden="true" />
              {custom ? (
                <span className="flex min-w-0 flex-col">
                  <CustomStatusLine status={custom} className="text-base text-primary" />
                  <span className="text-xs text-muted">{t('card.editCustomStatus')}</span>
                </span>
              ) : (
                t('card.setCustomStatus')
              )}
            </MenuItem>
            {custom ? (
              <MenuItem
                onSelect={() => {
                  clearStatus.mutate(null);
                }}
              >
                <X aria-hidden="true" />
                {t('card.clearCustomStatus')}
              </MenuItem>
            ) : null}
            <MenuSeparator />
            <MenuRadioGroup
              value={status}
              onValueChange={(value: UserStatus) => {
                if (value !== status) gateway.setOwnStatus(value);
              }}
            >
              {STATUSES.map((option) => (
                <MenuRadioItem
                  key={option.value}
                  value={option.value}
                  label={t(`card.status.${option.value}`)}
                  description={option.explanation ? t(option.explanation) : undefined}
                  icon={<Presence status={option.value} className="size-3" />}
                />
              ))}
            </MenuRadioGroup>
            <MenuSeparator />
            <StreamerModeMenuItem />
            <MenuItem
              onSelect={() => {
                openSettings('profile');
              }}
            >
              <UserRound aria-hidden="true" />
              {t('card.editProfile')}
            </MenuItem>
          </MenuContent>
        </Menu>

        <VoiceButtons />
        <IconButton
          label={t('card.settings')}
          animation="spin"
          size="sm"
          onClick={() => {
            openSettings();
          }}
        >
          <Settings aria-hidden="true" />
        </IconButton>
      </div>

      <SettingsDialog />
      <CustomStatusDialog open={editingStatus} onOpenChange={setEditingStatus} userId={me.id} />
    </div>
  );
}
