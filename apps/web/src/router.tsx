import {
  DISCOVERY_CATEGORIES,
  formatGiftCode,
  normalizeGiftCode,
  looksLikeGiftCode,
  type DiscoveryCategory,
} from '@klang/shared';
import {
  createRootRoute,
  createRoute,
  createRouter,
  lazyRouteComponent,
  Navigate,
  redirect,
} from '@tanstack/react-router';
import type { ReactNode } from 'react';

import { MessageRequests } from './components/message-requests.js';
import { RouteError } from './components/route-error.js';
import { DeveloperTerms, PrivacyPolicy, TermsOfService } from './legal/pages.js';
import { internalIdOf, resolveIdAddress } from './lib/compat-ids.js';
import { useSelfHosted } from './lib/instance.js';
import { jumpToMessage } from './lib/notifications.js';
import { OLD_ROUTES, newAddress } from './lib/old-routes.js';
import { usePendingGiftCode } from './lib/overture.js';
import { queryClient } from './lib/query-client.js';
import { safeRedirect, isPublicRoute } from './lib/redirect.js';
import { currentUserKey, currentUserQueryOptions } from './lib/session.js';
import { settingsSectionFromUrl } from './lib/settings-index.js';
import { openSettings } from './lib/subscription.js';
import { openTheme } from './lib/themes.js';
import { Channel } from './routes/channel.js';
import { Discover } from './routes/discover.js';
import { Invite } from './routes/invite.js';
import { Layout } from './routes/layout.js';
import { Messages } from './routes/messages.js';
import { ForgotPassword, ResetPassword } from './routes/password-reset.js';
import { ServerChannel, ServerHome } from './routes/server.js';
import { SignIn } from './routes/sign-in.js';
import { SignUp } from './routes/sign-up.js';
import { Stats } from './routes/stats.js';
import { Subscription } from './routes/subscription.js';
import { Welcome } from './routes/welcome.js';

/**
 * Routes defined in code, not generated from the file system. There are few screens:
 * the build step and the generated file you'd have to keep in sync aren't worth it.
 *
 * URLs are in English, like those of any product that's linked from outside (an invite,
 * an email, the return from a payment): they don't depend on the language of whoever
 * opens them. The old ones, in Spanish, redirect to these (lib/old-routes.ts).
 */
const rootRoute = createRootRoute({
  component: Layout,
  /**
   * Without a session, a private route leads to sign-in, remembering where you were going:
   * after signing in you go back there (lib/redirect.ts). Before, it was painted inside
   * the frame of someone not signed in: an empty Friends page that led nowhere.
   *
   * It goes here, before loading the route, and not in the shell: that way the private
   * screen never gets mounted. From the shell, when navigating to sign-in the old route
   * was still painted for a moment, and the subscription one, which sends to `/messages`,
   * started a redirect loop.
   *
   * It adds no wait: the shell doesn't paint anything either until it knows who you are,
   * and the query already went out at startup (lib/first-screen.ts); here it waits
   * for that same one.
   */
  beforeLoad: async ({ location }) => {
    if (isPublicRoute(location.pathname)) return;
    // An old address is swapped by its route (below) for the new one, and that one goes through here.
    if (newAddress({ pathname: location.pathname, search: '', hash: '' }) !== null) return;

    const state = queryClient.getQueryState(currentUserKey);
    // If it couldn't be found out, the shell shows it with its "Try again"; asking again
    // on every navigation would be another way of insisting.
    if (state?.status === 'error' && state.data === undefined) return;
    const user =
      state?.data !== undefined
        ? state.data
        : // The same query that went out at startup: if it's still in flight, it waits for that one.
          await queryClient.query(currentUserQueryOptions).catch(() => undefined);
    if (user !== null) return;

    const hash = location.hash === '' ? '' : `#${location.hash}`;
    const destination = safeRedirect(`${location.pathname}${location.searchStr}${hash}`);
    // eslint-disable-next-line @typescript-eslint/only-throw-error
    throw redirect({
      href:
        destination === null
          ? '/auth/login'
          : `/auth/login?redirect=${encodeURIComponent(destination)}`,
      replace: true,
    });
  },
});

