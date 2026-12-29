import { Hono } from 'hono';
import {
  REPAIR_TYPES,
  STATIONS,
  VEHICLE_DAILY_RATES_CENTS,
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
  insurance_expiry: string | null;
  safety_expiry: string | null;
  registration_format: string | null;
  registration_r2_key: string | null;
  active: number;
  available: number;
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

export function vehicleExpiryBadge(
  label: 'Insurance' | 'Safety',
  day: string | null | undefined,
  today: string,
): { text: string; shortText: string; tone: 'red' | 'amber' | 'green'; urgent: boolean; daysLeft: number } | null {
  if (!day || !validDay(day)) return null;
  const daysLeft = dayDiff(today, day);
  if (daysLeft < 0) {
    const ago = Math.abs(daysLeft);
    return {
      text: `${label} expired ${ago} day${ago === 1 ? '' : 's'} ago (${day})`,
      shortText: `${label} expired`,
      tone: 'red',
      urgent: true,
      daysLeft,
    };
  }
  if (daysLeft === 0) {
    return {
      text: `${label} expires today (${day})`,
      shortText: `${label} due today`,
      tone: 'red',
      urgent: true,
      daysLeft,
    };
  }
  if (daysLeft <= 30) {
    return {
      text: `${label} expires in ${daysLeft} day${daysLeft === 1 ? '' : 's'} (${day})`,
      shortText: `${label} ${daysLeft}d`,
      tone: 'amber',
      urgent: true,
      daysLeft,
    };
  }
  return {
    text: `${label} valid until ${day}`,
    shortText: `${label} ${day}`,
    tone: 'green',
    urgent: false,
    daysLeft,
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

interface RentalUsageRow {
  van_id: number;
  route_count: number;
  dispatched_days: number;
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
  vehicle_type: VehicleType;
  make: string | null;
  model: string | null;
  year: number | null;
  plate: string | null;
  insurance_expiry: string | null;
  safety_expiry: string | null;
  format: string | null;
  r2_key: string | null;
}

fleetRoutes.get('/fleet', async (c) => {
  const user = c.get('user');
  if (!user) return c.redirect('/login');

  const today = dayNow();
  const tomorrow = offsetDay(today, 1);
  const defaultSunday = weekdayIndex(today) === 6 ? today : offsetDay(weekStart(today), -1);

  const [
    vansRes,
    ownedVansRes,
    eligibleDriversRes,
    mileageAllRes,
    repairsAllRes,
    lastOilRes,
    rentalUsageRes,
    driverAvailRes,
    vanOverridesRes,
  ] = await c.env.DB.batch([
    user.isAdmin
      ? c.env.DB.prepare('SELECT * FROM fleet ORDER BY station, name')
      : c.env.DB.prepare('SELECT * FROM fleet WHERE station = ? ORDER BY name').bind(user.station),
    user.isAdmin
      ? c.env.DB.prepare(
          `SELECT d.id AS driver_id, d.name, d.driver_code, d.phone, d.email, d.station, d.status,
                  dv.van_name, COALESCE(dv.vehicle_type, 'Mini') AS vehicle_type, dv.make, dv.model, dv.year, dv.plate, dv.insurance_expiry, dv.safety_expiry, dv.format, dv.r2_key
           FROM driver_vehicles dv
           JOIN drivers d ON d.id = dv.driver_id
           WHERE dv.stage = 'approved' AND dv.choice = 'own' AND d.status != 'Quit'
           ORDER BY d.station, COALESCE(dv.van_name, d.name), d.name`,
        )
      : c.env.DB.prepare(
          `SELECT d.id AS driver_id, d.name, d.driver_code, d.phone, d.email, d.station, d.status,
                  dv.van_name, COALESCE(dv.vehicle_type, 'Mini') AS vehicle_type, dv.make, dv.model, dv.year, dv.plate, dv.insurance_expiry, dv.safety_expiry, dv.format, dv.r2_key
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
    user.isAdmin
      ? c.env.DB.prepare(
          `SELECT f.id AS van_id,
                  COUNT(u.day) AS route_count,
                  COUNT(DISTINCT u.day) AS dispatched_days
           FROM fleet f
           JOIN (
             SELECT van_id, day FROM routes WHERE van_id IS NOT NULL
             UNION ALL
             SELECT recipient_van_id AS van_id, day FROM route_events WHERE kind = 'Split' AND recipient_van_id IS NOT NULL
           ) u ON u.van_id = f.id
           WHERE f.ownership = 'Rental'
           GROUP BY f.id`,
        )
      : c.env.DB.prepare(
          `SELECT f.id AS van_id,
                  COUNT(u.day) AS route_count,
                  COUNT(DISTINCT u.day) AS dispatched_days
           FROM fleet f
           JOIN (
             SELECT van_id, day FROM routes WHERE van_id IS NOT NULL
             UNION ALL
             SELECT recipient_van_id AS van_id, day FROM route_events WHERE kind = 'Split' AND recipient_van_id IS NOT NULL
           ) u ON u.van_id = f.id
           WHERE f.ownership = 'Rental' AND f.station = ?
           GROUP BY f.id`,
        ).bind(user.station),
    c.env.DB.prepare(
      `SELECT driver_id, day
       FROM availability
       WHERE day IN (?, ?) AND status = 'Available'`,
    ).bind(today, tomorrow),
    c.env.DB.prepare(
      `SELECT driver_id, day, status
       FROM driver_van_overrides
       WHERE day IN (?, ?)`,
    ).bind(today, tomorrow),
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
  const rentalUsageRows = rentalUsageRes.results as RentalUsageRow[];
  const driverAvailSet = new Set(
    (driverAvailRes.results as { driver_id: number; day: string }[]).map((r) => `${r.driver_id}:${r.day}`),
  );
  const vanOverrideMap = new Map(
    (vanOverridesRes.results as { driver_id: number; day: string; status: 'Available' | 'Unavailable' }[]).map((r) => [
      `${r.driver_id}:${r.day}`,
      r.status,
    ]),
  );
  const lastOilByVan = new Map(lastOilRows.map((r) => [r.van_id, r.odometer]));
  const rentalUsageByVan = new Map(
    rentalUsageRows.map((r) => [
      r.van_id,
      { routeCount: Number(r.route_count), dispatchedDays: Number(r.dispatched_days) },
    ]),
  );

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
    const insBadge = vehicleExpiryBadge('Insurance', v.insurance_expiry, today);
    const safetyBadge = vehicleExpiryBadge('Safety', v.safety_expiry, today);
    const missingReasons: string[] = [];
    if (!v.registration_r2_key) missingReasons.push('Missing registration');
    if (!v.insurance_expiry) missingReasons.push('Missing insurance expiry');
    else if (insBadge && insBadge.daysLeft <= 0) missingReasons.push('Insurance expired');
    if (!v.safety_expiry) missingReasons.push('Missing safety expiry');
    else if (safetyBadge && safetyBadge.daysLeft <= 0) missingReasons.push('Safety expired');
    if (v.ownership === 'Rental') {
      if (!v.rental_start_date) missingReasons.push('Missing rental start');
      if (!v.rental_end_date) missingReasons.push('Missing rental end');
      if (v.rental_days === null || v.rental_days <= 0) missingReasons.push('Missing rental days');
      if (v.rental_cost_cents === null || v.rental_cost_cents <= 0) missingReasons.push('Missing rental cost');
    }
    const isRed = v.active !== 1 || Number(v.available ?? 1) !== 1 || missingReasons.length > 0;

    return {
      van: v,
      mileage,
      repairs,
      latestMileage,
      distance,
      missingSunday,
      insBadge,
      safetyBadge,
      rentalUsage: rentalUsageByVan.get(v.id) ?? { routeCount: 0, dispatchedDays: 0 },
      missingReasons,
      isRed,
    };
  });

  const ownedStateByDriver = new Map<
    number,
    {
      availToday: boolean;
      availTomorrow: boolean;
      overrideToday: 'Available' | 'Unavailable' | null;
      overrideTomorrow: 'Available' | 'Unavailable' | null;
      driverAvailToday: boolean;
      driverAvailTomorrow: boolean;
      missingReasons: string[];
      isRed: boolean;
      insBadge: ReturnType<typeof vehicleExpiryBadge>;
      safetyBadge: ReturnType<typeof vehicleExpiryBadge>;
    }
  >();
  for (const d of ownedVans) {
    const insBadge = vehicleExpiryBadge('Insurance', d.insurance_expiry, today);
    const safetyBadge = vehicleExpiryBadge('Safety', d.safety_expiry, today);
    const driverAvailToday = driverAvailSet.has(`${d.driver_id}:${today}`);
    const driverAvailTomorrow = driverAvailSet.has(`${d.driver_id}:${tomorrow}`);
    const overrideToday = vanOverrideMap.get(`${d.driver_id}:${today}`) ?? null;
    const overrideTomorrow = vanOverrideMap.get(`${d.driver_id}:${tomorrow}`) ?? null;
    const availToday =
      d.status === 'Active' && (overrideToday ? overrideToday === 'Available' : driverAvailToday);
    const availTomorrow =
      d.status === 'Active' && (overrideTomorrow ? overrideTomorrow === 'Available' : driverAvailTomorrow);
    const missingReasons: string[] = [];
    if (!d.make || !d.model || !d.year || !d.plate) missingReasons.push('Missing vehicle details');
    if (!d.r2_key) missingReasons.push('Missing registration');
    if (!d.insurance_expiry) missingReasons.push('Missing insurance expiry');
    else if (insBadge && insBadge.daysLeft <= 0) missingReasons.push('Insurance expired');
    if (!d.safety_expiry) missingReasons.push('Missing safety expiry');
    else if (safetyBadge && safetyBadge.daysLeft <= 0) missingReasons.push('Safety expired');
    const isRed = d.status === 'Inactive' || !availToday || missingReasons.length > 0;
    ownedStateByDriver.set(d.driver_id, {
      availToday,
      availTomorrow,
      overrideToday,
      overrideTomorrow,
      driverAvailToday,
      driverAvailTomorrow,
      missingReasons,
      isRed,
      insBadge,
      safetyBadge,
    });
  }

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
  const companyOilDueCount = companyVans.filter((x) => x.distance !== null && x.distance >= 6000).length;
  const companySundayMissingCount = companyVans.filter((x) => x.missingSunday).length;
  const activeCompanyVans = vanDetails
    .filter((item) => item.van.ownership === 'Company' && item.van.active === 1)
    .sort((a, b) => Number(b.missingSunday) - Number(a.missingSunday) || a.van.name.localeCompare(b.van.name));
  const rentalUrgentCount = rentalVans.filter((x) => Boolean(rentalEndBadge(x.van, today)?.urgent)).length;
  const rentalReminders = vanDetails
    .map((item) => ({ van: item.van, badge: rentalEndBadge(item.van, today) }))
    .filter((entry): entry is { van: FleetRow; badge: NonNullable<ReturnType<typeof rentalEndBadge>> } =>
      Boolean(entry.badge?.urgent),
    );
  const expiryReminders: {
    selectValue: string;
    label: string;
    station: Station;
    badges: NonNullable<ReturnType<typeof vehicleExpiryBadge>>[];
    hasExpired: boolean;
  }[] = [];
  for (const item of vanDetails) {
    if (item.van.active !== 1) continue;
    const badges = [item.insBadge, item.safetyBadge].filter(
      (b): b is NonNullable<ReturnType<typeof vehicleExpiryBadge>> => Boolean(b?.urgent),
    );
    if (badges.length > 0) {
      expiryReminders.push({
        selectValue: `van-${item.van.id}`,
        label: item.van.name,
        station: item.van.station,
        badges,
        hasExpired: badges.some((b) => b.daysLeft <= 0),
      });
    }
  }
  for (const d of ownedVans) {
    if (d.status === 'Inactive') continue;
    const insBadge = vehicleExpiryBadge('Insurance', d.insurance_expiry, today);
    const safetyBadge = vehicleExpiryBadge('Safety', d.safety_expiry, today);
    const badges = [insBadge, safetyBadge].filter(
      (b): b is NonNullable<ReturnType<typeof vehicleExpiryBadge>> => Boolean(b?.urgent),
    );
    if (badges.length > 0) {
      expiryReminders.push({
        selectValue: `owned-${d.driver_id}`,
        label: `${d.van_name || 'Own Van'} (${d.name})`,
        station: d.station,
        badges,
        hasExpired: badges.some((b) => b.daysLeft <= 0),
      });
    }
  }
  const visibleOwnedVans =
    statusFilter === 'active'
      ? ownedVans.filter((d) => d.status !== 'Inactive')
      : statusFilter === 'inactive'
        ? ownedVans.filter((d) => d.status === 'Inactive')
        : ownedVans;

  const renderFleetVanDetail = (
    {
      van: v,
      mileage,
      repairs,
      latestMileage,
      distance,
      missingSunday,
      insBadge,
      safetyBadge,
      rentalUsage,
      missingReasons,
      isRed,
    }: (typeof vanDetails)[number],
    sectionKey: 'company' | 'rental',
  ) => {
    const rBadge = rentalEndBadge(v, today);
    const hasRentalCostData = v.rental_days !== null && v.rental_days > 0 && v.rental_cost_cents !== null;
    const rentalDailyRateCents = hasRentalCostData
      ? Math.round(v.rental_cost_cents! / v.rental_days!)
      : null;
    const dailyRateCents = VEHICLE_DAILY_RATES_CENTS[v.vehicle_type] ?? 0;
    const billedRecoveryCents = rentalUsage.dispatchedDays * dailyRateCents;
    const netRoiCents = hasRentalCostData ? billedRecoveryCents - v.rental_cost_cents! : null;
    const costPerDispatchedDayCents =
      hasRentalCostData && rentalUsage.dispatchedDays > 0
        ? Math.round(v.rental_cost_cents! / rentalUsage.dispatchedDays)
        : null;
    const utilizationPct =
      v.rental_days && v.rental_days > 0 ? Math.min(100, Math.round((rentalUsage.dispatchedDays / v.rental_days) * 100)) : null;
    const detailBg = isRed
      ? 'hidden rounded-xl border-l-4 border-l-rose-400 bg-rose-50/25 p-4'
      : 'hidden rounded-xl border-l-4 border-l-emerald-500 bg-emerald-50/25 p-4';
    return (
      <section
        id={`van-${v.id}`}
        data-fleet-detail={sectionKey}
        data-fleet-value={`van-${v.id}`}
        class={detailBg}
      >
        <div class="mb-4 flex flex-wrap items-center justify-between gap-2 border-b border-slate-200/80 pb-3">
          <button
            type="button"
            data-fleet-back
            class="inline-flex items-center gap-1 rounded-lg border border-slate-200 bg-white px-3 py-1.5 text-xs font-semibold text-slate-700 hover:bg-slate-100 cursor-pointer"
          >
            ← All Vehicles Overview
          </button>
          <div class="flex flex-wrap items-center gap-1.5">
            {insBadge && <Badge text={insBadge.text} tone={insBadge.tone} />}
            {safetyBadge && <Badge text={safetyBadge.text} tone={safetyBadge.tone} />}
          </div>
        </div>
        <div class="flex flex-wrap items-start justify-between gap-3">
          <div>
            <div class="flex flex-wrap items-center gap-2">
              <h3 class="text-lg font-bold text-slate-900">{v.name}</h3>
              <Badge text={v.station} tone="purple" />
              <Badge text={v.ownership} tone={v.ownership === 'Company' ? 'blue' : 'slate'} />
              <Badge text={v.vehicle_type} tone="slate" />
              {v.active === 0 ? (
                <Badge text="Inactive" tone="red" />
              ) : v.available === 1 ? (
                <span data-fleet-avail-badge={`van-${v.id}`}>
                  <Badge text="Available" tone="green" />
                </span>
              ) : (
                <span data-fleet-avail-badge={`van-${v.id}`}>
                  <Badge text="Unavailable" tone="red" />
                </span>
              )}
              {missingReasons.map((reason) => (
                <Badge text={reason} tone="red" />
              ))}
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

      <div
        data-fleet-avail-card={`van-${v.id}`}
        class={`mt-3 rounded-xl border p-3.5 text-sm transition ${
          v.available === 1 ? 'border-emerald-300 bg-emerald-50/70' : 'border-rose-300 bg-rose-50/70'
        }`}
      >
        <div class="flex flex-wrap items-center justify-between gap-2">
          <div>
            <p class="text-xs font-bold uppercase tracking-wide text-slate-700">Van Availability</p>
            <p class="text-xs text-slate-600">
              Current status:{' '}
              <strong
                data-fleet-avail-text={`van-${v.id}`}
                class={v.available === 1 ? 'text-emerald-700' : 'text-rose-700'}
              >
                {v.available === 1 ? 'Available' : 'Unavailable'}
              </strong>
              {' · '}Stays active until changed back.
            </p>
          </div>
          <span
            data-fleet-avail-status
            class={`text-xs font-semibold ${v.available === 1 ? 'text-emerald-700' : 'text-rose-700'}`}
          />
        </div>
        <form
          method="post"
          action={`/fleet/${v.id}/availability`}
          data-fleet-avail-form={`van-${v.id}`}
          class="mt-2.5 flex flex-wrap items-center gap-2"
        >
          <button
            type="submit"
            name="available"
            value="1"
            class="inline-flex h-9 items-center rounded-lg bg-emerald-600 px-3 text-xs font-semibold text-white hover:bg-emerald-700 cursor-pointer"
          >
            Mark Available
          </button>
          <button
            type="submit"
            name="available"
            value="0"
            class="inline-flex h-9 items-center rounded-lg bg-rose-600 px-3 text-xs font-semibold text-white hover:bg-rose-700 cursor-pointer"
          >
            Mark Unavailable
          </button>
        </form>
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

          {hasRentalCostData && rentalDailyRateCents !== null ? (
            <div class="rounded-lg border border-brand-200/80 bg-brand-50/40 p-3 text-xs">
              <div class="mb-2 flex flex-wrap items-center justify-between gap-2">
                <span class="font-bold uppercase tracking-wider text-brand-900">Rental ROI Summary</span>
                <span class="text-slate-600">
                  Rental rate: <strong>{formatMoney(rentalDailyRateCents)}/day</strong>
                </span>
              </div>
              <dl class="grid grid-cols-2 gap-3 sm:grid-cols-4">
                <div>
                  <dt class="font-semibold uppercase tracking-wide text-slate-500">Routes Covered</dt>
                  <dd class="mt-0.5 text-sm font-semibold text-slate-900">
                    {rentalUsage.routeCount} route{rentalUsage.routeCount === 1 ? '' : 's'}
                  </dd>
                </div>
                <div>
                  <dt class="font-semibold uppercase tracking-wide text-slate-500">Dispatched Days</dt>
                  <dd class="mt-0.5 text-sm font-semibold text-slate-900">
                    {rentalUsage.dispatchedDays} day{rentalUsage.dispatchedDays === 1 ? '' : 's'}
                    {utilizationPct !== null ? (
                      <span class="ml-1.5 text-xs font-normal text-slate-500">({utilizationPct}% util.)</span>
                    ) : null}
                  </dd>
                </div>
                <div>
                  <dt class="font-semibold uppercase tracking-wide text-slate-500">Driver Van Charge</dt>
                  <dd class="mt-0.5 text-sm font-semibold text-slate-900">
                    {formatMoney(billedRecoveryCents)}
                    {costPerDispatchedDayCents !== null ? (
                      <span class="ml-1.5 text-xs font-normal text-slate-500">
                        (cost {formatMoney(costPerDispatchedDayCents)}/active day)
                      </span>
                    ) : null}
                  </dd>
                </div>
                <div>
                  <dt class="font-semibold uppercase tracking-wide text-slate-500">Net vs. Rental Cost</dt>
                  <dd
                    class={`mt-0.5 text-sm font-bold ${
                      netRoiCents === null
                        ? 'text-slate-900'
                        : netRoiCents >= 0
                          ? 'text-emerald-700'
                          : 'text-rose-700'
                    }`}
                  >
                    {netRoiCents === null
                      ? '—'
                      : `${netRoiCents >= 0 ? '+' : '−'}${formatMoney(Math.abs(netRoiCents))}`}
                  </dd>
                </div>
              </dl>
            </div>
          ) : rentalUsage.routeCount > 0 ? (
            <p class="text-xs text-slate-500">
              Dispatched {rentalUsage.routeCount} route{rentalUsage.routeCount === 1 ? '' : 's'} across{' '}
              {rentalUsage.dispatchedDays} day{rentalUsage.dispatchedDays === 1 ? '' : 's'}. Enter{' '}
              <strong>Total Rented Days</strong> and <strong>Total Cost of Rental</strong> in Edit Vehicle Details to calculate Rental ROI.
            </p>
          ) : null}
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
            <Field label="Insurance Expiry">
              <input name="insurance_expiry" type="date" value={v.insurance_expiry ?? ''} />
            </Field>
            <Field label="Safety / Plate Expiry">
              <input name="safety_expiry" type="date" value={v.safety_expiry ?? ''} />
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

      {expiryReminders.length > 0 && (
        <div
          role="status"
          class={`rounded-2xl border p-4 text-sm shadow-xs ${
            expiryReminders.some((r) => r.hasExpired)
              ? 'border-red-300 bg-red-50 text-red-950'
              : 'border-amber-300 bg-amber-50 text-amber-950'
          }`}
        >
          <p class="font-bold">Insurance &amp; Safety / Plate Expiry Alerts:</p>
          <ul class="mt-2 space-y-1.5">
            {expiryReminders.map((item) => (
              <li class="flex flex-wrap items-center justify-between gap-2">
                <span>
                  <strong>{item.label}</strong> ({item.station}) — {item.badges.map((b) => b.text).join(' · ')}
                </span>
                <button
                  type="button"
                  data-fleet-select={item.selectValue}
                  class={`inline-flex items-center rounded-lg px-3 py-1 text-xs font-semibold text-white cursor-pointer ${
                    item.hasExpired ? 'bg-red-700 hover:bg-red-800' : 'bg-amber-900 hover:bg-amber-800'
                  }`}
                >
                  Inspect / Renew →
                </button>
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
          <Field label="Vehicle Type" required>
            <select name="vehicle_type">
              {VEHICLE_TYPES.map((vt) => (
                <option value={vt}>{vt}</option>
              ))}
            </select>
          </Field>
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
          <Field label="Insurance Expiry" hint="Optional · alerts 30 days prior">
            <input name="insurance_expiry" type="date" />
          </Field>
          <Field label="Safety / Plate Expiry" hint="Optional · alerts 30 days prior">
            <input name="safety_expiry" type="date" />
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
            className="sm:col-span-2 lg:col-span-2"
          >
            <input name="registration" type="file" data-fleet-van-required="1" accept="image/jpeg,image/png,image/heic,image/heif,.heic,.heif" required />
          </Field>
          <div class="flex justify-end border-t border-slate-100 pt-3 sm:col-span-2 lg:col-span-4">
            <PrimaryButton label="Add Van" className="w-full sm:w-auto" />
          </div>
        </form>
      </details>

      {activeCompanyVans.length > 0 && (
        <details
          data-bulk-mileage
          open={isSunday && companySundayMissingCount > 0}
          class="group rounded-2xl border border-slate-200/90 bg-white shadow-xs"
        >
          <summary class="flex cursor-pointer flex-wrap items-center justify-between gap-2 px-5 py-4 text-base font-bold text-slate-900 hover:bg-slate-50/70">
            <span class="flex flex-wrap items-center gap-2">
              <span>Van Mileage Entry</span>
              {companySundayMissingCount > 0 && (
                <Badge text={`${companySundayMissingCount} missing today`} tone="amber" />
              )}
            </span>
            <span class="text-xs font-semibold text-brand-700 group-open:hidden">Enter All Readings</span>
            <span class="hidden text-xs font-semibold text-slate-500 group-open:inline">Hide Form</span>
          </summary>
          <form method="post" action="/fleet/mileage/bulk" class="space-y-4 border-t border-slate-200 p-5 sm:p-6">
            <div class="flex flex-wrap items-end justify-between gap-3">
              <Field label="Sunday Date" required hint="Applies to all filled odometer fields below">
                <input name="day" type="date" required value={defaultSunday} />
              </Field>
              <p class="text-xs text-slate-500">Leave any van blank to skip it; readings must increase chronologically.</p>
            </div>
            <div class="overflow-x-auto rounded-xl border border-slate-200">
              <table class="min-w-full divide-y divide-slate-200 text-left text-sm">
                <thead class="bg-slate-50 text-xs font-semibold uppercase tracking-wider text-slate-600">
                  <tr>
                    <th scope="col" class="px-3.5 py-2.5">Company Van</th>
                    <th scope="col" class="px-3.5 py-2.5">Station</th>
                    <th scope="col" class="px-3.5 py-2.5">Last Reading</th>
                    <th scope="col" class="px-3.5 py-2.5">Status</th>
                    <th scope="col" class="px-3.5 py-2.5">New Odometer (km)</th>
                  </tr>
                </thead>
                <tbody class="divide-y divide-slate-100 bg-white">
                  {activeCompanyVans.map(({ van: cv, latestMileage, missingSunday }) => (
                    <tr>
                      <td class="whitespace-nowrap px-3.5 py-2.5 font-semibold text-slate-900">{cv.name}</td>
                      <td class="whitespace-nowrap px-3.5 py-2.5">
                        <Badge text={cv.station} tone="purple" />
                      </td>
                      <td class="whitespace-nowrap px-3.5 py-2.5 text-xs text-slate-600">
                        {latestMileage ? `${latestMileage.day} · ${latestMileage.odometer.toLocaleString('en-CA')} km` : 'No reading yet'}
                      </td>
                      <td class="whitespace-nowrap px-3.5 py-2.5">
                        {missingSunday ? (
                          <Badge text="Missing today" tone="amber" />
                        ) : latestMileage?.day === today ? (
                          <Badge text="Recorded today" tone="green" />
                        ) : (
                          <Badge text="Up to date" tone="slate" />
                        )}
                      </td>
                      <td class="whitespace-nowrap px-3.5 py-2">
                        <input
                          name={`odometer_${cv.id}`}
                          type="number"
                          min={latestMileage ? latestMileage.odometer : 0}
                          max={9999999}
                          placeholder={latestMileage ? `≥ ${latestMileage.odometer}` : 'km'}
                          aria-label={`${cv.name} Sunday odometer (km)`}
                          class="control-sm w-36"
                        />
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            <div class="flex justify-end">
              <PrimaryButton label="Save Van Mileage" />
            </div>
          </form>
        </details>
      )}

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

      <div class="grid grid-cols-3 gap-2 sm:gap-4">
        <div
          data-fleet-section="company"
          class="min-w-0 overflow-hidden rounded-2xl border border-slate-200/90 bg-white shadow-xs"
        >
          <div class="flex items-center justify-between gap-1.5 bg-brand-600 px-2.5 py-2 text-white sm:gap-2 sm:px-4 sm:py-3">
            <h2 class="truncate text-[11px] font-bold uppercase tracking-wider sm:text-sm">Company Owned</h2>
            <span class="shrink-0 rounded-full bg-white/20 px-1.5 py-0.5 text-[11px] font-bold sm:px-2.5 sm:text-xs">
              <span data-fleet-section-count="company">{companyVans.length}</span>
            </span>
          </div>
          <div class="space-y-2 p-2.5 sm:space-y-2.5 sm:p-4">
            <Field label="Select Van">
              <select
                data-fleet-picker="company"
                data-placeholder-prefix="Select company van"
                aria-label="Select Company Owned Van"
                class="min-w-0 text-xs sm:text-sm"
                disabled={companyVans.length === 0}
              >
                {companyVans.length === 0 ? (
                  <option value="">No company-owned vans</option>
                ) : (
                  <>
                    <option value="">Select company van ({companyVans.length})...</option>
                    {companyVans.map(({ van: v, isRed }) => (
                      <option
                        value={`van-${v.id}`}
                        data-fleet-option="company"
                        data-station={v.station.toLowerCase()}
                        data-search={`${v.name} ${v.station} ${v.ownership} ${v.vehicle_type} ${v.make} ${v.model} ${v.plate} ${v.available === 1 ? 'available' : 'unavailable workshop'}`.toLowerCase()}
                      >
                        {v.name} · {v.station} · {v.vehicle_type} · {v.plate}
                        {v.active === 0 ? ' (Inactive)' : v.available === 0 ? ' (Unavailable)' : isRed ? ' (Check fields)' : ''}
                      </option>
                    ))}
                  </>
                )}
              </select>
            </Field>
            <div class="flex flex-wrap items-center gap-1.5 text-[11px] text-slate-500 sm:text-xs">
              {companyOilDueCount > 0 && (
                <Badge text={`${companyOilDueCount} oil due`} tone="red" />
              )}
              {companySundayMissingCount > 0 && (
                <Badge text={`${companySundayMissingCount} Sunday km due`} tone="amber" />
              )}
              {companyOilDueCount === 0 && companySundayMissingCount === 0 && (
                <span>Mileage, oil alerts &amp; repairs</span>
              )}
            </div>
          </div>
        </div>

        <div
          data-fleet-section="owned"
          class="min-w-0 overflow-hidden rounded-2xl border border-slate-200/90 bg-white shadow-xs"
        >
          <div class="flex items-center justify-between gap-1.5 bg-brand-600 px-2.5 py-2 text-white sm:gap-2 sm:px-4 sm:py-3">
            <h2 class="truncate text-[11px] font-bold uppercase tracking-wider sm:text-sm">Driver Owned</h2>
            <span class="shrink-0 rounded-full bg-white/20 px-1.5 py-0.5 text-[11px] font-bold sm:px-2.5 sm:text-xs">
              <span data-fleet-section-count="owned">{visibleOwnedVans.length}</span>
            </span>
          </div>
          <div class="space-y-2 p-2.5 sm:space-y-2.5 sm:p-4">
            <Field label="Select Van">
              <select
                data-fleet-picker="owned"
                data-placeholder-prefix="Select driver van"
                aria-label="Select Driver Owned Van"
                class="min-w-0 text-xs sm:text-sm"
                disabled={visibleOwnedVans.length === 0}
              >
                {visibleOwnedVans.length === 0 ? (
                  <option value="">No driver-owned vans</option>
                ) : (
                  <>
                    <option value="">Select driver van ({visibleOwnedVans.length})...</option>
                    {visibleOwnedVans.map((d) => {
                      const state = ownedStateByDriver.get(d.driver_id)!;
                      const vehicleLabel = [d.year, d.make, d.model].filter(Boolean).join(' ') || '—';
                      return (
                        <option
                          value={`owned-${d.driver_id}`}
                          data-fleet-option="owned"
                          data-station={d.station.toLowerCase()}
                          data-search={`${d.van_name ?? ''} own ${d.vehicle_type} ${d.name} ${d.driver_code} ${d.station} ${vehicleLabel} ${d.plate ?? ''} ${state.availToday ? 'available' : 'unavailable'}`.toLowerCase()}
                        >
                          {d.van_name || 'Own Van'} · {d.name} · {d.station} · {d.vehicle_type}
                          {d.status === 'Inactive' ? ' (Inactive)' : !state.availToday ? ' (Unavailable)' : ''}
                        </option>
                      );
                    })}
                  </>
                )}
              </select>
            </Field>
            <p class="text-[11px] text-slate-500 sm:text-xs">
              Auto-named (e.g. AK01) · synced with driver profiles
            </p>
          </div>
        </div>

        <div
          data-fleet-section="rental"
          class="min-w-0 overflow-hidden rounded-2xl border border-slate-200/90 bg-white shadow-xs"
        >
          <div class="flex items-center justify-between gap-1.5 bg-brand-600 px-2.5 py-2 text-white sm:gap-2 sm:px-4 sm:py-3">
            <h2 class="truncate text-[11px] font-bold uppercase tracking-wider sm:text-sm">Rental</h2>
            <span class="shrink-0 rounded-full bg-white/20 px-1.5 py-0.5 text-[11px] font-bold sm:px-2.5 sm:text-xs">
              <span data-fleet-section-count="rental">{rentalVans.length}</span>
            </span>
          </div>
          <div class="space-y-2 p-2.5 sm:space-y-2.5 sm:p-4">
            <Field label="Select Van">
              <select
                data-fleet-picker="rental"
                data-placeholder-prefix="Select rental van"
                aria-label="Select Rental Van"
                class="min-w-0 text-xs sm:text-sm"
                disabled={rentalVans.length === 0}
              >
                {rentalVans.length === 0 ? (
                  <option value="">No rental vans</option>
                ) : (
                  <>
                    <option value="">Select rental van ({rentalVans.length})...</option>
                    {rentalVans.map(({ van: v, isRed }) => (
                      <option
                        value={`van-${v.id}`}
                        data-fleet-option="rental"
                        data-station={v.station.toLowerCase()}
                        data-search={`${v.name} ${v.station} ${v.ownership} ${v.vehicle_type} ${v.make} ${v.model} ${v.plate} ${v.available === 1 ? 'available' : 'unavailable workshop'}`.toLowerCase()}
                      >
                        {v.name} · {v.station} · {v.vehicle_type} · {v.plate}
                        {v.active === 0 ? ' (Inactive)' : v.available === 0 ? ' (Unavailable)' : isRed ? ' (Check fields)' : ''}
                      </option>
                    ))}
                  </>
                )}
              </select>
            </Field>
            <div class="flex flex-wrap items-center justify-between gap-1.5 text-[11px] text-slate-500 sm:gap-2 sm:text-xs">
              {rentalUrgentCount > 0 ? (
                <Badge text={`${rentalUrgentCount} ending / overdue`} tone="amber" />
              ) : (
                <span>Available in Dispatch vehicle list</span>
              )}
              <a href="/dispatch" class="font-semibold text-brand-700 hover:underline">
                Dispatch →
              </a>
            </div>
          </div>
        </div>
      </div>

      <section
        data-fleet-detail-stage
        class="rounded-2xl border border-slate-200/90 bg-white p-5 shadow-xs sm:p-6"
      >
        <div data-fleet-placeholder class="space-y-4">
          <div class="flex flex-wrap items-center justify-between gap-2">
            <div>
              <h3 class="text-base font-bold text-slate-900">All Vehicles Overview</h3>
              <p class="text-xs text-slate-500">
                Click any row below or use the dropdown boxes above to inspect details, maintenance logs, or edit a vehicle.
              </p>
            </div>
            <span class="rounded-full bg-slate-100 px-3 py-1 text-xs font-semibold text-slate-700">
              <span data-fleet-overview-count>{visibleVans.length + visibleOwnedVans.length}</span> vehicle{visibleVans.length + visibleOwnedVans.length === 1 ? '' : 's'}
            </span>
          </div>

          {visibleVans.length + visibleOwnedVans.length === 0 ? (
            <p class="py-6 text-center text-sm text-slate-500">
              No vehicles match this view yet. Open <strong>Add Company, Rental, or Driver Van</strong> above to add your first vehicle.
            </p>
          ) : (
            <div class="overflow-x-auto rounded-xl border border-slate-200">
              <table data-sort-table="1" data-fleet-overview-table class="min-w-[720px] lg:min-w-0 lg:w-full lg:table-fixed divide-y divide-slate-200 text-left text-xs">
                <thead class="bg-slate-50 text-[11px] font-semibold uppercase tracking-wider text-slate-600">
                  <tr>
                    {[
                      { label: 'Van', cls: 'lg:w-34' },
                      { label: 'Category', cls: 'lg:w-34' },
                      { label: 'Station', cls: 'lg:w-24' },
                      { label: 'Vehicle', cls: 'lg:w-40' },
                      { label: 'Plate', cls: 'lg:w-22' },
                      { label: 'Status & Alerts', cls: 'lg:w-auto' },
                    ].map((col, colIdx) => (
                      <th scope="col" class={`whitespace-nowrap px-2.5 py-2 ${col.cls}`}>
                        <button
                          type="button"
                          data-sort-th={String(colIdx)}
                          class="inline-flex items-center gap-1 font-semibold uppercase tracking-wider text-inherit hover:text-brand-700 cursor-pointer"
                        >
                          <span>{col.label}</span>
                          <span data-sort-indicator aria-hidden="true" class="text-[10px] opacity-60">⇅</span>
                        </button>
                      </th>
                    ))}
                    <th scope="col" class="whitespace-nowrap px-2.5 py-2 text-right lg:w-20">Details</th>
                  </tr>
                </thead>
                <tbody class="divide-y divide-slate-100 bg-white">
                  {visibleVans.map((item) => {
                    const { van: v, distance, missingSunday, insBadge, safetyBadge, missingReasons, isRed } = item;
                    const rBadge = rentalEndBadge(v, today);
                    const categoryLabel = v.ownership === 'Company' ? 'Company Owned' : 'Rental';
                    const availLabel = v.available === 1 ? 'available' : 'unavailable workshop';
                    const searchStr = `${v.name} ${v.station} ${v.ownership} ${v.vehicle_type} ${v.make} ${v.model} ${v.plate} ${availLabel}`.toLowerCase();
                    const rowAccent = isRed
                      ? 'border-l-4 border-l-rose-400 bg-rose-50/25 hover:bg-rose-50/45'
                      : 'border-l-4 border-l-emerald-500 bg-emerald-50/25 hover:bg-emerald-50/45';
                    return (
                      <tr
                        data-fleet-overview-row
                        data-fleet-select={`van-${v.id}`}
                        data-station={v.station.toLowerCase()}
                        data-search={searchStr}
                        class={`cursor-pointer transition ${rowAccent}`}
                      >
                        <td class="px-2.5 py-2 align-top font-semibold text-slate-900">{v.name}</td>
                        <td class="whitespace-nowrap px-2.5 py-2 align-top">
                          <Badge text={categoryLabel} tone={v.ownership === 'Company' ? 'blue' : 'slate'} />
                        </td>
                        <td class="whitespace-nowrap px-2.5 py-2 align-top">
                          <Badge text={v.station} tone="purple" />
                        </td>
                        <td class="px-2.5 py-2 align-top text-slate-700">
                          <div class="font-medium text-slate-800">{v.year} {v.make} {v.model}</div>
                          <div class="text-[11px] text-slate-500"> {v.vehicle_type}</div>
                        </td>
                        <td class="whitespace-nowrap px-2.5 py-2 align-top font-mono font-semibold text-slate-800">{v.plate}</td>
                        <td class="px-2.5 py-2 align-top">
                          <div class="flex flex-wrap gap-1">
                            {v.active === 0 ? (
                              <Badge text="Inactive" tone="red" />
                            ) : v.available === 1 ? (
                              <span data-fleet-avail-badge={`van-${v.id}`}>
                                <Badge text="Available" tone="green" />
                              </span>
                            ) : (
                              <span data-fleet-avail-badge={`van-${v.id}`}>
                                <Badge text="Unavailable" tone="red" />
                              </span>
                            )}
                            {missingReasons.length > 0 && (
                              <Badge text={missingReasons[0]} tone="red" />
                            )}
                            {missingSunday && <Badge text="Sunday mileage missing" tone="amber" />}
                            {v.ownership === 'Company' && distance !== null && distance >= 6000 && (
                              <Badge text="Oil change due" tone="red" />
                            )}
                            {rBadge && rBadge.urgent && <Badge text={rBadge.tone === 'red' ? 'Rental ended' : 'Rental ending'} tone={rBadge.tone} />}
                            {insBadge && <Badge text={insBadge.shortText} tone={insBadge.tone} />}
                            {safetyBadge && <Badge text={safetyBadge.shortText} tone={safetyBadge.tone} />}
                          </div>
                        </td>
                        <td class="whitespace-nowrap px-2.5 py-2 align-top text-right">
                          <button
                            type="button"
                            data-fleet-select={`van-${v.id}`}
                            class="inline-flex items-center rounded-lg border border-brand-200 bg-brand-50 px-2 py-1 text-xs font-semibold text-brand-700 hover:bg-brand-100 cursor-pointer"
                          >
                            View →
                          </button>
                        </td>
                      </tr>
                    );
                  })}
                  {visibleOwnedVans.map((d) => {
                    const state = ownedStateByDriver.get(d.driver_id)!;
                    const { insBadge, safetyBadge, availToday, overrideToday, missingReasons, isRed } = state;
                    const vehicleLabel = [d.year, d.make, d.model].filter(Boolean).join(' ') || '—';
                    const availLabel = availToday ? 'available' : 'unavailable';
                    const searchStr = `${d.van_name ?? ''} ${d.name} ${d.driver_code ?? ''} ${d.station} own ${d.vehicle_type} ${d.make ?? ''} ${d.model ?? ''} ${d.plate ?? ''} ${availLabel}`.toLowerCase();
                    const rowAccent = isRed
                      ? 'border-l-4 border-l-rose-400 bg-rose-50/25 hover:bg-rose-50/45'
                      : 'border-l-4 border-l-emerald-500 bg-emerald-50/25 hover:bg-emerald-50/45';
                    return (
                      <tr
                        data-fleet-overview-row
                        data-fleet-select={`owned-${d.driver_id}`}
                        data-station={d.station.toLowerCase()}
                        data-search={searchStr}
                        class={`cursor-pointer transition ${rowAccent}`}
                      >
                        <td class="px-2.5 py-2 align-top">
                          <div class="font-mono font-bold text-brand-700">{d.van_name || 'Own Van'}</div>
                          <div class="text-[11px] font-normal text-slate-500"> ({d.name})</div>
                        </td>
                        <td class="whitespace-nowrap px-2.5 py-2 align-top">
                          <Badge text="Driver Owned" tone="slate" />
                        </td>
                        <td class="whitespace-nowrap px-2.5 py-2 align-top">
                          <Badge text={d.station} tone="purple" />
                        </td>
                        <td class="px-2.5 py-2 align-top text-slate-700">
                          <div class="font-medium text-slate-800">{vehicleLabel}</div>
                          <div class="text-[11px] text-slate-500"> {d.vehicle_type}</div>
                        </td>
                        <td class="whitespace-nowrap px-2.5 py-2 align-top font-mono font-semibold text-slate-800">{d.plate || '—'}</td>
                        <td class="px-2.5 py-2 align-top">
                          <div class="flex flex-wrap gap-1">
                            {d.status === 'Inactive' ? (
                              <Badge text="Inactive" tone="red" />
                            ) : availToday ? (
                              <span data-owned-today-badge={`owned-${d.driver_id}`} data-badge-mode="short">
                                <Badge text={overrideToday === 'Available' ? 'Available (Manual)' : 'Available Today'} tone="green" />
                              </span>
                            ) : (
                              <span data-owned-today-badge={`owned-${d.driver_id}`} data-badge-mode="short">
                                <Badge text={overrideToday === 'Unavailable' ? 'Unavailable (Manual)' : 'Unavailable Today'} tone="red" />
                              </span>
                            )}
                            {missingReasons.length > 0 && <Badge text={missingReasons[0]} tone="red" />}
                            {insBadge && <Badge text={insBadge.shortText} tone={insBadge.tone} />}
                            {safetyBadge && <Badge text={safetyBadge.shortText} tone={safetyBadge.tone} />}
                          </div>
                        </td>
                        <td class="whitespace-nowrap px-2.5 py-2 align-top text-right">
                          <button
                            type="button"
                            data-fleet-select={`owned-${d.driver_id}`}
                            class="inline-flex items-center rounded-lg border border-brand-200 bg-brand-50 px-2 py-1 text-xs font-semibold text-brand-700 hover:bg-brand-100 cursor-pointer"
                          >
                            View →
                          </button>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}
        </div>

        {companyVans.map((item) => renderFleetVanDetail(item, 'company'))}
        {rentalVans.map((item) => renderFleetVanDetail(item, 'rental'))}
        {visibleOwnedVans.map((d) => {
          const state = ownedStateByDriver.get(d.driver_id)!;
          const {
            insBadge,
            safetyBadge,
            availToday,
            availTomorrow,
            overrideToday,
            overrideTomorrow,
            driverAvailToday,
            driverAvailTomorrow,
            missingReasons,
            isRed,
          } = state;
          const vehicleLabel = [d.year, d.make, d.model].filter(Boolean).join(' ') || '—';
          const canPreview = Boolean(d.r2_key && d.format && ['jpg', 'png', 'heic'].includes(d.format));
          const isHeic = d.format === 'heic';
          const detailBg = isRed
            ? 'hidden rounded-xl border-l-4 border-l-rose-400 bg-rose-50/25 p-4'
            : 'hidden rounded-xl border-l-4 border-l-emerald-500 bg-emerald-50/25 p-4';
          return (
            <section
              id={`owned-${d.driver_id}`}
              data-fleet-detail="owned"
              data-fleet-value={`owned-${d.driver_id}`}
              class={detailBg}
            >
              <div class="mb-4 flex flex-wrap items-center justify-between gap-2 border-b border-slate-200/80 pb-3">
                <button
                  type="button"
                  data-fleet-back
                  class="inline-flex items-center gap-1 rounded-lg border border-slate-200 bg-white px-3 py-1.5 text-xs font-semibold text-slate-700 hover:bg-slate-100 cursor-pointer"
                >
                  ← All Vehicles Overview
                </button>
                <div class="flex flex-wrap items-center gap-1.5">
                  <span data-owned-today-badge={`owned-${d.driver_id}`} data-badge-mode="detail">
                    {availToday ? (
                      <Badge text={`Today: Available${overrideToday === 'Available' ? ' (Manual)' : ''}`} tone="green" />
                    ) : (
                      <Badge text={`Today: Unavailable${overrideToday === 'Unavailable' ? ' (Manual)' : ' (Driver off)'}`} tone="red" />
                    )}
                  </span>
                  <span data-owned-tomorrow-badge={`owned-${d.driver_id}`}>
                    {availTomorrow ? (
                      <Badge text={`Tomorrow: Available${overrideTomorrow === 'Available' ? ' (Manual)' : ''}`} tone="green" />
                    ) : (
                      <Badge text={`Tomorrow: Unavailable${overrideTomorrow === 'Unavailable' ? ' (Manual)' : ' (Driver off)'}`} tone="amber" />
                    )}
                  </span>
                  {insBadge && <Badge text={insBadge.text} tone={insBadge.tone} />}
                  {safetyBadge && <Badge text={safetyBadge.text} tone={safetyBadge.tone} />}
                </div>
              </div>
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
                    <Badge text={d.vehicle_type} tone="blue" />
                    {d.status === 'Inactive' && <Badge text="Inactive" tone="red" />}
                    {missingReasons.map((reason) => (
                      <Badge text={reason} tone="red" />
                    ))}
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
                      <dt class="text-xs font-semibold uppercase tracking-wide text-slate-500">Vehicle Type</dt>
                      <dd class="mt-0.5 font-semibold text-slate-900">
                        {d.vehicle_type} ({formatMoney(VEHICLE_DAILY_RATES_CENTS[d.vehicle_type] ?? 6000)}/day when loaned)
                      </dd>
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
                    <div>
                      <dt class="text-xs font-semibold uppercase tracking-wide text-slate-500">Insurance / Safety Expiry</dt>
                      <dd class="mt-0.5 text-xs text-slate-800">
                        Ins: <strong>{d.insurance_expiry || '—'}</strong> · Safety: <strong>{d.safety_expiry || '—'}</strong>
                      </dd>
                    </div>
                  </dl>

                  <div
                    data-owned-avail-card={`owned-${d.driver_id}`}
                    class={`rounded-xl border p-3.5 text-sm transition ${
                      availTomorrow ? 'border-emerald-300 bg-emerald-50/70' : 'border-rose-300 bg-rose-50/70'
                    }`}
                  >
                    <div class="flex flex-wrap items-center justify-between gap-2">
                      <div>
                        <p class="text-xs font-bold uppercase tracking-wide text-slate-700">Van Availability</p>
                        <p class="text-xs text-slate-600">
                          Auto follows driver&apos;s availability (Today: <strong>{driverAvailToday ? 'Available' : 'Not Available'}</strong> · Tomorrow ({tomorrow}): <strong>{driverAvailTomorrow ? 'Available' : 'Not Available'}</strong>).
                        </p>
                      </div>
                      <span
                        data-owned-avail-status
                        class={`text-xs font-semibold ${availTomorrow ? 'text-emerald-700' : 'text-rose-700'}`}
                      />
                    </div>
                    <form
                      method="post"
                      action={`/fleet/owned/${d.driver_id}/availability`}
                      data-fleet-owned-avail-form={`owned-${d.driver_id}`}
                      class="mt-2.5 flex flex-wrap items-end gap-2"
                    >
                      <label class="text-xs font-semibold text-slate-700">
                        Date
                        <input
                          name="day"
                          type="date"
                          required
                          value={tomorrow}
                          class="mt-1 block h-9 rounded-lg border border-slate-300 bg-white px-2.5 text-xs text-slate-900"
                        />
                      </label>
                      <button
                        type="submit"
                        name="status"
                        value="Available"
                        class="inline-flex h-9 items-center rounded-lg bg-emerald-600 px-3 text-xs font-semibold text-white hover:bg-emerald-700 cursor-pointer"
                      >
                        Mark Available
                      </button>
                      <button
                        type="submit"
                        name="status"
                        value="Unavailable"
                        class="inline-flex h-9 items-center rounded-lg bg-rose-600 px-3 text-xs font-semibold text-white hover:bg-rose-700 cursor-pointer"
                      >
                        Mark Unavailable
                      </button>
                      <button
                        type="submit"
                        name="status"
                        value="Auto"
                        class="inline-flex h-9 items-center rounded-lg border border-slate-300 bg-white px-3 text-xs font-semibold text-slate-700 hover:bg-slate-50 cursor-pointer"
                      >
                        Reset to Auto
                      </button>
                    </form>
                  </div>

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

                  <details class="mt-3 rounded-lg border border-slate-200 bg-white p-3 text-sm">
                    <summary class="cursor-pointer font-semibold text-slate-900">Edit Driver Van / Upload Registration</summary>
                    <form method="post" action="/fleet" enctype="multipart/form-data" class="mt-3 grid items-start gap-4 sm:grid-cols-2 lg:grid-cols-4">
                      <input type="hidden" name="ownership" value="Own" />
                      <input type="hidden" name="driver_id" value={String(d.driver_id)} />
                      <Field label="Vehicle Type" required>
                        <select name="vehicle_type">
                          {VEHICLE_TYPES.map((vt) => (
                            <option value={vt} selected={vt === d.vehicle_type}>
                              {vt}
                            </option>
                          ))}
                        </select>
                      </Field>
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
                      <Field label="Insurance Expiry">
                        <input name="insurance_expiry" type="date" value={d.insurance_expiry ?? ''} />
                      </Field>
                      <Field label="Safety / Plate Expiry">
                        <input name="safety_expiry" type="date" value={d.safety_expiry ?? ''} />
                      </Field>
                      <Field label="Registration Photo (optional)" className="sm:col-span-2 lg:col-span-2">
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
      </section>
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
  const insuranceExpiryRaw = str('insurance_expiry');
  const safetyExpiryRaw = str('safety_expiry');

  if ((insuranceExpiryRaw && !validDay(insuranceExpiryRaw)) || (safetyExpiryRaw && !validDay(safetyExpiryRaw))) {
    return c.redirect('/fleet?error=' + encodeURIComponent('Enter valid Insurance and Safety expiry dates (YYYY-MM-DD).'));
  }
  const insuranceExpiry = insuranceExpiryRaw || null;
  const safetyExpiry = safetyExpiryRaw || null;

  // Driver-owned van tagged directly to a driver profile (stored in driver_vehicles as approved own van)
  if (!id && ownershipRaw === 'Own') {
    const driverId = Number(str('driver_id'));
    const vehicleTypeRaw = str('vehicle_type');
    const vehicleType: VehicleType = VEHICLE_TYPES.includes(vehicleTypeRaw as VehicleType)
      ? (vehicleTypeRaw as VehicleType)
      : 'Mini';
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
      `INSERT INTO driver_vehicles (driver_id, stage, choice, vehicle_type, make, model, year, plate, insurance_expiry, safety_expiry, format, r2_key)
       VALUES (?, 'approved', 'own', ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(driver_id, stage) DO UPDATE SET
         choice = 'own',
         vehicle_type = excluded.vehicle_type,
         make = excluded.make,
         model = excluded.model,
         year = excluded.year,
         plate = excluded.plate,
         insurance_expiry = excluded.insurance_expiry,
         safety_expiry = excluded.safety_expiry,
         format = excluded.format,
         r2_key = excluded.r2_key`,
    )
      .bind(driver.id, vehicleType, make, model, yearVal, plate, insuranceExpiry, safetyExpiry, nextFormat, nextR2Key)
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
      details: { driverName: driver.name, vanName: vanCode, vehicleType, plate, year: yearVal, make, model, insuranceExpiry, safetyExpiry },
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
           oil_change_km = ?, rental_start_date = ?, rental_end_date = ?, rental_days = ?, rental_cost_cents = ?,
           insurance_expiry = ?, safety_expiry = ?, active = ?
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
        insuranceExpiry,
        safetyExpiry,
        activeVal,
        vanId,
      )
      .run();
  } else {
    const res = await c.env.DB.prepare(
      `INSERT INTO fleet
         (name, station, ownership, vehicle_type, make, model, year, plate, oil_change_km,
          rental_start_date, rental_end_date, rental_days, rental_cost_cents,
          insurance_expiry, safety_expiry, active, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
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
        insuranceExpiry,
        safetyExpiry,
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
      insuranceExpiry,
      safetyExpiry,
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

fleetRoutes.post('/fleet/mileage/bulk', async (c) => {
  const user = c.get('user');
  if (!user) return c.redirect('/login');

  const body = await c.req.parseBody();
  const day = String(body.day ?? '').trim();
  if (!validDay(day) || weekdayIndex(day) !== 6 || day > dayNow()) {
    return c.redirect('/fleet?error=' + encodeURIComponent('Enter a valid Sunday date (not in the future) for bulk mileage.'));
  }

  const companyVansRes = user.isAdmin
    ? await c.env.DB.prepare("SELECT * FROM fleet WHERE ownership = 'Company' AND active = 1 ORDER BY station, name").all<FleetRow>()
    : await c.env.DB.prepare("SELECT * FROM fleet WHERE ownership = 'Company' AND active = 1 AND station = ? ORDER BY name")
        .bind(user.station)
        .all<FleetRow>();
  const companyVans = companyVansRes.results;

  const candidates: { van: FleetRow; km: number }[] = [];
  for (const van of companyVans) {
    const raw = String(body[`odometer_${van.id}`] ?? '').trim();
    if (!raw) continue;
    if (!/^\d{1,7}$/.test(raw)) {
      return c.redirect('/fleet?error=' + encodeURIComponent(`${van.name}: Enter a valid numeric odometer reading.`));
    }
    candidates.push({ van, km: Number(raw) });
  }

  if (candidates.length === 0) {
    return c.redirect('/fleet?error=' + encodeURIComponent('Enter at least one odometer reading before saving bulk mileage.'));
  }

  const boundChecks = candidates.flatMap(({ van }) => [
    c.env.DB.prepare('SELECT odometer FROM fleet_mileage WHERE van_id = ? AND day < ? ORDER BY day DESC LIMIT 1').bind(van.id, day),
    c.env.DB.prepare('SELECT odometer FROM fleet_mileage WHERE van_id = ? AND day > ? ORDER BY day ASC LIMIT 1').bind(van.id, day),
  ]);
  const boundResults = await c.env.DB.batch(boundChecks);

  for (let i = 0; i < candidates.length; i++) {
    const { van, km } = candidates[i];
    const before = boundResults[i * 2].results[0] as { odometer: number } | undefined;
    const after = boundResults[i * 2 + 1].results[0] as { odometer: number } | undefined;
    if ((before && km < before.odometer) || (after && km > after.odometer)) {
      return c.redirect(
        '/fleet?error=' +
          encodeURIComponent(`${van.name}: Odometer readings must increase in chronological date order.`),
      );
    }
  }

  const nowIso = new Date().toISOString();
  await c.env.DB.batch(
    candidates.map(({ van, km }) =>
      c.env.DB.prepare(
        `INSERT INTO fleet_mileage (van_id, day, odometer, recorded_at, recorded_by)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(van_id, day) DO UPDATE SET odometer = excluded.odometer, recorded_at = excluded.recorded_at, recorded_by = excluded.recorded_by`,
      ).bind(van.id, day, km, nowIso, user.id),
    ),
  );

  await recordAudit({
    db: c.env.DB,
    actorUserId: user.id,
    actorUsername: user.username,
    action: 'fleet_mileage_bulk_saved',
    targetType: 'fleet',
    targetId: candidates[0].van.id,
    station: user.isAdmin ? null : user.station,
    details: {
      day,
      count: candidates.length,
      entries: candidates.map(({ van, km }) => ({ vanId: van.id, vanName: van.name, odometer: km })),
    },
    ip: getClientIp(c),
    dataKey: c.env.DATA_KEY,
  });

  return c.redirect(
    `/fleet?success=${encodeURIComponent(`Saved Sunday mileage (${day}) for ${candidates.length} company van${candidates.length === 1 ? '' : 's'}.`)}`,
  );
});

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

fleetRoutes.post('/fleet/:id/availability', async (c) => {
  const user = c.get('user');
  if (!user) return c.redirect('/login');
  const isAsync = c.req.header('X-Flyvan-Async') === '1';

  const id = Number(c.req.param('id'));
  const van = await c.env.DB.prepare('SELECT * FROM fleet WHERE id = ?').bind(id).first<FleetRow>();
  if (!van) {
    if (isAsync) return c.json({ ok: false, error: 'Van not found.' }, 404);
    return c.redirect('/fleet?error=' + encodeURIComponent('Van not found.'));
  }
  if (!stationAllowed(user, van.station)) {
    if (isAsync) return c.json({ ok: false, error: 'Access restricted to your station.' }, 403);
    return c.text('Access restricted to your station.', 403);
  }

  const body = await c.req.parseBody();
  const nextVal = String(body.available ?? '') === '0' ? 0 : 1;

  await c.env.DB.prepare('UPDATE fleet SET available = ? WHERE id = ?').bind(nextVal, id).run();

  await recordAudit({
    db: c.env.DB,
    actorUserId: user.id,
    actorUsername: user.username,
    action: nextVal === 1 ? 'fleet_marked_available' : 'fleet_marked_unavailable',
    targetType: 'fleet',
    targetId: id,
    station: van.station,
    details: { name: van.name, available: nextVal === 1 },
    ip: getClientIp(c),
    dataKey: c.env.DATA_KEY,
  });

  if (isAsync) {
    const today = dayNow();
    const insBadge = vehicleExpiryBadge('Insurance', van.insurance_expiry, today);
    const safetyBadge = vehicleExpiryBadge('Safety', van.safety_expiry, today);
    const hasMissing =
      !van.registration_r2_key ||
      !van.insurance_expiry ||
      Boolean(insBadge && insBadge.daysLeft <= 0) ||
      !van.safety_expiry ||
      Boolean(safetyBadge && safetyBadge.daysLeft <= 0) ||
      (van.ownership === 'Rental' &&
        (!van.rental_start_date ||
          !van.rental_end_date ||
          van.rental_days === null ||
          van.rental_days <= 0 ||
          van.rental_cost_cents === null ||
          van.rental_cost_cents <= 0));
    const isRed = van.active !== 1 || nextVal !== 1 || hasMissing;
    return c.json({
      ok: true,
      id,
      available: nextVal === 1,
      active: van.active === 1,
      hasMissing,
      isRed,
    });
  }

  return c.redirect(
    `/fleet?success=${encodeURIComponent(`${van.name} marked ${nextVal === 1 ? 'Available' : 'Unavailable'}.`)}#van-${id}`,
  );
});

fleetRoutes.post('/fleet/owned/:driverId/availability', async (c) => {
  const user = c.get('user');
  if (!user) return c.redirect('/login');
  const isAsync = c.req.header('X-Flyvan-Async') === '1';

  const driverId = Number(c.req.param('driverId'));
  const driver = await c.env.DB.prepare(
    `SELECT d.id, d.name, d.station, d.status,
            dv.van_name, dv.make, dv.model, dv.year, dv.plate, dv.insurance_expiry, dv.safety_expiry, dv.r2_key
     FROM drivers d
     JOIN driver_vehicles dv ON dv.driver_id = d.id AND dv.stage = 'approved' AND dv.choice = 'own'
     WHERE d.id = ? AND d.status != 'Quit'`,
  )
    .bind(driverId)
    .first<{
      id: number;
      name: string;
      station: Station;
      status: string;
      van_name: string | null;
      make: string | null;
      model: string | null;
      year: number | null;
      plate: string | null;
      insurance_expiry: string | null;
      safety_expiry: string | null;
      r2_key: string | null;
    }>();
  if (!driver) {
    if (isAsync) return c.json({ ok: false, error: 'Driver-owned van not found.' }, 404);
    return c.redirect('/fleet?error=' + encodeURIComponent('Driver-owned van not found.'));
  }
  if (!stationAllowed(user, driver.station)) {
    if (isAsync) return c.json({ ok: false, error: 'Access restricted to your station.' }, 403);
    return c.text('Access restricted to your station.', 403);
  }

  const body = await c.req.parseBody();
  const day = String(body.day ?? '').trim();
  const status = String(body.status ?? '').trim();

  if (!validDay(day) || !['Available', 'Unavailable', 'Auto'].includes(status)) {
    if (isAsync) return c.json({ ok: false, error: 'Choose a valid date and availability status.' }, 400);
    return c.redirect(`/fleet?error=${encodeURIComponent('Choose a valid date and availability override.')}#owned-${driverId}`);
  }

  if (status === 'Auto') {
    await c.env.DB.prepare('DELETE FROM driver_van_overrides WHERE driver_id = ? AND day = ?')
      .bind(driverId, day)
      .run();
  } else {
    await c.env.DB.prepare(
      `INSERT INTO driver_van_overrides (driver_id, day, status, updated_at, updated_by)
       VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(driver_id, day) DO UPDATE SET status = excluded.status, updated_at = excluded.updated_at, updated_by = excluded.updated_by`,
    )
      .bind(driverId, day, status, new Date().toISOString(), user.id)
      .run();
  }

  await recordAudit({
    db: c.env.DB,
    actorUserId: user.id,
    actorUsername: user.username,
    action: 'driver_van_override_saved',
    targetType: 'driver',
    targetId: driverId,
    station: driver.station,
    details: { vanName: driver.van_name, day, status },
    ip: getClientIp(c),
    dataKey: c.env.DATA_KEY,
  });

  if (isAsync) {
    const today = dayNow();
    const tomorrow = offsetDay(today, 1);
    const [availRes, overrideRes] = await c.env.DB.batch([
      c.env.DB.prepare("SELECT day FROM availability WHERE driver_id = ? AND day IN (?, ?) AND status = 'Available'").bind(
        driverId,
        today,
        tomorrow,
      ),
      c.env.DB.prepare('SELECT day, status FROM driver_van_overrides WHERE driver_id = ? AND day IN (?, ?)').bind(
        driverId,
        today,
        tomorrow,
      ),
    ]);
    const availSet = new Set((availRes.results as { day: string }[]).map((r) => r.day));
    const overrideMap = new Map(
      (overrideRes.results as { day: string; status: 'Available' | 'Unavailable' }[]).map((r) => [r.day, r.status]),
    );
    const driverAvailToday = availSet.has(today);
    const driverAvailTomorrow = availSet.has(tomorrow);
    const overrideToday = overrideMap.get(today) ?? null;
    const overrideTomorrow = overrideMap.get(tomorrow) ?? null;
    const availToday = driver.status === 'Active' && (overrideToday ? overrideToday === 'Available' : driverAvailToday);
    const availTomorrow =
      driver.status === 'Active' && (overrideTomorrow ? overrideTomorrow === 'Available' : driverAvailTomorrow);
    const insBadge = vehicleExpiryBadge('Insurance', driver.insurance_expiry, today);
    const safetyBadge = vehicleExpiryBadge('Safety', driver.safety_expiry, today);
    const hasMissing =
      !driver.make ||
      !driver.model ||
      !driver.year ||
      !driver.plate ||
      !driver.r2_key ||
      !driver.insurance_expiry ||
      Boolean(insBadge && insBadge.daysLeft <= 0) ||
      !driver.safety_expiry ||
      Boolean(safetyBadge && safetyBadge.daysLeft <= 0);
    const isRed = driver.status === 'Inactive' || !availToday || hasMissing;
    return c.json({
      ok: true,
      driverId,
      day,
      status,
      today,
      tomorrow,
      driverStatus: driver.status,
      availToday,
      availTomorrow,
      overrideToday,
      overrideTomorrow,
      isRed,
    });
  }

  const label = driver.van_name || `${driver.name}'s van`;
  const msg =
    status === 'Auto'
      ? `${label} reset to Auto (driver availability) for ${day}.`
      : `${label} marked ${status} for ${day}.`;
  return c.redirect(`/fleet?success=${encodeURIComponent(msg)}#owned-${driverId}`);
});
