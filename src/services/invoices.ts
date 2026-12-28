import {
  DEFAULT_COMMISSION_BPS,
  VEHICLE_DAILY_RATES_CENTS,
  offsetDay,
  type Station,
  type VehicleType,
} from '../lib/constants';

export interface InvoiceMathInput {
  intelcom_cents: number;
  commission_bps: number;
  mini_days: number;
  cargo_days: number;
  electric_days: number;
  mini_rate_cents: number;
  cargo_rate_cents: number;
  electric_rate_cents: number;
  other_deductions_cents: number;
  additions_cents: number;
  van_rental_credit_cents?: number;
}

export interface InvoiceCalculation {
  flyvan: number;
  vans: number;
  beforeWsib: number;
  wsib: number;
  vanRentalCredit: number;
  payable: number;
}

export function invoiceMath(row: InvoiceMathInput): InvoiceCalculation {
  const flyvan = Math.round((row.intelcom_cents * row.commission_bps) / 10000);
  const vans =
    row.mini_days * row.mini_rate_cents +
    row.cargo_days * row.cargo_rate_cents +
    row.electric_days * row.electric_rate_cents;
  const beforeWsib = row.intelcom_cents - flyvan - vans - row.other_deductions_cents + row.additions_cents;
  const wsib = Math.round(Math.max(0, beforeWsib) * 0.02);
  const vanRentalCredit = row.van_rental_credit_cents ?? 0;
  return {
    flyvan,
    vans,
    beforeWsib,
    wsib,
    vanRentalCredit,
    payable: beforeWsib - wsib + vanRentalCredit,
  };
}

export interface InvoiceRow extends InvoiceMathInput {
  id: number;
  driver_id: number;
  station: Station;
  week_start: string;
  source_reference: string;
  source_driver_code: string;
  notes: string;
  parcel_count: number | null;
  checked: number;
  recorded_at: string;
  finalized_at: string | null;
  name: string;
  driver_code: string;
  address: string;
  source_pdf_r2_key?: string | null;
  generated_pdf_r2_key?: string | null;
  loaned_van_dates?: string[];
}

export interface InvoicePresentation {
  m: InvoiceCalculation;
  afterCommission: number;
  quantity: string;
  charges: Array<[string, number | string, number]>;
  date: string;
  weekNumber: number;
  reference: string;
  end: string;
}

export function invoicePresentation(row: InvoiceRow): InvoicePresentation {
  const m = invoiceMath(row);
  const afterCommission = row.intelcom_cents - m.flyvan;
  const weekDate = new Date(`${row.week_start}T12:00:00Z`);
  const thursday = new Date(weekDate);
  thursday.setUTCDate(thursday.getUTCDate() + 3);
  const year = thursday.getUTCFullYear();
  const firstThursday = new Date(Date.UTC(year, 0, 4, 12));
  firstThursday.setUTCDate(firstThursday.getUTCDate() - ((firstThursday.getUTCDay() + 6) % 7) + 3);
  const weekNumber = 1 + Math.round((thursday.getTime() - firstThursday.getTime()) / 604800000);
  const date = (row.finalized_at || row.recorded_at || new Date().toISOString()).slice(0, 10);
  const quantity = row.parcel_count === null || row.parcel_count === undefined ? '—' : String(row.parcel_count);
  const loanedDates = row.loaned_van_dates ?? [];
  const loanedLabel =
    loanedDates.length > 0
      ? `Van rental (${loanedDates.map((d) => d.slice(5)).join(', ')})`
      : 'Van rental earnings';
  const loanedQty: number | string = loanedDates.length > 0 ? loanedDates.length : '';
  const charges: Array<[string, number | string, number]> = [
    ['Mini van', row.mini_days, -row.mini_days * row.mini_rate_cents],
    ['Cargo van', row.cargo_days, -row.cargo_days * row.cargo_rate_cents],
    ['Electric van', row.electric_days, -row.electric_days * row.electric_rate_cents],
    ['Other deductions', '', -row.other_deductions_cents],
    ['Additions', '', row.additions_cents],
    ['WSIB (2%)', '', -m.wsib],
    [loanedLabel, loanedQty, m.vanRentalCredit],
  ];
  const nonZeroCharges = charges.filter(([, , amount]) => amount !== 0);
  return {
    m,
    afterCommission,
    quantity,
    charges: nonZeroCharges,
    date,
    weekNumber,
    reference: `W${String(weekNumber).padStart(2, '0')}${year}-${row.driver_code || row.driver_id}`,
    end: offsetDay(row.week_start, 6),
  };
}

export async function commissionForStation(db: D1Database, station: Station): Promise<number> {
  const row = await db
    .prepare('SELECT basis_points FROM station_commission WHERE station = ?')
    .bind(station)
    .first<{ basis_points: number }>();
  return row?.basis_points ?? DEFAULT_COMMISSION_BPS[station];
}

