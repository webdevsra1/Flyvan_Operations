import type { PropsWithChildren } from 'hono/jsx';
import type { AuthUser } from '../services/auth';
import { dayNow } from '../lib/constants';

interface NavLinkItem {
  href: string;
  label: string;
  adminOnly?: boolean;
}

const NAV_ITEMS: NavLinkItem[] = [
  { href: '/', label: 'Dashboard' },
  { href: '/drivers', label: 'Drivers' },
  { href: '/onboarding', label: 'Onboarding' },
  { href: '/fleet', label: 'Fleet' },
  { href: '/availability', label: 'Availability' },
  { href: '/dispatch', label: 'Dispatch' },
  { href: '/contracts', label: 'Contracts', adminOnly: true },
  { href: '/invoices', label: 'Invoices', adminOnly: true },
  { href: '/accounts', label: 'Accounts', adminOnly: true },
  { href: '/payments', label: 'Payments', adminOnly: true },
  { href: '/reports', label: 'Reports', adminOnly: true },
  { href: '/commission', label: 'Commission', adminOnly: true },
  { href: '/users', label: 'Users', adminOnly: true },
  { href: '/audit', label: 'Audit', adminOnly: true },
];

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
  const visibleNav = user ? NAV_ITEMS.filter((item) => !item.adminOnly || user.isAdmin) : [];
  const today = dayNow();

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
            <div class="border-t border-white/15 bg-brand-700/60">
              <nav
                aria-label="Primary navigation"
                class="mx-auto hidden max-w-7xl flex-wrap items-center gap-1 px-4 py-2 sm:px-6 lg:flex"
              >
                {visibleNav.map((item) => {
                  const isActive =
                    item.href === '/' ? activePath === '/' : activePath === item.href || activePath.startsWith(`${item.href}/`);
                  return (
                    <a
                      href={item.href}
                      class={`rounded-full px-3 py-1.5 text-xs font-semibold transition ${
                        isActive
                          ? 'bg-white text-brand-700 shadow-xs'
                          : 'text-white/90 hover:bg-white/15 hover:text-white'
                      }`}
                    >
                      {item.label}
                    </a>
                  );
                })}
              </nav>

              <div id="mobile-nav" class="hidden border-t border-white/15 px-4 py-3 lg:hidden">
                <div class="mb-3 flex items-center justify-between text-xs text-brand-100">
                  <span>
                    Signed in as <strong class="text-white">{user.fullName}</strong> (
                    {user.isAdmin ? 'Admin' : user.station})
                  </span>
                  <div class="flex items-center gap-2">
                    <a href="/account/password" class="underline text-white">
                      Password
                    </a>
                    <form method="post" action="/logout">
                      <button type="submit" class="rounded bg-white/15 px-2.5 py-1 text-white font-semibold">
                        Sign out
                      </button>
                    </form>
                  </div>
                </div>
                <div class="grid grid-cols-2 gap-1.5 sm:grid-cols-3">
                  {visibleNav.map((item) => {
                    const isActive =
                      item.href === '/' ? activePath === '/' : activePath === item.href || activePath.startsWith(`${item.href}/`);
                    return (
                      <a
                        href={item.href}
                        class={`rounded-lg px-3 py-2 text-center text-xs font-semibold ${
                          isActive ? 'bg-white text-brand-700' : 'bg-white/10 text-white hover:bg-white/20'
                        }`}
                      >
                        {item.label}
                      </a>
                    );
                  })}
                </div>
              </div>
            </div>
          )}
        </header>

        <main class="mx-auto w-full max-w-7xl flex-1 px-4 py-6 sm:px-6">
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
