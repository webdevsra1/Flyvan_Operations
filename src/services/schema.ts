import migrationSql from '../../migrations/0001_initial.sql';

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

    // Idempotently keep existing databases aligned with fleet.active, drivers.contracts_emailed_at, and lookup indexes
    const [fleetCols, driverCols] = await db.batch([
      db.prepare('PRAGMA table_info(fleet)'),
      db.prepare('PRAGMA table_info(drivers)'),
    ]);
    const hasActive = (fleetCols.results as { name: string }[]).some((col) => col.name === 'active');
    const hasContractsEmailed = (driverCols.results as { name: string }[]).some(
      (col) => col.name === 'contracts_emailed_at',
    );
    const upgrades: D1PreparedStatement[] = [];
    if (!hasActive) {
      upgrades.push(db.prepare('ALTER TABLE fleet ADD COLUMN active INTEGER NOT NULL DEFAULT 1'));
    }
    if (!hasContractsEmailed) {
      upgrades.push(db.prepare('ALTER TABLE drivers ADD COLUMN contracts_emailed_at TEXT'));
    }
    upgrades.push(db.prepare('CREATE INDEX IF NOT EXISTS idx_routes_day_driver ON routes(day, driver_id)'));
    upgrades.push(db.prepare('CREATE INDEX IF NOT EXISTS idx_availability_day_driver ON availability(day, driver_id)'));
    await db.batch(upgrades);
  })().catch((err) => {
    schemaReadyCache.delete(db);
    throw err;
  });

  schemaReadyCache.set(db, initPromise);
  return initPromise;
}