export async function assignedVanDays(
  db: D1Database,
  driverId: number,
  station: Station,
  weekStartDay: string,
): Promise<{ mini_days: number; cargo_days: number; electric_days: number }> {
  const end = offsetDay(weekStartDay, 6);
  const days: Record<'Mini' | 'Cargo' | 'Electric', Set<string>> = {
    Mini: new Set(),
    Cargo: new Set(),
    Electric: new Set(),
  };

  const [assignedRes, borrowedRes, splitRes, borrowedSplitRes] = await db.batch([
    db
      .prepare(
        `SELECT r.day, f.vehicle_type
         FROM routes r
         JOIN fleet f ON f.id = r.van_id
         WHERE r.driver_id = ? AND r.station = ? AND r.day BETWEEN ? AND ? AND f.ownership IN ('Company', 'Rental')`,
      )
      .bind(driverId, station, weekStartDay, end),
    db
      .prepare(
        `SELECT r.day, COALESCE(dv.vehicle_type, 'Mini') AS vehicle_type
         FROM routes r
         JOIN driver_vehicles dv ON dv.driver_id = r.borrowed_van_driver_id AND dv.stage = 'approved' AND dv.choice = 'own'
         WHERE r.driver_id = ? AND r.station = ? AND r.day BETWEEN ? AND ?
           AND r.borrowed_van_driver_id IS NOT NULL AND r.borrowed_van_driver_id != r.driver_id`,
      )
      .bind(driverId, station, weekStartDay, end),
    db
      .prepare(
        `SELECT e.day, f.vehicle_type
         FROM route_events e
         JOIN fleet f ON f.id = e.recipient_van_id
         WHERE e.recipient_id = ? AND e.station = ? AND e.day BETWEEN ? AND ? AND e.kind = 'Split' AND f.ownership IN ('Company', 'Rental')`,
      )
      .bind(driverId, station, weekStartDay, end),
    db
      .prepare(
        `SELECT e.day, COALESCE(dv.vehicle_type, 'Mini') AS vehicle_type
         FROM route_events e
         JOIN driver_vehicles dv ON dv.driver_id = e.recipient_borrowed_van_driver_id AND dv.stage = 'approved' AND dv.choice = 'own'
         WHERE e.recipient_id = ? AND e.station = ? AND e.day BETWEEN ? AND ? AND e.kind = 'Split'
           AND e.recipient_borrowed_van_driver_id IS NOT NULL AND e.recipient_borrowed_van_driver_id != e.recipient_id`,
      )
      .bind(driverId, station, weekStartDay, end),
  ]);

  for (const res of [assignedRes, borrowedRes, splitRes, borrowedSplitRes]) {
    for (const r of res.results as { day: string; vehicle_type: VehicleType }[]) {
      days[r.vehicle_type]?.add(r.day);
    }
  }

  return {
    mini_days: days.Mini.size,
    cargo_days: days.Cargo.size,
    electric_days: days.Electric.size,
  };
}

export interface CrossStationVanDay {
  day: string;
  station: Station;
  vehicle_type: 'Mini' | 'Cargo' | 'Electric';
}

