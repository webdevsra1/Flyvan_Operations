import { Hono } from 'hono';
import {
  REPAIR_TYPES,
  STATIONS,
  VEHICLE_TYPES,
  centsToDollars,
  dayDiff,
  dayNow,
  formatMoney,
  inclusiveDayCount,
  offsetDay,
  validDay,
  weekStart,
  weekdayIndex,
  parseCents,
  type Station,
  type VehicleType,
} from '../lib/constants';
import { sealToR2, unsealFromR2 } from '../lib/crypto';
import { readValidatedPhoto, validYearForVehicle, type ParsedPhoto } from '../lib/validation';
import { getClientIp, stationAllowed, type AppContext, type AppVariables } from '../services/auth';
import { recordAudit } from '../services/audit';
import { syncDriverOwnVanName } from '../services/own-vans';
import { Layout } from '../views/layout';
import { Alert, Badge, Card, DataTable, Field, PrimaryButton } from '../views/ui';

export const fleetRoutes = new Hono<{ Bindings: Env; Variables: AppVariables }>();

interface FleetRow {
  id: number;
  name: string;
  station: Station;
  ownership: 'Company' | 'Rental';
  vehicle_type: VehicleType;
  make: string;
  model: string;
  year: number;
  plate: string;
  oil_change_km: number | null;
  rental_start_date: string | null;
  rental_end_date: string | null;
  rental_days: number | null;
  rental_cost_cents: number | null;
  registration_format: string | null;
  registration_r2_key: string | null;
  active: number;
}

export function rentalEndBadge(
  van: Pick<FleetRow, 'ownership' | 'active' | 'rental_end_date'>,
  today: string,
): { text: string; tone: 'red' | 'amber' | 'green'; urgent: boolean } | null {
  if (van.ownership !== 'Rental' || van.active !== 1) return null;
  if (!van.rental_end_date) {
    return { text: 'Set rental dates & cost in Edit Vehicle Details', tone: 'amber', urgent: false };
  }
  const daysLeft = dayDiff(today, van.rental_end_date);
  if (daysLeft < 0) {
    const ago = Math.abs(daysLeft);
    return {
      text: `Rental ended ${ago} day${ago === 1 ? '' : 's'} ago (${van.rental_end_date}) — modify or return rental`,
      tone: 'red',
      urgent: true,
    };
  }
  if (daysLeft === 0) {
    return {
      text: `Rental ends today (${van.rental_end_date}) — modify or return rental`,
      tone: 'red',
      urgent: true,
    };
  }
  if (daysLeft <= 7) {
    return {
      text: `Rental ends in ${daysLeft} day${daysLeft === 1 ? '' : 's'} (${van.rental_end_date}) — remember to modify rental`,
      tone: 'amber',
      urgent: true,
    };
  }
  return {
    text: `Rental ends ${van.rental_end_date} · ${daysLeft} days remaining`,
    tone: 'green',
    urgent: false,
  };
}

interface MileageRow {
  day: string;
  odometer: number;
}

interface RepairRow {
  day: string;
  kind: string;
  odometer: number;
  notes: string;
}

interface OwnedVanRow {
  driver_id: number;
  name: string;
  driver_code: string;
  phone: string;
  email: string;
  station: Station;
  status: string;
  van_name: string | null;
  make: string | null;
  model: string | null;
  year: number | null;
  plate: string | null;
  format: string | null;
  r2_key: string | null;
}

