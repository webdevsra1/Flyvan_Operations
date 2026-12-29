import { Hono } from 'hono';
import {
  AVAILABILITY_STATUSES,
  STATIONS,
  WHATSAPP_FOOTER,
  dayNow,
  offsetDay,
  routeDisplayNumber,
  shortDayLabel,
  validDay,
  weekStart,
  type Station,
} from '../lib/constants';
import { getClientIp, stationAllowed, type AppVariables } from '../services/auth';
import { recordAudit } from '../services/audit';
import { Layout } from '../views/layout';
import { Alert, Badge, Card, Field, PrimaryButton, SecondaryButton, StatCard } from '../views/ui';

export const availabilityRoutes = new Hono<{ Bindings: Env; Variables: AppVariables }>();

const AVAILABILITY_CHOICES = [
  ['Unconfirmed', '—'],
  ['Available', 'Yes'],
  ['Unavailable', 'No'],
] as const;

interface ActiveDriverRow {
  id: number;
  name: string;
  station: Station;
}

interface AvailabilityRow {
  day: string;
  station: Station;
  driver_id: number;
  status: string;
}

interface TomorrowSummaryPayload {
  summary: string;
  fleetSummary: string;
  driverCounts: Record<string, number>;
  fleetCounts: Record<string, number>;
}

async function loadTomorrowAvailabilitySummaries(
  db: D1Database,
  tomorrow: string,
  summaryStations: Station[],
): Promise<TomorrowSummaryPayload> {
  const singleStation = summaryStations.length === 1 ? summaryStations[0] : null;
  const [tomorrowAvailRes, tomorrowFleetRes, tomorrowOwnedFleetRes] = await db.batch([
    singleStation
      ? db
          .prepare(
            `SELECT a.station, d.name
             FROM availability a
             JOIN drivers d ON d.id = a.driver_id
             WHERE a.day = ? AND a.station = ? AND a.status = 'Available' AND d.status = 'Active'
             ORDER BY d.name`,
          )
          .bind(tomorrow, singleStation)
      : db
          .prepare(
            `SELECT a.station, d.name
             FROM availability a
             JOIN drivers d ON d.id = a.driver_id
             WHERE a.day = ? AND a.status = 'Available' AND d.status = 'Active'
             ORDER BY d.name`,
          )
          .bind(tomorrow),
    singleStation
      ? db
          .prepare(
            `SELECT station, name
             FROM fleet
             WHERE active = 1 AND available = 1 AND station = ?
             ORDER BY name`,
          )
          .bind(singleStation)
      : db
          .prepare(
            `SELECT station, name
             FROM fleet
             WHERE active = 1 AND available = 1
             ORDER BY name`,
          ),
    singleStation
      ? db
          .prepare(
            `SELECT d.station, COALESCE(dv.van_name, d.name || ' Own Van') AS name
             FROM driver_vehicles dv
             JOIN drivers d ON d.id = dv.driver_id
             LEFT JOIN availability a ON a.driver_id = d.id AND a.day = ?
             LEFT JOIN driver_van_overrides o ON o.driver_id = d.id AND o.day = ?
             WHERE dv.stage = 'approved'
               AND dv.choice = 'own'
               AND d.status = 'Active'
               AND d.station = ?
               AND (o.status = 'Available' OR (o.status IS NULL AND a.status = 'Available'))
             ORDER BY name`,
          )
          .bind(tomorrow, tomorrow, singleStation)
      : db
          .prepare(
            `SELECT d.station, COALESCE(dv.van_name, d.name || ' Own Van') AS name
             FROM driver_vehicles dv
             JOIN drivers d ON d.id = dv.driver_id
             LEFT JOIN availability a ON a.driver_id = d.id AND a.day = ?
             LEFT JOIN driver_van_overrides o ON o.driver_id = d.id AND o.day = ?
             WHERE dv.stage = 'approved'
               AND dv.choice = 'own'
               AND d.status = 'Active'
               AND (o.status = 'Available' OR (o.status IS NULL AND a.status = 'Available'))
             ORDER BY name`,
          )
          .bind(tomorrow, tomorrow),
  ]);

  const tomorrowAvailable = tomorrowAvailRes.results as { station: Station; name: string }[];
  const tomorrowFleetRows = [
    ...(tomorrowFleetRes.results as { station: Station; name: string }[]),
    ...(tomorrowOwnedFleetRes.results as { station: Station; name: string }[]),
  ].sort((a, b) => a.name.localeCompare(b.name));

  const driverCounts: Record<string, number> = {};
  const fleetCounts: Record<string, number> = {};
  const summary = [
    `Flyvan Driver Availability · ${tomorrow}`,
    ...summaryStations.map((st) => {
      const names = tomorrowAvailable.filter((d) => d.station === st).map((d) => `• ${d.name}`);
      driverCounts[st] = names.length;
      return `${st} (${names.length} available)\n${names.join('\n')}`;
    }),
    WHATSAPP_FOOTER,
  ].join('\n\n');
  const fleetSummary = [
    `Flyvan Fleet Availability · ${tomorrow}`,
    ...summaryStations.map((st) => {
      const names = tomorrowFleetRows.filter((v) => v.station === st).map((v) => `• ${v.name}`);
      fleetCounts[st] = names.length;
      return `${st} (${names.length} available)\n${names.join('\n')}`;
    }),
    WHATSAPP_FOOTER,
  ].join('\n\n');

  return { summary, fleetSummary, driverCounts, fleetCounts };
}

