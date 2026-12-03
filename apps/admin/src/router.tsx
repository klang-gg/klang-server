import {
  ADMIN_DISCOVERY_FILTERS,
  GAME_FILTERS,
  PRODUCTS,
  SUBSCRIPTION_KINDS,
  type AdminDiscoveryFilter,
} from '@klang/shared';
import { createRootRoute, createRoute, createRouter, Outlet } from '@tanstack/react-router';

import { AdminFrame } from './components/frame.js';
import { RouteError } from './components/route-error.js';
import { USER_FILTERS, type UserFilter } from './lib/queries.js';
import { ApplicationPage } from './routes/application.js';
import { AuditLog } from './routes/audit-log.js';
import { Banners } from './routes/banners.js';
import { BetaCodes } from './routes/beta.js';
import { Business } from './routes/business.js';
import { Conversation } from './routes/conversation.js';
import { BotDevelopers } from './routes/developers.js';
import { Game } from './routes/game.js';
import { Games, type GamesSearch } from './routes/games.js';
import { OverturePass } from './routes/overture.js';
import { Overview } from './routes/overview.js';
import { Report } from './routes/report.js';
import { Reports, NoReportSelected } from './routes/reports.js';
import { Server, Servers } from './routes/servers.js';
import { SignIn } from './routes/sign-in.js';
import { Staff } from './routes/staff.js';
import {
  SubscriptionPage,
  Subscriptions,
  type SubscriptionsSearch,
} from './routes/subscriptions.js';
import { SetUpTwoFactor } from './routes/two-factor.js';
import { User } from './routes/user.js';
import { Users } from './routes/users.js';

const rootRoute = createRootRoute({ component: Outlet });

const signInRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: '/sign-in',
  component: SignIn,
});
const twoFactorRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: '/two-factor',
  component: SetUpTwoFactor,
});

/** The frame with the sidebar; it's also the gate (session, staff and 2FA). */
const panelRoute = createRoute({
  getParentRoute: () => rootRoute,
  id: 'panel',
  component: AdminFrame,
});

// Searches go in the URL, optional (each screen sets its default value) and validated by
// hand, with no new dependency. The paths and parameters were in Spanish up to 0.0.20
// (`/usuarios?filtro=`…): lib/old-routes.ts rewrites those addresses at startup.
const textSearch = (s: Record<string, unknown>): { q?: string } => {
  const q = s['q'];
  return typeof q === 'string' && q !== '' ? { q } : {};
};
const usersSearch = (
  s: Record<string, unknown>,
): { q?: string; filter?: UserFilter; review?: 'cleared' } => {
  const filter = USER_FILTERS.find((f) => f === s['filter']);
  return {
    ...textSearch(s),
    ...(filter ? { filter: filter } : {}),
    // The flagged sign-ups (0.0.26): the reviewed ones; without it, those to review.
    ...(s['review'] === 'cleared' ? { review: 'cleared' as const } : {}),
  };
};
const subscriptionsSearch = (s: Record<string, unknown>): SubscriptionsSearch => {
  const kind = SUBSCRIPTION_KINDS.find((t) => t === s['type']);
  const product = PRODUCTS.find((p) => p === s['product']);
  const status = (['active', 'past_due', 'canceled', 'expired'] as const).find(
    (e) => e === s['status'],
  );
  return {
    ...textSearch(s),
    ...(kind ? { type: kind } : {}),
    ...(product ? { product: product } : {}),
    ...(status ? { status: status } : {}),
    ...(s['view'] === 'gifts' ? { view: 'gifts' as const } : {}),
    ...(s['all'] === true || s['all'] === 'true' ? { all: true as const } : {}),
  };
};
const serversSearch = (
  s: Record<string, unknown>,
): { q?: string; discovery?: AdminDiscoveryFilter } => {
  const discovery = ADMIN_DISCOVERY_FILTERS.find((f) => f === s['discovery']);
  return { ...textSearch(s), ...(discovery ? { discovery: discovery } : {}) };
};
const gamesSearch = (s: Record<string, unknown>): GamesSearch => {
  const filter = GAME_FILTERS.find((f) => f === s['filter']);
  return { ...textSearch(s), ...(filter ? { filter: filter } : {}) };
};
const REPORT_STATUSES = ['open', 'resolved', 'dismissed'] as const;
const reportStatusSearch = (
  s: Record<string, unknown>,
): { status?: (typeof REPORT_STATUSES)[number] } => {
  const value = REPORT_STATUSES.find((e) => e === s['status']);
  return value ? { status: value } : {};
};
/**
 * Where a conversation is reached from (a user's page or a report), so "Back" takes you
 * there when you came in with a direct link and there's no history.
 */
