import { ownVanInitials } from '../lib/constants';

export async function nextOwnVanName(
  db: D1Database,
  driverName: string,
  excludeDriverId?: number,
): Promise<string> {
  const prefix = ownVanInitials(driverName);
  const res = await db
    .prepare(
      `SELECT dv.driver_id, dv.van_name
       FROM driver_vehicles dv
       JOIN drivers d ON d.id = dv.driver_id
       WHERE dv.stage = 'approved'
         AND dv.choice = 'own'
         AND d.status != 'Quit'
         AND dv.van_name IS NOT NULL`,
    )
    .all<{ driver_id: number; van_name: string }>();

  const used = new Set(
    res.results
      .filter((r) => r.driver_id !== excludeDriverId)
      .map((r) => r.van_name.trim().toUpperCase())
      .filter(Boolean),
  );

  for (let n = 1; n <= 999; n++) {
    const candidate = `${prefix}${String(n).padStart(2, '0')}`;
    if (!used.has(candidate)) return candidate;
  }
  return `${prefix}${excludeDriverId ?? Date.now()}`;
}

export async function syncDriverOwnVanName(
  db: D1Database,
  driverId: number,
  driverName: string,
  status: string,
): Promise<string | null> {
  const existing = await db
    .prepare("SELECT choice, van_name FROM driver_vehicles WHERE driver_id = ? AND stage = 'approved'")
    .bind(driverId)
    .first<{ choice: string; van_name: string | null }>();

  if (!existing || existing.choice !== 'own') {
    return null;
  }

  if (status === 'Quit') {
    if (existing.van_name !== null) {
      await db
        .prepare("UPDATE driver_vehicles SET van_name = NULL WHERE driver_id = ? AND stage = 'approved'")
        .bind(driverId)
        .run();
    }
    return null;
  }

  const expectedPrefix = ownVanInitials(driverName);
  const current = existing.van_name?.trim().toUpperCase() ?? '';
  if (current && new RegExp(`^${expectedPrefix}\\d{2,}$`).test(current)) {
    return current;
  }

  const nextName = await nextOwnVanName(db, driverName, driverId);
  await db
    .prepare("UPDATE driver_vehicles SET van_name = ? WHERE driver_id = ? AND stage = 'approved'")
    .bind(nextName, driverId)
    .run();
  return nextName;
}