/**
 * The reset route is exported because its screen reads the token from the query with
 * `resetPasswordRoute.useSearch()`: through the route object it comes typed, and through
 * a string it would arrive as `any`.
 */
export const resetPasswordRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: '/auth/reset-password',
  component: ResetPassword,
  validateSearch: (search: Record<string, unknown>): { token: string } => ({
    token: typeof search['token'] === 'string' ? search['token'] : '',
  }),
});

/**
 * Sign-in and sign-up carry, if you came from a private route without a session, where to
 * go back to afterwards (`?redirect=/messages/123`, lib/redirect.ts). It's validated here,
 * when reading the URL: what isn't an app route doesn't reach the screens.
 */
const withRedirect = (search: Record<string, unknown>): { redirect?: string | undefined } => ({
  // An explicit `undefined`, not a missing key: the router merges the validated values over
  // the raw query, and without overwriting it the `redirect` would slip through as it came.
  redirect: safeRedirect(search['redirect']) ?? undefined,
});

export const signInRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: '/auth/login',
  component: SignIn,
  validateSearch: withRedirect,
});

export const signUpRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: '/auth/register',
  component: SignUp,
  validateSearch: withRedirect,
});

/**
 * The routes that carry ids take both, the internal one and the compatible one that "Copy ID"
 * copies (Klang 0.0.25; docs/12, 11.1): a compatible one is swapped for the internal one before
 * the screen loads, with the same query and hash, and the screens only see internal ids. A
 * `/channels/…` link in Discord's shape leads to the same place, jumping to its message.
 */
function withInternalIds(location: {
  readonly pathname: string;
  readonly searchStr: string;
  readonly hash: string;
}): void {
  const resolved = resolveIdAddress(location.pathname);
  if (resolved === null) return;
  if (resolved.jumpTo) jumpToMessage(resolved.jumpTo.channelId, resolved.jumpTo.messageId);
  const hash = location.hash === '' ? '' : `#${location.hash}`;
  // eslint-disable-next-line @typescript-eslint/only-throw-error
  throw redirect({ href: `${resolved.pathname}${location.searchStr}${hash}`, replace: true });
}

/** A `/channels/…` link that isn't one of ours: to the messages, instead of a blank screen. */
function fromDiscordShapedLink({
  location,
}: {
  readonly location: {
    readonly pathname: string;
    readonly searchStr: string;
    readonly hash: string;
  };
}): never {
  withInternalIds(location);
  // eslint-disable-next-line @typescript-eslint/only-throw-error
  throw redirect({ to: '/messages', replace: true });
}

// Without annotating the type: if it's declared as `AnyRoute[]` each route's types are
// lost and `useSearch()` ends up returning `any`.
/**
 * The channel route is exported because its screen reads the parameter with
 * `channelRoute.useParams()`: through the route object it comes typed.
 */
export const channelRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: '/messages/$channelId',
  beforeLoad: ({ location }) => {
    withInternalIds(location);
  },
  component: Channel,
});

/** A server with no channel chosen: on desktop it leads to the landing channel; on mobile, to the list. */
export const serverRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: '/servers/$guildId',
  beforeLoad: ({ location }) => {
    withInternalIds(location);
  },
  component: ServerHome,
});

export const serverChannelRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: '/servers/$guildId/$channelId',
  beforeLoad: ({ location }) => {
    withInternalIds(location);
  },
  component: ServerChannel,
});

/**
 * A server's stats (docs/00, server stats): `?panel=<id>` is the chosen
 * dashboard. As a string: the router runs the query through JSON.parse and a snowflake turned
 * into a number loses its last digits; the app's links write it in quotes.
 */
