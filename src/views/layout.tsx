import type { PropsWithChildren } from 'hono/jsx';
import type { AuthUser } from '../services/auth';
import { dayNow } from '../lib/constants';

type IconName =
  | 'dashboard'
  | 'drivers'
  | 'onboarding'
  | 'fleet'
  | 'availability'
  | 'dispatch'
  | 'contracts'
  | 'invoices'
  | 'accounts'
  | 'payments'
  | 'reports'
  | 'commission'
  | 'users'
  | 'audit'
  | 'backups';

interface NavLinkItem {
  href: string;
  label: string;
  icon: IconName;
  adminOnly?: boolean;
}

interface NavGroup {
  heading: string;
  adminOnly?: boolean;
  items: NavLinkItem[];
}

const NAV_GROUPS: NavGroup[] = [
  {
    heading: 'Overview',
    items: [{ href: '/', label: 'Dashboard', icon: 'dashboard' }],
  },
  {
    heading: 'Operations',
    items: [
      { href: '/availability', label: 'Availability', icon: 'availability' },
      { href: '/dispatch', label: 'Dispatch', icon: 'dispatch' },
      { href: '/drivers', label: 'Drivers', icon: 'drivers' },
      { href: '/onboarding', label: 'Onboarding', icon: 'onboarding' },
      { href: '/fleet', label: 'Fleet', icon: 'fleet' },
    ],
  },
  {
    heading: 'Finance',
    adminOnly: true,
    items: [
      { href: '/invoices', label: 'Invoices', icon: 'invoices', adminOnly: true },
      { href: '/accounts', label: 'Accounts', icon: 'accounts', adminOnly: true },
      { href: '/payments', label: 'Payments', icon: 'payments', adminOnly: true },
      { href: '/reports', label: 'Reports', icon: 'reports', adminOnly: true },
      { href: '/commission', label: 'Commission', icon: 'commission', adminOnly: true },
    ],
  },
  {
    heading: 'Admin',
    adminOnly: true,
    items: [
      { href: '/contracts', label: 'Contracts', icon: 'contracts', adminOnly: true },
      { href: '/users', label: 'Users', icon: 'users', adminOnly: true },
      { href: '/backups', label: 'Backups', icon: 'backups', adminOnly: true },
      { href: '/audit', label: 'Audit Log', icon: 'audit', adminOnly: true },
    ],
  },
];

export function NavIcon({ name, className = 'h-4 w-4 shrink-0' }: { name: IconName; className?: string }) {
  const paths: Record<IconName, string> = {
    dashboard: 'M3 3h7v7H3zM14 3h7v7h-7zM14 14h7v7h-7zM3 14h7v7H3z',
    drivers: 'M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2M9 11a4 4 0 1 0 0-8 4 4 0 0 0 0 8ZM22 21v-2a4 4 0 0 0-3-3.87M16 3.13a4 4 0 0 1 0 7.75',
    onboarding: 'M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2M9 11a4 4 0 1 0 0-8 4 4 0 0 0 0 8ZM19 8v6M22 11h-6',
    fleet: 'M14 18V6a2 2 0 0 0-2-2H4a2 2 0 0 0-2 2v11a1 1 0 0 0 1 1h2M15 18H9M19 18h2a1 1 0 0 0 1-1v-3.65a1 1 0 0 0-.22-.624l-3.48-4.35A1 1 0 0 0 17.52 8H14M17 18a2 2 0 1 0 0 4 2 2 0 0 0 0-4ZM7 18a2 2 0 1 0 0 4 2 2 0 0 0 0-4Z',
    availability: 'M8 2v4M16 2v4M3 10h18M5 4h14a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2Z',
    dispatch: 'M20 10c0 6-8 12-8 12s-8-6-8-12a8 8 0 0 1 16 0ZM12 10a2 2 0 1 0 0-4 2 2 0 0 0 0 4Z',
    contracts: 'M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8ZM14 2v6h6M16 13H8M16 17H8M10 9H8',
    invoices: 'M4 2v20l2-1 2 1 2-1 2 1 2-1 2 1 2-1 2 1V2l-2 1-2-1-2 1-2-1-2 1-2-1-2 1ZM8 7h8M8 11h8M8 15h5',
    accounts: 'M3 3v18h18M7 16v-4M12 16V8M17 16v-6',
    payments: 'M2 7h20v12H2zM2 11h20M6 15h4',
    reports: 'M3 3v18h18M18 9l-5 5-4-4-3 3',
    commission: 'M19 5 5 19M7 7a2 2 0 1 0 0-4 2 2 0 0 0 0 4ZM17 21a2 2 0 1 0 0-4 2 2 0 0 0 0 4Z',
    users: 'M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10ZM9 12l2 2 4-4',
    audit: 'M9 5H7a2 2 0 0 0-2 2v12a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V7a2 2 0 0 0-2-2h-2M9 5a2 2 0 0 1 2-2h2a2 2 0 0 1 2 2v0a2 2 0 0 1-2 2h-2a2 2 0 0 1-2-2ZM9 12h6M9 16h4',
    backups: 'M20 17.58A5 5 0 0 0 18 8h-1.26A8 8 0 1 0 4 16.25M8 16l4-4 4 4M12 12v9',
  };
  return (
    <svg
      class={className}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      stroke-width="2"
      stroke-linecap="round"
      stroke-linejoin="round"
      aria-hidden="true"
    >
      <path d={paths[name]} />
    </svg>
  );
}

