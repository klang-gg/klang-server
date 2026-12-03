/**
 * The panel's frame: the sidebar with the sections and, on the right, the screen. Below
 * 768 px (it's used a lot from mobile) the sidebar doesn't fit: a fixed bar goes on top with
 * the menu, the logo and the section, and the menu opens the same navigation in a panel
 * that slides in from the left.
 *
 * It's also the gate: without a session it goes to sign in; without being staff, it says
 * so; without 2FA set up, to set it up. The API checks it again on every request: this only
 * avoids showing screens that would fail.
 */
import { ErrorCode, type StaffMe } from '@klang/shared';
import { Avatar, Button, Dialog, SideDialog, DialogTrigger, cn } from '@klang/ui';
import { useQueryClient } from '@tanstack/react-query';
import { Link, Navigate, Outlet, useMatchRoute, useNavigate } from '@tanstack/react-router';
import {
  BadgeCheck,
  Bot,
  ChartLine,
  CreditCard,
  Flag,
  Gamepad2,
  LayoutDashboard,
  LogOut,
  Megaphone,
  Menu,
  ScrollText,
  Server,
  ShieldCheck,
  Ticket,
  Users,
  type LucideIcon,
} from 'lucide-react';
import { useState } from 'react';
import { useTranslation } from 'react-i18next';

import { ApiRequestError } from '../lib/api.js';
import { authClient } from '../lib/auth.js';
import { formatNumber } from '../lib/format.js';
import { useMe, useOverview } from '../lib/queries.js';

import { LanguageSelect } from './language-select.js';

type Destination =
  | '/'
  | '/reports'
  | '/users'
  | '/servers'
  | '/staff'
  | '/audit-log'
  | '/business'
  | '/subscriptions'
  | '/beta'
  | '/developers'
  | '/banners'
  | '/overture'
  | '/games';

type SectionName =
  | 'overview'
  | 'reports'
  | 'users'
  | 'servers'
  | 'business'
  | 'subscriptions'
  | 'overture'
  | 'games'
  | 'staff'
  | 'auditLog'
  | 'beta'
  | 'developers'
  | 'banners';

interface PanelSection {
  readonly to: Destination;
  readonly icon: LucideIcon;
  /** Its name, `common:nav.<name>`. */
  readonly name: SectionName;
}

const STAFF_SECTIONS: readonly PanelSection[] = [
  { to: '/', icon: LayoutDashboard, name: 'overview' },
  { to: '/reports', icon: Flag, name: 'reports' },
  { to: '/users', icon: Users, name: 'users' },
  { to: '/servers', icon: Server, name: 'servers' },
];

/** The admin sections that only exist where plans are sold (Klang Cloud, docs/14). */
const BILLING_ONLY: ReadonlySet<Destination> = new Set([
  '/business',
  '/subscriptions',
  '/overture',
]);

const ADMIN_SECTIONS: readonly PanelSection[] = [
  { to: '/business', icon: ChartLine, name: 'business' },
  { to: '/subscriptions', icon: CreditCard, name: 'subscriptions' },
  { to: '/overture', icon: BadgeCheck, name: 'overture' },
  { to: '/games', icon: Gamepad2, name: 'games' },
  { to: '/staff', icon: ShieldCheck, name: 'staff' },
  { to: '/audit-log', icon: ScrollText, name: 'auditLog' },
  { to: '/banners', icon: Megaphone, name: 'banners' },
  { to: '/beta', icon: Ticket, name: 'beta' },
  { to: '/developers', icon: Bot, name: 'developers' },
];

function NavLink({
  section: { to, icon: Icon, name },
  count,
  onNavigate,
}: {
  readonly section: PanelSection;
  readonly count?: number | undefined;
  readonly onNavigate?: (() => void) | undefined;
}) {
  const { t } = useTranslation();
  return (
    <Link
      to={to}
      activeOptions={{ exact: to === '/' }}
      onClick={onNavigate}
      className="flex h-10 shrink-0 items-center gap-2.5 rounded-ui px-2.5 text-sm font-medium text-secondary transition-colors duration-150 hover:bg-surface-hover hover:text-primary data-[status=active]:bg-surface-selected data-[status=active]:text-primary md:h-9"
    >
      <Icon aria-hidden="true" className="size-4" />
      <span className="flex-1">{t(`nav.${name}`)}</span>
      {count ? (
        <span
          data-tabular
          className="flex h-5 min-w-5 items-center justify-center rounded-full bg-danger px-1.5 text-2xs font-semibold text-on-danger"
        >
          {formatNumber(count)}
        </span>
      ) : null}
    </Link>
  );
}