export const statsRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: '/servers/$guildId/stats',
  beforeLoad: ({ location }) => {
    withInternalIds(location);
  },
  component: Stats,
  validateSearch: (search: Record<string, unknown>): { panel?: string | undefined } => ({
    panel:
      typeof search['panel'] === 'string' && /^\d{1,20}$/.test(search['panel'])
        ? search['panel']
        : undefined,
  }),
});
/**
 * Discovery (docs/00), with or without a session: `?q=`, `?category=`, `?sort=activity` and,
 * on coming back from sign-in, `?join=<id>` (the server you wanted to join). What isn't
 * valid is ignored instead of giving an error: it's an address that gets shared.
 */
export const discoverRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: '/discover',
  component: Discover,
  validateSearch: (
    search: Record<string, unknown>,
  ): {
    q?: string | undefined;
    category?: DiscoveryCategory | undefined;
    sort?: 'activity' | undefined;
    join?: string | undefined;
  } => {
    const q = search['q'];
    const text =
      typeof q === 'string' || typeof q === 'number' ? String(q).trim().slice(0, 100) : '';
    return {
      q: text === '' ? undefined : text,
      category: DISCOVERY_CATEGORIES.find((c) => c === search['category']),
      sort: search['sort'] === 'activity' ? 'activity' : undefined,
      // As a string: the router runs the query through JSON.parse, and a snowflake turned
      // into a number loses its last digits. That's why the screen builds the link with the
      // router (`buildLocation`), which writes it in quotes (`?join=%22…%22`) and gets a string back.
      join:
        typeof search['join'] === 'string' && /^\d{1,20}$/.test(search['join'])
          ? search['join']
          : undefined,
    };
  },
});

/**
 * The developer portal (Klang 0.0.25, docs/07): `/developers` and an application, with its tab
 * in the query (`?tab=bot`, `?tab=install`; General without it). Only for the closed beta: the
 * screens say so to anyone else.
 */
export const developersRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: '/developers',
  // Loaded on entering (0.0.25): the portal, the install page and their texts stay out of the
  // first bundle everyone downloads, since only the closed beta uses them.
  component: lazyRouteComponent(() => import('./routes/developers.js'), 'Developers'),
});

export const applicationRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: '/developers/$applicationId',
  component: lazyRouteComponent(() => import('./routes/developers.js'), 'DeveloperApplication'),
  beforeLoad: ({ params }) => {
    // The id the portal copies is the compatible one: pasted here, it leads to the same place.
    const internal = internalIdOf(params.applicationId);
    if (internal !== null && internal !== params.applicationId) {
      // eslint-disable-next-line @typescript-eslint/only-throw-error
      throw redirect({
        to: '/developers/$applicationId',
        params: { applicationId: internal },
        replace: true,
      });
    }
  },
  validateSearch: (
    search: Record<string, unknown>,
  ): { tab?: 'bot' | 'install' | 'verification' | undefined } => ({
    tab:
      search['tab'] === 'bot' || search['tab'] === 'install' || search['tab'] === 'verification'
        ? search['tab']
        : undefined,
  }),
});

/**
 * Installing a bot (docs/07, 0.0.25): the link libraries build, with its query as it came
 * (`client_id`, `scope`, `permissions`, `guild_id`, `disable_guild_select`). The screen reads it
 * raw from the address: as numbers, the ids would lose their last digits.
 */
export const authorizeRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: '/oauth2/authorize',
  component: lazyRouteComponent(() => import('./components/authorize.js'), 'Authorize'),
});

/** The link shared to invite: `/invite/abcd2345`. */
export const inviteRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: '/invite/$code',
  component: Invite,
});

/** What `/subscription` reads from its address. */
export interface SubscriptionSearch {
  /** Stripe's Checkout session (`cs_…`, 0.0.29). */
  readonly session_id?: string;
  /** Polar's checkout, before 0.0.29: an old link that still means "came back from paying". */
  readonly checkout_id?: string;
  /** The server it was for. */
  readonly server?: string;
  /** It was the Overture Pass. */
  readonly overture?: boolean;
}