export function Layout({
  title,
  user,
  activePath = '/',
  pendingCount = 0,
  sundayMissingVans = [],
  subtitle,
  children,
}: PropsWithChildren<{
  title: string;
  user?: AuthUser | null;
  activePath?: string;
  pendingCount?: number;
  sundayMissingVans?: string[];
  subtitle?: string;
}>) {
  const visibleGroups = user
    ? NAV_GROUPS.filter((g) => !g.adminOnly || user.isAdmin).map((g) => ({
        ...g,
        items: g.items.filter((item) => !item.adminOnly || user.isAdmin),
      }))
    : [];
  const today = dayNow();
  const badgeFor = (href: string): number => {
    if (href === '/onboarding') return pendingCount;
    if (href === '/fleet') return sundayMissingVans.length;
    return 0;
  };
  const isItemActive = (href: string) =>
    href === '/' ? activePath === '/' : activePath === href || activePath.startsWith(`${href}/`);

  return (
    <html lang="en">
      <head>
        <meta charset="utf-8" />
        <meta name="viewport" content="width=device-width, initial-scale=1" />
        <title>{`${title} · Flyvan Express`}</title>
        <link rel="icon" type="image/png" href="/favicon.png" />
        <link rel="apple-touch-icon" href="/favicon.png" />
        <script src="/theme.js"></script>
        <link rel="stylesheet" href="/styles.css" />
      </head>
      <body class="min-h-screen flex flex-col bg-[#f6f4fb] text-slate-900">
        <header class="bg-brand-600 text-white shadow-md no-print">
          <div class="mx-auto flex max-w-7xl items-center justify-between gap-4 px-4 py-3.5 sm:px-6">
            <a href="/" class="flex items-center gap-3 group" aria-label="Flyvan Express Operations home">
              <img
                src="/logo.png"
                alt="Flyvan Express — We Connect"
                width={145}
                height={40}
                decoding="async"
                loading="eager"
                class="h-10 w-auto shrink-0 object-contain"
              />
            </a>

            <div class="flex items-center gap-2 sm:gap-3">
              <button
                type="button"
                data-theme-toggle
                aria-pressed="false"
                aria-label="Switch to dark mode"
                title="Switch to dark mode"
                class="inline-flex items-center gap-1.5 rounded-lg bg-white/15 px-2.5 py-1.5 text-xs font-semibold text-white transition hover:bg-white/25 cursor-pointer"
              >
                <svg
                  class="h-4 w-4 shrink-0 dark:hidden"
                  viewBox="0 0 24 24"
                  fill="none"
                  stroke="currentColor"
                  stroke-width="2"
                  stroke-linecap="round"
                  stroke-linejoin="round"
                  aria-hidden="true"
                >
                  <path d="M12 3a6 6 0 0 0 9 9 9 9 0 1 1-9-9Z" />
                </svg>
                <svg
                  class="hidden h-4 w-4 shrink-0 dark:inline"
                  viewBox="0 0 24 24"
                  fill="none"
                  stroke="currentColor"
                  stroke-width="2"
                  stroke-linecap="round"
                  stroke-linejoin="round"
                  aria-hidden="true"
                >
                  <circle cx="12" cy="12" r="4" />
                  <path d="M12 2v2" />
                  <path d="M12 20v2" />
                  <path d="m4.93 4.93 1.41 1.41" />
                  <path d="m17.66 17.66 1.41 1.41" />
                  <path d="M2 12h2" />
                  <path d="M20 12h2" />
                  <path d="m6.34 17.66-1.41 1.41" />
                  <path d="m19.07 4.93-1.41 1.41" />
                </svg>
                <span data-theme-label class="hidden sm:inline">
                  Dark
                </span>
              </button>

              {user && (
                <>
                  <div class="hidden text-right sm:block">
                    <div class="text-sm font-semibold">{user.fullName}</div>
                    <div class="text-xs text-brand-100">
                      {user.isAdmin ? 'Admin · All stations' : `Supervisor · ${user.station}`}
                    </div>
                  </div>
                  <a
                    href="/account/password"
                    class="hidden rounded-lg bg-white/10 px-3 py-1.5 text-xs font-semibold text-white hover:bg-white/20 sm:inline-flex"
                  >
                    Password
                  </a>
                  <form method="post" action="/logout" class="hidden sm:block">
                    <button
                      type="submit"
                      class="rounded-lg bg-white/15 px-3 py-1.5 text-xs font-semibold text-white hover:bg-white/25 cursor-pointer"
                    >
                      Sign out
                    </button>
                  </form>
                  <button
                    type="button"
                    data-menu-toggle
                    aria-expanded="false"
                    aria-controls="mobile-nav"
                    class="inline-flex items-center rounded-lg bg-white/15 px-3 py-2 text-xs font-semibold text-white lg:hidden cursor-pointer"
                  >
                    Menu
                  </button>
                </>
              )}
            </div>
          </div>

          {user && (
            <div id="mobile-nav" class="hidden border-t border-white/15 bg-brand-700/60 px-4 py-3 lg:hidden">
              <div class="mb-3 flex flex-wrap items-center justify-between gap-2 text-xs text-brand-100">
                <span>
                  Signed in as <strong class="text-white">{user.fullName}</strong> (
                  {user.isAdmin ? 'Admin' : user.station})
                </span>
                <div class="flex items-center gap-2">
                  <a href="/account/password" class="underline text-white">
                    Password
                  </a>
                  <form method="post" action="/logout">
                    <button type="submit" class="rounded bg-white/15 px-2.5 py-1 text-white font-semibold cursor-pointer">
                      Sign out
                    </button>
                  </form>
                </div>
              </div>
              <div class="space-y-3">
                {visibleGroups.map((group) => (
                  <div>
                    <div class="mb-1.5 text-[10px] font-bold uppercase tracking-widest text-brand-100/80">
                      {group.heading}
                    </div>
                    <div class="grid grid-cols-2 gap-1.5 sm:grid-cols-3">
                      {group.items.map((item) => {
                        const isActive = isItemActive(item.href);
                        const badge = badgeFor(item.href);
                        return (
                          <a
                            href={item.href}
                            class={`flex items-center justify-between gap-1.5 rounded-lg px-3 py-2 text-xs font-semibold ${
                              isActive ? 'bg-white text-brand-700' : 'bg-white/10 text-white hover:bg-white/20'
                            }`}
                          >
                            <span class="flex items-center gap-1.5 truncate">
                              <NavIcon name={item.icon} className="h-3.5 w-3.5 shrink-0" />
                              <span class="truncate">{item.label}</span>
                            </span>
                            {badge > 0 && (
                              <span class="rounded-full bg-amber-100 px-1.5 py-0.5 text-[10px] font-bold text-amber-800">
                                {badge}
                              </span>
                            )}
                          </a>
                        );
                      })}
                    </div>
                  </div>
                ))}
              </div>
            </div>
          )}
        </header>

        <div class={`mx-auto flex w-full max-w-7xl flex-1 gap-6 px-4 py-6 sm:px-6 ${user ? 'lg:items-start' : ''}`}>
          {user && (
            <aside
              aria-label="Primary navigation"
              class="sticky top-4 hidden w-56 shrink-0 rounded-2xl border border-slate-200/90 bg-white p-3 shadow-xs lg:block no-print"
            >
              <nav class="space-y-4">
                {visibleGroups.map((group) => (
                  <div>
                    <div class="mb-1.5 px-2.5 text-[10px] font-bold uppercase tracking-widest text-slate-500">
                      {group.heading}
                    </div>
                    <div class="space-y-0.5">
                      {group.items.map((item) => {
                        const isActive = isItemActive(item.href);
                        const badge = badgeFor(item.href);
                        return (
                          <a
                            href={item.href}
                            class={`flex items-center justify-between gap-2 rounded-lg px-2.5 py-2 text-sm transition ${
                              isActive
                                ? 'bg-brand-50 font-bold text-brand-700 border-l-2 border-l-accent-500'
                                : 'font-medium text-slate-700 hover:bg-slate-50 hover:text-slate-900'
                            }`}
                          >
                            <span class="flex items-center gap-2.5 truncate">
                              <NavIcon name={item.icon} className="h-4 w-4 shrink-0" />
                              <span class="truncate">{item.label}</span>
                            </span>
                            {badge > 0 && (
                              <span class="rounded-full bg-amber-100 px-2 py-0.5 text-[11px] font-bold text-amber-800">
                                {badge}
                              </span>
                            )}
                          </a>
                        );
                      })}
                    </div>
                  </div>
                ))}
              </nav>
            </aside>
          )}

          <main class="min-w-0 flex-1">
            {user && (
              <aside
                id="onboarding-banner"
                role="status"
                class={`mb-5 flex flex-wrap items-center justify-between gap-3 rounded-xl border border-amber-300 bg-amber-50 px-4 py-3 text-sm text-amber-950 no-print ${
                  pendingCount > 0 ? '' : 'hidden'
                }`}
              >
                <div>
                  <strong id="onboarding-banner-text">
                    {pendingCount} onboarding submission{pendingCount === 1 ? '' : 's'} awaiting review
                  </strong>
                </div>
                <a
                  href="/onboarding?pending=1"
                  class="rounded-lg bg-amber-900 px-3 py-1.5 text-xs font-semibold text-white hover:bg-amber-800"
                >
                  Review now
                </a>
              </aside>
            )}

            <div class="mb-6">
              <h1 class="text-2xl font-extrabold tracking-tight text-slate-900 sm:text-3xl">{title}</h1>
              {subtitle && <p class="mt-1 text-sm text-slate-600">{subtitle}</p>}
            </div>

            <div class="space-y-6">{children}</div>
          </main>
        </div>

        <footer class="border-t border-slate-200 bg-white/70 py-4 text-center text-xs text-slate-500 no-print">
          Flyvan Express Operations · Ottawa &amp; Pembroke
        </footer>

        {user && (
          <dialog
            id="onboarding-alert"
            class="m-auto w-[calc(100%-2rem)] max-w-md rounded-2xl border border-brand-200 bg-white p-6 shadow-2xl backdrop:bg-slate-950/60"
          >
            <h2 class="text-lg font-bold text-slate-900">Driver onboarding received</h2>
            <p id="onboarding-alert-count" class="mt-2 text-sm text-slate-600" />
            <div class="mt-5 flex flex-wrap justify-end gap-2">
              <button
                type="button"
                id="dismiss-onboarding-alert"
                class="rounded-lg border border-slate-300 px-3.5 py-2 text-sm font-semibold text-slate-700 hover:bg-slate-50 cursor-pointer"
              >
                Later
              </button>
              <a
                href="/onboarding?pending=1"
                class="rounded-lg bg-brand-600 px-4 py-2 text-sm font-semibold text-white hover:bg-brand-700"
              >
                Review submissions
              </a>
            </div>
          </dialog>
        )}

        {user && sundayMissingVans.length > 0 && (
          <dialog
            id="fleet-reminder"
            data-day={today}
            class="m-auto w-[calc(100%-2rem)] max-w-md rounded-2xl border border-amber-300 bg-white p-6 shadow-2xl backdrop:bg-slate-950/60"
          >
            <h2 class="text-lg font-bold text-slate-900">Sunday fleet mileage due</h2>
            <p class="mt-2 text-sm text-slate-600">
              {sundayMissingVans.length} company van{sundayMissingVans.length === 1 ? ' needs' : 's need'} today&apos;s
              odometer reading ({sundayMissingVans.join(', ')}). Record mileage to track oil-change intervals.
            </p>
            <div class="mt-5 flex flex-wrap justify-end gap-2">
              <button
                type="button"
                id="dismiss-fleet-reminder"
                class="rounded-lg border border-slate-300 px-3.5 py-2 text-sm font-semibold text-slate-700 hover:bg-slate-50 cursor-pointer"
              >
                Remind me next visit
              </button>
              <a
                href="/fleet"
                class="rounded-lg bg-brand-600 px-4 py-2 text-sm font-semibold text-white hover:bg-brand-700"
              >
                Open fleet mileage
              </a>
            </div>
          </dialog>
        )}

        {user && (
          <dialog
            id="confirm-delete-dialog"
            class="m-auto w-[calc(100%-2rem)] max-w-md rounded-2xl border border-rose-300 bg-white p-6 shadow-2xl backdrop:bg-slate-950/60"
          >
            <h2 id="confirm-delete-title" class="text-lg font-bold text-slate-900">
              Confirm Deletion
            </h2>
            <p id="confirm-delete-body" class="mt-2 text-sm text-slate-600" />
            <div class="mt-5 flex flex-wrap justify-end gap-2">
              <button
                type="button"
                id="confirm-delete-cancel"
                class="inline-flex h-10 items-center rounded-lg border border-slate-300 bg-white px-4 text-sm font-semibold text-slate-700 hover:bg-slate-50 cursor-pointer"
              >
                Cancel
              </button>
              <button
                type="button"
                id="confirm-delete-submit"
                class="inline-flex h-10 items-center rounded-lg bg-rose-600 px-4 text-sm font-semibold text-white hover:bg-rose-700 cursor-pointer"
              >
                Yes, Delete Permanently
              </button>
            </div>
          </dialog>
        )}

        <script src="/app.js" defer></script>
      </body>
    </html>
  );
}

export function ErrorPage({
  title,
  message,
  user,
  showHome = true,
}: {
  title: string;
  message: string;
  user?: AuthUser | null;
  showHome?: boolean;
}) {
  return (
    <Layout title={title} user={user}>
      <section class="rounded-2xl border border-rose-200 bg-white p-6 shadow-xs">
        <div role="alert" class="rounded-xl border border-rose-300 bg-rose-50 px-4 py-3 text-sm text-rose-900">
          {message}
        </div>
        {showHome && (
          <div class="mt-4">
            <a href="/" class="text-sm font-semibold text-brand-700 hover:underline">
              Return Home
            </a>
          </div>
        )}
      </section>
    </Layout>
  );
}
