import { DurableObject } from 'cloudflare:workers';

export interface RateLimitResult {
  allowed: boolean;
  remaining: number;
  resetAt: number;
}

export class RateLimiter extends DurableObject<Env> {
  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    ctx.blockConcurrencyWhile(async () => {
      this.ctx.storage.sql.exec(`
        CREATE TABLE IF NOT EXISTS rate_limits (
          bucket TEXT PRIMARY KEY,
          count INTEGER NOT NULL,
          expires_at INTEGER NOT NULL
        )
      `);
    });
  }

  async consume(bucket: string, maxAttempts = 10, windowMs = 60_000): Promise<RateLimitResult> {
    const now = Date.now();
    this.ctx.storage.sql.exec('DELETE FROM rate_limits WHERE expires_at <= ?', now);

    const rows = [
      ...this.ctx.storage.sql.exec<{ count: number; expires_at: number }>(
        'SELECT count, expires_at FROM rate_limits WHERE bucket = ?',
        bucket,
      ),
    ];

    const current = rows[0];
    if (!current || current.expires_at <= now) {
      const expiresAt = now + windowMs;
      this.ctx.storage.sql.exec(
        'INSERT INTO rate_limits (bucket, count, expires_at) VALUES (?, 1, ?) ON CONFLICT(bucket) DO UPDATE SET count = 1, expires_at = excluded.expires_at',
        bucket,
        expiresAt,
      );
      return { allowed: true, remaining: Math.max(0, maxAttempts - 1), resetAt: expiresAt };
    }

    const nextCount = current.count + 1;
    this.ctx.storage.sql.exec('UPDATE rate_limits SET count = ? WHERE bucket = ?', nextCount, bucket);
    return {
      allowed: nextCount <= maxAttempts,
      remaining: Math.max(0, maxAttempts - nextCount),
      resetAt: current.expires_at,
    };
  }
}