/** An id as it comes (the router may have turned it into a number), or nothing. */
function idFrom(value: unknown): string | undefined {
  return typeof value === 'string' || typeof value === 'number' ? String(value) : undefined;
}

/**
 * Where Stripe comes back to after a payment that had to leave the page (a bank's, 0.0.29):
 * `?session_id=…`, with `server` if it was for a server or `overture=1` for the pass. Old
 * Polar links (`checkout_id`) are read the same. Without either there's no payment to
 * celebrate: it leads to Settings, Subscription.
 */
export const subscriptionRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: '/subscription',
  component: Subscription,
  validateSearch: (search: Record<string, unknown>): SubscriptionSearch => {
    // The server id is read raw from the URL: the router runs the values through
    // JSON.parse, and a snowflake converted into a number loses its last digits.
    const raw =
      typeof window === 'undefined'
        ? null
        : new URLSearchParams(window.location.search).get('server');
    const sessionId = idFrom(search['session_id']);
    const checkoutId = idFrom(search['checkout_id']);
    const overture = search['overture'];
    return {
      // Whatever the id is, all that counts is that it's there: the plan arrives by the gateway.
      ...(sessionId === undefined ? {} : { session_id: sessionId }),
      ...(checkoutId === undefined ? {} : { checkout_id: checkoutId }),
      ...(raw !== null && /^\d+$/.test(raw) ? { server: raw } : {}),
      ...(overture === 1 || overture === '1' || overture === true ? { overture: true } : {}),
    };
  },
});

/** A page that only exists in Klang Cloud: in a self-hosted install it leads home (docs/14). */
function cloudOnly(Page: () => ReactNode): () => ReactNode {
  return function CloudOnly() {
    const selfHosted = useSelfHosted();
    return selfHosted ? <Navigate to="/" replace /> : <Page />;
  };
}

/**
 * Settings is a modal, not a screen: it's an aside within what you were doing. Its address
 * (`/settings`, `/settings/security`…) is there to link to it from outside: it opens it on
 * that section over your messages. A section that doesn't exist opens the first one,
 * instead of giving a 404.
 */
function openSettingsAndRedirect(section?: string): never {
  openSettings((section === undefined ? null : settingsSectionFromUrl(section)) ?? 'profile');
  // Throwing the redirect is TanStack Router's way of cutting a route's load short; it
  // isn't a real error, even if the `throw` makes it look like one.
  // eslint-disable-next-line @typescript-eslint/only-throw-error
  throw redirect({ to: '/messages', replace: true });
}

/**
 * The old addresses, in Spanish: they lead to the new one with the same query and the same
 * hash. At startup `main.tsx` already rewrites them; these are for when one is navigated to
 * from inside (an old link in a message). They can be removed (lib/old-routes.ts).
 */
const legacyRoutes = OLD_ROUTES.map((path) =>
  createRoute({
    getParentRoute: () => rootRoute,
    path,
    beforeLoad: ({ location }) => {
      const href =
        newAddress({
          pathname: location.pathname,
          search: location.searchStr,
          hash: location.hash === '' ? '' : `#${location.hash}`,
        }) ?? '/';
      // eslint-disable-next-line @typescript-eslint/only-throw-error
      throw redirect({ href, replace: true });
    },
  }),
);

