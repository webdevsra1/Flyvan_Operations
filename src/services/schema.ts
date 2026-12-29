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

    // Idempotently keep existing databases aligned with fleet, driver_vehicles, dispatch, and invoice columns
    const [fleetCols, driverCols, vehicleCols, routeCols, eventCols, invoiceCols] = await db.batch([
      db.prepare('PRAGMA table_info(fleet)'),
      db.prepare('PRAGMA table_info(drivers)'),
      db.prepare('PRAGMA table_info(driver_vehicles)'),
      db.prepare('PRAGMA table_info(routes)'),
      db.prepare('PRAGMA table_info(route_events)'),
      db.prepare('PRAGMA table_info(invoice_checks)'),
    ]);
    const fleetColNames = new Set((fleetCols.results as { name: string }[]).map((col) => col.name));
    const hasActive = fleetColNames.has('active');
    const hasContractsEmailed = (driverCols.results as { name: string }[]).some(
      (col) => col.name === 'contracts_emailed_at',
    );
    const vehicleColNames = new Set((vehicleCols.results as { name: string }[]).map((col) => col.name));
    const routeColNames = new Set((routeCols.results as { name: string }[]).map((col) => col.name));
    const eventColNames = new Set((eventCols.results as { name: string }[]).map((col) => col.name));
    const invoiceColNames = new Set((invoiceCols.results as { name: string }[]).map((col) => col.name));
    const hasVanName = vehicleColNames.has('van_name');
    const upgrades: D1PreparedStatement[] = [];
    if (!hasActive) {
      upgrades.push(db.prepare('ALTER TABLE fleet ADD COLUMN active INTEGER NOT NULL DEFAULT 1'));
    }
    if (!fleetColNames.has('available')) {
      upgrades.push(db.prepare('ALTER TABLE fleet ADD COLUMN available INTEGER NOT NULL DEFAULT 1'));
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
    if (!vehicleColNames.has('vehicle_type')) {
      upgrades.push(db.prepare("ALTER TABLE driver_vehicles ADD COLUMN vehicle_type TEXT NOT NULL DEFAULT 'Mini'"));
    }
    if (!vehicleColNames.has('insurance_expiry')) {
      upgrades.push(db.prepare('ALTER TABLE driver_vehicles ADD COLUMN insurance_expiry TEXT'));
    }
    if (!vehicleColNames.has('safety_expiry')) {
      upgrades.push(db.prepare('ALTER TABLE driver_vehicles ADD COLUMN safety_expiry TEXT'));
    }
    if (!routeColNames.has('borrowed_van_driver_id')) {
      upgrades.push(db.prepare('ALTER TABLE routes ADD COLUMN borrowed_van_driver_id INTEGER REFERENCES drivers(id) ON DELETE SET NULL'));
    }
    if (!eventColNames.has('recipient_borrowed_van_driver_id')) {
      upgrades.push(
        db.prepare('ALTER TABLE route_events ADD COLUMN recipient_borrowed_van_driver_id INTEGER REFERENCES drivers(id) ON DELETE SET NULL'),
      );
    }
    if (!invoiceColNames.has('van_rental_credit_cents')) {
      upgrades.push(db.prepare('ALTER TABLE invoice_checks ADD COLUMN van_rental_credit_cents INTEGER NOT NULL DEFAULT 0'));
    }
    upgrades.push(
      db.prepare(
        `CREATE TABLE IF NOT EXISTS driver_van_overrides (
           driver_id INTEGER NOT NULL REFERENCES drivers(id) ON DELETE CASCADE,
           day TEXT NOT NULL,
           status TEXT NOT NULL CHECK (status IN ('Available', 'Unavailable')),
           updated_at TEXT NOT NULL,
           updated_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
           PRIMARY KEY (driver_id, day)
         )`,
      ),
    );
    upgrades.push(
      db.prepare(
        `CREATE TABLE IF NOT EXISTS app_settings (
           key TEXT PRIMARY KEY,
           value_encrypted TEXT NOT NULL,
           updated_at TEXT NOT NULL
         )`,
      ),
    );
    upgrades.push(
      db.prepare(
        `CREATE TABLE IF NOT EXISTS backup_folders (
           path TEXT PRIMARY KEY,
           gdrive_folder_id TEXT NOT NULL,
           updated_at TEXT NOT NULL
         )`,
      ),
    );
    upgrades.push(
      db.prepare(
        `CREATE TABLE IF NOT EXISTS backup_files (
           logical_path TEXT PRIMARY KEY,
           sha256 TEXT NOT NULL,
           gdrive_file_id TEXT NOT NULL,
           size_bytes INTEGER NOT NULL DEFAULT 0,
           synced_at TEXT NOT NULL
         )`,
      ),
    );
    upgrades.push(
      db.prepare(
        `CREATE TABLE IF NOT EXISTS backup_runs (
           id INTEGER PRIMARY KEY AUTOINCREMENT,
           started_at TEXT NOT NULL,
           finished_at TEXT,
           trigger_kind TEXT NOT NULL,
           status TEXT NOT NULL,
           files_uploaded INTEGER NOT NULL DEFAULT 0,
           files_skipped INTEGER NOT NULL DEFAULT 0,
           bytes_uploaded INTEGER NOT NULL DEFAULT 0,
           pruned_count INTEGER NOT NULL DEFAULT 0,
           error_message TEXT,
           details_json TEXT NOT NULL DEFAULT '{}'
         )`,
      ),
    );
    upgrades.push(db.prepare('CREATE INDEX IF NOT EXISTS idx_backup_runs_started ON backup_runs(started_at DESC)'));
    upgrades.push(db.prepare('CREATE INDEX IF NOT EXISTS idx_routes_day_driver ON routes(day, driver_id)'));
    upgrades.push(db.prepare('CREATE INDEX IF NOT EXISTS idx_availability_day_driver ON availability(day, driver_id)'));
    await db.batch(upgrades);

    // Normalize legacy 'Unknown' contract state to 'No', backfill vehicle_type & van_name for approved own-van drivers
    await db.prepare("UPDATE drivers SET contract = 'No' WHERE contract = 'Unknown'").run();
    await db.prepare("UPDATE driver_vehicles SET vehicle_type = 'Mini' WHERE vehicle_type IS NULL OR TRIM(vehicle_type) = ''").run();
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
