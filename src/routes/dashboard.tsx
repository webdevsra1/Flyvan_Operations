import { Hono } from 'hono';
import { STATIONS, dayNow, offsetDay, weekStart } from '../lib/constants';
import type { AppVariables } from '../services/auth';
import { Layout, NavIcon } from '../views/layout';
import { Card, SecondaryButton, StatCard } from '../views/ui';

export const dashboardRoutes = new Hono<{ Bindings: Env; Variables: AppVariables }>();

type TileIcon =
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
  | 'audit';

interface Tile {
  href: string;
  label: string;
  desc: string;
  icon: TileIcon;
  badge?: string;
  adminOnly?: boolean;
}

interface TileSection {
  title: string;
  adminOnly?: boolean;
  tiles: Tile[];
}

interface AttentionItem {
  label: string;
  detail: string;
  href: string;
  tone: 'amber' | 'rose' | 'brand';
}

dashboardRoutes.get('/', async (c) => {
  const user = c.get('user');
  if (!user) return c.redirect('/login');

  const today = dayNow();
  const yesterday = offsetDay(today, -1);
  const tomorrow = offsetDay(today, 1);
  const currWeek = weekStart(today);
  const stationsToCheck = user.isAdmin ? [...STATIONS] : [user.station!];

  const rentalRemindCutoff = offsetDay(today, 7);
  const expiryRemindCutoff = offsetDay(today, 30);

  const [
    activeDriversRes,
    todayRoutesRes,
    pendingInvoicesRes,
    incompleteDriversRes,
    oilVansRes,
    expiringRentalsRes,
    expiringDocsRes,
    prevReviewsRes,
    prevRouteCountsRes,
    prevEventCountsRes,
  ] = await c.env.DB.batch([
    user.isAdmin
      ? c.env.DB.prepare("SELECT COUNT(*) AS n FROM drivers WHERE status = 'Active'")
      : c.env.DB.prepare("SELECT COUNT(*) AS n FROM drivers WHERE status = 'Active' AND station = ?").bind(user.station),
    user.isAdmin
      ? c.env.DB.prepare('SELECT COUNT(*) AS n FROM routes WHERE day = ?').bind(today)
      : c.env.DB.prepare('SELECT COUNT(*) AS n FROM routes WHERE day = ? AND station = ?').bind(today, user.station),
    user.isAdmin
      ? c.env.DB.prepare('SELECT COUNT(*) AS n FROM invoice_checks WHERE week_start = ? AND checked = 0').bind(currWeek)
      : c.env.DB.prepare('SELECT 0 AS n'),
    user.isAdmin
      ? c.env.DB.prepare(
          `SELECT COUNT(*) AS n FROM drivers
           WHERE status = 'Active'
             AND (driver_code = '' OR address = '' OR email = '' OR phone = ''
                  OR sin_encrypted IS NULL OR work_declaration_at IS NULL
                  OR contract != 'Yes' OR insurance != 'Added')`,
        )
      : c.env.DB.prepare(
          `SELECT COUNT(*) AS n FROM drivers
           WHERE status = 'Active' AND station = ?
             AND (driver_code = '' OR address = '' OR email = '' OR phone = ''
                  OR sin_encrypted IS NULL OR work_declaration_at IS NULL
                  OR contract != 'Yes' OR insurance != 'Added')`,
        ).bind(user.station),
    user.isAdmin
      ? c.env.DB.prepare(
          `SELECT f.name, f.station,
                  (SELECT fm.odometer FROM fleet_mileage fm WHERE fm.van_id = f.id ORDER BY fm.day DESC LIMIT 1) AS latest_km,
                  COALESCE(
                    (SELECT fr.odometer FROM fleet_repairs fr WHERE fr.van_id = f.id AND fr.kind = 'Oil change' ORDER BY fr.day DESC, fr.id DESC LIMIT 1),
                    f.oil_change_km
                  ) AS baseline_km
           FROM fleet f
           WHERE f.ownership = 'Company' AND f.active = 1`,
        )
      : c.env.DB.prepare(
          `SELECT f.name, f.station,
                  (SELECT fm.odometer FROM fleet_mileage fm WHERE fm.van_id = f.id ORDER BY fm.day DESC LIMIT 1) AS latest_km,
                  COALESCE(
                    (SELECT fr.odometer FROM fleet_repairs fr WHERE fr.van_id = f.id AND fr.kind = 'Oil change' ORDER BY fr.day DESC, fr.id DESC LIMIT 1),
                    f.oil_change_km
                  ) AS baseline_km
           FROM fleet f
           WHERE f.ownership = 'Company' AND f.active = 1 AND f.station = ?`,
        ).bind(user.station),
    user.isAdmin
      ? c.env.DB.prepare(
          `SELECT id, name, station, rental_end_date
           FROM fleet
           WHERE ownership = 'Rental' AND active = 1 AND rental_end_date IS NOT NULL AND rental_end_date <= ?
           ORDER BY rental_end_date ASC`,
        ).bind(rentalRemindCutoff)
      : c.env.DB.prepare(
          `SELECT id, name, station, rental_end_date
           FROM fleet
           WHERE ownership = 'Rental' AND active = 1 AND station = ? AND rental_end_date IS NOT NULL AND rental_end_date <= ?
           ORDER BY rental_end_date ASC`,
        ).bind(user.station, rentalRemindCutoff),
    user.isAdmin
      ? c.env.DB.prepare(
          `SELECT ('van-' || id) AS target_hash, name AS label, station, insurance_expiry, safety_expiry
           FROM fleet
           WHERE active = 1
             AND ((insurance_expiry IS NOT NULL AND insurance_expiry <= ?)
               OR (safety_expiry IS NOT NULL AND safety_expiry <= ?))
           UNION ALL
           SELECT ('owned-' || d.id) AS target_hash,
                  (COALESCE(dv.van_name, 'Own Van') || ' (' || d.name || ')') AS label,
                  d.station, dv.insurance_expiry, dv.safety_expiry
           FROM driver_vehicles dv
           JOIN drivers d ON d.id = dv.driver_id
           WHERE dv.stage = 'approved' AND dv.choice = 'own' AND d.status NOT IN ('Quit', 'Inactive')
             AND ((dv.insurance_expiry IS NOT NULL AND dv.insurance_expiry <= ?)
               OR (dv.safety_expiry IS NOT NULL AND dv.safety_expiry <= ?))`,
        ).bind(expiryRemindCutoff, expiryRemindCutoff, expiryRemindCutoff, expiryRemindCutoff)
      : c.env.DB.prepare(
          `SELECT ('van-' || id) AS target_hash, name AS label, station, insurance_expiry, safety_expiry
           FROM fleet
           WHERE active = 1 AND station = ?
             AND ((insurance_expiry IS NOT NULL AND insurance_expiry <= ?)
               OR (safety_expiry IS NOT NULL AND safety_expiry <= ?))
           UNION ALL
           SELECT ('owned-' || d.id) AS target_hash,
                  (COALESCE(dv.van_name, 'Own Van') || ' (' || d.name || ')') AS label,
                  d.station, dv.insurance_expiry, dv.safety_expiry
           FROM driver_vehicles dv
           JOIN drivers d ON d.id = dv.driver_id
           WHERE dv.stage = 'approved' AND dv.choice = 'own' AND d.status NOT IN ('Quit', 'Inactive') AND d.station = ?
             AND ((dv.insurance_expiry IS NOT NULL AND dv.insurance_expiry <= ?)
               OR (dv.safety_expiry IS NOT NULL AND dv.safety_expiry <= ?))`,
        ).bind(user.station, expiryRemindCutoff, expiryRemindCutoff, user.station, expiryRemindCutoff, expiryRemindCutoff),
    c.env.DB.prepare('SELECT station, route_count, event_count FROM dispatch_reviews WHERE day = ?').bind(yesterday),
    c.env.DB.prepare('SELECT station, COUNT(*) AS n FROM routes WHERE day = ? GROUP BY station').bind(yesterday),
    c.env.DB.prepare('SELECT station, COUNT(*) AS n FROM route_events WHERE day = ? GROUP BY station').bind(yesterday),
  ]);

  const activeDriversRow = activeDriversRes.results[0] as { n: number } | undefined;
  const todayRoutesRow = todayRoutesRes.results[0] as { n: number } | undefined;
  const pendingInvoicesRow = pendingInvoicesRes.results[0] as { n: number } | undefined;
  const incompleteDriversRow = incompleteDriversRes.results[0] as { n: number } | undefined;
  const oilVansRows = oilVansRes.results as { name: string; station: string; latest_km: number | null; baseline_km: number | null }[];
  const expiringRentalsRows = expiringRentalsRes.results as {
    id: number;
    name: string;
    station: string;
    rental_end_date: string;
  }[];
  const expiringDocsRows = expiringDocsRes.results as {
    target_hash: string;
    label: string;
    station: string;
    insurance_expiry: string | null;
    safety_expiry: string | null;
  }[];
  const prevReviewsRows = prevReviewsRes.results as { station: string; route_count: number; event_count: number }[];
  const prevRouteCountsRows = prevRouteCountsRes.results as { station: string; n: number }[];
  const prevEventCountsRows = prevEventCountsRes.results as { station: string; n: number }[];

  const pendingOnboarding = c.get('pendingCount');
  const sundayMissing = c.get('sundayMissingVans');
  const pendingInvoices = Number(pendingInvoicesRow?.n ?? 0);
  const incompleteDrivers = Number(incompleteDriversRow?.n ?? 0);

  const overdueOilVans = oilVansRows.filter(
    (v) => v.latest_km !== null && v.baseline_km !== null && v.latest_km - v.baseline_km >= 6000,
  );

  const prevReviewByStation = new Map(prevReviewsRows.map((r) => [r.station, r]));
  const prevRoutesByStation = new Map(prevRouteCountsRows.map((r) => [r.station, Number(r.n)]));
  const prevEventsByStation = new Map(prevEventCountsRows.map((r) => [r.station, Number(r.n)]));
  const unconfirmedStations = stationsToCheck.filter((st) => {
    const routeCnt = prevRoutesByStation.get(st) ?? 0;
    const eventCnt = prevEventsByStation.get(st) ?? 0;
    if (routeCnt === 0 && eventCnt === 0) return false;
    const rev = prevReviewByStation.get(st);
    return !rev || rev.route_count !== routeCnt || rev.event_count !== eventCnt;
  });

  const attention: AttentionItem[] = [];
  if (pendingOnboarding > 0) {
    attention.push({
      label: `${pendingOnboarding} onboarding submission${pendingOnboarding === 1 ? '' : 's'} awaiting review`,
      detail: 'Approve or reject incoming driver profiles and signed contracts.',
      href: '/onboarding?pending=1',
      tone: 'amber',
    });
  }
  if (unconfirmedStations.length > 0) {
    attention.push({
      label: `Yesterday's dispatch (${yesterday}) not confirmed: ${unconfirmedStations.join(', ')}`,
      detail: 'Confirm the previous day to unlock today’s driver assignments.',
      href: `/dispatch?day=${yesterday}&station=${encodeURIComponent(unconfirmedStations[0])}`,
      tone: 'rose',
    });
  }
  if (overdueOilVans.length > 0) {
    attention.push({
      label: `${overdueOilVans.length} company van${overdueOilVans.length === 1 ? '' : 's'} overdue for oil change (≥ 6,000 km)`,
      detail: overdueOilVans.map((v) => `${v.name} (${v.station})`).join(', '),
      href: '/fleet',
      tone: 'rose',
    });
  }
  if (expiringRentalsRows.length > 0) {
    const hasExpired = expiringRentalsRows.some((rv) => rv.rental_end_date <= today);
    attention.push({
      label: `${expiringRentalsRows.length} rental van${expiringRentalsRows.length === 1 ? '' : 's'} ending soon or past end date — remember to modify rental`,
      detail: expiringRentalsRows.map((rv) => `${rv.name} (${rv.station}, ends ${rv.rental_end_date})`).join(', '),
      href: `/fleet#edit-van-${expiringRentalsRows[0].id}`,
      tone: hasExpired ? 'rose' : 'amber',
    });
  }
  if (expiringDocsRows.length > 0) {
    const hasExpiredDoc = expiringDocsRows.some(
      (d) =>
        (d.insurance_expiry && d.insurance_expiry <= today) ||
        (d.safety_expiry && d.safety_expiry <= today),
    );
    attention.push({
      label: `${expiringDocsRows.length} vehicle${expiringDocsRows.length === 1 ? '' : 's'} with expiring or expired Insurance / Safety`,
      detail: expiringDocsRows
        .map((d) => {
          const parts: string[] = [];
          if (d.insurance_expiry && d.insurance_expiry <= expiryRemindCutoff) parts.push(`Ins ${d.insurance_expiry}`);
          if (d.safety_expiry && d.safety_expiry <= expiryRemindCutoff) parts.push(`Safety ${d.safety_expiry}`);
          return `${d.label} (${d.station}: ${parts.join(', ')})`;
        })
        .join(', '),
      href: `/fleet#${expiringDocsRows[0].target_hash}`,
      tone: hasExpiredDoc ? 'rose' : 'amber',
    });
  }
  if (sundayMissing.length > 0) {
    attention.push({
      label: `${sundayMissing.length} company van${sundayMissing.length === 1 ? '' : 's'} missing Sunday odometer reading`,
      detail: sundayMissing.join(', '),
      href: '/fleet',
      tone: 'amber',
    });
  }
  if (incompleteDrivers > 0) {
    attention.push({
      label: `${incompleteDrivers} active driver${incompleteDrivers === 1 ? '' : 's'} missing profile details or docs`,
      detail: 'Check ID, address, SIN, contract, or insurance status.',
      href: '/drivers?status=Active',
      tone: 'brand',
    });
  }
  if (user.isAdmin && pendingInvoices > 0) {
    attention.push({
      label: `${pendingInvoices} invoice${pendingInvoices === 1 ? '' : 's'} to review for week ${currWeek}`,
      detail: 'Verify deductions, van days, and mark Ready to pay.',
      href: `/invoices?week=${currWeek}`,
      tone: 'amber',
    });
  }

  const sections: TileSection[] = [
    {
      title: 'Operations',
      tiles: [
        { href: '/availability', label: 'Schedule & Availability', desc: 'Weekly Mon–Sun driver grid & WhatsApp summary', icon: 'availability' },
        { href: `/availability?day=${tomorrow}`, label: 'For Tomorrow', desc: `View availability for ${tomorrow}`, icon: 'availability' },
        { href: '/dispatch', label: 'Daily Dispatch', desc: 'AI route import, driver/van assignments & splits', icon: 'dispatch' },
        { href: '/drivers', label: 'Driver Directory', desc: 'Search drivers, documents & contract evidence', icon: 'drivers', badge: incompleteDrivers ? `${incompleteDrivers} incomplete` : undefined },
        { href: '/onboarding', label: 'Onboarding Queue', desc: 'Invite drivers & approve submissions', icon: 'onboarding', badge: pendingOnboarding ? `${pendingOnboarding} pending` : undefined },
        { href: '/fleet', label: 'Fleet & Maintenance', desc: 'Company/rental vans, Sunday mileage & oil alerts', icon: 'fleet', badge: overdueOilVans.length ? `${overdueOilVans.length} oil due` : expiringRentalsRows.length ? `${expiringRentalsRows.length} rental due` : sundayMissing.length ? `${sundayMissing.length} due` : undefined },
        { href: '/reports', label: 'Operations Reports', desc: user.isAdmin ? 'Routes, splits, driver allocations & finances' : `${user.station} daily & weekly operations reports`, icon: 'reports' },
      ],
    },
    {
      title: 'Finance',
      adminOnly: true,
      tiles: [
        { href: '/invoices', label: 'Intelcom Invoices', desc: 'Bulk PDF import & weekly calculations', icon: 'invoices', adminOnly: true, badge: pendingInvoices ? `${pendingInvoices} to review` : undefined },
        { href: '/accounts', label: 'Accounts', desc: 'Weekly, monthly & yearly totals', icon: 'accounts', adminOnly: true },
        { href: '/payments', label: 'Payments & CSV', desc: 'Ready-to-pay driver payout sheets', icon: 'payments', adminOnly: true },
        { href: '/commission', label: 'Commission Rates', desc: 'Ottawa & Pembroke default rates', icon: 'commission', adminOnly: true },
      ],
    },
    {
      title: 'Admin & Compliance',
      adminOnly: true,
      tiles: [
        { href: '/contracts', label: 'Contracts', desc: 'Upload & archive PDF agreements', icon: 'contracts', adminOnly: true },
        { href: '/users', label: 'Users & Access', desc: 'Manage admin & supervisor logins', icon: 'users', adminOnly: true },
        { href: '/audit', label: 'Security Audit Log', desc: 'SIN reveals, edits, filters & CSV export', icon: 'audit', adminOnly: true },
      ],
    },
  ];

  const visibleSections = sections.filter((s) => !s.adminOnly || user.isAdmin);

  return c.html(
    <Layout
      title="Operations Dashboard"
      subtitle={user.isAdmin ? 'All Stations (Ottawa & Pembroke)' : `${user.station} Station Operations`}
      user={user}
      activePath="/"
      pendingCount={pendingOnboarding}
      sundayMissingVans={sundayMissing}
    >
      <div class="flex flex-wrap items-center gap-2 no-print">
        <a
          href="/onboarding"
          class="inline-flex items-center gap-1.5 rounded-lg bg-brand-600 px-3.5 py-2 text-xs font-semibold text-white shadow-xs transition hover:bg-brand-700"
        >
          <NavIcon name="onboarding" className="h-3.5 w-3.5" />
          Add Driver
        </a>
        <SecondaryButton label="Daily Dispatch" href="/dispatch" className="!py-2 !text-xs" />
        <SecondaryButton label="Tomorrow's Roster" href={`/availability?day=${tomorrow}`} className="!py-2 !text-xs" />
        {user.isAdmin && (
          <SecondaryButton label="Upload Invoices" href="/invoices" className="!py-2 !text-xs" />
        )}
      </div>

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
            value={pendingInvoices}
            tone={pendingInvoices > 0 ? 'warning' : 'success'}
          />
        ) : (
          <StatCard
            label="Oil / Mileage Alerts"
            value={overdueOilVans.length + sundayMissing.length}
            tone={overdueOilVans.length + sundayMissing.length > 0 ? 'warning' : 'success'}
          />
        )}
      </div>

      <Card title="Needs Attention">
        {attention.length === 0 ? (
          <div class="flex items-center gap-2 rounded-xl border border-emerald-200 bg-emerald-50 px-4 py-3 text-sm font-medium text-emerald-900">
            All caught up — no pending onboarding reviews, overdue oil changes, or unconfirmed dispatch days.
          </div>
        ) : (
          <div class="space-y-2">
            {attention.map((item) => {
              const cls =
                item.tone === 'rose'
                  ? 'border-rose-200 bg-rose-50/70 text-rose-950 hover:bg-rose-100'
                  : item.tone === 'amber'
                    ? 'border-amber-200 bg-amber-50/70 text-amber-950 hover:bg-amber-100'
                    : 'border-brand-200 bg-brand-50/70 text-brand-950 hover:bg-brand-100';
              return (
                <a
                  href={item.href}
                  class={`flex flex-wrap items-center justify-between gap-2 rounded-xl border px-4 py-3 text-sm transition ${cls}`}
                >
                  <div>
                    <div class="font-bold">{item.label}</div>
                    <div class="text-xs opacity-80">{item.detail}</div>
                  </div>
                  <span class="text-xs font-bold underline">Open →</span>
                </a>
              );
            })}
          </div>
        )}
      </Card>

      {visibleSections.map((section) => (
        <Card title={section.title}>
          <div class="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
            {section.tiles.map((tile) => (
              <a
                href={tile.href}
                class="group flex items-start gap-3 rounded-xl border border-slate-200 bg-slate-50/50 p-4 transition hover:-translate-y-0.5 hover:border-brand-300 hover:bg-brand-50/50 hover:shadow-sm"
              >
                <span class="flex h-9 w-9 shrink-0 items-center justify-center rounded-lg bg-brand-50 text-brand-700 ring-1 ring-brand-200 transition group-hover:bg-brand-100">
                  <NavIcon name={tile.icon} className="h-4 w-4" />
                </span>
                <div class="min-w-0 flex-1">
                  <div class="flex flex-wrap items-start justify-between gap-1.5">
                    <strong class="text-sm font-bold text-slate-900 group-hover:text-brand-700">{tile.label}</strong>
                    {tile.badge && (
                      <span class="rounded-full bg-amber-100 px-2 py-0.5 text-[11px] font-bold text-amber-800">
                        {tile.badge}
                      </span>
                    )}
                  </div>
                  <p class="mt-1 text-xs text-slate-600">{tile.desc}</p>
                </div>
              </a>
            ))}
          </div>
        </Card>
      ))}
    </Layout>,
  );
});
