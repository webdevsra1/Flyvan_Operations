import { Hono } from 'hono';
import {
  AVAILABILITY_STATUSES,
  STATIONS,
  dayNow,
  offsetDay,
  shortDayLabel,
  validDay,
  weekStart,
  type Station,
} from '../lib/constants';
import { stationAllowed, type AppVariables } from '../services/auth';
import { Layout } from '../views/layout';
import { Alert, Card, Field, PrimaryButton, SecondaryButton, StatCard } from '../views/ui';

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

  const [tomorrowAvailRes, savedRes, activeDriversRes] = await Promise.all([
    user.isAdmin
      ? c.env.DB.prepare(
          `SELECT a.station, d.name
           FROM availability a
           JOIN drivers d ON d.id = a.driver_id
           WHERE a.day = ? AND a.status = 'Available' AND d.status = 'Active'
           ORDER BY d.name`,
        )
          .bind(tomorrow)
          .all<{ station: Station; name: string }>()
      : c.env.DB.prepare(
          `SELECT a.station, d.name
           FROM availability a
           JOIN drivers d ON d.id = a.driver_id
           WHERE a.day = ? AND a.station = ? AND a.status = 'Available' AND d.status = 'Active'
           ORDER BY d.name`,
        )
          .bind(tomorrow, user.station)
          .all<{ station: Station; name: string }>(),
    user.isAdmin
      ? c.env.DB.prepare(
          'SELECT day, station, driver_id, status FROM availability WHERE day BETWEEN ? AND ? ORDER BY day, station',
        )
          .bind(days[0], days[6])
          .all<AvailabilityRow>()
      : c.env.DB.prepare(
          'SELECT day, station, driver_id, status FROM availability WHERE day BETWEEN ? AND ? AND station = ? ORDER BY day',
        )
          .bind(days[0], days[6], user.station)
          .all<AvailabilityRow>(),
    user.isAdmin
      ? c.env.DB.prepare("SELECT id, name, station FROM drivers WHERE status = 'Active' ORDER BY name").all<ActiveDriverRow>()
      : c.env.DB.prepare("SELECT id, name, station FROM drivers WHERE status = 'Active' AND station = ? ORDER BY name")
          .bind(user.station)
          .all<ActiveDriverRow>(),
  ]);

  const tomorrowAvailable = tomorrowAvailRes.results;
  const drivers = activeDriversRes.results;
  const saved = savedRes.results;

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
                        <div class="mb-2 flex items-center justify-between gap-2">
                          <strong class="text-sm text-slate-900">{drv.name}</strong>
                          <PrimaryButton label="Save Week" className="!px-3 !py-1.5 !text-xs" />
                        </div>
                        <div class="grid grid-cols-2 gap-2 sm:grid-cols-4 lg:grid-cols-7">
                          {days.map((d) => {
                            const current = statusByKey.get(`${drv.id}|${st}|${d}`) ?? 'Unconfirmed';
                            return (
                              <label class="block text-xs">
                                <span class="mb-1 block font-semibold text-slate-600">{shortDayLabel(d)}</span>
                                <select name={d} class="!py-1.5 !text-xs">
                                  {AVAILABILITY_CHOICES.map(([val, text]) => (
                                    <option value={val} selected={current === val}>
                                      {text}
                                    </option>
                                  ))}
                                </select>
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

      <Card title="Quick Single-Day Update">
        <form method="post" action="/availability" class="grid gap-3 sm:grid-cols-5">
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
          <div class="sm:col-span-5">
            <PrimaryButton label="Save Day" />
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
    "SELECT id FROM drivers WHERE id = ? AND station = ? AND status = 'Active'",
  )
    .bind(driverId, station)
    .first();

  if (!activeDriver) {
    return c.redirect('/availability?error=' + encodeURIComponent('Select an active driver at this station.'));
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

  await c.env.DB.prepare(
    `INSERT INTO availability (day, station, driver_id, status, updated_at)
     VALUES (?, ?, ?, ?, ?)
     ON CONFLICT(day, station, driver_id) DO UPDATE SET status = excluded.status, updated_at = excluded.updated_at`,
  )
    .bind(singleDate, station, driverId, singleStatus, now)
    .run();

  return c.redirect(`/availability?day=${singleDate}&success=${encodeURIComponent('Availability saved.')}`);
});
