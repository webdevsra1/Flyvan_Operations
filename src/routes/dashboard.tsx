import { Hono } from 'hono';
import { dayNow, offsetDay, weekStart } from '../lib/constants';
import type { AppVariables } from '../services/auth';
import { Layout } from '../views/layout';
import { Card, StatCard } from '../views/ui';

export const dashboardRoutes = new Hono<{ Bindings: Env; Variables: AppVariables }>();

interface Tile {
  href: string;
  label: string;
  desc: string;
  badge?: string;
  adminOnly?: boolean;
}

dashboardRoutes.get('/', async (c) => {
  const user = c.get('user');
  if (!user) return c.redirect('/login');

  const today = dayNow();
  const tomorrow = offsetDay(today, 1);
  const currWeek = weekStart(today);

  const [activeDriversRow, todayRoutesRow, pendingInvoicesRow] = await Promise.all([
    user.isAdmin
      ? c.env.DB.prepare("SELECT COUNT(*) AS n FROM drivers WHERE status = 'Active'").first<{ n: number }>()
      : c.env.DB.prepare("SELECT COUNT(*) AS n FROM drivers WHERE status = 'Active' AND station = ?")
          .bind(user.station)
          .first<{ n: number }>(),
    user.isAdmin
      ? c.env.DB.prepare('SELECT COUNT(*) AS n FROM routes WHERE day = ?').bind(today).first<{ n: number }>()
      : c.env.DB.prepare('SELECT COUNT(*) AS n FROM routes WHERE day = ? AND station = ?')
          .bind(today, user.station)
          .first<{ n: number }>(),
    user.isAdmin
      ? c.env.DB.prepare('SELECT COUNT(*) AS n FROM invoice_checks WHERE week_start = ? AND checked = 0')
          .bind(currWeek)
          .first<{ n: number }>()
      : Promise.resolve({ n: 0 }),
  ]);

  const pendingOnboarding = c.get('pendingCount');
  const sundayMissing = c.get('sundayMissingVans');

  const tiles: Tile[] = [
    { href: '/availability', label: 'Schedule & Availability', desc: 'Weekly Mon–Sun driver grid & WhatsApp summary' },
    { href: `/availability?day=${tomorrow}`, label: 'For Tomorrow', desc: `View availability for ${tomorrow}` },
    { href: '/dispatch', label: 'Daily Dispatch', desc: 'AI route import, driver/van assignments & splits' },
    { href: '/drivers', label: 'Driver Directory', desc: 'Search drivers, documents & contract evidence' },
    { href: '/onboarding', label: 'Onboarding Queue', desc: 'Invite drivers & approve submissions', badge: pendingOnboarding ? `${pendingOnboarding} pending` : undefined },
    { href: '/fleet', label: 'Fleet & Maintenance', desc: 'Company/rental vans, Sunday mileage & oil alerts', badge: sundayMissing.length ? `${sundayMissing.length} due` : undefined },
    { href: '/contracts', label: 'Contracts', desc: 'Upload & archive PDF agreements', adminOnly: true },
    { href: '/invoices', label: 'Intelcom Invoices', desc: 'Bulk PDF import & weekly calculations', adminOnly: true, badge: Number(pendingInvoicesRow?.n ?? 0) ? `${pendingInvoicesRow!.n} to review` : undefined },
    { href: '/accounts', label: 'Accounts', desc: 'Weekly, monthly & yearly totals', adminOnly: true },
    { href: '/payments', label: 'Payments & CSV', desc: 'Ready-to-pay driver payout sheets', adminOnly: true },
    { href: '/reports', label: 'Operations Reports', desc: 'Routes, splits, driver allocations & finances', adminOnly: true },
    { href: '/commission', label: 'Commission Rates', desc: 'Ottawa & Pembroke default rates', adminOnly: true },
    { href: '/users', label: 'Users & Access', desc: 'Manage admin & supervisor logins', adminOnly: true },
    { href: '/audit', label: 'Security Audit Log', desc: 'SIN reveals, edits & system activity', adminOnly: true },
  ];

  const visibleTiles = tiles.filter((t) => !t.adminOnly || user.isAdmin);

  return c.html(
    <Layout
      title="Operations Dashboard"
      subtitle={user.isAdmin ? 'All Stations (Ottawa & Pembroke)' : `${user.station} Station Operations`}
      user={user}
      activePath="/"
      pendingCount={pendingOnboarding}
      sundayMissingVans={sundayMissing}
    >
      <div class="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
        <StatCard label="Active Drivers" value={Number(activeDriversRow?.n ?? 0)} tone="brand" />
        <StatCard
          label="Pending Onboarding"
          value={pendingOnboarding}
          tone={pendingOnboarding > 0 ? 'warning' : 'success'}
        />
        <StatCard label={`Routes Assigned (${today})`} value={Number(todayRoutesRow?.n ?? 0)} tone="default" />
        {user.isAdmin ? (
          <StatCard
            label={`Invoices To Review (${currWeek})`}
            value={Number(pendingInvoicesRow?.n ?? 0)}
            tone={Number(pendingInvoicesRow?.n ?? 0) > 0 ? 'warning' : 'success'}
          />
        ) : (
          <StatCard
            label="Sunday Mileage Due"
            value={sundayMissing.length}
            tone={sundayMissing.length > 0 ? 'warning' : 'success'}
          />
        )}
      </div>

      <Card title="Operations Workspaces">
        <div class="grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
          {visibleTiles.map((tile) => (
            <a
              href={tile.href}
              class="group flex flex-col justify-between rounded-xl border border-slate-200 bg-slate-50/50 p-4 transition hover:-translate-y-0.5 hover:border-brand-300 hover:bg-brand-50/50 hover:shadow-sm"
            >
              <div class="flex items-start justify-between gap-2">
                <strong class="text-base font-bold text-slate-900 group-hover:text-brand-700">{tile.label}</strong>
                {tile.badge && (
                  <span class="rounded-full bg-amber-100 px-2.5 py-0.5 text-xs font-bold text-amber-800">
                    {tile.badge}
                  </span>
                )}
              </div>
              <p class="mt-1.5 text-xs text-slate-600">{tile.desc}</p>
            </a>
          ))}
        </div>
      </Card>
    </Layout>,
  );
});