const routes = [
  createRoute({ getParentRoute: () => rootRoute, path: '/', component: Welcome }),
  signInRoute,
  signUpRoute,
  createRoute({
    getParentRoute: () => rootRoute,
    path: '/auth/forgot-password',
    component: ForgotPassword,
  }),
  resetPasswordRoute,
  // The legal texts (phase 9): public, no session. Klang Cloud's only: a self-hosted install
  // links to its operator's (docs/14), and these addresses lead home.
  createRoute({
    getParentRoute: () => rootRoute,
    path: '/legal/privacy',
    component: cloudOnly(PrivacyPolicy),
  }),
  createRoute({
    getParentRoute: () => rootRoute,
    path: '/legal/terms',
    component: cloudOnly(TermsOfService),
  }),
  createRoute({
    getParentRoute: () => rootRoute,
    path: '/legal/developers',
    component: cloudOnly(DeveloperTerms),
  }),
  createRoute({
    getParentRoute: () => rootRoute,
    path: '/settings',
    beforeLoad: () => openSettingsAndRedirect(),
  }),
  createRoute({
    getParentRoute: () => rootRoute,
    path: '/settings/$section',
    beforeLoad: ({ params }) => openSettingsAndRedirect(params.section),
  }),
  /**
   * A shared theme's link (docs/02, themes): opens it in its dialog, with the preview and
   * "Install and use", over your messages. Without a session, to sign-in and back here.
   */
  createRoute({
    getParentRoute: () => rootRoute,
    path: '/themes/$themeId',
    beforeLoad: ({ params }) => {
      if (/^\d{1,20}$/.test(params.themeId)) openTheme(params.themeId);
      // eslint-disable-next-line @typescript-eslint/only-throw-error
      throw redirect({ to: '/messages', replace: true });
    },
  }),
  /**
   * The Overture Pass from the landing (docs/06): Settings › Subscription, on its card.
   * Without a session, to sign-in and back here, like any private route.
   */
  createRoute({
    getParentRoute: () => rootRoute,
    path: '/overture',
    beforeLoad: () => {
      openSettings('subscription', 'overture');
      // eslint-disable-next-line @typescript-eslint/only-throw-error
      throw redirect({ to: '/messages', replace: true });
    },
  }),
  /** A gift code by link: Settings › Subscription, with the code already filled in. */
  createRoute({
    getParentRoute: () => rootRoute,
    path: '/gift/$code',
    beforeLoad: ({ params }) => {
      if (looksLikeGiftCode(params.code)) {
        usePendingGiftCode.setState({
          code: formatGiftCode(normalizeGiftCode(params.code)),
        });
      }
      openSettings('subscription', 'gift-code');
      // eslint-disable-next-line @typescript-eslint/only-throw-error
      throw redirect({ to: '/messages', replace: true });
    },
  }),
  createRoute({ getParentRoute: () => rootRoute, path: '/messages', component: Messages }),
  // Your message requests (Klang 0.0.28, R2): a fixed path wins over a channel's id.
  createRoute({
    getParentRoute: () => rootRoute,
    path: '/messages/requests',
    component: MessageRequests,
  }),
  channelRoute,
  serverRoute,
  statsRoute,
  serverChannelRoute,
  inviteRoute,
  discoverRoute,
  subscriptionRoute,
  developersRoute,
  applicationRoute,
  authorizeRoute,
  // A link a bot builds in Discord's shape (docs/12, 11.1): to the same place in ours.
  createRoute({
    getParentRoute: () => rootRoute,
    path: '/channels/$guildId/$channelId',
    beforeLoad: fromDiscordShapedLink,
  }),
  createRoute({
    getParentRoute: () => rootRoute,
    path: '/channels/$guildId/$channelId/$messageId',
    beforeLoad: fromDiscordShapedLink,
  }),
  // Outside the types: that way no `<Link>` or `navigate` can point to an old one without
  // the compiler saying so. At runtime they're routes like the others.
  ...(legacyRoutes as unknown as readonly never[]),
];

/** A route that throws while painting shows `RouteError` in its place (docs/09, render errors). */
export const router = createRouter({
  routeTree: rootRoute.addChildren(routes),
  defaultErrorComponent: RouteError,
});

declare module '@tanstack/react-router' {
  interface Register {
    router: typeof router;
  }
}
