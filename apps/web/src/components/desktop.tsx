/**
 * What's only shown in the desktop app (docs/01): the screen and window picker, the new
 * version notice and its settings. In the browser they render nothing.
 */
import { platform, type CaptureSource, type ScreenPickerRequest } from '@klang/shared';
import { Button, Dialog, DialogContent, Switch, cn } from '@klang/ui';
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import { Monitor, AppWindow, RefreshCw } from 'lucide-react';
import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';

import {
  checkForUpdates,
  installUpdate,
  canCheckForUpdates,
  useAppUpdate,
} from '../lib/desktop.js';
import { gameWindowSource, rememberSource, takeRequestedWindow } from '../lib/screen-source.js';
import { openSettings } from '../lib/subscription.js';

const desktop = platform.desktop();

const LAUNCH_AT_STARTUP_KEY = ['desktop', 'launchAtStartup'] as const;

function CaptureSource({
  source,
  selected,
  onSelect,
  onShare,
}: {
  readonly source: CaptureSource;
  readonly selected: boolean;
  readonly onSelect: () => void;
  readonly onShare: () => void;
}) {
  return (
    <button
      type="button"
      aria-pressed={selected}
      onClick={onSelect}
      onDoubleClick={onShare}
      className={cn(
        'group flex flex-col gap-2 rounded-card p-2 text-left outline-none transition-colors duration-150 ease-out focus-visible:outline-2 focus-visible:outline-accent-hover',
        selected ? 'bg-surface-selected ring-2 ring-accent' : 'hover:bg-surface-raised',
      )}
    >
      <img
        src={source.thumbnail}
        alt=""
        className="aspect-video w-full rounded-ui bg-black object-contain ring-1 ring-line"
      />
      <span className="flex min-w-0 items-center gap-2 text-sm">
        {source.icon ? (
          <img src={source.icon} alt="" className="size-4 shrink-0" />
        ) : source.type === 'screen' ? (
          <Monitor aria-hidden="true" className="size-4 shrink-0 text-muted" />
        ) : (
          <AppWindow aria-hidden="true" className="size-4 shrink-0 text-muted" />
        )}
        <span className="truncate">{source.name}</span>
      </span>
    </button>
  );
}

/**
 * What to share, with thumbnails. The main process opens it when the call asks for the
 * screen; answering (or closing) returns the choice and publishing continues just like in the
 * browser.
 */
export function ScreenPicker() {
  const { t } = useTranslation(['people', 'common']);
  const [request, setRequest] = useState<ScreenPickerRequest | null>(null);
  const [selected, setSelected] = useState<string | null>(null);
  // The values are the bridge's source types (`CaptureSource['type']`).
  const [kind, setKind] = useState<'screen' | 'window'>('screen');
  const [withSound, setWithSound] = useState(true);
  /** The game's window, if it comes preselected: it goes first, so it's seen without looking. */
  const [first, setFirst] = useState<string | null>(null);

  useEffect(
    () =>
      desktop?.onScreenPickerRequest((incoming) => {
        setRequest(incoming);
        // From the game card: its window, already selected.
        const game = takeRequestedWindow();
        const gameSource = game ? gameWindowSource(incoming, game) : null;
        setFirst(gameSource);
        if (gameSource) {
          setKind('window');
          setSelected(gameSource);
          return;
        }
        setKind('screen');
        // With a single screen, it comes selected: the usual thing is to share it.
        const screens = incoming.sources.filter((f) => f.type === 'screen');
        setSelected(screens.length === 1 ? (screens[0]?.id ?? null) : null);
      }),
    [],
  );

  if (!desktop || !request) return null;

  const respond = (id: string | null): void => {
    // For voice: if it's a game's window, the screen starts in motion mode.
    rememberSource(request.sources.find((f) => f.id === id) ?? null);
    desktop.chooseScreen(
      id === null ? null : { id, withAudio: withSound && request.audioAvailable },
    );
    setRequest(null);
  };
  const visible = request.sources
    .filter((f) => f.type === kind)
    .sort((a, b) => Number(b.id === first) - Number(a.id === first));
  const hasWindows = request.sources.some((f) => f.type === 'window');

  return (
    <Dialog
      open
      onOpenChange={(open: boolean) => {
        if (!open) respond(null);
      }}
    >
      <DialogContent
        title={t('desktop.screenShare')}
        size="lg"
        footer={
          <>
            {request.audioAvailable ? (
              <label className="mr-auto flex items-center gap-2.5 text-sm">
                <Switch
                  label={t('desktop.withAudio')}
                  checked={withSound}
                  onCheckedChange={setWithSound}
                />
                {t('desktop.withAudio')}
              </label>
            ) : null}
            <Button
              variant="ghost"
              onClick={() => {
                respond(null);
              }}
            >
              {t('common:actions.cancel')}
            </Button>
            <Button
              disabled={selected === null}
              onClick={() => {
                respond(selected);
              }}
            >
              {t('desktop.share')}
            </Button>
          </>
        }
      >
        {request.permission === 'denied' ? (
          <div className="mb-4 flex flex-wrap items-center gap-3 rounded-ui bg-warning/10 px-4 py-3 text-sm ring-1 ring-inset ring-warning/40">
            <p className="min-w-0 flex-1">{t('desktop.macPermission')}</p>
            <Button
              size="sm"
              variant="secondary"
              onClick={() => {
                desktop.openScreenPermission();
              }}
            >
              {t('desktop.openSystemSettings')}
            </Button>
          </div>
        ) : null}

        {hasWindows ? (
          <div role="tablist" aria-label={t('desktop.whatToShare')} className="mb-3 flex gap-1">
            {(['screen', 'window'] as const).map((value) => (
              <button
                key={value}
                role="tab"
                type="button"
                aria-selected={kind === value}
                onClick={() => {
                  setKind(value);
                }}
                className="h-8 rounded-full px-3 text-sm font-medium text-secondary hover:bg-surface-hover aria-selected:bg-surface-selected aria-selected:text-primary"
              >
                {value === 'screen' ? t('desktop.screens') : t('desktop.windows')}
              </button>
            ))}
          </div>
        ) : null}

        {visible.length === 0 ? (
          <p className="py-10 text-center text-sm text-muted">{t('desktop.nothingToShare')}</p>
        ) : (
          <div className="grid grid-cols-2 gap-2 sm:grid-cols-3">
            {visible.map((source) => (
              <CaptureSource
                key={source.id}
                source={source}
                selected={selected === source.id}
                onSelect={() => {
                  setSelected(source.id);
                }}
                onShare={() => {
                  respond(source.id);
                }}
              />
            ))}
          </div>
        )}
      </DialogContent>
    </Dialog>
  );
}