export async function crossStationVanDays(
  db: D1Database,
  driverId: number,
  homeStation: Station,
  weekStartDay: string,
): Promise<CrossStationVanDay[]> {
  const end = offsetDay(weekStartDay, 6);
  const [assignedRes, borrowedRes, splitRes, borrowedSplitRes] = await db.batch([
    db
      .prepare(
        `SELECT r.day, r.station, f.vehicle_type
         FROM routes r
         JOIN fleet f ON f.id = r.van_id
         WHERE r.driver_id = ? AND r.station != ? AND r.day BETWEEN ? AND ? AND f.ownership IN ('Company', 'Rental')`,
      )
      .bind(driverId, homeStation, weekStartDay, end),
    db
      .prepare(
        `SELECT r.day, r.station, COALESCE(dv.vehicle_type, 'Mini') AS vehicle_type
         FROM routes r
         JOIN driver_vehicles dv ON dv.driver_id = r.borrowed_van_driver_id AND dv.stage = 'approved' AND dv.choice = 'own'
         WHERE r.driver_id = ? AND r.station != ? AND r.day BETWEEN ? AND ?
           AND r.borrowed_van_driver_id IS NOT NULL AND r.borrowed_van_driver_id != r.driver_id`,
      )
      .bind(driverId, homeStation, weekStartDay, end),
    db
      .prepare(
        `SELECT e.day, e.station, f.vehicle_type
         FROM route_events e
         JOIN fleet f ON f.id = e.recipient_van_id
         WHERE e.recipient_id = ? AND e.station != ? AND e.day BETWEEN ? AND ? AND e.kind = 'Split' AND f.ownership IN ('Company', 'Rental')`,
      )
      .bind(driverId, homeStation, weekStartDay, end),
    db
      .prepare(
        `SELECT e.day, e.station, COALESCE(dv.vehicle_type, 'Mini') AS vehicle_type
         FROM route_events e
         JOIN driver_vehicles dv ON dv.driver_id = e.recipient_borrowed_van_driver_id AND dv.stage = 'approved' AND dv.choice = 'own'
         WHERE e.recipient_id = ? AND e.station != ? AND e.day BETWEEN ? AND ? AND e.kind = 'Split'
           AND e.recipient_borrowed_van_driver_id IS NOT NULL AND e.recipient_borrowed_van_driver_id != e.recipient_id`,
      )
      .bind(driverId, homeStation, weekStartDay, end),
  ]);

  const seen = new Set<string>();
  const out: CrossStationVanDay[] = [];
  for (const row of [
    ...(assignedRes.results as CrossStationVanDay[]),
    ...(borrowedRes.results as CrossStationVanDay[]),
    ...(splitRes.results as CrossStationVanDay[]),
    ...(borrowedSplitRes.results as CrossStationVanDay[]),
  ]) {
    const key = `${row.day}|${row.station}|${row.vehicle_type}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(row);
  }
  out.sort((a, b) => a.day.localeCompare(b.day) || a.station.localeCompare(b.station));
  return out;
}

export interface LoanedVanCreditSummary {
  driverId: number;
  driverName: string;
  driverCode: string;
  station: Station;
  vanName: string;
  vehicleType: VehicleType;
  days: number;
  dates: string[];
  creditCents: number;
  summary: string;
}

export async function loanedVanCreditsForWeek(
  db: D1Database,
  weekStartDay: string,
): Promise<Map<number, LoanedVanCreditSummary>> {
  const end = offsetDay(weekStartDay, 6);
  const rows = (
    await db
      .prepare(
        `SELECT u.owner_id AS driver_id,
                d.name AS driver_name,
                d.driver_code,
                d.station,
                COALESCE(dv.van_name, d.name || ' Own Van') AS van_name,
                COALESCE(dv.vehicle_type, 'Mini') AS vehicle_type,
                GROUP_CONCAT(u.day) AS day_list,
                COUNT(*) AS days
         FROM (
           SELECT r.borrowed_van_driver_id AS owner_id, r.day
           FROM routes r
           WHERE r.day BETWEEN ? AND ?
             AND r.borrowed_van_driver_id IS NOT NULL
             AND r.borrowed_van_driver_id != r.driver_id
           UNION
           SELECT e.recipient_borrowed_van_driver_id AS owner_id, e.day
           FROM route_events e
           WHERE e.day BETWEEN ? AND ?
             AND e.kind = 'Split'
             AND e.recipient_borrowed_van_driver_id IS NOT NULL
             AND e.recipient_borrowed_van_driver_id != e.recipient_id
         ) u
         JOIN drivers d ON d.id = u.owner_id
         JOIN driver_vehicles dv ON dv.driver_id = u.owner_id AND dv.stage = 'approved' AND dv.choice = 'own'
         GROUP BY u.owner_id`,
      )
      .bind(weekStartDay, end, weekStartDay, end)
      .all<{
        driver_id: number;
        driver_name: string;
        driver_code: string;
        station: Station;
        van_name: string;
        vehicle_type: VehicleType;
        day_list: string | null;
        days: number;
      }>()
  ).results;

  const out = new Map<number, LoanedVanCreditSummary>();
  for (const r of rows) {
    const vehicleType: VehicleType =
      r.vehicle_type === 'Cargo' || r.vehicle_type === 'Electric' ? r.vehicle_type : 'Mini';
    const rate = VEHICLE_DAILY_RATES_CENTS[vehicleType] ?? 6000;
    const dates = String(r.day_list ?? '')
      .split(',')
      .filter(Boolean)
      .sort();
    const days = dates.length || Number(r.days);
    const creditCents = days * rate;
    out.set(r.driver_id, {
      driverId: r.driver_id,
      driverName: r.driver_name,
      driverCode: r.driver_code,
      station: r.station,
      vanName: r.van_name,
      vehicleType,
      days,
      dates,
      creditCents,
      summary: `Loaned ${r.van_name} (${vehicleType}) · ${days} day${days === 1 ? '' : 's'}`,
    });
  }
  return out;
}

export async function loanedVanDatesForDriverWeek(
  db: D1Database,
  driverId: number,
  weekStartDay: string,
): Promise<string[]> {
  const end = offsetDay(weekStartDay, 6);
  const res = await db
    .prepare(
      `SELECT day FROM (
         SELECT r.day
         FROM routes r
         WHERE r.borrowed_van_driver_id = ? AND r.driver_id != ? AND r.day BETWEEN ? AND ?
         UNION
         SELECT e.day
         FROM route_events e
         WHERE e.recipient_borrowed_van_driver_id = ? AND e.recipient_id != ? AND e.kind = 'Split' AND e.day BETWEEN ? AND ?
       )
       ORDER BY day`,
    )
    .bind(driverId, driverId, weekStartDay, end, driverId, driverId, weekStartDay, end)
    .all<{ day: string }>();
  return res.results.map((r) => r.day);
}