const ID = /^\d{1,20}$/;
const cameFrom = (s: Record<string, unknown>): { user?: string; report?: string } => {
  const user = s['user'];
  const report = s['report'];
  // A long id may arrive as a number (and lose precision): it's only valid as text.
  return {
    ...(typeof user === 'string' && ID.test(user) ? { user: user } : {}),
    ...(typeof report === 'string' && ID.test(report) ? { report: report } : {}),
  };
};

const reportsRoute = createRoute({
  getParentRoute: () => panelRoute,
  path: '/reports',
  component: Reports,
  validateSearch: reportStatusSearch,
});

// The inbox: the queue on the left and the open report on the right.
const noneSelectedRoute = createRoute({
  getParentRoute: () => reportsRoute,
  path: '/',
  component: NoReportSelected,
});
const reportRoute = createRoute({
  getParentRoute: () => reportsRoute,
  path: '$id',
  component: Report,
});
const reportsWithChildren = reportsRoute.addChildren([noneSelectedRoute, reportRoute]);

const panel = [
  createRoute({ getParentRoute: () => panelRoute, path: '/', component: Overview }),
  reportsWithChildren,
  createRoute({
    getParentRoute: () => panelRoute,
    path: '/users',
    component: Users,
    validateSearch: usersSearch,
  }),
  createRoute({ getParentRoute: () => panelRoute, path: '/users/$id', component: User }),
  createRoute({
    getParentRoute: () => panelRoute,
    path: '/servers',
    component: Servers,
    validateSearch: serversSearch,
  }),
  createRoute({ getParentRoute: () => panelRoute, path: '/servers/$id', component: Server }),
  createRoute({
    getParentRoute: () => panelRoute,
    path: '/conversations/$channelId',
    component: Conversation,
    validateSearch: cameFrom,
  }),
  createRoute({ getParentRoute: () => panelRoute, path: '/staff', component: Staff }),
  createRoute({ getParentRoute: () => panelRoute, path: '/business', component: Business }),
  createRoute({ getParentRoute: () => panelRoute, path: '/audit-log', component: AuditLog }),
  createRoute({ getParentRoute: () => panelRoute, path: '/beta', component: BetaCodes }),
  // Bots (Klang 0.0.25): the beta's list (admins) and an application (the staff).
  createRoute({
    getParentRoute: () => panelRoute,
    path: '/developers',
    component: BotDevelopers,
    // The requests to join (U15) are a tab of their own, in the URL so it can be linked to.
    // So are the verification requests (Klang 0.0.28, D.10).
    validateSearch: (s: Record<string, unknown>): { view?: 'requests' | 'verifications' } =>
      s['view'] === 'requests' || s['view'] === 'verifications' ? { view: s['view'] } : {},
  }),
  createRoute({
    getParentRoute: () => panelRoute,
    path: '/applications/$id',
    component: ApplicationPage,
  }),
  createRoute({ getParentRoute: () => panelRoute, path: '/banners', component: Banners }),
  createRoute({ getParentRoute: () => panelRoute, path: '/overture', component: OverturePass }),
  createRoute({
    getParentRoute: () => panelRoute,
    path: '/games',
    component: Games,
    validateSearch: gamesSearch,
  }),
  createRoute({ getParentRoute: () => panelRoute, path: '/games/$id', component: Game }),
  createRoute({
    getParentRoute: () => panelRoute,
    path: '/subscriptions',
    component: Subscriptions,
    validateSearch: subscriptionsSearch,
  }),
  createRoute({
    getParentRoute: () => panelRoute,
    path: '/subscriptions/$id',
    component: SubscriptionPage,
  }),
] as const;

/** A route that throws while painting shows `RouteError` in its place (docs/09, render errors). */
export const router = createRouter({
  routeTree: rootRoute.addChildren([signInRoute, twoFactorRoute, panelRoute.addChildren(panel)]),
  defaultErrorComponent: RouteError,
});

declare module '@tanstack/react-router' {
  interface Register {
    router: typeof router;
  }
}