/** Settings › Desktop: launching with the system, and which version you have. */
export function DesktopSettings() {
  const { t } = useTranslation('people');
  const queryClient = useQueryClient();
  const launchAtStartup = useQuery({
    queryKey: LAUNCH_AT_STARTUP_KEY,
    queryFn: () => desktop?.getLaunchAtLogin() ?? Promise.resolve(false),
    enabled: desktop !== null,
  });
  const set = useMutation({
    mutationFn: (enabled: boolean) => desktop?.setLaunchAtLogin(enabled) ?? Promise.resolve(),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: LAUNCH_AT_STARTUP_KEY });
    },
  });
  if (!desktop) return null;

  return (
    <div className="flex max-w-xl flex-col divide-y divide-line">
      <div data-setting="launch-at-login" className="flex items-center justify-between gap-6 py-3">
        <div className="min-w-0">
          <p className="text-base text-primary">{t('desktop.startup')}</p>
          <p className="text-sm text-muted">{t('desktop.startupExplanation')}</p>
        </div>
        <Switch
          label={t('desktop.startup')}
          checked={launchAtStartup.data ?? false}
          disabled={launchAtStartup.isPending || set.isPending}
          onCheckedChange={(enabled) => {
            set.mutate(enabled);
          }}
        />
      </div>
      <div data-setting="close-to-tray" className="flex items-center justify-between gap-6 py-3">
        <div className="min-w-0">
          <p className="text-base text-primary">{t('desktop.closeWindow')}</p>
          <p className="text-sm text-muted">{t('desktop.closeWindowExplanation')}</p>
        </div>
      </div>
      <div data-setting="notifications" className="flex items-center justify-between gap-6 py-3">
        <div className="min-w-0">
          <p className="text-base text-primary">{t('desktop.notifications')}</p>
          <p className="text-sm text-muted">{t('desktop.notificationsExplanation')}</p>
        </div>
        <Button
          variant="secondary"
          size="sm"
          onClick={() => {
            openSettings('notifications', 'desktop-notifications');
          }}
        >
          {t('desktop.configureNotifications')}
        </Button>
      </div>
      {canCheckForUpdates ? (
        <UpdatesRow version={desktop.version} />
      ) : (
        <p className="py-3 text-sm text-muted">
          {t('desktop.version', { version: desktop.version })}
        </p>
      )}
    </div>
  );
}

/**
 * Your version and "Check for updates": the same as the tray menu. What happens arrives
 * from the main process (including the check every four hours).
 */
function UpdatesRow({ version }: { readonly version: string }) {
  const { t } = useTranslation('people');
  const status = useAppUpdate((s) => s.status);
  const line = ((): string => {
    switch (status?.status) {
      case 'checking':
        return t('desktop.checkingForUpdates');
      case 'up-to-date':
        return t('desktop.upToDate', { version });
      case 'error':
        return t('desktop.checkFailed');
      case 'downloading':
        return t('desktop.downloading', {
          version: status.version,
          percent: status.percent,
        });
      case 'ready':
        return t('desktop.ready', { version: status.version });
      default:
        return t('desktop.version', { version });
    }
  })();
  const busy = status?.status === 'checking' || status?.status === 'downloading';

  return (
    <div data-setting="updates" className="flex items-center justify-between gap-6 py-3">
      <div className="min-w-0">
        <p className="text-base text-primary">{t('desktop.updates')}</p>
        <p role="status" className="text-sm text-muted tabular-nums">
          {line}
        </p>
      </div>
      {status?.status === 'ready' ? (
        <Button size="sm" onClick={installUpdate}>
          <RefreshCw aria-hidden="true" />
          {t('desktop.restart')}
        </Button>
      ) : (
        <Button variant="secondary" size="sm" disabled={busy} onClick={checkForUpdates}>
          <RefreshCw
            aria-hidden="true"
            className={cn(status?.status === 'checking' && 'motion-safe:animate-spin')}
          />
          {t('desktop.checkForUpdates')}
        </Button>
      )}
    </div>
  );
}
