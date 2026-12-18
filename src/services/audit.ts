import { sha256Hex } from '../lib/crypto';
import type { Station } from '../lib/constants';

export interface AuditInput {
  db: D1Database;
  actorUserId?: number | null;
  actorUsername: string;
  action: string;
  targetType: string;
  targetId: string | number;
  station?: Station | null;
  details?: Record<string, unknown>;
  ip?: string;
  dataKey: string;
}

export function logJson(level: 'info' | 'warn' | 'error', message: string, meta: Record<string, unknown> = {}): void {
  const payload = JSON.stringify({ level, message, timestamp: new Date().toISOString(), ...meta });
  if (level === 'error') console.error(payload);
  else if (level === 'warn') console.warn(payload);
  else console.log(payload);
}

export async function hashIp(ip: string | undefined, dataKey: string): Promise<string> {
  if (!ip) return '';
  return sha256Hex(`${dataKey}:${ip}`);
}

export async function recordAudit(input: AuditInput): Promise<void> {
  const ipDigest = await hashIp(input.ip, input.dataKey);
  await input.db
    .prepare(
      `INSERT INTO audit_logs (actor_user_id, actor_username, action, target_type, target_id, station, details_json, ip_hash, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .bind(
      input.actorUserId ?? null,
      input.actorUsername,
      input.action,
      input.targetType,
      String(input.targetId),
      input.station ?? null,
      JSON.stringify(input.details ?? {}),
      ipDigest,
      new Date().toISOString(),
    )
    .run();
}
