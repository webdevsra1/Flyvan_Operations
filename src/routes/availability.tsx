import { Hono } from 'hono';
import {
  AVAILABILITY_STATUSES,
  STATIONS,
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

availabilityRoutes.get('/availability', async (c) => {
  const user = c.get('user');
  if (!user) return c.redirect('/login');

  const today = dayNow();
  const dateParam = c.req.query('day');
  const date = validDay(dateParam) ? dateParam : today;
  const start = weekStart(date);
  const days = Array.from({ length: 7 }, (_, i) => offsetDay(start, i));
  const tomorrow = offsetDay(today, 1);
  const visibleStations = user.isAdmin ? [...STATIONS] : [user.station!];

  const [tomorrowAvailRes, savedRes, assignedWeekRes, activeDriversRes] = await c.env.DB.batch([
    user.isAdmin
      ? c.env.DB.prepare(
          `SELECT a.station, d.name
           FROM availability a
           JOIN drivers d ON d.id = a.driver_id
           WHERE a.day = ? AND a.status = 'Available' AND d.status = 'Active'
           ORDER BY d.name`,
        ).bind(tomorrow)
      : c.env.DB.prepare(
          `SELECT a.station, d.name
           FROM availability a
           JOIN drivers d ON d.id = a.driver_id
           WHERE a.day = ? AND a.station = ? AND a.status = 'Available' AND d.status = 'Active'
           ORDER BY d.name`,
        ).bind(tomorrow, user.station),
    c.env.DB.prepare(
      'SELECT day, station, driver_id, status FROM availability WHERE day BETWEEN ? AND ? ORDER BY day, station',
    ).bind(days[0], days[6]),
    c.env.DB.prepare(
      'SELECT day, station, driver_id, route FROM routes WHERE day BETWEEN ? AND ?',
    ).bind(days[0], days[6]),
    c.env.DB.prepare("SELECT id, name, station FROM drivers WHERE status = 'Active' ORDER BY name"),
  ]);

  const tomorrowAvailable = tomorrowAvailRes.results as { station: Station; name: string }[];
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

  const summary = [
    `Flyvan availability · ${tomorrow}`,
    ...visibleStations.map((st) => {
      const names = tomorrowAvailable.filter((d) => d.station === st).map((d) => `• ${d.name}`);
      return `${st} (${names.length} available)\n${names.join('\n')}`;
    }),
  ].join('\n\n');

  const error = c.req.query('error');
  const success = c.req.query('success');

  return c.html(
    <Layout
      title="Weekly Availability"
      subtitle="Track Monday–Sunday driver availability and copy tomorrow's roster for WhatsApp."
      user={user}
      activePath="/availability"
      pendingCount={c.get('pendingCount')}
      sundayMissingVans={c.get('sundayMissingVans')}
    >
      {error && <Alert message={error} tone="error" />}
      {success && <Alert message={success} tone="success" />}

      <Card title={`Tomorrow · ${shortDayLabel(tomorrow)}`}>
        <div class="grid gap-3 sm:grid-cols-2">
          {visibleStations.map((st) => (
            <StatCard
              label={st}
              value={tomorrowAvailable.filter((d) => d.station === st).length}
              hint="Drivers confirmed available"
              tone="brand"
            />
          ))}
        </div>

        <div class="mt-4 space-y-2">
          <textarea id="whatsapp-avail-summary" readonly rows={5} class="font-mono text-xs">
            {summary}
          </textarea>
          <div class="flex flex-wrap items-center gap-3">
            <SecondaryButton label="Copy for WhatsApp" dataCopy="whatsapp-avail-summary" />
            <span data-copy-status role="status" class="text-xs font-semibold text-emerald-700" />
          </div>
        </div>
      </Card>

      <Card
        title={`Week: ${days[0]} to ${days[6]}`}
        actions={
          <div class="flex flex-wrap gap-2">
            <SecondaryButton label="Previous Week" href={`/availability?day=${offsetDay(start, -7)}`} />
            <SecondaryButton label="Current Week" href={`/availability?day=${today}`} />
            <SecondaryButton label="Next Week" href={`/availability?day=${offsetDay(start, 7)}`} />
          </div>
        }
      >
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

            return (
              <div class="space-y-3">
                <h3 class="text-base font-bold text-slate-900">{st}</h3>
                <div class="grid grid-cols-4 gap-2 sm:grid-cols-7">
                  {days.map((d, i) => (
                    <div class="rounded-lg bg-slate-100 p-2 text-center">
                      <div class="text-[11px] font-semibold text-slate-600">{shortDayLabel(d)}</div>
                      <div class="text-sm font-extrabold text-brand-700">{dayTotals[i]} yes</div>
                    </div>
                  ))}
                </div>

                {stationDrivers.length === 0 ? (
                  <p class="text-sm text-slate-500">No active drivers assigned to {st}.</p>
                ) : (
                  <div class="space-y-3">
                    {stationDrivers.map((drv) => (
                      <form
                        method="post"
                        action="/availability"
                        class="rounded-xl border border-slate-200 bg-slate-50/70 p-3.5"
                      >
                        <input type="hidden" name="driver_id" value={String(drv.id)} />
                        <input type="hidden" name="station" value={st} />
                        <input type="hidden" name="week" value={start} />
                        <div class="mb-2 flex flex-wrap items-center justify-between gap-2">
                          <div class="flex flex-wrap items-center gap-2">
                            <strong class="text-sm text-slate-900">{drv.name}</strong>
                            {drv.station !== st && <Badge text={`from ${drv.station}`} tone="blue" />}
                          </div>
                          <PrimaryButton label="Save Week" className="!h-8 !px-3 !text-xs" />
                        </div>
                        <div class="grid grid-cols-2 gap-2 sm:grid-cols-4 lg:grid-cols-7">
                          {days.map((d) => {
                            const current = statusByKey.get(`${drv.id}|${st}|${d}`) ?? 'Unconfirmed';
                            const otherBookedStation = STATIONS.find(
                              (other) =>
                                other !== st &&
                                (statusByKey.get(`${drv.id}|${other}|${d}`) === 'Available' ||
                                  assignedByKey.has(`${drv.id}|${other}|${d}`)),
                            );
                            const otherRoute = otherBookedStation
                              ? assignedByKey.get(`${drv.id}|${otherBookedStation}|${d}`)
                              : undefined;
                            return (
                              <label class="block text-xs">
                                <span class="mb-1 block font-semibold text-slate-600">{shortDayLabel(d)}</span>
                                <select name={d} class="control-sm">
                                  {AVAILABILITY_CHOICES.map(([val, text]) => (
                                    <option value={val} selected={current === val}>
                                      {text}
                                    </option>
                                  ))}
                                </select>
                                {otherBookedStation && (
                                  <span class="mt-1 block text-[10px] font-semibold text-amber-700">
                                    Booked at {otherBookedStation}
                                    {otherRoute ? ` (${routeDisplayNumber(otherRoute)})` : ''}
                                  </span>
                                )}
                              </label>
                            );
                          })}
                        </div>
                      </form>
                    ))}
                  </div>
                )}
              </div>
            );
          })}
        </div>
      </Card>

      <Card
        title="Quick Single-Day Update"
        subtitle="Override a driver's schedule for one day — including pulling a driver from the other station. Marking a driver Available here automatically sets them Unavailable at the other station on that date."
      >
        <form method="post" action="/availability" class="grid items-end gap-4 sm:grid-cols-2 lg:grid-cols-5">
          <Field label="Date" required>
            <select name="date">
              {days.map((d) => (
                <option value={d} selected={d === date}>
                  {d}
                </option>
              ))}
            </select>
          </Field>
          <Field label="Station" required>
            <select name="station">
              {visibleStations.map((s) => (
                <option value={s}>{s}</option>
              ))}
            </select>
          </Field>
          <Field label="Driver" required className="sm:col-span-2">
            <select name="driver_id">
              {drivers.map((d) => (
                <option value={String(d.id)}>
                  {d.name} · {d.station}
                </option>
              ))}
            </select>
          </Field>
          <Field label="Status" required>
            <select name="availability">
              {AVAILABILITY_CHOICES.map(([val, text]) => (
                <option value={val}>{text}</option>
              ))}
            </select>
          </Field>
          <div class="flex justify-end sm:col-span-2 lg:col-span-5">
            <PrimaryButton label="Save Day" className="w-full sm:w-auto" />
          </div>
        </form>
      </Card>
    </Layout>,
  );
});