fleetRoutes.get('/fleet', async (c) => {
  const user = c.get('user');
  if (!user) return c.redirect('/login');

  const today = dayNow();
  const defaultSunday = weekdayIndex(today) === 6 ? today : offsetDay(weekStart(today), -1);

  const [vansRes, ownedVansRes, eligibleDriversRes, mileageAllRes, repairsAllRes, lastOilRes] = await c.env.DB.batch([
    user.isAdmin
      ? c.env.DB.prepare('SELECT * FROM fleet ORDER BY station, name')
      : c.env.DB.prepare('SELECT * FROM fleet WHERE station = ? ORDER BY name').bind(user.station),
    user.isAdmin
      ? c.env.DB.prepare(
          `SELECT d.id AS driver_id, d.name, d.driver_code, d.phone, d.email, d.station, d.status,
                  dv.van_name, dv.make, dv.model, dv.year, dv.plate, dv.format, dv.r2_key
           FROM driver_vehicles dv
           JOIN drivers d ON d.id = dv.driver_id
           WHERE dv.stage = 'approved' AND dv.choice = 'own' AND d.status != 'Quit'
           ORDER BY d.station, COALESCE(dv.van_name, d.name), d.name`,
        )
      : c.env.DB.prepare(
          `SELECT d.id AS driver_id, d.name, d.driver_code, d.phone, d.email, d.station, d.status,
                  dv.van_name, dv.make, dv.model, dv.year, dv.plate, dv.format, dv.r2_key
           FROM driver_vehicles dv
           JOIN drivers d ON d.id = dv.driver_id
           WHERE dv.stage = 'approved' AND dv.choice = 'own' AND d.status != 'Quit' AND d.station = ?
           ORDER BY COALESCE(dv.van_name, d.name), d.name`,
        ).bind(user.station),
    user.isAdmin
      ? c.env.DB.prepare(
          `SELECT d.id, d.name, d.driver_code, d.station, dv.van_name
           FROM drivers d
           LEFT JOIN driver_vehicles dv ON dv.driver_id = d.id AND dv.stage = 'approved' AND dv.choice = 'own'
           WHERE d.status != 'Quit'
           ORDER BY d.station, d.name`,
        )
      : c.env.DB.prepare(
          `SELECT d.id, d.name, d.driver_code, d.station, dv.van_name
           FROM drivers d
           LEFT JOIN driver_vehicles dv ON dv.driver_id = d.id AND dv.stage = 'approved' AND dv.choice = 'own'
           WHERE d.status != 'Quit' AND d.station = ?
           ORDER BY d.name`,
        ).bind(user.station),
    user.isAdmin
      ? c.env.DB.prepare(
          `SELECT fm.van_id, fm.day, fm.odometer
           FROM (
             SELECT van_id, day, odometer, ROW_NUMBER() OVER (PARTITION BY van_id ORDER BY day DESC) AS rn
             FROM fleet_mileage
           ) fm
           WHERE fm.rn <= 12
           ORDER BY fm.van_id, fm.day DESC`,
        )
      : c.env.DB.prepare(
          `SELECT fm.van_id, fm.day, fm.odometer
           FROM (
             SELECT m.van_id, m.day, m.odometer, ROW_NUMBER() OVER (PARTITION BY m.van_id ORDER BY m.day DESC) AS rn
             FROM fleet_mileage m
             JOIN fleet f ON f.id = m.van_id
             WHERE f.station = ?
           ) fm
           WHERE fm.rn <= 12
           ORDER BY fm.van_id, fm.day DESC`,
        ).bind(user.station),
    user.isAdmin
      ? c.env.DB.prepare(
          `SELECT fr.van_id, fr.day, fr.kind, fr.odometer, fr.notes
           FROM (
             SELECT van_id, day, kind, odometer, notes, ROW_NUMBER() OVER (PARTITION BY van_id ORDER BY day DESC, id DESC) AS rn
             FROM fleet_repairs
           ) fr
           WHERE fr.rn <= 10
           ORDER BY fr.van_id, fr.day DESC`,
        )
      : c.env.DB.prepare(
          `SELECT fr.van_id, fr.day, fr.kind, fr.odometer, fr.notes
           FROM (
             SELECT r.van_id, r.day, r.kind, r.odometer, r.notes, ROW_NUMBER() OVER (PARTITION BY r.van_id ORDER BY r.day DESC, r.id DESC) AS rn
             FROM fleet_repairs r
             JOIN fleet f ON f.id = r.van_id
             WHERE f.station = ?
           ) fr
           WHERE fr.rn <= 10
           ORDER BY fr.van_id, fr.day DESC`,
        ).bind(user.station),
    user.isAdmin
      ? c.env.DB.prepare(
          `SELECT fo.van_id, fo.odometer
           FROM (
             SELECT van_id, odometer, ROW_NUMBER() OVER (PARTITION BY van_id ORDER BY day DESC, id DESC) AS rn
             FROM fleet_repairs
             WHERE kind = 'Oil change'
           ) fo
           WHERE fo.rn = 1`,
        )
      : c.env.DB.prepare(
          `SELECT fo.van_id, fo.odometer
           FROM (
             SELECT r.van_id, r.odometer, ROW_NUMBER() OVER (PARTITION BY r.van_id ORDER BY r.day DESC, r.id DESC) AS rn
             FROM fleet_repairs r
             JOIN fleet f ON f.id = r.van_id
             WHERE r.kind = 'Oil change' AND f.station = ?
           ) fo
           WHERE fo.rn = 1`,
        ).bind(user.station),
  ]);

  const vans = vansRes.results as FleetRow[];
  const ownedVans = ownedVansRes.results as OwnedVanRow[];
  const eligibleDrivers = eligibleDriversRes.results as {
    id: number;
    name: string;
    driver_code: string;
    station: Station;
    van_name: string | null;
  }[];
  const mileageAllRows = mileageAllRes.results as (MileageRow & { van_id: number })[];
  const repairsAllRows = repairsAllRes.results as (RepairRow & { van_id: number })[];
  const lastOilRows = lastOilRes.results as { van_id: number; odometer: number }[];
  const lastOilByVan = new Map(lastOilRows.map((r) => [r.van_id, r.odometer]));

  const mileageByVan = new Map<number, MileageRow[]>();
  for (const m of mileageAllRows) {
    let list = mileageByVan.get(m.van_id);
    if (!list) {
      list = [];
      mileageByVan.set(m.van_id, list);
    }
    list.push({ day: m.day, odometer: m.odometer });
  }

  const repairsByVan = new Map<number, RepairRow[]>();
  for (const r of repairsAllRows) {
    let list = repairsByVan.get(r.van_id);
    if (!list) {
      list = [];
      repairsByVan.set(r.van_id, list);
    }
    list.push({ day: r.day, kind: r.kind, odometer: r.odometer, notes: r.notes });
  }

  const isSunday = weekdayIndex(today) === 6;
  const vanDetails = vans.map((v) => {
    const mileage = mileageByVan.get(v.id) ?? [];
    const repairs = repairsByVan.get(v.id) ?? [];
    const latestMileage = mileage[0] ?? null;
    const baseline = lastOilByVan.get(v.id) ?? v.oil_change_km;
    const distance =
      latestMileage && baseline !== null && baseline !== undefined ? latestMileage.odometer - baseline : null;
    const missingSunday =
      v.active === 1 && v.ownership === 'Company' && isSunday && !mileage.some((m) => m.day === today);

    return {
      van: v,
      mileage,
      repairs,
      latestMileage,
      distance,
      missingSunday,
    };
  });

  const error = c.req.query('error');
  const success = c.req.query('success');
  const statusFilter = c.req.query('show') ?? 'all';
  const activeCount = vanDetails.filter((item) => item.van.active === 1).length;
  const inactiveCount = vanDetails.length - activeCount;
  const visibleVans =
    statusFilter === 'active'
      ? vanDetails.filter((item) => item.van.active === 1)
      : statusFilter === 'inactive'
        ? vanDetails.filter((item) => item.van.active === 0)
        : vanDetails;
  const companyVans = visibleVans.filter((item) => item.van.ownership === 'Company');
  const rentalVans = visibleVans.filter((item) => item.van.ownership === 'Rental');
  const rentalReminders = vanDetails
    .map((item) => ({ van: item.van, badge: rentalEndBadge(item.van, today) }))
    .filter((entry): entry is { van: FleetRow; badge: NonNullable<ReturnType<typeof rentalEndBadge>> } =>
      Boolean(entry.badge?.urgent),
    );
  const visibleOwnedVans =
    statusFilter === 'active'
      ? ownedVans.filter((d) => d.status !== 'Inactive')
      : statusFilter === 'inactive'
        ? ownedVans.filter((d) => d.status === 'Inactive')
        : ownedVans;

  const renderFleetVanDetail = (
    { van: v, mileage, repairs, latestMileage, distance, missingSunday }: (typeof vanDetails)[number],
    sectionKey: 'company' | 'rental',
    isFirst: boolean,
  ) => {
    const rBadge = rentalEndBadge(v, today);
    return (
      <section
        id={`van-${v.id}`}
        data-fleet-detail={sectionKey}
        data-fleet-value={`van-${v.id}`}
        class={`mt-5 border-t border-slate-200 pt-5 ${isFirst ? '' : 'hidden'}`}
      >
        <div class="flex flex-wrap items-start justify-between gap-3">
          <div>
            <div class="flex flex-wrap items-center gap-2">
              <h3 class="text-lg font-bold text-slate-900">{v.name}</h3>
              <Badge text={v.station} tone="purple" />
              <Badge text={v.ownership} tone={v.ownership === 'Company' ? 'blue' : 'slate'} />
              <Badge text={v.vehicle_type} tone="slate" />
              {v.active === 0 && <Badge text="Inactive" tone="red" />}
            </div>
            <p class="mt-1 text-sm text-slate-600">
              {v.year} {v.make} {v.model} · Plate <span class="font-mono font-semibold">{v.plate}</span>
            </p>
          </div>
        {v.registration_r2_key && (
          <div class="flex flex-wrap gap-2">
            <a
              href={`/fleet/${v.id}/registration?preview=1`}
              target="_blank"
              rel="noopener"
              data-heic-open={v.registration_format === 'heic' ? '1' : undefined}
              class="inline-flex h-9 items-center rounded-lg border border-brand-200 bg-brand-50 px-3 text-xs font-semibold text-brand-700 hover:bg-brand-100"
            >
              Open Image
            </a>
            <a
              href={`/fleet/${v.id}/registration`}
              class="inline-flex h-9 items-center rounded-lg border border-slate-300 bg-white px-3 text-xs font-semibold text-slate-700 hover:bg-slate-50"
            >
              Download Registration
            </a>
          </div>
        )}
      </div>

      {v.registration_r2_key && (
        <details class="mt-3 rounded-lg border border-slate-200 bg-slate-50/60 p-3 text-sm">
          <summary class="cursor-pointer font-semibold text-slate-900">View Registration Image &amp; Vehicle Summary</summary>
          <div class="mt-3 flex flex-col gap-4 md:flex-row md:items-start">
            <div class="shrink-0">
              {v.registration_format === 'heic' ? (
                <>
                  <a href={`/fleet/${v.id}/registration?preview=1`} target="_blank" rel="noopener" data-heic-open="1" class="block">
                    <img
                      loading="lazy"
                      decoding="async"
                      data-heic-preview
                      alt={`${v.name} registration`}
                      src={`/fleet/${v.id}/registration?preview=1`}
                      class="max-h-72 w-full max-w-md rounded-xl border border-slate-200 bg-slate-100 object-contain"
                    />
                  </a>
                  <p data-heic-fallback class="hidden rounded-lg border border-slate-200 bg-white p-3 text-xs text-slate-500">
                    Converting HEIC preview to JPEG...
                  </p>
                </>
              ) : (
                <a href={`/fleet/${v.id}/registration?preview=1`} target="_blank" rel="noopener" class="block">
                  <img
                    loading="lazy"
                    decoding="async"
                    alt={`${v.name} registration`}
                    src={`/fleet/${v.id}/registration?preview=1`}
                    class="max-h-72 w-full max-w-md rounded-xl border border-slate-200 bg-slate-100 object-contain"
                  />
                </a>
              )}
            </div>
            <dl class="grid flex-1 grid-cols-2 gap-3 text-xs sm:grid-cols-3">
              <div>
                <dt class="font-semibold uppercase tracking-wide text-slate-500">Vehicle</dt>
                <dd class="mt-0.5 text-sm font-semibold text-slate-900">{v.year} {v.make} {v.model}</dd>
              </div>
              <div>
                <dt class="font-semibold uppercase tracking-wide text-slate-500">Plate</dt>
                <dd class="mt-0.5 font-mono text-sm font-semibold text-slate-900">{v.plate}</dd>
              </div>
              <div>
                <dt class="font-semibold uppercase tracking-wide text-slate-500">Station</dt>
                <dd class="mt-0.5 text-sm font-semibold text-slate-900">{v.station}</dd>
              </div>
              <div>
                <dt class="font-semibold uppercase tracking-wide text-slate-500">Ownership</dt>
                <dd class="mt-0.5 text-sm text-slate-800">{v.ownership}</dd>
              </div>
              <div>
                <dt class="font-semibold uppercase tracking-wide text-slate-500">Type</dt>
                <dd class="mt-0.5 text-sm text-slate-800">{v.vehicle_type}</dd>
              </div>
              {v.oil_change_km !== null && (
                <div>
                  <dt class="font-semibold uppercase tracking-wide text-slate-500">Oil Baseline</dt>
                  <dd class="mt-0.5 text-sm text-slate-800">{v.oil_change_km.toLocaleString('en-CA')} km</dd>
                </div>
              )}
            </dl>
          </div>
        </details>
      )}

      {v.ownership === 'Company' && (
        <div class="mt-3 flex flex-wrap items-center gap-3">
          {missingSunday && (
            <Badge text="Sunday mileage missing today" tone="amber" />
          )}
          {distance === null ? (
            <Badge text="Set last oil-change km to enable 6,000 km warning" tone="amber" />
          ) : distance >= 6000 ? (
            <Badge text={`Oil change due · ${distance.toLocaleString('en-CA')} km since last change`} tone="red" />
          ) : (
            <Badge text={`${Math.max(0, 6000 - distance).toLocaleString('en-CA')} km until oil change`} tone="green" />
          )}
          {latestMileage && (
            <span class="text-xs text-slate-600">
              Last Sunday reading: <strong>{latestMileage.day}</strong> ({latestMileage.odometer.toLocaleString('en-CA')} km)
            </span>
          )}
        </div>
      )}

      {v.ownership === 'Rental' && (
        <div class="mt-3 space-y-3">
          {rBadge && (
            <div class="flex flex-wrap items-center gap-2">
              <Badge text={rBadge.text} tone={rBadge.tone} />
              <a
                href={`#edit-van-${v.id}`}
                class="inline-flex items-center rounded-md border border-brand-200 bg-brand-50 px-2.5 py-0.5 text-xs font-semibold text-brand-700 hover:bg-brand-100"
              >
                Modify Rental →
              </a>
            </div>
          )}
          <dl class="grid grid-cols-2 gap-3 rounded-lg border border-slate-200 bg-slate-50/60 p-3 text-xs sm:grid-cols-4">
            <div>
              <dt class="font-semibold uppercase tracking-wide text-slate-500">Rental Start Date</dt>
              <dd class="mt-0.5 text-sm font-semibold text-slate-900">{v.rental_start_date || '—'}</dd>
            </div>
            <div>
              <dt class="font-semibold uppercase tracking-wide text-slate-500">Rental End Date</dt>
              <dd class="mt-0.5 text-sm font-semibold text-slate-900">{v.rental_end_date || '—'}</dd>
            </div>
            <div>
              <dt class="font-semibold uppercase tracking-wide text-slate-500">Total Rented Days</dt>
              <dd class="mt-0.5 text-sm font-semibold text-slate-900">
                {v.rental_days !== null ? `${v.rental_days} day${v.rental_days === 1 ? '' : 's'}` : '—'}
              </dd>
            </div>
            <div>
              <dt class="font-semibold uppercase tracking-wide text-slate-500">Total Rental Cost</dt>
              <dd class="mt-0.5 text-sm font-semibold text-slate-900">
                {v.rental_cost_cents !== null ? formatMoney(v.rental_cost_cents) : '—'}
                {v.rental_cost_cents !== null && v.rental_days && v.rental_days > 0 ? (
                  <span class="ml-1.5 text-xs font-normal text-slate-500">
                    ({formatMoney(Math.round(v.rental_cost_cents / v.rental_days))}/day)
                  </span>
                ) : null}
              </dd>
            </div>
          </dl>
        </div>
      )}

      <div class="mt-4 space-y-2 border-t border-slate-200 pt-3 text-sm">
        {v.ownership === 'Company' && (
          <details class="rounded-lg border border-slate-200 bg-slate-50/60 p-3">
            <summary class="cursor-pointer font-semibold text-slate-900">Enter Sunday Mileage</summary>
            <form method="post" action={`/fleet/${v.id}/mileage`} class="mt-3 flex flex-wrap items-end gap-3">
              <Field label="Sunday Date" required>
                <input name="day" type="date" required value={defaultSunday} />
              </Field>
              <Field label="Odometer (km)" required>
                <input name="odometer" type="number" min={0} max={9999999} required />
              </Field>
              <PrimaryButton label="Save Mileage" />
            </form>
          </details>
        )}

        <details class="rounded-lg border border-slate-200 bg-slate-50/60 p-3">
          <summary class="cursor-pointer font-semibold text-slate-900">Log Repair or Service</summary>
          <form method="post" action={`/fleet/${v.id}/repair`} class="mt-3 grid items-start gap-4 sm:grid-cols-3">
            <Field label="Date" required>
              <input name="day" type="date" required value={today} />
            </Field>
            <Field label="Service / Repair Type" required>
              <select name="kind">
                {REPAIR_TYPES.map((rt) => (
                  <option value={rt}>{rt}</option>
                ))}
              </select>
            </Field>
            <Field label="Odometer (km)" required>
              <input name="odometer" type="number" min={0} max={9999999} required />
            </Field>
            <Field label="Notes" className="sm:col-span-3">
              <textarea name="notes" rows={2} maxlength={500} />
            </Field>
            <div class="sm:col-span-3">
              <PrimaryButton label="Save Repair" />
            </div>
          </form>
        </details>

        <details data-van-edit={`van-${v.id}`} class="rounded-lg border border-slate-200 bg-slate-50/60 p-3">
          <summary class="cursor-pointer font-semibold text-slate-900">Edit Vehicle Details</summary>
          <form method="post" action={`/fleet/${v.id}`} enctype="multipart/form-data" data-fleet-ownership-form class="mt-3 grid items-start gap-4 sm:grid-cols-2 lg:grid-cols-4">
            <Field label="Van Name" required>
              <input name="name" type="text" required maxlength={120} value={v.name} />
            </Field>
            <Field label="Station" required>
              <select name="station">
                {(user.isAdmin ? STATIONS : [user.station!]).map((s) => (
                  <option value={s} selected={v.station === s}>{s}</option>
                ))}
              </select>
            </Field>
            <Field label="Ownership" required>
              <select name="ownership">
                <option value="Company" selected={v.ownership === 'Company'}>Company</option>
                <option value="Rental" selected={v.ownership === 'Rental'}>Rental</option>
              </select>
            </Field>
            <Field label="Vehicle Type" required>
              <select name="vehicle_type">
                {VEHICLE_TYPES.map((vt) => (
                  <option value={vt} selected={v.vehicle_type === vt}>{vt}</option>
                ))}
              </select>
            </Field>
            <Field label="Year" required>
              <input name="year" type="number" min={1900} max={2100} required value={String(v.year)} />
            </Field>
            <Field label="Make" required>
              <input name="make" type="text" required maxlength={60} value={v.make} />
            </Field>
            <Field label="Model" required>
              <input name="model" type="text" required maxlength={60} value={v.model} />
            </Field>
            <Field label="Plate" required>
              <input name="plate" type="text" required maxlength={15} value={v.plate} />
            </Field>
            <div data-company-only class={v.ownership === 'Company' ? '' : 'hidden'}>
              <Field label="Last Oil Change (km)">
                <input name="oil_change_km" type="number" min={0} max={9999999} value={v.oil_change_km !== null ? String(v.oil_change_km) : ''} />
              </Field>
            </div>
            <div
              data-rental-only
              class={`grid gap-4 sm:col-span-2 sm:grid-cols-2 lg:col-span-4 lg:grid-cols-4 ${v.ownership === 'Rental' ? '' : 'hidden'}`}
            >
              <Field label="Rental Start Date" required>
                <input
                  name="rental_start_date"
                  type="date"
                  data-rental-start
                  data-rental-required="1"
                  required={v.ownership === 'Rental'}
                  value={v.rental_start_date ?? ''}
                />
              </Field>
              <Field label="Rental End Date" required>
                <input
                  name="rental_end_date"
                  type="date"
                  data-rental-end
                  data-rental-required="1"
                  required={v.ownership === 'Rental'}
                  value={v.rental_end_date ?? ''}
                />
              </Field>
              <Field label="Total Rented Days" required hint="Auto-calculated from dates">
                <input
                  name="rental_days"
                  type="number"
                  min={1}
                  max={3650}
                  data-rental-days
                  data-rental-required="1"
                  required={v.ownership === 'Rental'}
                  value={v.rental_days !== null ? String(v.rental_days) : ''}
                />
              </Field>
              <Field label="Total Cost of Rental ($)" required>
                <input
                  name="rental_cost"
                  type="number"
                  step="0.01"
                  min="0"
                  max="9999999"
                  data-rental-required="1"
                  required={v.ownership === 'Rental'}
                  value={v.rental_cost_cents !== null ? centsToDollars(v.rental_cost_cents) : ''}
                  placeholder="e.g. 1250.00"
                />
              </Field>
            </div>
            <Field label="Status">
              <select name="active">
                <option value="1" selected={v.active === 1}>Active</option>
                <option value="0" selected={v.active === 0}>Inactive (Hidden from dispatch)</option>
              </select>
            </Field>
            <Field label="Replace Registration Photo" className="sm:col-span-2 lg:col-span-2">
              <input name="registration" type="file" accept="image/jpeg,image/png,image/heic,image/heif,.heic,.heif" />
            </Field>
            <div class="flex justify-end border-t border-slate-100 pt-3 sm:col-span-2 lg:col-span-4">
              <PrimaryButton label="Save Changes" className="w-full sm:w-auto" />
            </div>
          </form>
        </details>

        {mileage.length > 0 && (
          <details class="rounded-lg border border-slate-200 bg-slate-50/60 p-3">
            <summary class="cursor-pointer font-semibold text-slate-900">Recent Sunday Mileage ({mileage.length})</summary>
            <div class="mt-3">
              <DataTable
                headers={['Sunday', 'Odometer (km)']}
                rows={mileage.map((m) => [m.day, m.odometer.toLocaleString('en-CA')])}
              />
            </div>
          </details>
        )}

        {repairs.length > 0 && (
          <details class="rounded-lg border border-slate-200 bg-slate-50/60 p-3">
            <summary class="cursor-pointer font-semibold text-slate-900">Service &amp; Repairs ({repairs.length})</summary>
            <div class="mt-3">
              <DataTable
                headers={['Date', 'Work', 'Odometer (km)', 'Notes']}
                rows={repairs.map((r) => [r.day, r.kind, r.odometer.toLocaleString('en-CA'), r.notes || '—'])}
              />
            </div>
          </details>
        )}
      </div>
    </section>
    );
  };

  return c.html(
    <Layout
      title="Fleet Management"
      subtitle="Manage Company and Rental vans, Sunday odometer readings, oil-change thresholds, and repair logs."
      user={user}
      activePath="/fleet"
      pendingCount={c.get('pendingCount')}
      sundayMissingVans={c.get('sundayMissingVans')}
    >
      {error && <Alert message={error} tone="error" />}
      {success && <Alert message={success} tone="success" />}

      {rentalReminders.length > 0 && (
        <div
          role="status"
          class="rounded-2xl border border-amber-300 bg-amber-50 p-4 text-sm text-amber-950 shadow-xs"
        >
          <p class="font-bold">Rental End Date Reminder — Remember to modify or renew rental:</p>
          <ul class="mt-2 space-y-1.5">
            {rentalReminders.map(({ van: rv, badge }) => (
              <li class="flex flex-wrap items-center justify-between gap-2">
                <span>
                  <strong>{rv.name}</strong> ({rv.station}) — {badge.text}
                </span>
                <a
                  href={`#edit-van-${rv.id}`}
                  class="inline-flex items-center rounded-lg bg-amber-900 px-3 py-1 text-xs font-semibold text-white hover:bg-amber-800"
                >
                  Modify Rental →
                </a>
              </li>
            ))}
          </ul>
        </div>
      )}

      <details data-add-van-details open={vans.length === 0} class="group rounded-2xl border border-slate-200/90 bg-white shadow-xs">
        <summary class="flex cursor-pointer flex-wrap items-center justify-between gap-2 px-5 py-4 text-base font-bold text-slate-900 hover:bg-slate-50/70">
          <span>Add Company, Rental, or Driver Van</span>
          <span class="text-xs font-semibold text-brand-700 group-open:hidden">+ Add Van</span>
          <span class="hidden text-xs font-semibold text-slate-500 group-open:inline">Hide Form</span>
        </summary>
        <form method="post" action="/fleet" enctype="multipart/form-data" data-fleet-ownership-form class="grid items-start gap-4 border-t border-slate-200 p-5 sm:grid-cols-2 lg:grid-cols-4 sm:p-6">
          <Field label="Ownership" required>
            <select name="ownership">
              <option value="Company">Company</option>
              <option value="Rental">Rental</option>
              <option value="Own">Driver Van (Own)</option>
            </select>
          </Field>
          <div data-driver-van-only class="hidden sm:col-span-2 lg:col-span-3">
            <Field label="Select Driver" required hint="Auto-named from driver initials (e.g. AK01) and tagged to their profile">
              <select name="driver_id" data-driver-van-required="1">
                <option value="">Select driver...</option>
                {eligibleDrivers.map((drv) => (
                  <option value={String(drv.id)}>
                    {drv.name} · {drv.station}
                    {drv.driver_code ? ` (${drv.driver_code})` : ''}
                    {drv.van_name ? ` — current: ${drv.van_name}` : ''}
                  </option>
                ))}
              </select>
            </Field>
          </div>
          <div data-fleet-van-only>
            <Field label="Van Name" required>
              <input name="name" type="text" data-fleet-van-required="1" required maxlength={120} placeholder="e.g. Ottawa Van 1" />
            </Field>
          </div>
          <div data-fleet-van-only>
            <Field label="Station" required>
              <select name="station">
                {(user.isAdmin ? STATIONS : [user.station!]).map((s) => (
                  <option value={s}>{s}</option>
                ))}
              </select>
            </Field>
          </div>
          <div data-fleet-van-only>
            <Field label="Vehicle Type" required>
              <select name="vehicle_type">
                {VEHICLE_TYPES.map((vt) => (
                  <option value={vt}>{vt}</option>
                ))}
              </select>
            </Field>
          </div>
          <Field label="Year" required>
            <input name="year" type="number" min={1900} max={2100} required />
          </Field>
          <Field label="Make" required>
            <input name="make" type="text" required maxlength={60} />
          </Field>
          <Field label="Model" required>
            <input name="model" type="text" required maxlength={60} />
          </Field>
          <Field label="Plate" required>
            <input name="plate" type="text" required maxlength={15} autocapitalize="characters" />
          </Field>
          <div data-company-only>
            <Field label="Last Oil Change (km)" hint="Company vans only">
              <input name="oil_change_km" type="number" min={0} max={9999999} />
            </Field>
          </div>
          <div data-rental-only class="hidden grid gap-4 sm:col-span-2 sm:grid-cols-2 lg:col-span-4 lg:grid-cols-4">
            <Field label="Rental Start Date" required>
              <input name="rental_start_date" type="date" data-rental-start data-rental-required="1" />
            </Field>
            <Field label="Rental End Date" required>
              <input name="rental_end_date" type="date" data-rental-end data-rental-required="1" />
            </Field>
            <Field label="Total Rented Days" required hint="Auto-calculated from dates">
              <input name="rental_days" type="number" min={1} max={3650} data-rental-days data-rental-required="1" />
            </Field>
            <Field label="Total Cost of Rental ($)" required>
              <input name="rental_cost" type="number" step="0.01" min="0" max="9999999" data-rental-required="1" placeholder="e.g. 1250.00" />
            </Field>
          </div>
          <Field
            label="Registration Photo"
            hint="Required for Company/Rental; optional for Driver Van (upload now or later)"
            className="sm:col-span-2 lg:col-span-3"
          >
            <input name="registration" type="file" data-fleet-van-required="1" accept="image/jpeg,image/png,image/heic,image/heif,.heic,.heif" required />
          </Field>
          <div class="flex justify-end border-t border-slate-100 pt-3 sm:col-span-2 lg:col-span-4">
            <PrimaryButton label="Add Van" className="w-full sm:w-auto" />
          </div>
        </form>
      </details>

      {(vans.length > 0 || ownedVans.length > 0) && (
        <Card>
          <div class="flex flex-wrap items-end gap-3">
            <Field label="Find Van or Driver" className="min-w-[220px] flex-1">
              <input
                type="search"
                data-filter-search="fleet"
                placeholder="Van name, plate, make, model, or driver name..."
              />
            </Field>
            {user.isAdmin && (
              <div class="flex flex-col gap-1.5">
                <span class="block text-xs font-semibold uppercase tracking-wide leading-4 text-slate-700">Station</span>
                <div class="flex h-10 items-center gap-1 rounded-lg border border-slate-200 bg-slate-50 p-1">
                  {(['All', ...STATIONS] as const).map((st) => (
                    <button
                      type="button"
                      data-filter-station="fleet"
                      data-station-val={st.toLowerCase()}
                      aria-pressed={st === 'All' ? 'true' : 'false'}
                      class={`inline-flex h-8 items-center rounded-md px-3 text-xs font-semibold whitespace-nowrap transition cursor-pointer ${
                        st === 'All'
                          ? 'bg-brand-600 text-white shadow-xs'
                          : 'text-slate-600 hover:bg-white hover:text-slate-900'
                      }`}
                    >
                      {st === 'All' ? 'All Stations' : st}
                    </button>
                  ))}
                </div>
              </div>
            )}
          </div>
          {inactiveCount > 0 && (
            <div class="mt-3 flex flex-wrap items-center gap-1.5" role="group" aria-label="Filter fleet vans by status">
              {[
                ['all', `All (${vanDetails.length})`],
                ['active', `Active (${activeCount})`],
                ['inactive', `Inactive (${inactiveCount})`],
              ].map(([key, label]) => {
                const active = statusFilter === key;
                return (
                  <a
                    href={key === 'all' ? '/fleet' : `/fleet?show=${key}`}
                    class={`rounded-full border px-3 py-1 text-xs font-semibold transition ${
                      active
                        ? 'border-brand-300 bg-brand-50 text-brand-700'
                        : 'border-slate-200 bg-white text-slate-600 hover:bg-slate-50'
                    }`}
                  >
                    {label}
                  </a>
                );
              })}
            </div>
          )}
          <p class="mt-2.5 text-xs text-slate-500">
            Showing <strong data-filter-count="fleet">{visibleVans.length + visibleOwnedVans.length}</strong> vehicle(s) across fleet &amp; driver-owned vans.
          </p>
        </Card>
      )}

      <div class="space-y-6">
        <Card
          title="Company Owned"
          subtitle="Select a company-owned van to view registration, Sunday mileage readings, oil-change alerts, and repair logs."
        >
          <div data-fleet-section="company">
            <div class="flex flex-wrap items-end justify-between gap-3">
              <Field label={`Select Company Van (${companyVans.length})`} className="min-w-[240px] flex-1 max-w-xl">
                <select data-fleet-picker="company" aria-label="Select Company Owned Van" disabled={companyVans.length === 0}>
                  {companyVans.length === 0 ? (
                    <option value="">No company-owned vans</option>
                  ) : (
                    companyVans.map(({ van: v }, idx) => (
                      <option
                        value={`van-${v.id}`}
                        selected={idx === 0}
                        data-fleet-option="company"
                        data-station={v.station.toLowerCase()}
                        data-search={`${v.name} ${v.station} ${v.ownership} ${v.vehicle_type} ${v.make} ${v.model} ${v.plate}`.toLowerCase()}
                      >
                        {v.name} · {v.station} · {v.vehicle_type} · {v.plate}
                        {v.active === 0 ? ' (Inactive)' : ''}
                      </option>
                    ))
                  )}
                </select>
              </Field>
              <span class="text-xs font-medium text-slate-500">
                <strong data-fleet-section-count="company">{companyVans.length}</strong> van(s)
              </span>
            </div>

            {companyVans.length === 0 ? (
              <p class="mt-4 text-sm text-slate-500">No company-owned vans yet.</p>
            ) : (
              <>
                <p data-fleet-empty="company" class="mt-4 hidden text-sm text-slate-500">
                  No matching company-owned vans.
                </p>
                {companyVans.map((item, idx) => renderFleetVanDetail(item, 'company', idx === 0))}
              </>
            )}
          </div>
        </Card>

        <Card
          title="Rental"
          subtitle="Select a rental van to view registration, repairs, or edit details. Active rental vans also show in Dispatch's Vehicle dropdown when assigning drivers."
        >
          <div data-fleet-section="rental">
            <div class="flex flex-wrap items-end justify-between gap-3">
              <Field label={`Select Rental Van (${rentalVans.length})`} className="min-w-[240px] flex-1 max-w-xl">
                <select data-fleet-picker="rental" aria-label="Select Rental Van" disabled={rentalVans.length === 0}>
                  {rentalVans.length === 0 ? (
                    <option value="">No rental vans</option>
                  ) : (
                    rentalVans.map(({ van: v }, idx) => (
                      <option
                        value={`van-${v.id}`}
                        selected={idx === 0}
                        data-fleet-option="rental"
                        data-station={v.station.toLowerCase()}
                        data-search={`${v.name} ${v.station} ${v.ownership} ${v.vehicle_type} ${v.make} ${v.model} ${v.plate}`.toLowerCase()}
                      >
                        {v.name} · {v.station} · {v.vehicle_type} · {v.plate}
                        {v.active === 0 ? ' (Inactive)' : ''}
                      </option>
                    ))
                  )}
                </select>
              </Field>
              <div class="flex flex-wrap items-center gap-3">
                <span class="text-xs font-medium text-slate-500">
                  <strong data-fleet-section-count="rental">{rentalVans.length}</strong> van(s)
                </span>
                <a
                  href="/dispatch"
                  class="inline-flex h-9 items-center rounded-lg border border-brand-200 bg-brand-50 px-3 text-xs font-semibold text-brand-700 hover:bg-brand-100"
                >
                  Assign to Driver on Dispatch →
                </a>
              </div>
            </div>

            {rentalVans.length === 0 ? (
              <p class="mt-4 text-sm text-slate-500">No rental vans yet.</p>
            ) : (
              <>
                <p data-fleet-empty="rental" class="mt-4 hidden text-sm text-slate-500">
                  No matching rental vans.
                </p>
                {rentalVans.map((item, idx) => renderFleetVanDetail(item, 'rental', idx === 0))}
              </>
            )}
          </div>
        </Card>

        <Card
          title="Driver Owned"
          subtitle="Approved from driver onboarding records (auto-named from driver initials, e.g. AK01). Removed automatically if a driver quits or is deleted."
        >
          <div data-fleet-section="owned">
            <div class="flex flex-wrap items-end justify-between gap-3">
              <Field label={`Select Driver-Owned Van (${visibleOwnedVans.length})`} className="min-w-[240px] flex-1 max-w-xl">
                <select data-fleet-picker="owned" aria-label="Select Driver Owned Van" disabled={visibleOwnedVans.length === 0}>
                  {visibleOwnedVans.length === 0 ? (
                    <option value="">No driver-owned vans</option>
                  ) : (
                    visibleOwnedVans.map((d, idx) => {
                      const vehicleLabel = [d.year, d.make, d.model].filter(Boolean).join(' ') || '—';
                      return (
                        <option
                          value={`owned-${d.driver_id}`}
                          selected={idx === 0}
                          data-fleet-option="owned"
                          data-station={d.station.toLowerCase()}
                          data-search={`${d.van_name ?? ''} own ${d.name} ${d.driver_code} ${d.station} ${vehicleLabel} ${d.plate ?? ''}`.toLowerCase()}
                        >
                          {d.van_name || 'Own Van'} · {d.name} · {d.station} · {d.plate || 'No plate'}
                          {d.status === 'Inactive' ? ' (Inactive)' : ''}
                        </option>
                      );
                    })
                  )}
                </select>
              </Field>
              <span class="text-xs font-medium text-slate-500">
                <strong data-fleet-section-count="owned">{visibleOwnedVans.length}</strong> van(s)
              </span>
            </div>

            {visibleOwnedVans.length === 0 ? (
              <p class="mt-4 text-sm text-slate-500">No approved driver-owned vans yet.</p>
            ) : (
              <>
                <p data-fleet-empty="owned" class="mt-4 hidden text-sm text-slate-500">
                  No matching driver-owned vans.
                </p>
                {visibleOwnedVans.map((d, idx) => {
                  const vehicleLabel = [d.year, d.make, d.model].filter(Boolean).join(' ') || '—';
                  const canPreview = Boolean(d.r2_key && d.format && ['jpg', 'png', 'heic'].includes(d.format));
                  const isHeic = d.format === 'heic';
                  return (
                    <section
                      id={`owned-${d.driver_id}`}
                      data-fleet-detail="owned"
                      data-fleet-value={`owned-${d.driver_id}`}
                      class={`mt-5 border-t border-slate-200 pt-5 ${idx === 0 ? '' : 'hidden'}`}
                    >
                      <div class="flex flex-col gap-5 md:flex-row md:items-start">
                        <div class="shrink-0 md:w-80">
                          {canPreview ? (
                            <>
                              <a
                                href={`/drivers/${d.driver_id}/registration/approved?preview=1`}
                                target="_blank"
                                rel="noopener"
                                data-heic-open={isHeic ? '1' : undefined}
                                class="block overflow-hidden rounded-xl border border-slate-200 bg-white"
                              >
                                <img
                                  loading="lazy"
                                  decoding="async"
                                  data-heic-preview={isHeic ? '1' : undefined}
                                  alt={`${d.name} vehicle registration`}
                                  src={`/drivers/${d.driver_id}/registration/approved?preview=1`}
                                  class="max-h-72 w-full object-contain bg-slate-100"
                                />
                              </a>
                              {isHeic && (
                                <div data-heic-fallback class="hidden rounded-xl border border-slate-200 bg-white p-4 text-xs text-slate-500">
                                  Converting HEIC preview to JPEG...
                                </div>
                              )}
                            </>
                          ) : (
                            <div class="rounded-xl border border-slate-200 bg-white p-4 text-xs text-slate-500">
                              No registration photo uploaded for this vehicle.
                            </div>
                          )}
                        </div>

                        <div class="min-w-0 flex-1 space-y-4">
                          <div class="flex flex-wrap items-center gap-2">
                            <h3 class="font-mono text-lg font-bold text-brand-700">{d.van_name || 'Own Van'}</h3>
                            <Badge text={d.station} tone="purple" />
                            <Badge text="Own" tone="slate" />
                            {d.status === 'Inactive' && <Badge text="Inactive" tone="red" />}
                          </div>
                          <dl class="grid grid-cols-1 gap-3 text-sm sm:grid-cols-2">
                            <div>
                              <dt class="text-xs font-semibold uppercase tracking-wide text-slate-500">Van Name</dt>
                              <dd class="mt-0.5 flex items-center gap-2 font-mono font-bold text-brand-700">
                                <span>{d.van_name || 'Own Van'}</span>
                                <Badge text="Own" tone="slate" />
                              </dd>
                            </div>
                            <div>
                              <dt class="text-xs font-semibold uppercase tracking-wide text-slate-500">Driver</dt>
                              <dd class="mt-0.5 font-semibold text-slate-900">
                                {d.name} {d.driver_code ? <span class="font-mono text-xs text-brand-700">({d.driver_code})</span> : null}
                              </dd>
                            </div>
                            <div>
                              <dt class="text-xs font-semibold uppercase tracking-wide text-slate-500">Station</dt>
                              <dd class="mt-0.5 text-slate-900">{d.station}</dd>
                            </div>
                            <div>
                              <dt class="text-xs font-semibold uppercase tracking-wide text-slate-500">Vehicle</dt>
                              <dd class="mt-0.5 font-semibold text-slate-900">{vehicleLabel}</dd>
                            </div>
                            <div>
                              <dt class="text-xs font-semibold uppercase tracking-wide text-slate-500">Plate</dt>
                              <dd class="mt-0.5 font-mono font-semibold text-slate-900">{d.plate || '—'}</dd>
                            </div>
                            <div>
                              <dt class="text-xs font-semibold uppercase tracking-wide text-slate-500">Phone</dt>
                              <dd class="mt-0.5 text-slate-800">{d.phone || '—'}</dd>
                            </div>
                            <div>
                              <dt class="text-xs font-semibold uppercase tracking-wide text-slate-500">Email</dt>
                              <dd class="mt-0.5 truncate text-slate-800">{d.email || '—'}</dd>
                            </div>
                          </dl>

                          <div class="flex flex-wrap gap-2 pt-1">
                            {canPreview && (
                              <a
                                href={`/drivers/${d.driver_id}/registration/approved?preview=1`}
                                target="_blank"
                                rel="noopener"
                                data-heic-open={isHeic ? '1' : undefined}
                                class="inline-flex h-9 items-center rounded-lg bg-brand-600 px-3.5 text-xs font-semibold text-white hover:bg-brand-700"
                              >
                                Open Full Image
                              </a>
                            )}
                            {d.r2_key && (
                              <a
                                href={`/drivers/${d.driver_id}/registration/approved`}
                                class="inline-flex h-9 items-center rounded-lg border border-slate-300 bg-white px-3.5 text-xs font-semibold text-slate-700 hover:bg-slate-50"
                              >
                                Download Photo
                              </a>
                            )}
                            <a
                              href={`/drivers#driver-${d.driver_id}`}
                              class="inline-flex h-9 items-center rounded-lg border border-brand-200 bg-brand-50 px-3.5 text-xs font-semibold text-brand-700 hover:bg-brand-100"
                            >
                              Open Driver Profile
                            </a>
                          </div>

                          <details class="mt-3 rounded-lg border border-slate-200 bg-slate-50/60 p-3 text-sm">
                            <summary class="cursor-pointer font-semibold text-slate-900">Edit Driver Van / Upload Registration</summary>
                            <form method="post" action="/fleet" enctype="multipart/form-data" class="mt-3 grid items-start gap-4 sm:grid-cols-2 lg:grid-cols-4">
                              <input type="hidden" name="ownership" value="Own" />
                              <input type="hidden" name="driver_id" value={String(d.driver_id)} />
                              <Field label="Year" required>
                                <input name="year" type="number" min={1900} max={2100} required value={d.year ? String(d.year) : ''} />
                              </Field>
                              <Field label="Make" required>
                                <input name="make" type="text" required maxlength={60} value={d.make ?? ''} />
                              </Field>
                              <Field label="Model" required>
                                <input name="model" type="text" required maxlength={60} value={d.model ?? ''} />
                              </Field>
                              <Field label="Plate" required>
                                <input name="plate" type="text" required maxlength={15} value={d.plate ?? ''} />
                              </Field>
                              <Field label="Registration Photo (optional)" className="sm:col-span-2 lg:col-span-4">
                                <input name="registration" type="file" accept="image/jpeg,image/png,image/heic,image/heif,.heic,.heif" />
                              </Field>
                              <div class="flex justify-end border-t border-slate-100 pt-3 sm:col-span-2 lg:col-span-4">
                                <PrimaryButton label="Save Driver Van" className="w-full sm:w-auto" />
                              </div>
                            </form>
                          </details>
                        </div>
                      </div>
                    </section>
                  );
                })}
              </>
            )}
          </div>
        </Card>
      </div>
    </Layout>,
  );
});