function Brand() {
  return (
    <span className="flex size-7 shrink-0 items-center justify-center rounded-ui bg-accent text-on-accent">
      <ShieldCheck aria-hidden="true" className="size-4" />
    </span>
  );
}

/**
 * The whole navigation: the brand, the sections (the admin ones, apart) and your card with
 * sign out. The same in the sidebar and in the mobile menu; `onNavigate` closes the menu on
 * choosing.
 */
function Navigation({
  staffMe,
  openReports,
  onNavigate,
}: {
  readonly staffMe: StaffMe;
  readonly openReports: number | undefined;
  readonly onNavigate?: () => void;
}) {
  const { t } = useTranslation();
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const isAdmin = staffMe.role === 'admin';
  const billing = staffMe.instance?.billing ?? true;
  return (
    <>
      <div className="mb-4 flex shrink-0 items-center gap-2 px-2.5 pt-2">
        <Brand />
        <div className="leading-tight">
          <p className="text-sm font-semibold">{t('brand.title')}</p>
          <p className="text-2xs text-muted">{t('brand.subtitle')}</p>
        </div>
      </div>

      <nav aria-label={t('nav.label')} className="flex min-h-0 flex-col gap-0.5 overflow-y-auto">
        {STAFF_SECTIONS.map((s) => (
          <NavLink
            key={s.to}
            section={s}
            onNavigate={onNavigate}
            count={s.to === '/reports' ? openReports : undefined}
          />
        ))}
        {isAdmin ? (
          <>
            <p className="mb-1 mt-4 px-2.5 text-xs font-medium text-muted">
              {t('nav.administration')}
            </p>
            {ADMIN_SECTIONS.filter((s) => billing || !BILLING_ONLY.has(s.to)).map((s) => (
              <NavLink key={s.to} section={s} onNavigate={onNavigate} />
            ))}
          </>
        ) : null}
      </nav>

      <LanguageSelect className="mt-auto mb-1 shrink-0 max-md:h-10" />

      <div className="flex shrink-0 items-center gap-2 rounded-card bg-surface-raised p-2 shadow-raised">
        <Avatar size="md" name={staffMe.user.displayName} src={staffMe.user.avatarUrl} />
        <div className="min-w-0 flex-1 leading-tight">
          <p className="truncate text-sm font-semibold">{staffMe.user.displayName}</p>
          <p className="text-2xs text-muted">{t(`roles.${staffMe.role}`)}</p>
        </div>
        <button
          type="button"
          aria-label={t('signOut')}
          title={t('signOut')}
          onClick={() => {
            onNavigate?.();
            void authClient.signOut().then(() => {
              queryClient.clear();
              void navigate({ to: '/sign-in' });
            });
          }}
          className="flex size-10 items-center justify-center rounded-ui text-secondary hover:bg-surface-hover hover:text-primary md:size-8"
        >
          <LogOut aria-hidden="true" className="size-4" />
        </button>
      </div>
    </>
  );
}

