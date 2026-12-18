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

export async function ensureSchema(db: D1Database): Promise<void> {
  try {
    await db.prepare('SELECT 1 FROM users LIMIT 1').first();
    return;
  } catch {
    const statements = splitStatements(migrationSql);
    await db.batch(statements.map((stmt) => db.prepare(stmt)));
  }
}