async function handleSaveFleet(c: AppContext, id: number | null) {
  const user = c.get('user');
  if (!user) return c.redirect('/login');

  const existing = id
    ? await c.env.DB.prepare('SELECT * FROM fleet WHERE id = ?').bind(id).first<FleetRow>()
    : null;
  if (id && !existing) return c.text('Van unavailable.', 404);
  if (existing && !stationAllowed(user, existing.station)) return c.text('Access restricted to your station.', 403);

  const formData = await c.req.formData();
  const str = (k: string) => String(formData.get(k) ?? '').trim();
  const ownershipRaw = str('ownership');

  // Driver-owned van tagged directly to a driver profile (stored in driver_vehicles as approved own van)
  if (!id && ownershipRaw === 'Own') {
    const driverId = Number(str('driver_id'));
    const make = str('make');
    const model = str('model');
    const yearVal = validYearForVehicle(str('year'));
    const plate = str('plate').toUpperCase();

    if (!Number.isInteger(driverId) || driverId <= 0 || !make || make.length > 60 || !model || model.length > 60 || yearVal === null || !plate || plate.length > 15) {
      return c.redirect('/fleet?error=' + encodeURIComponent('Select a driver and enter valid year, make, model, and plate.'));
    }

    const driver = await c.env.DB.prepare("SELECT id, name, station, status FROM drivers WHERE id = ? AND status != 'Quit'")
      .bind(driverId)
      .first<{ id: number; name: string; station: Station; status: string }>();
    if (!driver || !stationAllowed(user, driver.station)) {
      return c.redirect('/fleet?error=' + encodeURIComponent('Selected driver is unavailable at your station.'));
    }

    let photo: ParsedPhoto | null = null;
    try {
      photo = await readValidatedPhoto(formData.get('registration'));
    } catch (err) {
      return c.redirect('/fleet?error=' + encodeURIComponent(err instanceof Error ? err.message : 'Invalid registration photo.'));
    }

    const prevVehicle = await c.env.DB.prepare(
      "SELECT format, r2_key FROM driver_vehicles WHERE driver_id = ? AND stage = 'approved'",
    )
      .bind(driver.id)
      .first<{ format: string | null; r2_key: string | null }>();

    let nextFormat = prevVehicle?.format ?? null;
    let nextR2Key = prevVehicle?.r2_key ?? null;
    if (photo) {
      nextR2Key = `drivers/${driver.id}/registration-approved-${Date.now()}.${photo.format}`;
      nextFormat = photo.format;
      await sealToR2(c.env.FILES, nextR2Key, photo.bytes, `${driver.id}/registration`, c.env.DATA_KEY);
      if (prevVehicle?.r2_key) {
        await c.env.FILES.delete(prevVehicle.r2_key).catch(() => {});
      }
    }

    await c.env.DB.prepare(
      `INSERT INTO driver_vehicles (driver_id, stage, choice, make, model, year, plate, format, r2_key)
       VALUES (?, 'approved', 'own', ?, ?, ?, ?, ?, ?)
       ON CONFLICT(driver_id, stage) DO UPDATE SET
         choice = 'own',
         make = excluded.make,
         model = excluded.model,
         year = excluded.year,
         plate = excluded.plate,
         format = excluded.format,
         r2_key = excluded.r2_key`,
    )
      .bind(driver.id, make, model, yearVal, plate, nextFormat, nextR2Key)
      .run();

    const vanCode = await syncDriverOwnVanName(c.env.DB, driver.id, driver.name, driver.status);

    await recordAudit({
      db: c.env.DB,
      actorUserId: user.id,
      actorUsername: user.username,
      action: 'driver_own_van_saved',
      targetType: 'driver',
      targetId: driver.id,
      station: driver.station,
      details: { driverName: driver.name, vanName: vanCode, plate, year: yearVal, make, model },
      ip: getClientIp(c),
      dataKey: c.env.DATA_KEY,
    });

    return c.redirect(
      `/fleet?success=${encodeURIComponent(`Driver van${vanCode ? ` (${vanCode})` : ''} saved for ${driver.name}.`)}#owned-${driver.id}`,
    );
  }

  const name = str('name');
  const station = str('station') as Station;
  const ownership = ownershipRaw as 'Company' | 'Rental';
  const vehicleType = str('vehicle_type') as VehicleType;
  const make = str('make');
  const model = str('model');
  const yearVal = validYearForVehicle(str('year'));
  const plate = str('plate').toUpperCase();
  const oilText = str('oil_change_km');
  const rentalStartRaw = str('rental_start_date');
  const rentalEndRaw = str('rental_end_date');
  const rentalDaysRaw = str('rental_days');
  const rentalCostRaw = str('rental_cost');

  if (
    !name ||
    name.length > 120 ||
    !STATIONS.includes(station) ||
    !stationAllowed(user, station) ||
    !['Company', 'Rental'].includes(ownership) ||
    !VEHICLE_TYPES.includes(vehicleType) ||
    !make ||
    make.length > 60 ||
    !model ||
    model.length > 60 ||
    yearVal === null ||
    !plate ||
    plate.length > 15 ||
    (oilText && !/^\d{1,7}$/.test(oilText))
  ) {
    return c.redirect('/fleet?error=' + encodeURIComponent('Check the van name, station, type, ownership, make, model, year, and plate.'));
  }

  let rentalStartDate: string | null = null;
  let rentalEndDate: string | null = null;
  let rentalDays: number | null = null;
  let rentalCostCents: number | null = null;

  if (ownership === 'Rental') {
    const hasAnyRentalInput = Boolean(rentalStartRaw || rentalEndRaw || rentalDaysRaw || rentalCostRaw);
    if (!existing || hasAnyRentalInput) {
      if (!validDay(rentalStartRaw) || !validDay(rentalEndRaw) || rentalEndRaw < rentalStartRaw) {
        return c.redirect(
          '/fleet?error=' +
            encodeURIComponent('Enter valid Rental Start Date and Rental End Date (end date must be on or after start date).'),
        );
      }
      const computedDays = inclusiveDayCount(rentalStartRaw, rentalEndRaw);
      if (rentalDaysRaw) {
        if (!/^\d{1,4}$/.test(rentalDaysRaw) || Number(rentalDaysRaw) < 1 || Number(rentalDaysRaw) > 3650) {
          return c.redirect('/fleet?error=' + encodeURIComponent('Total Rented Days must be between 1 and 3,650.'));
        }
        rentalDays = Number(rentalDaysRaw);
      } else {
        rentalDays = computedDays;
      }
      const parsedCost = parseCents(rentalCostRaw);
      if (parsedCost === null) {
        return c.redirect('/fleet?error=' + encodeURIComponent('Enter a valid Total Cost of Rental (e.g. 1250.00).'));
      }
      rentalStartDate = rentalStartRaw;
      rentalEndDate = rentalEndRaw;
      rentalCostCents = parsedCost;
    }
  }

  let photo: ParsedPhoto | null = null;
  try {
    photo = await readValidatedPhoto(formData.get('registration'));
  } catch (err) {
    return c.redirect('/fleet?error=' + encodeURIComponent(err instanceof Error ? err.message : 'Invalid registration photo.'));
  }

  if (!photo && !existing?.registration_r2_key) {
    return c.redirect('/fleet?error=' + encodeURIComponent('Upload the van registration photo.'));
  }

  if (existing?.ownership === 'Company' && ownership !== 'Company') {
    const hasMileage = await c.env.DB.prepare('SELECT 1 FROM fleet_mileage WHERE van_id = ? LIMIT 1').bind(id).first();
    if (hasMileage) {
      return c.redirect('/fleet?error=' + encodeURIComponent('Keep this van as Company while it has mileage records.'));
    }
  }

  const oilKm = ownership === 'Company' && oilText ? Number(oilText) : null;
  const activeVal = existing ? (str('active') === '0' ? 0 : 1) : 1;
  let vanId = id;

  if (existing && vanId) {
    await c.env.DB.prepare(
      `UPDATE fleet
       SET name = ?, station = ?, ownership = ?, vehicle_type = ?, make = ?, model = ?, year = ?, plate = ?,
           oil_change_km = ?, rental_start_date = ?, rental_end_date = ?, rental_days = ?, rental_cost_cents = ?, active = ?
       WHERE id = ?`,
    )
      .bind(
        name,
        station,
        ownership,
        vehicleType,
        make,
        model,
        yearVal,
        plate,
        oilKm,
        rentalStartDate,
        rentalEndDate,
        rentalDays,
        rentalCostCents,
        activeVal,
        vanId,
      )
      .run();
  } else {
    const res = await c.env.DB.prepare(
      `INSERT INTO fleet
         (name, station, ownership, vehicle_type, make, model, year, plate, oil_change_km,
          rental_start_date, rental_end_date, rental_days, rental_cost_cents, active, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
      .bind(
        name,
        station,
        ownership,
        vehicleType,
        make,
        model,
        yearVal,
        plate,
        oilKm,
        rentalStartDate,
        rentalEndDate,
        rentalDays,
        rentalCostCents,
        1,
        new Date().toISOString(),
      )
      .run();
    vanId = Number(res.meta.last_row_id);
  }

  if (photo && vanId) {
    const r2Key = `fleet/${vanId}/registration-${Date.now()}.${photo.format}`;
    await sealToR2(c.env.FILES, r2Key, photo.bytes, `fleet/${vanId}/registration`, c.env.DATA_KEY);
    if (existing?.registration_r2_key) {
      await c.env.FILES.delete(existing.registration_r2_key).catch(() => {});
    }
    await c.env.DB.prepare('UPDATE fleet SET registration_format = ?, registration_r2_key = ? WHERE id = ?')
      .bind(photo.format, r2Key, vanId)
      .run();
  }

  await recordAudit({
    db: c.env.DB,
    actorUserId: user.id,
    actorUsername: user.username,
    action: existing ? 'fleet_updated' : 'fleet_created',
    targetType: 'fleet',
    targetId: vanId!,
    station,
    details: {
      name,
      plate,
      ownership,
      vehicleType,
      ...(ownership === 'Rental'
        ? { rentalStartDate, rentalEndDate, rentalDays, rentalCostCents }
        : {}),
    },
    ip: getClientIp(c),
    dataKey: c.env.DATA_KEY,
  });

  return c.redirect(`/fleet?success=${encodeURIComponent(existing ? 'Van updated.' : 'Van added.')}#van-${vanId}`);
}

fleetRoutes.post('/fleet', (c) => handleSaveFleet(c, null));
fleetRoutes.post('/fleet/:id', (c) => handleSaveFleet(c, Number(c.req.param('id'))));

fleetRoutes.post('/fleet/:id/mileage', async (c) => {
  const user = c.get('user');
  if (!user) return c.redirect('/login');

  const id = Number(c.req.param('id'));
  const van = await c.env.DB.prepare("SELECT * FROM fleet WHERE id = ? AND ownership = 'Company'")
    .bind(id)
    .first<FleetRow>();
  if (!van) return c.redirect('/fleet?error=' + encodeURIComponent('Company van not found.'));
  if (!stationAllowed(user, van.station)) return c.text('Access restricted to your station.', 403);

  const body = await c.req.parseBody();
  const day = String(body.day ?? '');
  const odoStr = String(body.odometer ?? '');
  const km = Number(odoStr);

  if (!validDay(day) || weekdayIndex(day) !== 6 || day > dayNow() || !/^\d{1,7}$/.test(odoStr)) {
    return c.redirect(`/fleet?error=${encodeURIComponent('Enter a valid Sunday date (not in the future) and odometer reading.')}#van-${id}`);
  }

  const [beforeRes, afterRes] = await c.env.DB.batch([
    c.env.DB.prepare('SELECT odometer FROM fleet_mileage WHERE van_id = ? AND day < ? ORDER BY day DESC LIMIT 1').bind(id, day),
    c.env.DB.prepare('SELECT odometer FROM fleet_mileage WHERE van_id = ? AND day > ? ORDER BY day ASC LIMIT 1').bind(id, day),
  ]);
  const before = beforeRes.results[0] as { odometer: number } | undefined;
  const after = afterRes.results[0] as { odometer: number } | undefined;

  if ((before && km < before.odometer) || (after && km > after.odometer)) {
    return c.redirect(`/fleet?error=${encodeURIComponent('Odometer readings must increase in chronological date order.')}#van-${id}`);
  }

  await c.env.DB.prepare(
    `INSERT INTO fleet_mileage (van_id, day, odometer, recorded_at, recorded_by)
     VALUES (?, ?, ?, ?, ?)
     ON CONFLICT(van_id, day) DO UPDATE SET odometer = excluded.odometer, recorded_at = excluded.recorded_at, recorded_by = excluded.recorded_by`,
  )
    .bind(id, day, km, new Date().toISOString(), user.id)
    .run();

  return c.redirect(`/fleet?success=${encodeURIComponent('Sunday mileage recorded.')}#van-${id}`);
});

fleetRoutes.post('/fleet/:id/repair', async (c) => {
  const user = c.get('user');
  if (!user) return c.redirect('/login');

  const id = Number(c.req.param('id'));
  const van = await c.env.DB.prepare('SELECT * FROM fleet WHERE id = ?').bind(id).first<FleetRow>();
  if (!van) return c.redirect('/fleet?error=' + encodeURIComponent('Van not found.'));
  if (!stationAllowed(user, van.station)) return c.text('Access restricted to your station.', 403);

  const body = await c.req.parseBody();
  const day = String(body.day ?? '');
  const kind = String(body.kind ?? '');
  const odoStr = String(body.odometer ?? '');
  const notes = String(body.notes ?? '').trim();

  if (
    !validDay(day) ||
    day > dayNow() ||
    !REPAIR_TYPES.includes(kind as (typeof REPAIR_TYPES)[number]) ||
    !/^\d{1,7}$/.test(odoStr) ||
    notes.length > 500
  ) {
    return c.redirect(`/fleet?error=${encodeURIComponent('Check repair date, type, odometer, and notes.')}#van-${id}`);
  }

  await c.env.DB.prepare(
    'INSERT INTO fleet_repairs (van_id, day, kind, odometer, notes, recorded_at, recorded_by) VALUES (?, ?, ?, ?, ?, ?, ?)',
  )
    .bind(id, day, kind, Number(odoStr), notes, new Date().toISOString(), user.id)
    .run();

  return c.redirect(`/fleet?success=${encodeURIComponent(`${kind} logged.`) }#van-${id}`);
});

fleetRoutes.get('/fleet/:id/registration', async (c) => {
  const user = c.get('user');
  if (!user) return c.redirect('/login');

  const id = Number(c.req.param('id'));
  const van = await c.env.DB.prepare('SELECT station, registration_format, registration_r2_key FROM fleet WHERE id = ?')
    .bind(id)
    .first<{ station: Station; registration_format: string | null; registration_r2_key: string | null }>();
  if (!van || !stationAllowed(user, van.station)) return c.text('Access restricted to your station.', 403);
  if (!van.registration_r2_key || !van.registration_format) return c.text('Registration photo unavailable.', 404);

  const bytes = await unsealFromR2(c.env.FILES, van.registration_r2_key, `fleet/${id}/registration`, c.env.DATA_KEY);
  if (!bytes) return c.text('Stored registration unavailable.', 404);

  const preview = c.req.query('preview') === '1' && ['jpg', 'png', 'heic'].includes(van.registration_format);
  const previewMime =
    van.registration_format === 'jpg'
      ? 'image/jpeg'
      : van.registration_format === 'png'
        ? 'image/png'
        : 'image/heic';
  return new Response(bytes, {
    headers: {
      'Content-Type': preview ? previewMime : 'application/octet-stream',
      'Content-Disposition': `${preview ? 'inline' : 'attachment'}; filename="registration.${van.registration_format}"`,
      'Content-Length': String(bytes.byteLength),
      ...(preview ? { 'Cache-Control': 'private, max-age=120' } : {}),
    },
  });
});