export function AdminFrame() {
  const { t } = useTranslation();
  const me = useMe();
  const overview = useOverview();
  const navigate = useNavigate();
  const matchRoute = useMatchRoute();
  const [menuOpen, setMenuOpen] = useState(false);

  if (me.isPending) return <div className="min-h-dvh bg-surface-base" />;

  if (me.error instanceof ApiRequestError) {
    if (me.error.status === 401) return <Navigate to="/sign-in" />;
    if (me.error.code === ErrorCode.NOT_STAFF) {
      return (
        <main className="flex min-h-dvh flex-col items-center justify-center gap-4 bg-surface-base p-6 text-center">
          <h1 className="text-xl font-semibold">{t('notStaff.title')}</h1>
          <p className="max-w-sm text-sm text-secondary">{t('notStaff.text')}</p>
          <Button
            variant="secondary"
            onClick={() => {
              void authClient.signOut().then(() => navigate({ to: '/sign-in' }));
            }}
          >
            {t('notStaff.otherAccount')}
          </Button>
          <LanguageSelect />
        </main>
      );
    }
    // 2FA is on but this session didn't pass the code (opened before turning it on, for
    // instance): the panel asks for one that did (docs/09, 2FA).
    if (me.error.code === ErrorCode.TWO_FACTOR_SESSION_REQUIRED) {
      return (
        <main className="flex min-h-dvh flex-col items-center justify-center gap-4 bg-surface-base p-6 text-center">
          <h1 className="text-xl font-semibold">{t('reauth.title')}</h1>
          <p className="max-w-sm text-sm text-secondary">{t('reauth.text')}</p>
          <Button
            onClick={() => {
              void authClient.signOut().then(() => navigate({ to: '/sign-in' }));
            }}
          >
            {t('reauth.signIn')}
          </Button>
          <LanguageSelect />
        </main>
      );
    }
  }
  if (!me.data) return <Navigate to="/sign-in" />;
  if (!me.data.twoFactorEnabled) return <Navigate to="/two-factor" />;

  const staffMe = me.data;
  // A self-hosted install has no business, subscriptions or Overture Pass (docs/14): their
  // addresses lead to the overview.
  const sellsPlans = staffMe.instance?.billing ?? true;
  if (!sellsPlans && [...BILLING_ONLY].some((to) => matchRoute({ to, fuzzy: true }) !== false)) {
    return <Navigate to="/" />;
  }
  const inbox = Boolean(matchRoute({ to: '/reports', fuzzy: true }));
  // The mobile bar's title: the section you're in (a conversation isn't a section, but you
  // get to it from a detail page and it's worth saying).
  const section = [...STAFF_SECTIONS, ...ADMIN_SECTIONS].find(
    (s) => s.to !== '/' && matchRoute({ to: s.to, fuzzy: true }) !== false,
  );
  const title =
    matchRoute({ to: '/conversations/$channelId' }) !== false
      ? t('nav.conversation')
      : matchRoute({ to: '/applications/$id' }) !== false
        ? t('nav.application')
        : t(`nav.${section?.name ?? 'overview'}`);
  const openReports = overview.data?.openReports;

  return (
    <div className="flex h-dvh flex-col overflow-hidden bg-surface-ground text-primary md:flex-row">
      <header className="flex h-14 shrink-0 items-center gap-2 border-b border-line px-2 md:hidden">
        <Dialog open={menuOpen} onOpenChange={setMenuOpen}>
          <DialogTrigger asChild>
            <button
              type="button"
              aria-label={t('nav.openMenu')}
              className="flex size-10 items-center justify-center rounded-ui text-secondary hover:bg-surface-hover hover:text-primary"
            >
              <Menu aria-hidden="true" className="size-5" />
            </button>
          </DialogTrigger>
          <SideDialog
            title={t('nav.menu')}
            className="gap-1 p-3 pb-[max(0.75rem,env(safe-area-inset-bottom))]"
          >
            <Navigation
              staffMe={staffMe}
              openReports={openReports}
              onNavigate={() => {
                setMenuOpen(false);
              }}
            />
          </SideDialog>
        </Dialog>
        <Brand />
        <p className="min-w-0 flex-1 truncate text-base font-semibold">{title}</p>
        {openReports && !inbox ? (
          // What calls for you is visible without opening the menu, like the sidebar's number.
          <Link
            to="/reports"
            aria-label={t('nav.openReports', { n: openReports })}
            className="flex h-10 items-center gap-1.5 rounded-ui px-2 text-secondary hover:bg-surface-hover hover:text-primary"
          >
            <Flag aria-hidden="true" className="size-4" />
            <span
              data-tabular
              className="flex h-5 min-w-5 items-center justify-center rounded-full bg-danger px-1.5 text-2xs font-semibold text-on-danger"
            >
              {formatNumber(openReports)}
            </span>
          </Link>
        ) : null}
      </header>

      <aside className="hidden h-dvh w-60 shrink-0 flex-col gap-1 p-3 md:flex">
        <Navigation staffMe={staffMe} openReports={openReports} />
      </aside>

      {/* On mobile the panel takes everything, with no margin nor corners (docs/08). */}
      <main
        className={cn(
          'min-h-0 min-w-0 flex-1 bg-surface-base md:my-2 md:mr-2 md:rounded-panel md:shadow-panel',
          inbox ? 'overflow-hidden' : 'overflow-y-auto',
        )}
      >
        {/* The reports inbox takes the whole panel, with its two columns; the other screens
            go centred and with room. */}
        {inbox ? (
          <Outlet />
        ) : (
          <div className="mx-auto max-w-6xl px-4 pb-[max(1.5rem,env(safe-area-inset-bottom))] pt-5 sm:px-6 md:py-8">
            <Outlet />
          </div>
        )}
      </main>
    </div>
  );
}
