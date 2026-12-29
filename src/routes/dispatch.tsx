import { Hono } from 'hono';
import {
  STATIONS,
  WHATSAPP_FOOTER,
  dayNow,
  formatTorontoTimestamp,
  offsetDay,
  routeDisplayNumber,
  validDay,
  type Station,
} from '../lib/constants';
import { readValidatedPhoto, type ParsedPhoto } from '../lib/validation';
import { getClientIp, stationAllowed, type AppVariables } from '../services/auth';
import { recordAudit } from '../services/audit';
import { extractRoutesWithVisionAI, type ExtractedRouteRow } from '../services/ocr';
import { Layout } from '../views/layout';
import { Alert, Badge, Card, Field, PrimaryButton, SecondaryButton, StatCard } from '../views/ui';

export const dispatchRoutes = new Hono<{ Bindings: Env; Variables: AppVariables }>();

interface DispatchReviewRow {
  day: string;
  station: Station;
  confirmed_at: string;
  supervisor_name: string;
  route_count: number;
  event_count: number;
}

interface RoutePlanRow {
  day: string;
  station: Station;
  route: string;
  wave: string;
  city: string;
  area: string;
  parcels: number;
  stops: number | null;
  duration: string;
  average: string;
  pickups: number | null;
}

interface AssignedRouteRow {
  id: number;
  day: string;
  station: Station;
  route: string;
  driver_id: number;
  parcels: number;
  van_id: number | null;
  borrowed_van_driver_id: number | null;
  driver_name: string;
  driver_code: string;
  van_name: string | null;
  own_van_name: string | null;
  borrowed_van_name: string | null;
}

interface RouteEventRow {
  id: number;
  day: string;
  station: Station;
  route: string;
  kind: 'Split' | 'Issue';
  source_driver_id: number;
  recipient_id: number | null;
  recipient_van_id: number | null;
  recipient_borrowed_van_driver_id: number | null;
  parcels: number | null;
  occurred_at: string;
  details: string;
  source_name: string;
  recipient_name: string | null;
  recipient_van_name: string | null;
  recipient_own_van_name: string | null;
  recipient_borrowed_van_name: string | null;
}

function resolveCurrentReviewsFromRows(
  days: [string, string],
  reviews: DispatchReviewRow[],
  routeCounts: { day: string; n: number }[],
  eventCounts: { day: string; n: number }[],
): [DispatchReviewRow | null, DispatchReviewRow | null] {
  const routeMap = new Map(routeCounts.map((r) => [r.day, Number(r.n)]));
  const eventMap = new Map(eventCounts.map((r) => [r.day, Number(r.n)]));
  const reviewMap = new Map(reviews.map((r) => [r.day, r]));

  const resolve = (day: string): DispatchReviewRow | null => {
    const rev = reviewMap.get(day);
    if (!rev) return null;
    if (rev.route_count !== (routeMap.get(day) ?? 0) || rev.event_count !== (eventMap.get(day) ?? 0)) {
      return null;
    }
    return rev;
  };

  return [resolve(days[0]), resolve(days[1])];
}

async function isReviewCurrent(db: D1Database, day: string, station: Station): Promise<DispatchReviewRow | null> {
  const [reviewRes, routeCountRes, eventCountRes] = await db.batch([
    db.prepare('SELECT * FROM dispatch_reviews WHERE day = ? AND station = ?').bind(day, station),
    db.prepare('SELECT COUNT(*) AS n FROM routes WHERE day = ? AND station = ?').bind(day, station),
    db.prepare('SELECT COUNT(*) AS n FROM route_events WHERE day = ? AND station = ?').bind(day, station),
  ]);
  const review = reviewRes.results[0] as DispatchReviewRow | undefined;
  const routeCount = routeCountRes.results[0] as { n: number } | undefined;
  const eventCount = eventCountRes.results[0] as { n: number } | undefined;

  if (!review) return null;
  if (review.route_count !== Number(routeCount?.n ?? 0) || review.event_count !== Number(eventCount?.n ?? 0)) {
    return null;
  }
  return review;
}

function dispatchUrl(day: string, station: Station, extra = ''): string {
  return `/dispatch?day=${encodeURIComponent(day)}&station=${encodeURIComponent(station)}${extra}`;
}

function parseRouteInput(
  routeRaw: unknown,
  waveRaw: unknown,
  parcelsRaw: unknown,
  durationRaw: unknown,
  cityRaw: unknown = '',
  areaRaw: unknown = '',
  stopsRaw: unknown = '',
  averageRaw: unknown = '',
  pickupsRaw: unknown = '',
): {
  route: string;
  wave: string;
  city: string;
  area: string;
  parcels: number;
  stops: number | null;
  duration: string;
  average: string;
  pickups: number | null;
} | null {
  const text = (v: unknown, max: number) => {
    const s = String(v ?? '').trim();
    return s.length <= max ? s : null;
  };
  const intField = (v: unknown, required = false) => {
    const s = String(v ?? '').trim();
    if (!s && !required) return null;
    return /^\d{1,5}$/.test(s) ? Number(s) : NaN;
  };

  const route = text(routeRaw, 80);
  const wave = text(waveRaw, 30);
  const city = text(cityRaw, 60);
  const area = text(areaRaw, 60);
  const duration = text(durationRaw, 40);
  const average = text(averageRaw, 40);
  const parcels = intField(parcelsRaw, true);
  const stops = intField(stopsRaw, false);
  const pickups = intField(pickupsRaw, false);

  if (
    !route ||
    wave === null ||
    city === null ||
    area === null ||
    duration === null ||
    average === null ||
    parcels === null ||
    Number.isNaN(parcels) ||
    Number.isNaN(stops) ||
    Number.isNaN(pickups)
  ) {
    return null;
  }
  return { route, wave, city, area, parcels, stops, duration, average, pickups };
}

