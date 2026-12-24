import migrationSql from '../../migrations/0001_initial.sql';
import { syncDriverOwnVanName } from './own-vans';

function splitStatements(sql: string): string[] {
  return sql
    .split(/;\s*(?:\r?\n|$)/)
    .map((s) =>
      s
        .split(/\r?\n/)
        .filter((line) => !line.trim().startsWith('--'))
        .join('\n')
        .trim(),
    )
    .filter(Boolean);
}

const schemaReadyCache = new WeakMap<D1Database, Promise<void>>();

export async function ensureSchema(db: D1Database): Promise<void> {
  const cached = schemaReadyCache.get(db);
  if (cached) return cached;

  const initPromise = (async () => {
    try {
      await db.prepare('SELECT 1 FROM users LIMIT 1').first();
    } catch {
      const statements = splitStatements(migrationSql);
      await db.batch(statements.map((stmt) => db.prepare(stmt)));
    }

    // Idempotently keep existing databases aligned with fleet.active, drivers.contracts_emailed_at, driver_vehicles.van_name, and lookup indexes
    const [fleetCols, driverCols, vehicleCols] = await db.batch([
      db.prepare('PRAGMA table_info(fleet)'),
      db.prepare('PRAGMA table_info(drivers)'),
      db.prepare('PRAGMA table_info(driver_vehicles)'),
    ]);
    const fleetColNames = new Set((fleetCols.results as { name: string }[]).map((col) => col.name));
    const hasActive = fleetColNames.has('active');
    const hasContractsEmailed = (driverCols.results as { name: string }[]).some(
      (col) => col.name === 'contracts_emailed_at',
    );
    const vehicleColNames = new Set((vehicleCols.results as { name: string }[]).map((col) => col.name));
    const hasVanName = vehicleColNames.has('van_name');
    const upgrades: D1PreparedStatement[] = [];
    if (!hasActive) {
      upgrades.push(db.prepare('ALTER TABLE fleet ADD COLUMN active INTEGER NOT NULL DEFAULT 1'));
    }
    if (!fleetColNames.has('rental_start_date')) {
      upgrades.push(db.prepare('ALTER TABLE fleet ADD COLUMN rental_start_date TEXT'));
    }
    if (!fleetColNames.has('rental_end_date')) {
      upgrades.push(db.prepare('ALTER TABLE fleet ADD COLUMN rental_end_date TEXT'));
    }
    if (!fleetColNames.has('rental_days')) {
      upgrades.push(db.prepare('ALTER TABLE fleet ADD COLUMN rental_days INTEGER'));
    }
    if (!fleetColNames.has('rental_cost_cents')) {
      upgrades.push(db.prepare('ALTER TABLE fleet ADD COLUMN rental_cost_cents INTEGER'));
    }
    if (!fleetColNames.has('insurance_expiry')) {
      upgrades.push(db.prepare('ALTER TABLE fleet ADD COLUMN insurance_expiry TEXT'));
    }
    if (!fleetColNames.has('safety_expiry')) {
      upgrades.push(db.prepare('ALTER TABLE fleet ADD COLUMN safety_expiry TEXT'));
    }
    if (!hasContractsEmailed) {
      upgrades.push(db.prepare('ALTER TABLE drivers ADD COLUMN contracts_emailed_at TEXT'));
    }
    if (!hasVanName) {
      upgrades.push(db.prepare('ALTER TABLE driver_vehicles ADD COLUMN van_name TEXT'));
    }
    if (!vehicleColNames.has('insurance_expiry')) {
      upgrades.push(db.prepare('ALTER TABLE driver_vehicles ADD COLUMN insurance_expiry TEXT'));
    }
    if (!vehicleColNames.has('safety_expiry')) {
      upgrades.push(db.prepare('ALTER TABLE driver_vehicles ADD COLUMN safety_expiry TEXT'));
    }
    upgrades.push(db.prepare('CREATE INDEX IF NOT EXISTS idx_routes_day_driver ON routes(day, driver_id)'));
    upgrades.push(db.prepare('CREATE INDEX IF NOT EXISTS idx_availability_day_driver ON availability(day, driver_id)'));
    await db.batch(upgrades);

    // Normalize legacy 'Unknown' contract state to 'No' and backfill van_name for approved own-van drivers
    await db.prepare("UPDATE drivers SET contract = 'No' WHERE contract = 'Unknown'").run();
    await db.prepare(
      `UPDATE driver_vehicles
       SET van_name = NULL
       WHERE stage = 'approved' AND choice = 'own' AND van_name IS NOT NULL
         AND driver_id IN (SELECT id FROM drivers WHERE status = 'Quit')`,
    ).run();

    const missingOwnVans = (
      await db
        .prepare(
          `SELECT d.id, d.name, d.status
           FROM driver_vehicles dv
           JOIN drivers d ON d.id = dv.driver_id
           WHERE dv.stage = 'approved'
             AND dv.choice = 'own'
             AND d.status != 'Quit'
             AND (dv.van_name IS NULL OR TRIM(dv.van_name) = '')
           ORDER BY d.id ASC`,
        )
        .all<{ id: number; name: string; status: string }>()
    ).results;
    for (const row of missingOwnVans) {
      await syncDriverOwnVanName(db, row.id, row.name, row.status);
    }
  })().catch((err) => {
    schemaReadyCache.delete(db);
    throw err;
  });

  schemaReadyCache.set(db, initPromise);
  return initPromise;
}