availabilityRoutes.get('/availability', async (c) => {
  const user = c.get('user');
  if (!user) return c.redirect('/login');

  const today = dayNow();
  const dateParam = c.req.query('day');
  const date = validDay(dateParam) ? dateParam : today;
  const start = weekStart(date);
  const days = Array.from({ length: 7 }, (_, i) => offsetDay(start, i));
  const tomorrow = offsetDay(today, 1);
  const stationParam = c.req.query('station') ?? '';
  const stationFilter: 'All' | Station =
    user.isAdmin && STATIONS.includes(stationParam as Station)
      ? (stationParam as Station)
      : user.isAdmin
        ? 'All'
        : user.station!;
  const visibleStations = user.isAdmin
    ? stationFilter === 'All'
      ? [...STATIONS]
      : [stationFilter]
    : [user.station!];
  const summaryStations = user.isAdmin ? [...STATIONS] : [user.station!];
  const weekHref = (targetDay: string, st: 'All' | Station = stationFilter) =>
    user.isAdmin && st !== 'All'
      ? `/availability?day=${targetDay}&station=${encodeURIComponent(st)}`
      : `/availability?day=${targetDay}`;

  const [tomorrowPayload, weekQueries] = await Promise.all([
    loadTomorrowAvailabilitySummaries(c.env.DB, tomorrow, summaryStations),
    c.env.DB.batch([
      c.env.DB.prepare(
        'SELECT day, station, driver_id, status FROM availability WHERE day BETWEEN ? AND ? ORDER BY day, station',
      ).bind(days[0], days[6]),
      c.env.DB.prepare(
        'SELECT day, station, driver_id, route FROM routes WHERE day BETWEEN ? AND ?',
      ).bind(days[0], days[6]),
      c.env.DB.prepare("SELECT id, name, station FROM drivers WHERE status = 'Active' ORDER BY name"),
    ]),
  ]);

  const [savedRes, assignedWeekRes, activeDriversRes] = weekQueries;
  const drivers = activeDriversRes.results as ActiveDriverRow[];
  const saved = savedRes.results as AvailabilityRow[];
  const assignedWeekRows = assignedWeekRes.results as { day: string; station: Station; driver_id: number; route: string }[];

  const statusByKey = new Map<string, string>();
  const savedStationsByDriver = new Map<number, Set<Station>>();
  for (const r of saved) {
    statusByKey.set(`${r.driver_id}|${r.station}|${r.day}`, r.status);
    let stations = savedStationsByDriver.get(r.driver_id);
    if (!stations) {
      stations = new Set();
      savedStationsByDriver.set(r.driver_id, stations);
    }
    stations.add(r.station);
  }

  const assignedByKey = new Map<string, string>();
  for (const r of assignedWeekRows) {
    assignedByKey.set(`${r.driver_id}|${r.station}|${r.day}`, r.route);
  }

  const { summary, fleetSummary, driverCounts, fleetCounts } = tomorrowPayload;
  const summaryRows = Math.max(
    6,
    Math.min(18, Math.max(summary.split('\n').length, fleetSummary.split('\n').length) + 1),
  );

  const error = c.req.query('error');
  const success = c.req.query('success');

  return c.html(
    <Layout
      title="Weekly Availability"
      subtitle="Track Monday–Sunday driver and fleet availability and copy tomorrow's lists for WhatsApp."
      user={user}
      activePath="/availability"
      pendingCount={c.get('pendingCount')}
      sundayMissingVans={c.get('sundayMissingVans')}
    >
      {error && <Alert message={error} tone="error" />}
      {success && <Alert message={success} tone="success" />}

      <Card title={`Tomorrow · ${shortDayLabel(tomorrow)}`}>
        <div class="grid gap-4 lg:grid-cols-2">
          <div class="space-y-3 rounded-xl border border-slate-200 bg-slate-50/50 p-4">
            <div class="flex items-center justify-between gap-2">
              <h3 class="text-sm font-bold text-slate-900">Flyvan Driver Availability · {tomorrow}</h3>
            </div>
            <div class="grid gap-3 sm:grid-cols-2">
              {summaryStations.map((st) => (
                <div data-avail-tomorrow-driver-stat={st}>
                  <StatCard
                    label={st}
                    value={driverCounts[st] ?? 0}
                    hint="Drivers available"
                    tone="brand"
                  />
                </div>
              ))}
            </div>
            <div class="space-y-2">
              <textarea id="whatsapp-avail-summary" readonly rows={summaryRows} class="font-mono text-xs leading-relaxed">
                {summary}
              </textarea>
              <div class="flex flex-wrap items-center gap-3">
                <SecondaryButton label="Copy for WhatsApp" dataCopy="whatsapp-avail-summary" />
                <span data-copy-status role="status" class="text-xs font-semibold text-emerald-700" />
              </div>
            </div>
          </div>

          <div class="space-y-3 rounded-xl border border-slate-200 bg-slate-50/50 p-4">
            <div class="flex items-center justify-between gap-2">
              <h3 class="text-sm font-bold text-slate-900">Flyvan Fleet Availability · {tomorrow}</h3>
            </div>
            <div class="grid gap-3 sm:grid-cols-2">
              {summaryStations.map((st) => (
                <div data-avail-tomorrow-fleet-stat={st}>
                  <StatCard
                    label={st}
                    value={fleetCounts[st] ?? 0}
                    hint="Vans available"
                    tone="success"
                  />
                </div>
              ))}
            </div>
            <div class="space-y-2">
              <textarea id="whatsapp-fleet-avail-summary" readonly rows={summaryRows} class="font-mono text-xs leading-relaxed">
                {fleetSummary}
              </textarea>
              <div class="flex flex-wrap items-center gap-3">
                <SecondaryButton label="Copy for WhatsApp" dataCopy="whatsapp-fleet-avail-summary" />
                <span data-copy-status role="status" class="text-xs font-semibold text-emerald-700" />
              </div>
            </div>
          </div>
        </div>
      </Card>

      <Card
        title={`Week: ${days[0]} to ${days[6]}`}
        subtitle="Changes save automatically as you select each cell. Pulled drivers are only editable on the specific day(s) they were pulled for."
        actions={
          <div class="flex flex-wrap gap-2">
            <SecondaryButton label="Previous Week" href={weekHref(offsetDay(start, -7))} />
            <SecondaryButton label="Current Week" href={weekHref(today)} />
            <SecondaryButton label="Next Week" href={weekHref(offsetDay(start, 7))} />
          </div>
        }
      >
        <div class="mb-5 space-y-3 border-b border-slate-200 pb-4">
          <div class="flex flex-wrap items-end gap-3">
            <Field label="Find Driver" className="min-w-[220px] flex-1">
              <input
                type="search"
                data-avail-search
                placeholder="Type driver name to jump straight to their row..."
              />
            </Field>
            {user.isAdmin && (
              <div class="flex flex-col gap-1.5">
                <span class="block text-xs font-semibold uppercase tracking-wide leading-4 text-slate-700">Station View</span>
                <div class="flex h-10 items-center gap-1 rounded-lg border border-slate-200 bg-slate-50 p-1">
                  {(['All', ...STATIONS] as const).map((tab) => {
                    const active = stationFilter === tab;
                    return (
                      <a
                        href={weekHref(start, tab)}
                        class={`inline-flex h-8 items-center rounded-md px-3 text-xs font-semibold whitespace-nowrap transition ${
                          active
                            ? 'bg-brand-600 text-white shadow-xs'
                            : 'text-slate-600 hover:bg-white hover:text-slate-900'
                        }`}
                      >
                        {tab === 'All' ? 'All Stations' : tab}
                      </a>
                    );
                  })}
                </div>
              </div>
            )}
          </div>

          <div class="flex flex-wrap items-center justify-between gap-2">
            <div class="flex flex-wrap items-center gap-1.5" role="group" aria-label="Quick availability filters">
              {[
                ['all', 'All'],
                ['unconfirmed', 'Has Unconfirmed (—)'],
                ['tomorrow', 'Available Tomorrow'],
                ['borrowed', 'From Other Station'],
              ].map(([key, label]) => (
                <button
                  type="button"
                  data-avail-chip={key}
                  aria-pressed={key === 'all' ? 'true' : 'false'}
                  class={`rounded-full border px-3 py-1 text-xs font-semibold transition cursor-pointer ${
                    key === 'all'
                      ? 'border-brand-300 bg-brand-50 text-brand-700'
                      : 'border-slate-200 bg-white text-slate-600 hover:bg-slate-50'
                  }`}
                >
                  {label}
                </button>
              ))}
            </div>
            <span class="text-xs text-slate-500">
              Showing <strong data-avail-count>{visibleStations.reduce((sum, st) => sum + drivers.filter((d) => d.station === st || savedStationsByDriver.get(d.id)?.has(st)).length, 0)}</strong> driver row(s)
            </span>
          </div>
        </div>

        <div class="space-y-6">
          {visibleStations.map((st) => {
            const stationDrivers = drivers.filter(
              (d) => d.station === st || savedStationsByDriver.get(d.id)?.has(st),
            );
            const dayTotals = days.map((d) => {
              let total = 0;
              for (const drv of stationDrivers) {
                if (statusByKey.get(`${drv.id}|${st}|${d}`) === 'Available') total++;
              }
              return total;
            });

            if (stationDrivers.length === 0) {
              return (
                <div class="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-slate-200 bg-slate-50/50 px-4 py-3 text-sm">
                  <strong class="text-slate-900">{st}</strong>
                  <span class="text-xs text-slate-500">No active drivers assigned to {st}.</span>
                </div>
              );
            }

            return (
              <div data-avail-station={st} class="space-y-3">
                <div class="flex flex-wrap items-center justify-between gap-3">
                  <div class="flex flex-wrap items-center gap-2">
                    <h3 class="text-base font-bold text-slate-900">{st}</h3>
                    <Badge text={`${stationDrivers.length} driver${stationDrivers.length === 1 ? '' : 's'}`} tone="slate" />
                    <span data-avail-save-status={st} role="status" class="text-xs font-semibold text-emerald-700" />
                  </div>
                </div>
                <div
                  data-avail-station-error={st}
                  role="alert"
                  class="hidden rounded-lg border border-rose-300 bg-rose-50 px-3 py-2 text-xs font-semibold text-rose-700"
                />

                <div data-table-wrap class="overflow-x-auto rounded-xl border border-slate-200">
                  <table data-sort-table="1" class="min-w-[820px] w-full divide-y divide-slate-200 text-left text-sm">
                    <thead class="bg-slate-50 text-xs">
                      <tr>
                        <th scope="col" class="sticky left-0 z-10 bg-slate-50 px-3.5 py-2.5 font-semibold uppercase tracking-wider text-slate-600">
                          <button
                            type="button"
                            data-sort-th="0"
                            class="inline-flex items-center gap-1 font-semibold uppercase tracking-wider text-inherit hover:text-brand-700 cursor-pointer"
                          >
                            <span>Driver</span>
                            <span data-sort-indicator aria-hidden="true" class="text-[10px] opacity-60">⇅</span>
                          </button>
                        </th>
                        {days.map((d, i) => {
                          const isToday = d === today;
                          const isTomorrow = d === tomorrow;
                          const thCls = isTomorrow
                            ? 'bg-brand-50 text-brand-900'
                            : isToday
                              ? 'bg-amber-50 text-amber-950'
                              : 'text-slate-600';
                          return (
                            <th scope="col" class={`whitespace-nowrap px-2 py-2.5 text-center font-semibold ${thCls}`}>
                              <div class="flex flex-col items-center gap-0.5">
                                <span class="text-[11px] uppercase tracking-wide">{shortDayLabel(d)}</span>
                                <span data-avail-day-total={`${st}|${d}`} class="text-xs font-extrabold text-brand-700">
                                  {dayTotals[i]} yes
                                </span>
                                {isTomorrow && (
                                  <span class="rounded-full bg-brand-100 px-1.5 py-0.5 text-[9px] font-bold uppercase tracking-wider text-brand-700">
                                    Tomorrow
                                  </span>
                                )}
                                {isToday && !isTomorrow && (
                                  <span class="rounded-full bg-amber-100 px-1.5 py-0.5 text-[9px] font-bold uppercase tracking-wider text-amber-800">
                                    Today
                                  </span>
                                )}
                              </div>
                            </th>
                          );
                        })}
                      </tr>
                    </thead>
                    <tbody class="divide-y divide-slate-100 bg-white">
                      {stationDrivers.map((drv) => {
                        const statuses = days.map((d) => statusByKey.get(`${drv.id}|${st}|${d}`) ?? 'Unconfirmed');
                        const isBorrowed = drv.station !== st;
                        const pulledDayFlags = days.map(
                          (d) =>
                            !isBorrowed ||
                            statusByKey.has(`${drv.id}|${st}|${d}`) ||
                            assignedByKey.has(`${drv.id}|${st}|${d}`),
                        );
                        const hasUnconfirmed = days.some((_, idx) => pulledDayFlags[idx] && statuses[idx] === 'Unconfirmed');
                        const availTomorrow = statusByKey.get(`${drv.id}|${st}|${tomorrow}`) === 'Available';
                        const searchBlob = `${drv.name} ${drv.station} ${st}`.toLowerCase();

                        return (
                          <tr
                            data-avail-row
                            data-search={searchBlob}
                            data-unconfirmed={hasUnconfirmed ? '1' : '0'}
                            data-tomorrow={availTomorrow ? '1' : '0'}
                            data-borrowed={isBorrowed ? '1' : '0'}
                            class="hover:bg-slate-50/70"
                          >
                            <td class="sticky left-0 z-10 whitespace-nowrap bg-white px-3.5 py-2.5 align-middle">
                              <div class="flex items-center gap-2">
                                <strong class="text-sm font-semibold text-slate-900">{drv.name}</strong>
                                {isBorrowed && <Badge text={`from ${drv.station}`} tone="blue" />}
                              </div>
                            </td>
                            {days.map((d, idx) => {
                              const current = statuses[idx];
                              const isPulledForDay = pulledDayFlags[idx];
                              const isToday = d === today;
                              const isTomorrow = d === tomorrow;
                              const otherBookedStation = STATIONS.find(
                                (other) =>
                                  other !== st &&
                                  (statusByKey.get(`${drv.id}|${other}|${d}`) === 'Available' ||
                                    assignedByKey.has(`${drv.id}|${other}|${d}`)),
                              );
                              const otherHasRoute = Boolean(
                                otherBookedStation && assignedByKey.has(`${drv.id}|${otherBookedStation}|${d}`),
                              );
                              const disableYes = Boolean(otherBookedStation && current !== 'Available');
                              const tdCls = isTomorrow
                                ? 'bg-brand-50/40'
                                : isToday
                                  ? 'bg-amber-50/40'
                                  : '';

                              return (
                                <td
                                  data-avail-cell-wrap
                                  data-driver-id={String(drv.id)}
                                  data-station={st}
                                  data-day={d}
                                  data-has-route-other={otherHasRoute && otherBookedStation ? otherBookedStation : ''}
                                  class={`min-w-[92px] px-2 py-2 align-middle ${tdCls}`}
                                >
                                  {isPulledForDay ? (
                                    <div>
                                      <button
                                        type="button"
                                        data-avail-trigger
                                        aria-haspopup="listbox"
                                        aria-expanded="false"
                                        aria-label={`${drv.name} ${shortDayLabel(d)}`}
                                        class="avail-trigger-btn"
                                      >
                                        <span data-avail-trigger-label>
                                          {AVAILABILITY_CHOICES.find(([val]) => val === current)?.[1] ?? '—'}
                                        </span>
                                        <svg class="h-3.5 w-3.5 shrink-0 opacity-70" viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                                          <path d="m6 8 4 4 4-4" />
                                        </svg>
                                      </button>
                                      <select
                                        name={`${drv.id}_${d}`}
                                        aria-label={`${drv.name} ${shortDayLabel(d)}`}
                                        data-avail-cell
                                        data-driver-id={String(drv.id)}
                                        data-station={st}
                                        data-day={d}
                                        data-is-tomorrow={isTomorrow ? '1' : '0'}
                                        data-has-route-other={otherHasRoute && otherBookedStation ? otherBookedStation : ''}
                                        tabindex={-1}
                                        aria-hidden="true"
                                        class="sr-only"
                                      >
                                        {AVAILABILITY_CHOICES.map(([val, text]) => (
                                          <option
                                            value={val}
                                            selected={current === val}
                                            disabled={val === 'Available' && disableYes}
                                          >
                                            {text}
                                          </option>
                                        ))}
                                      </select>
                                    </div>
                                  ) : (
                                    <div
                                      data-avail-unpulled-cell
                                      title={`Pull ${drv.name} for ${d} first to mark availability at ${st}`}
                                      class="flex h-9 items-center justify-center rounded-lg border border-dashed border-slate-200 bg-slate-50/70 px-2 text-xs font-medium text-slate-400"
                                    >
                                      —
                                    </div>
                                  )}
                                  <span
                                    data-avail-conflict-badge
                                    class={`mt-1 block text-center text-[10px] font-semibold leading-tight text-amber-700 ${
                                      otherBookedStation ? '' : 'hidden'
                                    }`}
                                  >
                                    {otherBookedStation ? `@${otherBookedStation}` : ''}
                                  </span>
                                </td>
                              );
                            })}
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                </div>
              </div>
            );
          })}
        </div>
      </Card>

      {(() => {
        const pullDefaultStation = visibleStations[0];
        const pullDriverCatalog = drivers.map((d) => ({
          id: String(d.id),
          name: d.name,
          station: d.station,
        }));
        const initialOtherDrivers = pullDriverCatalog.filter((d) => d.station !== pullDefaultStation);
        return (
          <Card
            title="Pull Driver from Other Station"
            subtitle="Add a driver from the other station for one specific day with none selected (—). Once marked Yes at this station, they become Unavailable at their parent station for that date."
          >
            <form method="post" action="/availability" class="grid items-end gap-4 sm:grid-cols-2 lg:grid-cols-4">
              <input type="hidden" name="availability" value="Unconfirmed" />
              <Field label="Date" required>
                <select name="date">
                  {days.map((d) => (
                    <option value={d} selected={d === date}>
                      {d}
                    </option>
                  ))}
                </select>
              </Field>
              <Field label="Pull To Station" required>
                <select name="station" data-pull-station>
                  {summaryStations.map((s) => (
                    <option value={s} selected={s === pullDefaultStation}>
                      {s}
                    </option>
                  ))}
                </select>
              </Field>
              <Field label="Driver (from Other Station)" required className="sm:col-span-2">
                <select
                  name="driver_id"
                  data-pull-driver
                  data-pull-drivers={JSON.stringify(pullDriverCatalog)}
                >
                  {initialOtherDrivers.length === 0 ? (
                    <option value="" disabled selected>
                      No active drivers at other station
                    </option>
                  ) : (
                    initialOtherDrivers.map((d) => (
                      <option value={d.id}>
                        {d.name} · {d.station}
                      </option>
                    ))
                  )}
                </select>
              </Field>
              <div class="flex justify-end sm:col-span-2 lg:col-span-4">
                <PrimaryButton label="Add to Station" className="w-full sm:w-auto" />
              </div>
            </form>
          </Card>
        );
      })()}
    </Layout>,
  );
});

availabilityRoutes.post('/availability', async (c) => {
  const user = c.get('user');
  if (!user) return c.redirect('/login');
  const isAsync = c.req.header('X-Flyvan-Async') === '1';

  const body = await c.req.parseBody();
  const station = String(body.station ?? '') as Station;
  const driverId = Number(body.driver_id);

  if (!STATIONS.includes(station) || !stationAllowed(user, station)) {
    if (isAsync) return c.json({ ok: false, error: 'Access restricted to your station.' }, 403);
    return c.redirect('/availability?error=' + encodeURIComponent('Access restricted to your station.'));
  }

  const now = new Date().toISOString();
  const mode = String(body.mode ?? '');

  // Live single-cell auto-save ("Yes" / "No" / "—")
  if (mode === 'cell') {
    const cellDate = String(body.date ?? '');
    const cellStatus = String(body.availability ?? '');
    if (!validDay(cellDate) || !AVAILABILITY_STATUSES.includes(cellStatus as (typeof AVAILABILITY_STATUSES)[number])) {
      return c.json({ ok: false, error: 'Invalid date or availability selection.' }, 400);
    }
    const activeDriver = await c.env.DB.prepare(
      "SELECT id, name, station FROM drivers WHERE id = ? AND status = 'Active'",
    )
      .bind(driverId)
      .first<ActiveDriverRow>();
    if (!activeDriver) {
      return c.json({ ok: false, error: 'Driver is not active.' }, 404);
    }
    if (activeDriver.station !== station) {
      const hasPulledDay = await c.env.DB.prepare(
        'SELECT 1 FROM availability WHERE driver_id = ? AND station = ? AND day = ? LIMIT 1',
      )
        .bind(driverId, station, cellDate)
        .first();
      if (!hasPulledDay) {
        return c.json(
          { ok: false, error: `Use Pull Driver from Other Station to pull ${activeDriver.name} to ${station} for ${cellDate} first.` },
          400,
        );
      }
    }

    if (cellStatus === 'Available') {
      const [otherRouteRes, otherAvailRes] = await c.env.DB.batch([
        c.env.DB.prepare('SELECT station FROM routes WHERE day = ? AND driver_id = ? AND station != ? LIMIT 1').bind(
          cellDate,
          driverId,
          station,
        ),
        c.env.DB.prepare(
          "SELECT station FROM availability WHERE day = ? AND driver_id = ? AND station != ? AND status = 'Available' LIMIT 1",
        ).bind(cellDate, driverId, station),
      ]);
      const otherRoute = otherRouteRes.results[0] as { station: Station } | undefined;
      if (otherRoute) {
        return c.json(
          {
            ok: false,
            error: `${activeDriver.name} is already assigned a route at ${otherRoute.station} on ${cellDate}.`,
          },
          409,
        );
      }
      const otherAvail = otherAvailRes.results[0] as { station: Station } | undefined;
      if (otherAvail) {
        return c.json(
          {
            ok: false,
            error: `${activeDriver.name} is already marked Available at ${otherAvail.station} on ${cellDate}.`,
          },
          409,
        );
      }
    }

    const markParentUnavailable = cellStatus === 'Available' && activeDriver.station !== station;
    const cellWrites: D1PreparedStatement[] = [
      c.env.DB.prepare(
        `INSERT INTO availability (day, station, driver_id, status, updated_at)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(day, station, driver_id) DO UPDATE SET status = excluded.status, updated_at = excluded.updated_at`,
      ).bind(cellDate, station, driverId, cellStatus, now),
    ];
    if (markParentUnavailable) {
      cellWrites.push(
        c.env.DB.prepare(
          `INSERT INTO availability (day, station, driver_id, status, updated_at)
           VALUES (?, ?, ?, 'Unavailable', ?)
           ON CONFLICT(day, station, driver_id) DO UPDATE SET status = excluded.status, updated_at = excluded.updated_at`,
        ).bind(cellDate, activeDriver.station, driverId, now),
      );
    }
    await c.env.DB.batch(cellWrites);

    const dayTotalRow = await c.env.DB.prepare(
      `SELECT COUNT(*) AS n
       FROM availability a
       JOIN drivers d ON d.id = a.driver_id
       WHERE a.day = ? AND a.station = ? AND a.status = 'Available' AND d.status = 'Active'`,
    )
      .bind(cellDate, station)
      .first<{ n: number }>();

    let parentStationUpdate: { station: Station; status: string; dayTotal: number } | null = null;
    if (markParentUnavailable) {
      const parentTotalRow = await c.env.DB.prepare(
        `SELECT COUNT(*) AS n
         FROM availability a
         JOIN drivers d ON d.id = a.driver_id
         WHERE a.day = ? AND a.station = ? AND a.status = 'Available' AND d.status = 'Active'`,
      )
        .bind(cellDate, activeDriver.station)
        .first<{ n: number }>();
      parentStationUpdate = {
        station: activeDriver.station,
        status: 'Unavailable',
        dayTotal: Number(parentTotalRow?.n ?? 0),
      };
    }

    const tomorrow = offsetDay(dayNow(), 1);
    const tomorrowUpdate =
      cellDate === tomorrow
        ? await loadTomorrowAvailabilitySummaries(
            c.env.DB,
            tomorrow,
            user.isAdmin ? [...STATIONS] : [user.station!],
          )
        : null;

    return c.json({
      ok: true,
      driverId,
      station,
      date: cellDate,
      status: cellStatus,
      dayTotal: Number(dayTotalRow?.n ?? 0),
      parentStationUpdate,
      tomorrow,
      tomorrowUpdate,
    });
  }

  // Compact table batch save ("Save All")
  if (mode === 'batch') {
    const week = String(body.week ?? '');
    if (!validDay(week) || weekStart(week) !== week) {
      return c.redirect('/availability?error=' + encodeURIComponent('Invalid week start date.'));
    }
    const dates = Array.from({ length: 7 }, (_, i) => offsetDay(week, i));
    const driverIds = String(body.driver_ids ?? '')
      .split(',')
      .map((s) => Number(s.trim()))
      .filter((n) => Number.isInteger(n) && n > 0);

    if (driverIds.length === 0) {
      return c.redirect(`/availability?day=${week}&station=${encodeURIComponent(station)}`);
    }

    const [driversRes, savedAtStationRes, otherAvailRes, otherRoutesRes] = await c.env.DB.batch([
      c.env.DB.prepare("SELECT id, name, station FROM drivers WHERE status = 'Active'"),
      c.env.DB.prepare(
        'SELECT driver_id, day FROM availability WHERE station = ? AND day BETWEEN ? AND ?',
      ).bind(station, dates[0], dates[6]),
      c.env.DB.prepare(
        "SELECT driver_id, day, station FROM availability WHERE station != ? AND status = 'Available' AND day BETWEEN ? AND ?",
      ).bind(station, dates[0], dates[6]),
      c.env.DB.prepare(
        'SELECT driver_id, day, station, route FROM routes WHERE station != ? AND day BETWEEN ? AND ?',
      ).bind(station, dates[0], dates[6]),
    ]);

    const driverMap = new Map((driversRes.results as ActiveDriverRow[]).map((d) => [d.id, d]));
    const savedAtStationDayKeys = new Set(
      (savedAtStationRes.results as { driver_id: number; day: string }[]).map((r) => `${r.driver_id}|${r.day}`),
    );
    const otherAvailRows = otherAvailRes.results as { driver_id: number; day: string; station: Station }[];
    const otherRouteRows = otherRoutesRes.results as { driver_id: number; day: string; station: Station; route: string }[];

    const upserts: D1PreparedStatement[] = [];
    for (const id of driverIds) {
      const drv = driverMap.get(id);
      if (!drv) continue;

      for (const d of dates) {
        if (drv.station !== station && !savedAtStationDayKeys.has(`${id}|${d}`)) continue;
        const raw = String(body[`${id}_${d}`] ?? '');
        if (!AVAILABILITY_STATUSES.includes(raw as (typeof AVAILABILITY_STATUSES)[number])) {
          return c.redirect(`/availability?day=${week}&error=${encodeURIComponent('Invalid availability selection.')}`);
        }
        if (raw === 'Available') {
          const routeConflict = otherRouteRows.find((r) => r.driver_id === id && r.day === d);
          if (routeConflict) {
            return c.redirect(
              `/availability?day=${week}&station=${encodeURIComponent(station)}&error=${encodeURIComponent(
                `${drv.name} is already assigned route ${routeDisplayNumber(routeConflict.route)} at ${routeConflict.station} on ${d}. Unassign that route before changing their station.`,
              )}`,
            );
          }
          const availConflict = otherAvailRows.find((a) => a.driver_id === id && a.day === d);
          if (availConflict) {
            return c.redirect(
              `/availability?day=${week}&station=${encodeURIComponent(station)}&error=${encodeURIComponent(
                `${drv.name} is already marked Available at ${availConflict.station} on ${d}. Use Quick Single-Day Update to override that day.`,
              )}`,
            );
          }
        }
        upserts.push(
          c.env.DB.prepare(
            `INSERT INTO availability (day, station, driver_id, status, updated_at)
             VALUES (?, ?, ?, ?, ?)
             ON CONFLICT(day, station, driver_id) DO UPDATE SET status = excluded.status, updated_at = excluded.updated_at`,
          ).bind(d, station, id, raw, now),
        );
        if (raw === 'Available' && drv.station !== station) {
          upserts.push(
            c.env.DB.prepare(
              `INSERT INTO availability (day, station, driver_id, status, updated_at)
               VALUES (?, ?, ?, 'Unavailable', ?)
               ON CONFLICT(day, station, driver_id) DO UPDATE SET status = excluded.status, updated_at = excluded.updated_at`,
            ).bind(d, drv.station, id, now),
          );
        }
      }
    }

    if (upserts.length > 0) {
      await c.env.DB.batch(upserts);
    }

    const backQs = user.isAdmin
      ? `?day=${week}&station=${encodeURIComponent(station)}&success=${encodeURIComponent(`Saved weekly availability for ${station}.`)}`
      : `?day=${week}&success=${encodeURIComponent(`Saved weekly availability for ${station}.`)}`;
    return c.redirect(`/availability${backQs}`);
  }

  const activeDriver = await c.env.DB.prepare(
    "SELECT id, name, station FROM drivers WHERE id = ? AND status = 'Active'",
  )
    .bind(driverId)
    .first<ActiveDriverRow>();

  if (!activeDriver) {
    return c.redirect('/availability?error=' + encodeURIComponent('Select an active driver.'));
  }

  const week = String(body.week ?? '');
  if (week) {
    if (!validDay(week) || weekStart(week) !== week) {
      return c.redirect('/availability?error=' + encodeURIComponent('Invalid week start date.'));
    }
    const dates = Array.from({ length: 7 }, (_, i) => offsetDay(week, i));
    if (dates.some((d) => !AVAILABILITY_STATUSES.includes(String(body[d] ?? '') as (typeof AVAILABILITY_STATUSES)[number]))) {
      return c.redirect('/availability?error=' + encodeURIComponent('Invalid availability selection.'));
    }

    if (activeDriver.station !== station) {
      const hasSavedAtStation = await c.env.DB.prepare(
        'SELECT 1 FROM availability WHERE driver_id = ? AND station = ? AND day BETWEEN ? AND ? LIMIT 1',
      )
        .bind(driverId, station, dates[0], dates[6])
        .first();
      if (!hasSavedAtStation) {
        return c.redirect(
          `/availability?day=${week}&error=${encodeURIComponent('Use Quick Single-Day Update to pull a driver from another station for a specific day.')}`,
        );
      }
    }

    // Prevent double-booking a driver as Available at two stations on the same day
    const requestedAvailableDays = dates.filter((d) => String(body[d]) === 'Available');
    if (requestedAvailableDays.length > 0) {
      const [otherAvailRes, otherRoutesRes] = await c.env.DB.batch([
        c.env.DB.prepare(
          "SELECT day, station FROM availability WHERE driver_id = ? AND station != ? AND status = 'Available' AND day BETWEEN ? AND ?",
        ).bind(driverId, station, dates[0], dates[6]),
        c.env.DB.prepare(
          'SELECT day, station, route FROM routes WHERE driver_id = ? AND station != ? AND day BETWEEN ? AND ?',
        ).bind(driverId, station, dates[0], dates[6]),
      ]);
      const otherAvailRows = otherAvailRes.results as { day: string; station: Station }[];
      const otherRouteRows = otherRoutesRes.results as { day: string; station: Station; route: string }[];

      for (const d of requestedAvailableDays) {
        const routeConflict = otherRouteRows.find((r) => r.day === d);
        if (routeConflict) {
          return c.redirect(
            `/availability?day=${week}&error=${encodeURIComponent(
              `${activeDriver.name} is already assigned route ${routeDisplayNumber(routeConflict.route)} at ${routeConflict.station} on ${d}. Unassign that route before changing their station.`,
            )}`,
          );
        }
        const availConflict = otherAvailRows.find((a) => a.day === d);
        if (availConflict) {
          return c.redirect(
            `/availability?day=${week}&error=${encodeURIComponent(
              `${activeDriver.name} is already marked Available at ${availConflict.station} on ${d}. Use Quick Single-Day Update to override that day.`,
            )}`,
          );
        }
      }
    }

    await c.env.DB.batch(
      dates.map((d) =>
        c.env.DB.prepare(
          `INSERT INTO availability (day, station, driver_id, status, updated_at)
           VALUES (?, ?, ?, ?, ?)
           ON CONFLICT(day, station, driver_id) DO UPDATE SET status = excluded.status, updated_at = excluded.updated_at`,
        ).bind(d, station, driverId, String(body[d]), now),
      ),
    );
    return c.redirect(`/availability?day=${week}&success=${encodeURIComponent('Weekly availability saved.')}`);
  }

  const singleDate = String(body.date ?? '');
  const singleStatus = String(body.availability ?? '');
  if (
    !validDay(singleDate) ||
    !AVAILABILITY_STATUSES.includes(singleStatus as (typeof AVAILABILITY_STATUSES)[number])
  ) {
    return c.redirect('/availability?error=' + encodeURIComponent('Invalid date or status.'));
  }

  let overriddenStations: Station[] = [];
  if (singleStatus === 'Available') {
    const [otherRouteRes, otherAvailRes] = await c.env.DB.batch([
      c.env.DB.prepare(
        'SELECT station, route FROM routes WHERE day = ? AND driver_id = ? AND station != ? LIMIT 1',
      ).bind(singleDate, driverId, station),
      c.env.DB.prepare(
        'SELECT station, status FROM availability WHERE day = ? AND driver_id = ? AND station != ?',
      ).bind(singleDate, driverId, station),
    ]);
    const otherRoute = otherRouteRes.results[0] as { station: Station; route: string } | undefined;
    const otherAvailRows = otherAvailRes.results as { station: Station; status: string }[];

    if (otherRoute) {
      return c.redirect(
        `/availability?day=${singleDate}&error=${encodeURIComponent(
          `${activeDriver.name} is already assigned route ${routeDisplayNumber(otherRoute.route)} at ${otherRoute.station} on ${singleDate}. Unassign that route before moving them to ${station}.`,
        )}`,
      );
    }

    const otherStationsToBlock = STATIONS.filter(
      (s) => s !== station && (activeDriver.station === s || otherAvailRows.some((r) => r.station === s)),
    );
    overriddenStations = otherAvailRows
      .filter((r) => r.status === 'Available')
      .map((r) => r.station);

    await c.env.DB.batch([
      c.env.DB.prepare(
        `INSERT INTO availability (day, station, driver_id, status, updated_at)
         VALUES (?, ?, ?, 'Available', ?)
         ON CONFLICT(day, station, driver_id) DO UPDATE SET status = excluded.status, updated_at = excluded.updated_at`,
      ).bind(singleDate, station, driverId, now),
      ...otherStationsToBlock.map((otherSt) =>
        c.env.DB.prepare(
          `INSERT INTO availability (day, station, driver_id, status, updated_at)
           VALUES (?, ?, ?, 'Unavailable', ?)
           ON CONFLICT(day, station, driver_id) DO UPDATE SET status = excluded.status, updated_at = excluded.updated_at`,
        ).bind(singleDate, otherSt, driverId, now),
      ),
    ]);

    if (activeDriver.station !== station || overriddenStations.length > 0) {
      await recordAudit({
        db: c.env.DB,
        actorUserId: user.id,
        actorUsername: user.username,
        action: 'availability_override',
        targetType: 'availability',
        targetId: `${station}:${singleDate}:${driverId}`,
        station,
        details: {
          driverName: activeDriver.name,
          homeStation: activeDriver.station,
          overriddenStations,
        },
        ip: getClientIp(c),
        dataKey: c.env.DATA_KEY,
      });
    }

    const msg =
      overriddenStations.length > 0
        ? `${activeDriver.name} marked Available at ${station} on ${singleDate} (overrode ${overriddenStations.join(', ')}).`
        : activeDriver.station !== station
          ? `${activeDriver.name} (from ${activeDriver.station}) marked Available at ${station} on ${singleDate}.`
          : 'Availability saved.';
    return c.redirect(`/availability?day=${singleDate}&success=${encodeURIComponent(msg)}`);
  }

  if (activeDriver.station !== station && singleStatus === 'Unconfirmed') {
    const [otherRouteRes, otherAvailRes] = await c.env.DB.batch([
      c.env.DB.prepare(
        'SELECT station, route FROM routes WHERE day = ? AND driver_id = ? AND station != ? LIMIT 1',
      ).bind(singleDate, driverId, station),
      c.env.DB.prepare(
        "SELECT station FROM availability WHERE day = ? AND driver_id = ? AND station != ? AND status = 'Available' LIMIT 1",
      ).bind(singleDate, driverId, station),
    ]);
    const otherRoute = otherRouteRes.results[0] as { station: Station; route: string } | undefined;
    if (otherRoute) {
      const errUrl = user.isAdmin
        ? `/availability?day=${singleDate}&station=${encodeURIComponent(station)}&error=`
        : `/availability?day=${singleDate}&error=`;
      return c.redirect(
        errUrl +
          encodeURIComponent(
            `${activeDriver.name} is already assigned route ${routeDisplayNumber(otherRoute.route)} at ${otherRoute.station} on ${singleDate}. Unassign that route before pulling them to ${station}.`,
          ),
      );
    }

    await c.env.DB.prepare(
      `INSERT INTO availability (day, station, driver_id, status, updated_at)
       VALUES (?, ?, ?, 'Unconfirmed', ?)
       ON CONFLICT(day, station, driver_id) DO NOTHING`,
    )
      .bind(singleDate, station, driverId, now)
      .run();

    await recordAudit({
      db: c.env.DB,
      actorUserId: user.id,
      actorUsername: user.username,
      action: 'availability_pull',
      targetType: 'availability',
      targetId: `${station}:${singleDate}:${driverId}`,
      station,
      details: {
        driverName: activeDriver.name,
        homeStation: activeDriver.station,
        day: singleDate,
      },
      ip: getClientIp(c),
      dataKey: c.env.DATA_KEY,
    });

    const otherAvail = otherAvailRes.results[0] as { station: Station } | undefined;
    const msg = otherAvail
      ? `Added ${activeDriver.name} (from ${activeDriver.station}) to ${station} for ${singleDate} as — (none selected). Note: currently marked Yes at ${otherAvail.station}.`
      : `Added ${activeDriver.name} (from ${activeDriver.station}) to ${station} for ${singleDate} as — (none selected). Mark Yes on that day when confirmed.`;
    const okUrl = user.isAdmin
      ? `/availability?day=${singleDate}&station=${encodeURIComponent(station)}&success=`
      : `/availability?day=${singleDate}&success=`;
    return c.redirect(okUrl + encodeURIComponent(msg));
  }

  await c.env.DB.prepare(
    `INSERT INTO availability (day, station, driver_id, status, updated_at)
     VALUES (?, ?, ?, ?, ?)
     ON CONFLICT(day, station, driver_id) DO UPDATE SET status = excluded.status, updated_at = excluded.updated_at`,
  )
    .bind(singleDate, station, driverId, singleStatus, now)
    .run();

  return c.redirect(`/availability?day=${singleDate}&success=${encodeURIComponent('Availability saved.')}`);
});