dispatchRoutes.get('/dispatch', async (c) => {
  const user = c.get('user');
  if (!user) return c.redirect('/login');

  const dayParam = c.req.query('day');
  const date = validDay(dayParam) ? dayParam : dayNow();
  const stationParam = c.req.query('station') as Station;
  const station: Station = STATIONS.includes(stationParam) ? stationParam : user.station ?? STATIONS[0];
  if (!stationAllowed(user, station)) return c.text('Access restricted to your station.', 403);

  const yesterday = offsetDay(date, -1);
  const visibleStations = user.isAdmin ? [...STATIONS] : [user.station!];

  const [
    vansRes,
    availableOwnedVansRes,
    driversRes,
    otherAvailRes,
    otherRoutesRes,
    assignedRes,
    eventsRes,
    plansRes,
    reviewsRes,
    reviewRouteCountsRes,
    reviewEventCountsRes,
  ] = await c.env.DB.batch([
    c.env.DB.prepare('SELECT id, name, ownership FROM fleet WHERE station = ? AND active = 1 AND available = 1 ORDER BY name').bind(station),
    c.env.DB.prepare(
      `SELECT d.id AS driver_id, d.name AS driver_name,
              COALESCE(dv.van_name, d.name || ' Own Van') AS van_name,
              COALESCE(dv.vehicle_type, 'Mini') AS vehicle_type
       FROM driver_vehicles dv
       JOIN drivers d ON d.id = dv.driver_id
       LEFT JOIN driver_van_overrides o ON o.driver_id = d.id AND o.day = ?
       WHERE dv.stage = 'approved'
         AND dv.choice = 'own'
         AND d.status = 'Active'
         AND d.station = ?
         AND (
           o.status = 'Available'
           OR (
             o.status IS NULL
             AND EXISTS (SELECT 1 FROM availability a WHERE a.driver_id = d.id AND a.day = ? AND a.status = 'Available')
           )
         )
       ORDER BY van_name`,
    ).bind(date, station, date),
    c.env.DB.prepare(
      `SELECT d.id, d.name, d.driver_code, d.station AS home_station, COALESCE(a.status, 'Unconfirmed') AS availability,
              dv.van_name AS own_van_name
       FROM drivers d
       LEFT JOIN availability a ON a.driver_id = d.id AND a.day = ? AND a.station = ?
       LEFT JOIN driver_vehicles dv ON dv.driver_id = d.id AND dv.stage = 'approved' AND dv.choice = 'own'
       WHERE d.status = 'Active'
         AND (d.station = ? OR a.status = 'Available')
       ORDER BY d.name`,
    ).bind(date, station, station),
    c.env.DB.prepare(
      "SELECT driver_id, station FROM availability WHERE day = ? AND station != ? AND status = 'Available'",
    ).bind(date, station),
    c.env.DB.prepare(
      'SELECT driver_id, station, route FROM routes WHERE day = ? AND station != ?',
    ).bind(date, station),
    c.env.DB.prepare(
      `SELECT r.*, d.name AS driver_name, d.driver_code, f.name AS van_name, dv.van_name AS own_van_name,
              bv.van_name AS borrowed_van_name
       FROM routes r
       JOIN drivers d ON d.id = r.driver_id
       LEFT JOIN fleet f ON f.id = r.van_id
       LEFT JOIN driver_vehicles dv ON dv.driver_id = r.driver_id AND dv.stage = 'approved' AND dv.choice = 'own'
       LEFT JOIN driver_vehicles bv ON bv.driver_id = r.borrowed_van_driver_id AND bv.stage = 'approved' AND bv.choice = 'own'
       WHERE r.day = ? AND r.station = ?
       ORDER BY r.route`,
    ).bind(date, station),
    c.env.DB.prepare(
      `SELECT e.*, src.name AS source_name, rec.name AS recipient_name, f.name AS recipient_van_name,
              dv.van_name AS recipient_own_van_name, bv.van_name AS recipient_borrowed_van_name
       FROM route_events e
       JOIN drivers src ON src.id = e.source_driver_id
       LEFT JOIN drivers rec ON rec.id = e.recipient_id
       LEFT JOIN fleet f ON f.id = e.recipient_van_id
       LEFT JOIN driver_vehicles dv ON dv.driver_id = e.recipient_id AND dv.stage = 'approved' AND dv.choice = 'own'
       LEFT JOIN driver_vehicles bv ON bv.driver_id = e.recipient_borrowed_van_driver_id AND bv.stage = 'approved' AND bv.choice = 'own'
       WHERE e.day = ? AND e.station = ?
       ORDER BY e.occurred_at, e.id`,
    ).bind(date, station),
    c.env.DB.prepare('SELECT * FROM route_plans WHERE day = ? AND station = ? ORDER BY route').bind(date, station),
    c.env.DB.prepare('SELECT * FROM dispatch_reviews WHERE station = ? AND day IN (?, ?)').bind(station, yesterday, date),
    c.env.DB.prepare('SELECT day, COUNT(*) AS n FROM routes WHERE station = ? AND day IN (?, ?) GROUP BY day').bind(station, yesterday, date),
    c.env.DB.prepare('SELECT day, COUNT(*) AS n FROM route_events WHERE station = ? AND day IN (?, ?) GROUP BY day').bind(station, yesterday, date),
  ]);

  const vansRows = vansRes.results as { id: number; name: string; ownership: string }[];
  const availableOwnedVanRows = availableOwnedVansRes.results as {
    driver_id: number;
    driver_name: string;
    van_name: string;
    vehicle_type: string;
  }[];
  const activeDriverRows = driversRes.results as {
    id: number;
    name: string;
    driver_code: string;
    home_station: Station;
    availability: string;
    own_van_name: string | null;
  }[];
  const otherAvailRows = otherAvailRes.results as { driver_id: number; station: Station }[];
  const otherRouteRows = otherRoutesRes.results as { driver_id: number; station: Station; route: string }[];
  const assignedRows = assignedRes.results as AssignedRouteRow[];
  const eventRows = eventsRes.results as RouteEventRow[];
  const planRows = plansRes.results as RoutePlanRow[];
  const [prevReview, currReview] = resolveCurrentReviewsFromRows(
    [yesterday, date],
    reviewsRes.results as DispatchReviewRow[],
    reviewRouteCountsRes.results as { day: string; n: number }[],
    reviewEventCountsRes.results as { day: string; n: number }[],
  );

  const otherAvailByDriver = new Map(otherAvailRows.map((r) => [r.driver_id, r.station]));
  const otherRouteByDriver = new Map(otherRouteRows.map((r) => [r.driver_id, r]));
  const driverOptionLabel = (d: {
    id: number;
    name: string;
    driver_code: string;
    home_station: Station;
    availability: string;
    own_van_name: string | null;
  }) => {
    const codePart = d.driver_code ? ` (${d.driver_code})` : '';
    const vanPart = d.own_van_name ? ` · ${d.own_van_name}` : '';
    const originPart = d.home_station !== station ? ` · from ${d.home_station}` : '';
    const otherRoute = otherRouteByDriver.get(d.id);
    const otherAvail = otherAvailByDriver.get(d.id);
    const conflictPart = otherRoute
      ? ` · Booked at ${otherRoute.station} (${routeDisplayNumber(otherRoute.route)})`
      : otherAvail
        ? ` · Booked at ${otherAvail}`
        : '';
    return `${d.name}${codePart} · ${d.availability}${vanPart}${originPart}${conflictPart}`;
  };

  const plans = [...planRows];
  for (const r of assignedRows) {
    if (!plans.some((p) => p.route === r.route)) {
      plans.push({
        day: r.day,
        station: r.station,
        route: r.route,
        wave: '',
        city: '',
        area: '',
        parcels: r.parcels,
        stops: null,
        duration: '',
        average: '',
        pickups: null,
      });
    }
  }
  plans.sort((a, b) => a.route.localeCompare(b.route));

  const ready = Boolean(prevReview);
  const heading = `Flyvan - ${station === 'Ottawa' ? 'OTTA' : 'PEMB'}\n${date}\n\n`;
  const clientRows = assignedRows.map(
    (r) => `${routeDisplayNumber(r.route)} - ${r.driver_name} (${r.driver_code || 'ID not entered'})`,
  );
  const driverRows = assignedRows.map(
    (r, i) => `${clientRows[i]} - ${r.van_name ?? r.borrowed_van_name ?? r.own_van_name ?? 'Own Van'}`,
  );

  const error = c.req.query('error');
  const success = c.req.query('success');

  return c.html(
    <Layout
      title="Daily Dispatch"
      subtitle="Import route sheets with AI OCR, assign drivers & vans, log mid-day splits, and confirm end-of-day allocations."
      user={user}
      activePath="/dispatch"
      pendingCount={c.get('pendingCount')}
      sundayMissingVans={c.get('sundayMissingVans')}
    >
      {error && <Alert message={error} tone="error" />}
      {success && <Alert message={success} tone="success" />}

      <Card>
        <form method="get" action="/dispatch" class="flex flex-wrap items-end gap-3">
          <Field label="Dispatch Day" required>
            <input name="day" type="date" required value={date} />
          </Field>
          <Field label="Station" required>
            <select name="station">
              {visibleStations.map((s) => (
                <option value={s} selected={station === s}>
                  {s}
                </option>
              ))}
            </select>
          </Field>
          <PrimaryButton label="View Dispatch Day" />
        </form>

        <div class="mt-4 grid gap-3 sm:grid-cols-3">
          <StatCard
            label="Available Drivers"
            value={activeDriverRows.filter((d) => d.availability === 'Available').length}
            tone="success"
          />
          <StatCard
            label="Assigned / Planned Routes"
            value={`${assignedRows.length} / ${plans.length}`}
            tone="brand"
          />
          <StatCard
            label="Planned Parcels"
            value={plans.reduce((sum, r) => sum + r.parcels, 0)}
            tone="default"
          />
        </div>
      </Card>

      <div
        class={`flex flex-wrap items-center justify-between gap-3 rounded-2xl border px-5 py-4 text-sm ${
          ready
            ? 'border-emerald-200 bg-emerald-50 text-emerald-950'
            : 'border-rose-300 bg-rose-50 text-rose-950'
        }`}
      >
        <div>
          <strong class="block">
            Previous Day Gate ({yesterday} · {station}):{' '}
            {ready ? `Confirmed by ${prevReview!.supervisor_name}` : 'Confirmation Required'}
          </strong>
          {!ready && (
            <span class="text-xs">
              Driver assignments for {date} are locked until {yesterday} is confirmed. You can still import or save unassigned routes below.
            </span>
          )}
        </div>
        <SecondaryButton label={`Review ${yesterday}`} href={dispatchUrl(yesterday, station)} />
      </div>

      <Card
        title="1. Import Routes"
        subtitle="Upload a WhatsApp route sheet screenshot (JPG/PNG) for Workers AI extraction, or enter a route manually."
      >
        <form
          method="post"
          action="/dispatch/import"
          enctype="multipart/form-data"
          class="flex flex-wrap items-end gap-3"
          data-loading-text="Extracting routes with Workers AI..."
        >
          <input type="hidden" name="day" value={date} />
          <input type="hidden" name="station" value={station} />
          <Field label="Route Sheet Screenshot (JPG or PNG)" required className="min-w-[240px] flex-1">
            <div
              data-dropzone
              class="rounded-xl border-2 border-dashed border-slate-300 bg-slate-50/70 p-3.5 transition"
            >
              <input name="sheet" type="file" accept="image/jpeg,image/png" required class="text-sm" />
              <p data-file-summary class="mt-1.5 text-xs text-slate-500">
                Drag &amp; drop a clear route screenshot (JPG/PNG), or click to browse.
              </p>
            </div>
          </Field>
          <PrimaryButton label="Extract Routes (AI)" />
        </form>

        <details class="mt-4 rounded-xl border border-slate-200 bg-slate-50/70 p-4">
          <summary class="cursor-pointer text-sm font-bold text-slate-900">Enter a Route Manually</summary>
          <form method="post" action="/dispatch" class="mt-3 grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
            <input type="hidden" name="day" value={date} />
            <input type="hidden" name="station" value={station} />
            <Field label="Route" required>
              <input name="route" type="text" required maxlength={80} placeholder="e.g. OTTA1220" />
            </Field>
            <Field label="Wave">
              <input name="wave" type="text" maxlength={30} placeholder="Wave 1" />
            </Field>
            <Field label="Parcels" required>
              <input name="parcels" type="number" min={0} max={99999} required />
            </Field>
            <Field label="Estimated Time">
              <input name="duration" type="text" maxlength={40} placeholder="6:30 hrs" />
            </Field>

            {ready ? (
              <>
                <Field label="Driver" className="sm:col-span-2">
                  <select name="driver_id" data-own-van-driver>
                    <option value="unassigned" data-own-van="">Unassigned</option>
                    {activeDriverRows.map((d) => (
                      <option value={String(d.id)} data-own-van={d.own_van_name ?? ''}>
                        {driverOptionLabel(d)}
                      </option>
                    ))}
                  </select>
                </Field>
                <Field label="Vehicle" className="sm:col-span-2">
                  <select name="van_id" data-own-van-select>
                    <option value="own">Own van</option>
                    {vansRows.map((v) => (
                      <option value={String(v.id)}>
                        {v.name} · {v.ownership}
                      </option>
                    ))}
                    {availableOwnedVanRows.map((ov) => (
                      <option value={`drv-van-${ov.driver_id}`}>
                        {ov.van_name} · Driver Van ({ov.driver_name})
                      </option>
                    ))}
                  </select>
                </Field>
              </>
            ) : (
              <>
                <input type="hidden" name="driver_id" value="unassigned" />
                <input type="hidden" name="van_id" value="own" />
                <div class="rounded-lg bg-amber-50 p-2.5 text-xs text-amber-900 sm:col-span-4">
                  Driver assignment locked until {yesterday} is confirmed. Saving now adds the route as Unassigned.
                </div>
              </>
            )}

            <div class="sm:col-span-4">
              <PrimaryButton label="Save Route" />
            </div>
          </form>
        </details>
      </Card>

      <Card
        title="2. Assign Drivers & Vans"
        subtitle={
          ready
            ? 'Open any route below to assign or update its driver, vehicle, and planned metrics.'
            : `Assignments locked until ${yesterday} is confirmed.`
        }
      >
        {plans.length === 0 ? (
          <p class="text-sm text-slate-500">No routes saved for {date} at {station} yet.</p>
        ) : (
          <div class="space-y-3">
            <div class="flex flex-wrap items-end justify-between gap-3 border-b border-slate-200 pb-3">
              <Field label="Find Route or Driver" className="min-w-[220px] flex-1">
                <input
                  type="search"
                  data-filter-search="routes"
                  placeholder="Route number, wave, driver name, or van..."
                />
              </Field>
              <div class="flex flex-wrap items-center gap-1.5" role="group" aria-label="Route filters">
                {[
                  ['all', 'All'],
                  ['unassigned', 'Unassigned'],
                  ['assigned', 'Assigned'],
                  ['split', 'Has Split'],
                ].map(([key, label]) => (
                  <button
                    type="button"
                    data-filter-chip="routes"
                    data-chip-val={key}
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
                <span class="ml-1 text-xs text-slate-500">
                  <strong data-filter-count="routes">{plans.length}</strong> route{plans.length === 1 ? '' : 's'}
                </span>
              </div>
            </div>

            <div class="space-y-2">
              {plans.map((plan) => {
                const assignment = assignedRows.find((r) => r.route === plan.route);
                const handedOff = eventRows
                  .filter((e) => e.kind === 'Split' && e.route === plan.route)
                  .reduce((sum, e) => sum + (e.parcels ?? 0), 0);
                const tags = [
                  'all',
                  assignment ? 'assigned' : 'unassigned',
                  handedOff > 0 ? 'split' : '',
                ]
                  .filter(Boolean)
                  .join(' ');
                const assignedVehicleLabel = assignment
                  ? (assignment.van_name ?? assignment.borrowed_van_name ?? assignment.own_van_name ?? 'Own Van')
                  : 'Own Van';
                const searchBlob = [
                  plan.route,
                  routeDisplayNumber(plan.route),
                  plan.wave,
                  assignment?.driver_name ?? 'unassigned',
                  assignment?.driver_code ?? '',
                  assignedVehicleLabel,
                ]
                  .join(' ')
                  .toLowerCase();

                return (
                  <details
                    data-filter-item="routes"
                    data-search={searchBlob}
                    data-tags={tags}
                    class="rounded-xl border border-slate-200 bg-slate-50/50 p-3.5"
                  >
                  <summary class="flex cursor-pointer flex-wrap items-center justify-between gap-2 text-sm">
                    <div class="flex flex-wrap items-center gap-2">
                      <strong class="font-mono text-brand-700">{routeDisplayNumber(plan.route)}</strong>
                      {plan.wave && <Badge text={plan.wave} tone="slate" />}
                      <span class="text-slate-700">{plan.parcels} planned</span>
                      {handedOff > 0 && (
                        <Badge text={`${plan.parcels - handedOff} remaining w/ original`} tone="amber" />
                      )}
                    </div>
                    <div class="flex items-center gap-2">
                      <Badge
                        text={assignment ? `${assignment.driver_name} · ${assignedVehicleLabel}` : 'Unassigned'}
                        tone={assignment ? 'green' : 'slate'}
                      />
                    </div>
                  </summary>

                  {ready ? (
                    <form method="post" action="/dispatch" class="mt-4 grid gap-3 border-t border-slate-200 pt-3 sm:grid-cols-2 lg:grid-cols-4">
                      <input type="hidden" name="day" value={date} />
                      <input type="hidden" name="station" value={station} />
                      <input type="hidden" name="original_route" value={plan.route} />
                      <Field label="Driver" className="sm:col-span-2">
                        <select name="driver_id" data-own-van-driver>
                          <option value="unassigned" data-own-van="" selected={!assignment}>Unassigned</option>
                          {activeDriverRows.map((d) => (
                            <option value={String(d.id)} data-own-van={d.own_van_name ?? ''} selected={assignment?.driver_id === d.id}>
                              {driverOptionLabel(d)}
                            </option>
                          ))}
                          {assignment && !activeDriverRows.some((d) => d.id === assignment.driver_id) && (
                            <option value={String(assignment.driver_id)} data-own-van={assignment.own_van_name ?? ''} selected>
                              {assignment.driver_name} (inactive)
                            </option>
                          )}
                        </select>
                      </Field>
                      <Field label="Vehicle" className="sm:col-span-2">
                        <select name="van_id" data-own-van-select>
                          <option value="own" selected={!assignment?.van_id && !assignment?.borrowed_van_driver_id}>
                            {assignment?.own_van_name ? `${assignment.own_van_name} · Own van` : 'Own van'}
                          </option>
                          {vansRows.map((v) => (
                            <option value={String(v.id)} selected={assignment?.van_id === v.id}>
                              {v.name} · {v.ownership}
                            </option>
                          ))}
                          {assignment?.van_id && !vansRows.some((v) => v.id === assignment.van_id) && (
                            <option value={String(assignment.van_id)} selected>
                              {assignment.van_name ?? `Van #${assignment.van_id}`} (Unavailable)
                            </option>
                          )}
                          {availableOwnedVanRows.map((ov) => (
                            <option value={`drv-van-${ov.driver_id}`} selected={assignment?.borrowed_van_driver_id === ov.driver_id}>
                              {ov.van_name} · Driver Van ({ov.driver_name})
                            </option>
                          ))}
                          {assignment?.borrowed_van_driver_id &&
                            !availableOwnedVanRows.some((ov) => ov.driver_id === assignment.borrowed_van_driver_id) && (
                              <option value={`drv-van-${assignment.borrowed_van_driver_id}`} selected>
                                {assignment.borrowed_van_name ?? `Driver Van #${assignment.borrowed_van_driver_id}`} (Unavailable)
                              </option>
                            )}
                        </select>
                      </Field>
                      <Field label="Route" required>
                        <input name="route" type="text" required maxlength={80} value={plan.route} />
                      </Field>
                      <Field label="Wave">
                        <input name="wave" type="text" maxlength={30} value={plan.wave} />
                      </Field>
                      <Field label="Parcels" required>
                        <input name="parcels" type="number" min={0} max={99999} required value={String(plan.parcels)} />
                      </Field>
                      <Field label="Estimated Time">
                        <input name="duration" type="text" maxlength={40} value={plan.duration} />
                      </Field>
                      <div class="sm:col-span-4">
                        <PrimaryButton label="Save Route Assignment" />
                      </div>
                    </form>
                  ) : (
                    <p class="mt-3 text-xs text-rose-700">
                      Confirm {yesterday} before assigning this route.
                    </p>
                  )}
                </details>
              );
              })}
            </div>
          </div>
        )}
      </Card>

      <div class="grid gap-6 lg:grid-cols-2">
        <Card title="3A. Client Group WhatsApp List" subtitle={`${assignedRows.length} assigned routes`}>
          <textarea
            id="client-whatsapp-list"
            readonly
            rows={Math.max(7, Math.min(26, clientRows.length + 6))}
            class="font-mono text-xs leading-relaxed"
          >
            {[heading.trimEnd(), clientRows.join('\n'), WHATSAPP_FOOTER].filter(Boolean).join('\n\n')}
          </textarea>
          <div class="mt-3 flex items-center gap-3">
            <SecondaryButton label="Copy Client List" dataCopy="client-whatsapp-list" />
            <span data-copy-status role="status" class="text-xs font-semibold text-emerald-700" />
          </div>
        </Card>

        <Card title="3B. Driver Group WhatsApp List" subtitle="Includes assigned company/rental van">
          <textarea
            id="driver-whatsapp-list"
            readonly
            rows={Math.max(7, Math.min(26, driverRows.length + 6))}
            class="font-mono text-xs leading-relaxed"
          >
            {[heading.trimEnd(), driverRows.join('\n'), WHATSAPP_FOOTER].filter(Boolean).join('\n\n')}
          </textarea>
          <div class="mt-3 flex items-center gap-3">
            <SecondaryButton label="Copy Driver List" dataCopy="driver-whatsapp-list" />
            <span data-copy-status role="status" class="text-xs font-semibold text-emerald-700" />
          </div>
        </Card>
      </div>

      <Card
        title={`4. End-of-Day Review & Mid-Day Splits (${date})`}
        subtitle={
          currReview
            ? `Confirmed by ${currReview.supervisor_name} at ${formatTorontoTimestamp(currReview.confirmed_at)}.`
            : 'Record any route issues or mid-day parcel splits, then confirm this station day.'
        }
        actions={
          <Badge text={currReview ? 'Confirmed' : 'Awaiting Confirmation'} tone={currReview ? 'green' : 'amber'} />
        }
      >
        {eventRows.length > 0 && (
          <div class="mb-5 space-y-2">
            {eventRows.map((e) => (
              <div class="rounded-xl border border-slate-200 bg-slate-50 p-3 text-sm">
                <div class="flex flex-wrap items-center gap-2">
                  <Badge text={e.kind} tone={e.kind === 'Split' ? 'amber' : 'red'} />
                  <strong class="font-mono">{routeDisplayNumber(e.route)}</strong>
                  <span class="text-xs text-slate-500">{formatTorontoTimestamp(e.occurred_at)}</span>
                </div>
                <p class="mt-1 text-slate-800">
                  {e.source_name}
                  {e.kind === 'Split'
                    ? ` → ${e.recipient_name} · ${e.parcels} parcels · ${e.recipient_van_name ?? e.recipient_borrowed_van_name ?? e.recipient_own_van_name ?? 'Own van'}`
                    : ''}
                </p>
                <p class="text-xs text-slate-600">{e.details}</p>
              </div>
            ))}
          </div>
        )}

        {assignedRows.length > 0 ? (
          <form method="post" action="/dispatch/event" class="mb-6 grid gap-3 rounded-xl border border-slate-200 bg-slate-50/70 p-4 sm:grid-cols-2 lg:grid-cols-3">
            <input type="hidden" name="day" value={date} />
            <input type="hidden" name="station" value={station} />
            <Field label="Route" required>
              <select name="route">
                {assignedRows.map((r) => (
                  <option value={r.route}>{routeDisplayNumber(r.route)} · {r.driver_name}</option>
                ))}
              </select>
            </Field>
            <Field label="Event Type" required>
              <select id="dispatch-event-kind" name="kind">
                <option value="Issue">Issue</option>
                <option value="Split">Split (Parcel Handoff)</option>
              </select>
            </Field>
            <Field label="Details" required>
              <input name="details" type="text" required maxlength={500} placeholder="Reason or notes" />
            </Field>

            <div id="dispatch-split-fields" class="hidden grid gap-3 sm:col-span-2 lg:col-span-3 sm:grid-cols-3">
              <Field label="Receiving Driver">
                <select name="recipient_id" data-own-van-driver>
                  <option value="" data-own-van="">Select receiving driver</option>
                  {activeDriverRows.map((d) => (
                    <option value={String(d.id)} data-own-van={d.own_van_name ?? ''}>
                      {d.name}
                      {d.own_van_name ? ` · ${d.own_van_name}` : ''}
                      {d.home_station !== station ? ` · from ${d.home_station}` : ''}
                    </option>
                  ))}
                </select>
              </Field>
              <Field label="Receiving Vehicle">
                <select name="recipient_van_id" data-own-van-select>
                  <option value="own">Own van</option>
                  {vansRows.map((v) => (
                    <option value={String(v.id)}>{v.name} · {v.ownership}</option>
                  ))}
                  {availableOwnedVanRows.map((ov) => (
                    <option value={`drv-van-${ov.driver_id}`}>
                      {ov.van_name} · Driver Van ({ov.driver_name})
                    </option>
                  ))}
                </select>
              </Field>
              <Field label="Transferred Parcels">
                <input name="parcels" type="number" min={1} max={99999} />
              </Field>
            </div>

            <div class="sm:col-span-2 lg:col-span-3">
              <PrimaryButton label="Record Issue or Split" />
            </div>
          </form>
        ) : (
          <p class="mb-5 text-sm text-slate-500">Assign routes above before logging issues or splits.</p>
        )}

        <form method="post" action="/dispatch/confirm" class="space-y-3 rounded-xl border border-brand-200 bg-brand-50/40 p-4">
          <input type="hidden" name="day" value={date} />
          <input type="hidden" name="station" value={station} />
          <Field label="Confirming Supervisor Name" required>
            <input name="supervisor_name" type="text" required maxlength={120} value={user.fullName} />
          </Field>
          <label class="flex cursor-pointer items-start gap-2.5 text-sm text-slate-800">
            <input type="checkbox" name="confirmed" value="yes" required class="mt-1 shrink-0" />
            <span>
              I reviewed every route allocation and recorded all known issues and splits for {station} on {date}.
            </span>
          </label>
          <PrimaryButton label={`Confirm ${date} & Unlock Next Day`} />
        </form>
      </Card>
    </Layout>,
  );
});

dispatchRoutes.post('/dispatch/import', async (c) => {
  const user = c.get('user');
  if (!user) return c.redirect('/login');

  const formData = await c.req.formData();
  const day = String(formData.get('day') ?? '');
  const station = String(formData.get('station') ?? '') as Station;

  if (!validDay(day) || !STATIONS.includes(station) || !stationAllowed(user, station)) {
    return c.redirect('/dispatch?error=' + encodeURIComponent('Invalid dispatch day or station.'));
  }

  let photo: ParsedPhoto | null = null;
  try {
    photo = await readValidatedPhoto(formData.get('sheet'));
  } catch (err) {
    return c.redirect(dispatchUrl(day, station, '&error=' + encodeURIComponent(err instanceof Error ? err.message : 'Invalid screenshot.')));
  }

  if (!photo || !['jpg', 'png'].includes(photo.format)) {
    return c.redirect(dispatchUrl(day, station, '&error=' + encodeURIComponent('Upload a JPG or PNG route screenshot.')));
  }

  let rows: ExtractedRouteRow[];
  try {
    rows = await extractRoutesWithVisionAI(c.env.AI, photo);
  } catch {
    return c.redirect(
      dispatchUrl(
        day,
        station,
        '&error=' + encodeURIComponent('Unable to extract routes from this screenshot. Try a clearer image or enter routes manually.'),
      ),
    );
  }

  if (!rows.length) {
    return c.html(
      <Layout title="Review Extracted Routes" user={user} activePath="/dispatch">
        <Card title="No Routes Recognized">
          <Alert tone="warning" message="No routes were detected in the screenshot. Enter them manually on the dispatch page." />
          <SecondaryButton label="Return to Dispatch" href={dispatchUrl(day, station)} />
        </Card>
      </Layout>,
    );
  }

  return c.html(
    <Layout
      title="Review AI-Extracted Routes"
      subtitle={`Verify all route numbers and parcel counts against your screenshot before saving for ${station} (${day}).`}
      user={user}
      activePath="/dispatch"
      pendingCount={c.get('pendingCount')}
      sundayMissingVans={c.get('sundayMissingVans')}
    >
      <Card title={`Extracted ${rows.length} Route${rows.length === 1 ? '' : 's'}`}>
        <form method="post" action="/dispatch/save-import" class="space-y-4">
          <input type="hidden" name="day" value={day} />
          <input type="hidden" name="station" value={station} />
          <input type="hidden" name="count" value={String(rows.length)} />

          <div class="space-y-3">
            {rows.map((row, idx) => (
              <div class="grid gap-3 rounded-xl border border-slate-200 bg-slate-50/70 p-3.5 sm:grid-cols-3 lg:grid-cols-6">
                <Field label={`#${idx + 1} Route`} required>
                  <input name={`${idx}-route`} type="text" required maxlength={80} value={row.route} />
                </Field>
                <Field label="Wave">
                  <input name={`${idx}-wave`} type="text" maxlength={30} value={row.wave} />
                </Field>
                <Field label="Parcels" required>
                  <input name={`${idx}-parcels`} type="number" min={0} max={99999} required value={row.parcels} />
                </Field>
                <Field label="Stops">
                  <input name={`${idx}-stops`} type="number" min={0} max={99999} value={row.stops} />
                </Field>
                <Field label="Est. Duration">
                  <input name={`${idx}-duration`} type="text" maxlength={40} value={row.duration} />
                </Field>
                <Field label="Pickups">
                  <input name={`${idx}-pickups`} type="number" min={0} max={99999} value={row.pickups} />
                </Field>
                <input type="hidden" name={`${idx}-city`} value={row.city} />
                <input type="hidden" name={`${idx}-area`} value={row.area} />
                <input type="hidden" name={`${idx}-average`} value={row.average} />
              </div>
            ))}
          </div>

          <div class="flex flex-wrap gap-3">
            <PrimaryButton label="Save Reviewed Routes" />
            <SecondaryButton label="Cancel" href={dispatchUrl(day, station)} />
          </div>
        </form>
      </Card>
    </Layout>,
  );
});

dispatchRoutes.post('/dispatch/save-import', async (c) => {
  const user = c.get('user');
  if (!user) return c.redirect('/login');

  const body = await c.req.parseBody();
  const day = String(body.day ?? '');
  const station = String(body.station ?? '') as Station;
  const count = Number(body.count);

  if (!validDay(day) || !STATIONS.includes(station) || !stationAllowed(user, station) || !Number.isInteger(count) || count < 1 || count > 40) {
    return c.redirect('/dispatch?error=' + encodeURIComponent('Invalid import submission.'));
  }

  const rows: NonNullable<ReturnType<typeof parseRouteInput>>[] = [];
  for (let i = 0; i < count; i++) {
    const parsed = parseRouteInput(
      body[`${i}-route`],
      body[`${i}-wave`],
      body[`${i}-parcels`],
      body[`${i}-duration`],
      body[`${i}-city`],
      body[`${i}-area`],
      body[`${i}-stops`],
      body[`${i}-average`],
      body[`${i}-pickups`],
    );
    if (!parsed) {
      return c.redirect(dispatchUrl(day, station, '&error=' + encodeURIComponent('Check all required route codes and parcel counts.')));
    }
    rows.push(parsed);
  }

  if (new Set(rows.map((r) => r.route)).size !== rows.length) {
    return c.redirect(dispatchUrl(day, station, '&error=' + encodeURIComponent('Remove duplicate route numbers before saving.')));
  }

  for (const row of rows) {
    const splitSum = await c.env.DB.prepare(
      "SELECT COALESCE(SUM(parcels), 0) AS n FROM route_events WHERE day = ? AND station = ? AND route = ? AND kind = 'Split'",
    )
      .bind(day, station, row.route)
      .first<{ n: number }>();
    if (row.parcels < Number(splitSum?.n ?? 0)) {
      return c.redirect(
        dispatchUrl(day, station, '&error=' + encodeURIComponent(`Route ${row.route} parcels cannot be less than already transferred splits.`)),
      );
    }
  }

  const statements: D1PreparedStatement[] = [];
  for (const row of rows) {
    statements.push(
      c.env.DB.prepare(
        `INSERT INTO route_plans (day, station, route, wave, city, area, parcels, stops, duration, average, pickups)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(day, station, route) DO UPDATE SET
           wave = excluded.wave, city = excluded.city, area = excluded.area, parcels = excluded.parcels,
           stops = excluded.stops, duration = excluded.duration, average = excluded.average, pickups = excluded.pickups`,
      ).bind(day, station, row.route, row.wave, row.city, row.area, row.parcels, row.stops, row.duration, row.average, row.pickups),
    );
    statements.push(
      c.env.DB.prepare('UPDATE routes SET parcels = ?, updated_at = ? WHERE day = ? AND station = ? AND route = ?')
        .bind(row.parcels, new Date().toISOString(), day, station, row.route),
    );
  }
  statements.push(c.env.DB.prepare('DELETE FROM dispatch_reviews WHERE day = ? AND station = ?').bind(day, station));
  await c.env.DB.batch(statements);

  await recordAudit({
    db: c.env.DB,
    actorUserId: user.id,
    actorUsername: user.username,
    action: 'dispatch_routes_imported',
    targetType: 'dispatch',
    targetId: `${station}:${day}`,
    station,
    details: { count: rows.length },
    ip: getClientIp(c),
    dataKey: c.env.DATA_KEY,
  });

  return c.redirect(dispatchUrl(day, station, '&success=' + encodeURIComponent(`Imported ${rows.length} routes.`)));
});

dispatchRoutes.post('/dispatch', async (c) => {
  const user = c.get('user');
  if (!user) return c.redirect('/login');

  const body = await c.req.parseBody();
  const day = String(body.day ?? '');
  const station = String(body.station ?? '') as Station;
  const row = parseRouteInput(body.route, body.wave, body.parcels, body.duration);

  if (!validDay(day) || !STATIONS.includes(station) || !stationAllowed(user, station) || !row) {
    return c.redirect('/dispatch?error=' + encodeURIComponent('Check route code, parcel count, day, and station.'));
  }

  const driverRaw = String(body.driver_id ?? 'unassigned');
  const driverId = driverRaw === 'unassigned' ? null : Number(driverRaw);
  if (driverId !== null) {
    const prevConfirmed = await isReviewCurrent(c.env.DB, offsetDay(day, -1), station);
    if (!prevConfirmed) {
      return c.redirect(
        dispatchUrl(
          day,
          station,
          '&error=' + encodeURIComponent('Confirm the previous day’s route allocation before assigning drivers.'),
        ),
      );
    }
  }

  const vanRaw = String(body.van_id ?? 'own');
  let van: { id: number } | null = null;
  let borrowedVanDriverId: number | null = null;
  let validOwnedVanChoice = false;

  if (vanRaw === 'own') {
    validOwnedVanChoice = true;
  } else if (vanRaw.startsWith('drv-van-')) {
    const ownerId = Number(vanRaw.slice('drv-van-'.length));
    if (Number.isInteger(ownerId) && ownerId > 0) {
      const ownedVan = await c.env.DB.prepare(
        `SELECT d.id
         FROM driver_vehicles dv
         JOIN drivers d ON d.id = dv.driver_id
         LEFT JOIN driver_van_overrides o ON o.driver_id = d.id AND o.day = ?
         WHERE d.id = ?
           AND d.station = ?
           AND d.status = 'Active'
           AND dv.stage = 'approved'
           AND dv.choice = 'own'
           AND (
             o.status = 'Available'
             OR (
               o.status IS NULL
               AND EXISTS (SELECT 1 FROM availability a WHERE a.driver_id = d.id AND a.day = ? AND a.status = 'Available')
             )
           )`,
      )
        .bind(day, ownerId, station, day)
        .first<{ id: number }>();
      if (ownedVan) {
        validOwnedVanChoice = true;
        borrowedVanDriverId = driverId !== null && ownerId === driverId ? null : ownerId;
      }
    }
  } else {
    van = await c.env.DB.prepare('SELECT id FROM fleet WHERE id = ? AND station = ? AND active = 1 AND available = 1')
      .bind(Number(vanRaw), station)
      .first<{ id: number }>();
  }

  if (driverId !== null) {
    const validDriver = await c.env.DB.prepare(
      `SELECT d.id, d.name, d.station
       FROM drivers d
       LEFT JOIN availability a ON a.driver_id = d.id AND a.day = ? AND a.station = ?
       WHERE d.id = ? AND d.status = 'Active'
         AND (d.station = ? OR a.status = 'Available')`,
    )
      .bind(day, station, driverId, station)
      .first<{ id: number; name: string; station: Station }>();
    if (!validDriver || (!validOwnedVanChoice && !van)) {
      return c.redirect(
        dispatchUrl(
          day,
          station,
          '&error=' +
            encodeURIComponent(
              'Select an active driver available at this station (use Availability → Quick Single-Day Update to pull a driver from another station) and an available van.',
            ),
        ),
      );
    }

    if (vanRaw === 'own') {
      const ownOverride = await c.env.DB.prepare(
        'SELECT status FROM driver_van_overrides WHERE driver_id = ? AND day = ?',
      )
        .bind(driverId, day)
        .first<{ status: string }>();
      if (ownOverride?.status === 'Unavailable') {
        return c.redirect(
          dispatchUrl(
            day,
            station,
            '&error=' + encodeURIComponent(`${validDriver.name}'s own van is marked Unavailable on ${day}.`),
          ),
        );
      }
    }

    const [otherRouteRes, otherAvailRes] = await c.env.DB.batch([
      c.env.DB.prepare(
        'SELECT station, route FROM routes WHERE day = ? AND driver_id = ? AND station != ? LIMIT 1',
      ).bind(day, driverId, station),
      c.env.DB.prepare(
        "SELECT station FROM availability WHERE day = ? AND driver_id = ? AND station != ? AND status = 'Available' LIMIT 1",
      ).bind(day, driverId, station),
    ]);
    const otherRoute = otherRouteRes.results[0] as { station: Station; route: string } | undefined;
    const otherAvail = otherAvailRes.results[0] as { station: Station } | undefined;

    if (otherRoute) {
      return c.redirect(
        dispatchUrl(
          day,
          station,
          '&error=' +
            encodeURIComponent(
              `${validDriver.name} is already assigned route ${routeDisplayNumber(otherRoute.route)} at ${otherRoute.station} on ${day}.`,
            ),
        ),
      );
    }
    if (otherAvail) {
      return c.redirect(
        dispatchUrl(
          day,
          station,
          '&error=' +
            encodeURIComponent(
              `${validDriver.name} is marked Available at ${otherAvail.station} on ${day}. Use Availability → Quick Single-Day Update to move them to ${station} first.`,
            ),
        ),
      );
    }
  }

  const oldRoute = String(body.original_route ?? '').trim();
  const targetLookup = oldRoute || row.route;

  const [splitRowRes, hasEventsRes, existingAssignmentRes] = await c.env.DB.batch([
    c.env.DB.prepare(
      "SELECT COALESCE(SUM(parcels), 0) AS n FROM route_events WHERE day = ? AND station = ? AND route = ? AND kind = 'Split'",
    ).bind(day, station, targetLookup),
    c.env.DB.prepare('SELECT 1 FROM route_events WHERE day = ? AND station = ? AND route = ? LIMIT 1').bind(day, station, targetLookup),
    c.env.DB.prepare('SELECT driver_id FROM routes WHERE day = ? AND station = ? AND route = ?').bind(day, station, targetLookup),
  ]);
  const splitRow = splitRowRes.results[0] as { n: number } | undefined;
  const hasEvents = hasEventsRes.results[0];
  const existingAssignment = existingAssignmentRes.results[0] as { driver_id: number } | undefined;

  if (row.parcels < Number(splitRow?.n ?? 0)) {
    return c.redirect(dispatchUrl(day, station, '&error=' + encodeURIComponent('Route parcels cannot be less than already transferred parcels.')));
  }
  if (oldRoute && oldRoute !== row.route && hasEvents) {
    return c.redirect(dispatchUrl(day, station, '&error=' + encodeURIComponent('Cannot rename a route that already has recorded events.')));
  }
  if (driverId === null && hasEvents) {
    return c.redirect(dispatchUrl(day, station, '&error=' + encodeURIComponent('Cannot unassign a route that already has recorded events.')));
  }
  if (existingAssignment && driverId !== existingAssignment.driver_id && hasEvents) {
    return c.redirect(dispatchUrl(day, station, '&error=' + encodeURIComponent('Cannot change original driver on a route with recorded events.')));
  }
  if (oldRoute && oldRoute !== row.route) {
    const conflict = await c.env.DB.prepare('SELECT 1 FROM route_plans WHERE day = ? AND station = ? AND route = ?')
      .bind(day, station, row.route)
      .first();
    if (conflict) {
      return c.redirect(dispatchUrl(day, station, '&error=' + encodeURIComponent('That route number already exists.')));
    }
  }

  const now = new Date().toISOString();
  const statements: D1PreparedStatement[] = [];
  if (oldRoute && oldRoute !== row.route) {
    statements.push(c.env.DB.prepare('DELETE FROM routes WHERE day = ? AND station = ? AND route = ?').bind(day, station, oldRoute));
    statements.push(c.env.DB.prepare('DELETE FROM route_plans WHERE day = ? AND station = ? AND route = ?').bind(day, station, oldRoute));
  }

  statements.push(
    c.env.DB.prepare(
      `INSERT INTO route_plans (day, station, route, wave, city, area, parcels, stops, duration, average, pickups)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(day, station, route) DO UPDATE SET
         wave = excluded.wave, parcels = excluded.parcels, duration = excluded.duration`,
    ).bind(day, station, row.route, row.wave, '', '', row.parcels, null, row.duration, '', null),
  );

  if (driverId === null) {
    statements.push(c.env.DB.prepare('DELETE FROM routes WHERE day = ? AND station = ? AND route = ?').bind(day, station, row.route));
  } else {
    statements.push(
      c.env.DB.prepare(
        `INSERT INTO routes (day, station, route, driver_id, parcels, van_id, borrowed_van_driver_id, assigned_by, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(day, station, route) DO UPDATE SET
           driver_id = excluded.driver_id, parcels = excluded.parcels, van_id = excluded.van_id,
           borrowed_van_driver_id = excluded.borrowed_van_driver_id,
           assigned_by = excluded.assigned_by, updated_at = excluded.updated_at`,
      ).bind(day, station, row.route, driverId, row.parcels, van?.id ?? null, borrowedVanDriverId, user.id, now),
    );
  }

  statements.push(c.env.DB.prepare('DELETE FROM dispatch_reviews WHERE day = ? AND station = ?').bind(day, station));
  await c.env.DB.batch(statements);

  await recordAudit({
    db: c.env.DB,
    actorUserId: user.id,
    actorUsername: user.username,
    action: 'dispatch_route_saved',
    targetType: 'route',
    targetId: `${station}:${day}:${row.route}`,
    station,
    details: { driverId, vanId: van?.id ?? null, borrowedVanDriverId, parcels: row.parcels },
    ip: getClientIp(c),
    dataKey: c.env.DATA_KEY,
  });

  return c.redirect(dispatchUrl(day, station, '&success=' + encodeURIComponent(`Saved route ${row.route}.`)));
});

dispatchRoutes.post('/dispatch/event', async (c) => {
  const user = c.get('user');
  if (!user) return c.redirect('/login');

  const body = await c.req.parseBody();
  const day = String(body.day ?? '');
  const station = String(body.station ?? '') as Station;
  const routeCode = String(body.route ?? '');
  const kind = String(body.kind ?? '');
  const details = String(body.details ?? '').trim();

  if (!validDay(day) || !STATIONS.includes(station) || !stationAllowed(user, station) || !['Split', 'Issue'].includes(kind)) {
    return c.redirect('/dispatch?error=' + encodeURIComponent('Invalid event parameters.'));
  }

  const assigned = await c.env.DB.prepare('SELECT * FROM routes WHERE day = ? AND station = ? AND route = ?')
    .bind(day, station, routeCode)
    .first<{ id: number; driver_id: number; parcels: number }>();

  if (!assigned) {
    return c.redirect(dispatchUrl(day, station, '&error=' + encodeURIComponent('Assign a driver to this route before recording an issue or split.')));
  }
  if (!details || details.length > 500) {
    return c.redirect(dispatchUrl(day, station, '&error=' + encodeURIComponent('Enter event details (up to 500 characters).')));
  }

  let recipientId: number | null = null;
  let recipientVanId: number | null = null;
  let recipientBorrowedVanDriverId: number | null = null;
  let parcels: number | null = null;

  if (kind === 'Split') {
    recipientId = Number(body.recipient_id);
    parcels = Number(body.parcels);
    const vanChoice = String(body.recipient_van_id ?? 'own');

    if (!Number.isInteger(parcels) || parcels < 1 || parcels > assigned.parcels) {
      return c.redirect(dispatchUrl(day, station, '&error=' + encodeURIComponent('Transferred parcels must be between 1 and the planned route total.')));
    }

    const recipientDriver = await c.env.DB.prepare(
      `SELECT d.id, d.name
       FROM drivers d
       LEFT JOIN availability a ON a.driver_id = d.id AND a.day = ? AND a.station = ?
       WHERE d.id = ? AND d.status = 'Active'
         AND (d.station = ? OR a.status = 'Available')`,
    )
      .bind(day, station, recipientId, station)
      .first<{ id: number; name: string }>();

    if (!recipientDriver || recipientId === assigned.driver_id) {
      return c.redirect(dispatchUrl(day, station, '&error=' + encodeURIComponent('Choose a different active driver available at this station to receive the split.')));
    }

    const otherRoute = await c.env.DB.prepare(
      'SELECT station, route FROM routes WHERE day = ? AND driver_id = ? AND station != ? LIMIT 1',
    )
      .bind(day, recipientId, station)
      .first<{ station: Station; route: string }>();
    if (otherRoute) {
      return c.redirect(
        dispatchUrl(
          day,
          station,
          '&error=' +
            encodeURIComponent(
              `${recipientDriver.name} is already assigned route ${routeDisplayNumber(otherRoute.route)} at ${otherRoute.station} on ${day}.`,
            ),
        ),
      );
    }

    if (vanChoice === 'own') {
      const ownOverride = await c.env.DB.prepare(
        'SELECT status FROM driver_van_overrides WHERE driver_id = ? AND day = ?',
      )
        .bind(recipientId, day)
        .first<{ status: string }>();
      if (ownOverride?.status === 'Unavailable') {
        return c.redirect(
          dispatchUrl(
            day,
            station,
            '&error=' + encodeURIComponent(`${recipientDriver.name}'s own van is marked Unavailable on ${day}.`),
          ),
        );
      }
    } else if (vanChoice.startsWith('drv-van-')) {
      const ownerId = Number(vanChoice.slice('drv-van-'.length));
      if (!Number.isInteger(ownerId) || ownerId <= 0) {
        return c.redirect(dispatchUrl(day, station, '&error=' + encodeURIComponent('Choose Own van or an available station van.')));
      }
      const ownedVan = await c.env.DB.prepare(
        `SELECT d.id
         FROM driver_vehicles dv
         JOIN drivers d ON d.id = dv.driver_id
         LEFT JOIN driver_van_overrides o ON o.driver_id = d.id AND o.day = ?
         WHERE d.id = ?
           AND d.station = ?
           AND d.status = 'Active'
           AND dv.stage = 'approved'
           AND dv.choice = 'own'
           AND (
             o.status = 'Available'
             OR (
               o.status IS NULL
               AND EXISTS (SELECT 1 FROM availability a WHERE a.driver_id = d.id AND a.day = ? AND a.status = 'Available')
             )
           )`,
      )
        .bind(day, ownerId, station, day)
        .first<{ id: number }>();
      if (!ownedVan) {
        return c.redirect(
          dispatchUrl(
            day,
            station,
            '&error=' + encodeURIComponent('That driver-owned van is unavailable on this day.'),
          ),
        );
      }
      recipientBorrowedVanDriverId = ownerId === recipientId ? null : ownerId;
    } else {
      const van = await c.env.DB.prepare('SELECT id FROM fleet WHERE id = ? AND station = ? AND active = 1 AND available = 1')
        .bind(Number(vanChoice), station)
        .first<{ id: number }>();
      if (!van) {
        return c.redirect(dispatchUrl(day, station, '&error=' + encodeURIComponent('Choose Own van or an available station fleet van.')));
      }
      recipientVanId = van.id;
    }

    const alreadyRow = await c.env.DB.prepare(
      "SELECT COALESCE(SUM(parcels), 0) AS n FROM route_events WHERE day = ? AND station = ? AND route = ? AND kind = 'Split'",
    )
      .bind(day, station, routeCode)
      .first<{ n: number }>();

    if (Number(alreadyRow?.n ?? 0) + parcels > assigned.parcels) {
      return c.redirect(dispatchUrl(day, station, '&error=' + encodeURIComponent('Total transferred parcels exceed the planned route parcel count.')));
    }
  }

  await c.env.DB.batch([
    c.env.DB.prepare(
      `INSERT INTO route_events (day, station, route, kind, source_driver_id, recipient_id, recipient_van_id, recipient_borrowed_van_driver_id, parcels, occurred_at, details, recorded_by)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).bind(
      day,
      station,
      routeCode,
      kind,
      assigned.driver_id,
      recipientId,
      recipientVanId,
      recipientBorrowedVanDriverId,
      parcels,
      new Date().toISOString(),
      details,
      user.id,
    ),
    c.env.DB.prepare('DELETE FROM dispatch_reviews WHERE day = ? AND station = ?').bind(day, station),
  ]);

  await recordAudit({
    db: c.env.DB,
    actorUserId: user.id,
    actorUsername: user.username,
    action: kind === 'Split' ? 'dispatch_split_recorded' : 'dispatch_issue_recorded',
    targetType: 'route',
    targetId: `${station}:${day}:${routeCode}`,
    station,
    details: { recipientId, recipientVanId, recipientBorrowedVanDriverId, parcels, details },
    ip: getClientIp(c),
    dataKey: c.env.DATA_KEY,
  });

  return c.redirect(dispatchUrl(day, station, '&success=' + encodeURIComponent(`${kind} recorded.`)));
});

dispatchRoutes.post('/dispatch/confirm', async (c) => {
  const user = c.get('user');
  if (!user) return c.redirect('/login');

  const body = await c.req.parseBody();
  const day = String(body.day ?? '');
  const station = String(body.station ?? '') as Station;
  const supervisorName = String(body.supervisor_name ?? '').trim();
  const confirmed = body.confirmed === 'yes';

  if (!validDay(day) || !STATIONS.includes(station) || !stationAllowed(user, station) || !confirmed || !supervisorName || supervisorName.length > 120) {
    return c.redirect('/dispatch?error=' + encodeURIComponent('Confirm the checklist and enter supervisor name.'));
  }

  const [routeCountRes, eventCountRes] = await c.env.DB.batch([
    c.env.DB.prepare('SELECT COUNT(*) AS n FROM routes WHERE day = ? AND station = ?').bind(day, station),
    c.env.DB.prepare('SELECT COUNT(*) AS n FROM route_events WHERE day = ? AND station = ?').bind(day, station),
  ]);
  const routeCount = routeCountRes.results[0] as { n: number } | undefined;
  const eventCount = eventCountRes.results[0] as { n: number } | undefined;

  await c.env.DB.prepare(
    `INSERT INTO dispatch_reviews (day, station, confirmed_at, supervisor_name, confirmed_by, route_count, event_count)
     VALUES (?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(day, station) DO UPDATE SET
       confirmed_at = excluded.confirmed_at, supervisor_name = excluded.supervisor_name,
       confirmed_by = excluded.confirmed_by, route_count = excluded.route_count, event_count = excluded.event_count`,
  )
    .bind(
      day,
      station,
      new Date().toISOString(),
      supervisorName,
      user.id,
      Number(routeCount?.n ?? 0),
      Number(eventCount?.n ?? 0),
    )
    .run();

  await recordAudit({
    db: c.env.DB,
    actorUserId: user.id,
    actorUsername: user.username,
    action: 'dispatch_day_confirmed',
    targetType: 'dispatch',
    targetId: `${station}:${day}`,
    station,
    details: { supervisorName, routes: Number(routeCount?.n ?? 0), events: Number(eventCount?.n ?? 0) },
    ip: getClientIp(c),
    dataKey: c.env.DATA_KEY,
  });

  return c.redirect(dispatchUrl(offsetDay(day, 1), station, '&success=' + encodeURIComponent(`${day} confirmed. Next day unlocked.`)));
});
