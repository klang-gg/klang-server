import {
  selectStatus,
  useGatewayStore,
  useServer,
  type GatewayStatus,
} from '@klang/client/gateway-store';
import { ErrorCode } from '@klang/shared';
import { TooltipProvider, cn } from '@klang/ui';
import {
  Outlet,
  useMatchRoute,
  useNavigate,
  useRouter,
  useRouterState,
  useSearch,
} from '@tanstack/react-router';
import { useCallback, useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';

import { ApplyAppearance } from '../components/apply-appearance.js';
import { AuthIllustration, type AuthIllustrationSlide } from '../components/auth-illustration.js';
import { BrowserNotificationsPrompt } from '../components/browser-notifications-prompt.js';
import { IncomingCall, CallRingtone } from '../components/call.js';
import { ConversationList } from '../components/conversation-list.js';
import { DecisionNoticeDialog } from '../components/decision-notice.js';
import { ScreenPicker } from '../components/desktop.js';
import { SignedOutHeader, DiscoverySidebar } from '../components/discovery.js';
import { InboxShortcut } from '../components/inbox.js';
import { ModifiedClientNotice } from '../components/modified-client-notice.js';
import { PlatformBannerStrip } from '../components/platform-banner.js';
import { AccountDeletionScreen } from '../components/privacy-settings.js';
import { ActiveProfileCard } from '../components/profile-card.js';
import { QuickSwitcher } from '../components/quick-switcher.js';
import { ReportDialog } from '../components/report-dialog.js';
import { WarningScreen, SanctionScreen } from '../components/sanction.js';
import { ServerProfileEditor } from '../components/server-profile-editor.js';
import { ServerRail } from '../components/server-rail.js';
import { ServerSidebar } from '../components/server-sidebar.js';
import { SessionErrorScreen } from '../components/session-error-screen.js';
import { OpenThemeDialog } from '../components/shared-themes.js';
import { SidebarResizer } from '../components/sidebar-resizer.js';
import { StatsColumn } from '../components/stats/stats-column.js';
import { StreamerModeBanner } from '../components/streamer-mode.js';
import { PastDueNotice } from '../components/subscription.js';
import { TitleBar } from '../components/title-bar.js';
import { UserPanel } from '../components/user-panel.js';
import { ScreenShareViewer } from '../components/voice.js';
import { useAccountLanguage } from '../i18n/react.js';
import { useAccountDeletion } from '../lib/account.js';
import { ApiRequestError } from '../lib/api.js';
import {
  registerNavigation,
  useNotifyLoaded,
  useDesktopBadge,
  useDesktopLinks,
} from '../lib/desktop.js';
import { useGameDetection } from '../lib/games.js';
import { usePlatformModeration } from '../lib/platform-moderation.js';
import { isPublicRoute } from '../lib/redirect.js';
import { useCurrentUser, useSettings } from '../lib/session.js';
import { useStreamingDetection } from '../lib/streamer-mode.js';
import { useGatewayConnection } from '../lib/use-gateway.js';
import { useVoiceShortcutsListener } from '../lib/voice-shortcuts.js';
import { useVoice } from '../lib/voice.js';

/** The text key for each status; it's translated when painting. */
const STATUS_KEYS = {
  connecting: 'connection.connecting',
  resuming: 'connection.recovering',
  reconnecting: 'connection.retrying',
  disconnected: 'connection.offline',
} as const satisfies Record<Exclude<GatewayStatus, 'ready'>, string>;

/**
 * Connection status.
 *
 * When everything's fine nothing is shown: a permanent "connected" badge is noise
 * nobody looks at. It only shows up when there's something the user should know, and
 * it uses shape —the pulsing dot— as well as color.
 */
function ConnectionBanner() {
  const status = useGatewayStore(selectStatus);
  if (status === 'ready') return null;

  return <ConnectionNotice status={status} />;
}

/** How long the connection has to take to come back before it's announced. */
const NOTICE_DELAY_MS = 1500;

/**
 * The notice, shown if the connection takes a while to come back. A normal resume takes
 * less than a second: announcing each one was a flicker that pushed the screen and went
 * away. It mounts when the connection is lost and unmounts when it's recovered, so the
 * wait starts from zero every time.
 */
function ConnectionNotice({ status }: { readonly status: Exclude<GatewayStatus, 'ready'> }) {
  const { t } = useTranslation('people');
  const [visible, setVisible] = useState(false);
  useEffect(() => {
    const timer = setTimeout(() => {
      setVisible(true);
    }, NOTICE_DELAY_MS);
    return () => {
      clearTimeout(timer);
    };
  }, []);
  if (!visible) return null;

  return (
    <p
      role="status"
      className="flex h-8 shrink-0 animate-[fade-in_200ms_var(--ease-out)] items-center justify-center gap-2 text-sm text-secondary"
    >
      <span aria-hidden="true" className="size-1.5 animate-pulse rounded-full bg-warning" />
      {t(STATUS_KEYS[status])}
    </p>
  );
}

/**
 * The app shell (docs/08-diseno.md).
 *
 *   ┌ frame ──────────────────────────────────────────────┐
 *   │ rail 72 │ list 264  │ ╭ panel ───────────────────╮  │
 *   │         │           │ │ conversation │ people    │  │
 *   │         │           │ ╰──────────────────────────╯  │
 *   └─────────────────────────────────────────────────────┘
 *
 * The rail and the list are the frame: they take you from one place to another and share
 * a background. What you're doing lives in the panel, which floats over the frame with a
 * thread of light and rounded corners. That way the eye knows without thinking where the
 * content is.
 *
 * Below tablet width the columns stack: you see the list **or** the conversation, and the
 * panel takes the whole screen with no margin or corners, which on a phone only take up
 * room.
 */
/**
 * The route's page. With a screen viewer enlarged on top, it's `inert`: it can't be
 * focused with Tab and doesn't take what's typed without focus, which goes to the
 * viewer's chat if it's open (docs/05, text in voice channels). It stays mounted:
 * when the screen is minimized it comes back as it was, with its scroll and its draft.
 */
function PageUnderViewer() {
  const covered = useVoice((state) => state.viewerCovers);
  return (
    <div className="contents" inert={covered}>
      <Outlet />
    </div>
  );
}

/** Which bit of the app goes with each sign-in screen, or none (invite, legal…). */
function illustrationFor(pathname: string): AuthIllustrationSlide | null {
  if (pathname === '/') return 'invite';
  if (pathname.startsWith('/auth/register')) return 'free';
  if (pathname.startsWith('/auth/')) return 'voice';
  return null;
}

export function Layout() {
  const { data: user, isPending, error, failureReason, isFetching, refetch } = useCurrentUser();
  // On pressing "Try again", the query goes back to `pending` and loses the error: this
  // keeps the failure screen (with the button busy) until there's a response, instead
  // of a black frame.
  const [retrying, setRetrying] = useState(false);
  // A sanction that prevents signing in arrives as an API error or as a gateway close.
  const sanctioned =
    usePlatformModeration((s) => s.sanctioned) ||
    (error instanceof ApiRequestError && error.code === ErrorCode.ACCOUNT_SANCTIONED);
  // With deletion requested (phase 9), the same: the API only allows recovering it.
  const pendingDeletion =
    useAccountDeletion((s) => s.deletionScheduledFor !== null) ||
    (error instanceof ApiRequestError && error.code === ErrorCode.ACCOUNT_PENDING_DELETION);
  const blocked = sanctioned || pendingDeletion;
  const { data: settings, isError: settingsFailed } = useSettings(Boolean(user) && !blocked);
  // With an unacknowledged warning, the app stays alive underneath (a call isn't cut) but
  // can't be touched: `inert` takes it out of focus and clicks.
  const hasWarning = usePlatformModeration((s) => s.warnings.length > 0);
  const matchRoute = useMatchRoute();
  // The address already loaded, not that of a navigation in progress.
  const rendered = useRouterState({ select: (s) => s.resolvedLocation ?? s.location });
  const router = useRouter();

  useAccountLanguage(settings?.locale);
  useDesktopBadge();
  // Clicking a system notification leads to its conversation.
  const navigate = useNavigate();
  useEffect(
    () =>
      registerNavigation((destination) => {
        if (destination === 'friends') {
          void navigate({ to: '/messages' });
          return;
        }
        const { guildId, channelId } = destination;
        if (guildId) {
          void navigate({ to: '/servers/$guildId/$channelId', params: { guildId, channelId } });
        } else {
          void navigate({ to: '/messages/$channelId', params: { channelId } });
        }
      }),
    [navigate],
  );
  // An invite opened from the browser with the app installed (`klang://`).
  const openInvite = useCallback(
    (code: string) => {
      void navigate({ to: '/invite/$code', params: { code } });
    },
    [navigate],
  );
  useDesktopLinks(openInvite);
  useGatewayConnection(Boolean(user) && !blocked);
  // On desktop, what you're playing (only if "Show what you’re playing" is on).
  useGameDetection(Boolean(user) && !blocked);
  // Automatic streamer mode: if the desktop app sees OBS or a similar program open.
  useStreamingDetection(Boolean(user) && !blocked);
  // Mute and deafen with a shortcut (on desktop, also with the window in the background).
  useVoiceShortcutsListener(Boolean(user) && !blocked);

  // In a server, the middle column is its channel list instead of the direct
  // messages. On mobile, entering the server (without a channel) is that list.
  const serverMatch = matchRoute({ to: '/servers/$guildId', fuzzy: true });
  const server = useServer(serverMatch === false ? null : serverMatch.guildId);
  const showingList = Boolean(
    matchRoute({ to: '/messages' }) || matchRoute({ to: '/servers/$guildId' }),
  );
  const legal = Boolean(
    matchRoute({ to: '/legal/privacy' }) ||
    matchRoute({ to: '/legal/terms' }) ||
    matchRoute({ to: '/legal/developers' }),
  );
  const onDiscover = Boolean(matchRoute({ to: '/discover' }));
  // A server's stats: the column is its dashboards, not its channels.
  const onStats = matchRoute({ to: '/servers/$guildId/stats' }) !== false;
  const search: { panel?: unknown } = useSearch({ strict: false });

  // On desktop, the loading screen goes away when what's underneath is already what will
  // be seen: sign-in, or the app with its theme and connected.
  const signedIn = Boolean(user) && !blocked && !legal;

  // Without a session (a 401 leaves `null`; no response is `undefined`), a private route
  // isn't reached: the router sends it to sign-in before loading it (router.tsx). If you're
  // still on one (the session went away without reloading), nothing is painted and the
  // router is asked to check again, since it's the one that knows how to go to sign-in and back.
  const privateWithoutSession = user === null && !blocked && !isPublicRoute(rendered.pathname);
  useEffect(() => {
    if (privateWithoutSession) void router.invalidate();
  }, [privateWithoutSession, router]);
  useNotifyLoaded(
    legal || (!isPending && (!signedIn || settings !== undefined || settingsFailed)),
    signedIn,
  );

  // The legal texts are public and read the same with or without a session, sanctioned or
  // not: they don't wait to know who you are nor go inside the app's frame.
  if (legal) {
    return (
      <>
        <TitleBar />
        <Outlet />
      </>
    );
  }

  // It couldn't be known whether there's a session: neither a 401 (no session) nor a user.
  // It happens with a network failure, a 5xx, a 403 from something in front of the API or
  // a response that isn't a user. It's said, and retrying is offered; the inside isn't
  // mounted. Only if there was never a response: with the user already cached, a failure
  // refreshing it doesn't kick anyone out of the app.
  const failure = error ?? failureReason;
  if (user === undefined && !sanctioned && !pendingDeletion && (failure || retrying)) {
    return (
      <>
        <TitleBar />
        <SessionErrorScreen
          error={failure}
          busy={isFetching}
          onRetry={() => {
            setRetrying(true);
            void refetch().finally(() => {
              setRetrying(false);
            });
          }}
        />
      </>
    );
  }

  // While it's unknown whether there's a session nothing is painted: showing the sign-in
  // screen and changing it half a second later is worse than waiting that half second.
  if (isPending) return null;

  if (sanctioned) {
    return (
      <>
        <TitleBar />
        <SanctionScreen />
      </>
    );
  }

  if (pendingDeletion) {
    return (
      <>
        <TitleBar />
        <AccountDeletionScreen />
      </>
    );
  }

  if (!user) {
    if (privateWithoutSession) return null;

    // Discovery without an account (docs/00): full screen, with its header to sign in or
    // create the account. It doesn't fit in the narrow sign-in column.
    if (onDiscover) {
      return (
        <TooltipProvider delayDuration={400} skipDelayDuration={300}>
          <div className="fixed inset-0 flex flex-col overflow-hidden bg-surface-ground text-primary">
            <TitleBar />
            <SignedOutHeader />
            <main className="flex min-h-0 flex-1 bg-surface-base md:mx-2 md:mb-2 md:rounded-panel md:shadow-panel">
              <Outlet />
            </main>
          </div>
        </TooltipProvider>
      );
    }

    const illustration = illustrationFor(rendered.pathname);
    return (
      <TooltipProvider delayDuration={400} skipDelayDuration={300}>
        <div className="relative isolate flex min-h-dvh flex-col overflow-hidden bg-surface-ground text-primary">
          <TitleBar />
          {/* The only decoration in the whole app: a very faint glow and a fading grid,
              and on sign-in, sign-up and the welcome, a bit of the app on the right
              (ilustracion-de-entrada.tsx). It's here because this screen is the first thing
              someone who doesn't know us at all sees; inside, none. */}
          <div
            aria-hidden="true"
            className="pointer-events-none absolute inset-0 -z-10 bg-[linear-gradient(to_right,var(--border)_1px,transparent_1px),linear-gradient(to_bottom,var(--border)_1px,transparent_1px)] bg-[size:48px_48px] [mask-image:radial-gradient(ellipse_60%_50%_at_50%_0%,black,transparent)]"
          />
          <div
            aria-hidden="true"
            className={cn(
              'pointer-events-none absolute top-0 -z-10 h-[28rem] w-[48rem] -translate-x-1/2 -translate-y-1/2 rounded-full bg-accent opacity-[0.12] blur-[120px]',
              illustration ? 'left-1/2 lg:left-1/4' : 'left-1/2',
            )}
          />
          {illustration ? (
            // Sign-in, sign-up and the welcome: the form on the left and, on wide screens,
            // a bit of the app on the right (auth-illustration.tsx).
            <main className="flex w-full flex-1">
              <div className="flex flex-1 flex-col justify-center px-4 py-12 lg:px-16">
                <div className="mx-auto w-full max-w-[400px]">
                  <Outlet />
                </div>
              </div>
              <div className="hidden w-[min(52%,760px)] shrink-0 p-3 pl-0 lg:block">
                <AuthIllustration initialSlide={illustration} />
              </div>
            </main>
          ) : (
            <main className="mx-auto flex w-full max-w-[400px] flex-1 flex-col justify-center px-4 py-12">
              <Outlet />
            </main>
          )}
        </div>
      </TooltipProvider>
    );
  }

  return (
    <TooltipProvider delayDuration={400} skipDelayDuration={300}>
      {/* Fixed to the window and clipped: the page never scrolls, only what's inside.
          With `h-dvh` in the flow, anything positioned relative to the page (the drag
          hint at the end of a long channel list) stretched it, and with zoom you could
          scroll past the app. */}
      <div
        inert={hasWarning}
        className="frame-background fixed inset-0 flex flex-col overflow-hidden bg-surface-ground text-primary"
      >
        {/* The logo, the inbox and, on the desktop, "Update" (docs/07, the top bar). */}
        <TitleBar app />
        {/* The staff's notice to everyone (docs/02, platform_banners), first: it's the widest. */}
        <PlatformBannerStrip />
        <StreamerModeBanner />
        <BrowserNotificationsPrompt />
        <ConnectionBanner />
        <ModifiedClientNotice />
        <PastDueNotice />

        <div className="flex min-h-0 flex-1">
          {/* The frame: rail and list on top, and your card below both, edge to edge.
              On mobile, inside a conversation only the rail remains, and the card doesn't
              fit in 72 px: there it hides and comes back when going out to the list. */}
          <div
            className={`flex min-h-0 flex-col ${showingList ? 'min-w-0 flex-1 md:flex-none' : ''}`}
          >
            <div className="flex min-h-0 flex-1">
              <ServerRail />

              <div
                className={`relative ${showingList ? 'flex min-w-0 flex-1 md:flex-none' : 'hidden md:flex'}`}
              >
                {server && onStats ? (
                  <StatsColumn
                    server={server}
                    selected={typeof search.panel === 'string' ? search.panel : null}
                  />
                ) : server ? (
                  <ServerSidebar server={server} />
                ) : onDiscover ? (
                  <DiscoverySidebar />
                ) : (
                  <ConversationList />
                )}
                {/* Its width, dragged from the edge (lib/sidebar-width.ts): the same for all
                    of them, which read it from `w-sidebar`. */}
                <SidebarResizer />
              </div>
            </div>

            <UserPanel className={showingList ? undefined : 'max-md:hidden'} />
          </div>

          <main
            className={`relative min-w-0 flex-1 overflow-hidden bg-surface-base md:my-2 md:mr-2 md:rounded-panel md:shadow-panel ${
              showingList ? 'hidden md:flex' : 'flex'
            }`}
          >
            <PageUnderViewer />
            {/* The screen you're watching, on top of whatever's there: the call goes on. */}
            <ScreenShareViewer />
          </main>
        </div>
      </div>
      {/* You're being called: it shows wherever you are. And it rings, like the waiting tone. */}
      <IncomingCall />
      <CallRingtone />
      {/* Platform moderation: reporting, and what staff decide. */}
      <ReportDialog />
      <ScreenPicker />
      <WarningScreen />
      <DecisionNoticeDialog />
      {/* Your appearance and a link's theme (`/themes/:id`), over whatever you're doing. */}
      <ApplyAppearance active={!blocked} />
      <OpenThemeDialog />
      {/* The profile card of whoever was clicked, next to what was clicked (docs/08). */}
      <ActiveProfileCard />
      <ServerProfileEditor />
      {/* Ctrl+K (⌘K): jump anywhere by typing (docs/08, quick switcher). */}
      <QuickSwitcher />
      {/* Ctrl+I (⌘I): the inbox, from anywhere. */}
      <InboxShortcut />
    </TooltipProvider>
  );
}