availabilityRoutes.post('/availability', async (c) => {
  const user = c.get('user');
  if (!user) return c.redirect('/login');

  const body = await c.req.parseBody();
  const station = String(body.station ?? '') as Station;
  const driverId = Number(body.driver_id);

  if (!STATIONS.includes(station) || !stationAllowed(user, station)) {
    return c.redirect('/availability?error=' + encodeURIComponent('Access restricted to your station.'));
  }

  const activeDriver = await c.env.DB.prepare(
    "SELECT id, name, station FROM drivers WHERE id = ? AND status = 'Active'",
  )
    .bind(driverId)
    .first<ActiveDriverRow>();

  if (!activeDriver) {
    return c.redirect('/availability?error=' + encodeURIComponent('Select an active driver.'));
  }

  const now = new Date().toISOString();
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

  await c.env.DB.prepare(
    `INSERT INTO availability (day, station, driver_id, status, updated_at)
     VALUES (?, ?, ?, ?, ?)
     ON CONFLICT(day, station, driver_id) DO UPDATE SET status = excluded.status, updated_at = excluded.updated_at`,
  )
    .bind(singleDate, station, driverId, singleStatus, now)
    .run();

  return c.redirect(`/availability?day=${singleDate}&success=${encodeURIComponent('Availability saved.')}`);
});
