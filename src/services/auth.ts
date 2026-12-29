import type { Context } from 'hono';
import { getCookie, setCookie, deleteCookie } from 'hono/cookie';
import type { Station } from '../lib/constants';
import { SESSION_TTL_MS } from '../lib/constants';
import { randomToken, sha256Hex, hashPassword, verifyPassword } from '../lib/crypto';
import type { RateLimitResult } from '../durable/rate-limiter';

export type UserRole = 'admin' | 'supervisor';

export interface AuthUser {
  id: number;
  username: string;
  fullName: string;
  role: UserRole;
  station: Station | null;
  mustChangePassword: boolean;
  isAdmin: boolean;
  tokenHash: string;
}

export interface AppVariables {
  user: AuthUser | null;
  pendingCount: number;
  sundayMissingVans: string[];
}

export type AppContext = Context<{ Bindings: Env; Variables: AppVariables }>;

export function isSecureOrigin(url: URL): boolean {
  return url.protocol === 'https:';
}

export function cookieNameForUrl(url: URL): string {
  return isSecureOrigin(url) ? '__Host-flyvan' : 'flyvan_session';
}

export function getClientIp(c: AppContext): string {
  return c.req.header('cf-connecting-ip') ?? c.req.header('x-forwarded-for')?.split(',')[0]?.trim() ?? 'unknown';
}

export async function checkRateLimit(
  env: Env,
  scope: 'login' | 'sin' | 'setup',
  ip: string,
  maxAttempts = 10,
  windowMs = 60_000,
): Promise<RateLimitResult> {
  const bucketKey = `${scope}:${ip}`;
  const stub = env.RATE_LIMITER.getByName(bucketKey);
  return stub.consume(bucketKey, maxAttempts, windowMs);
}

export async function countAdmins(db: D1Database): Promise<number> {
  const row = await db
    .prepare("SELECT COUNT(*) AS n FROM users WHERE role = 'admin' AND active = 1")
    .first<{ n: number }>();
  return Number(row?.n ?? 0);
}

export async function getSessionUser(c: AppContext): Promise<AuthUser | null> {
  const url = new URL(c.req.url);
  const name = cookieNameForUrl(url);
  const raw = getCookie(c, name);
  if (!raw) return null;

  const tokenHash = await sha256Hex(raw);
  const row = await c.env.DB.prepare(
    `SELECT s.token_hash, u.id, u.username, u.full_name, u.role, u.station, u.must_change_password, u.active
     FROM sessions s
     JOIN users u ON u.id = s.user_id
     WHERE s.token_hash = ? AND s.expires_at > ?`,
  )
    .bind(tokenHash, Date.now())
    .first<{
      token_hash: string;
      id: number;
      username: string;
      full_name: string;
      role: UserRole;
      station: Station | null;
      must_change_password: number;
      active: number;
    }>();

  if (!row || row.active !== 1) return null;
  if (row.role === 'supervisor' && !row.station) return null;

  return {
    id: row.id,
    username: row.username,
    fullName: row.full_name,
    role: row.role,
    station: row.station,
    mustChangePassword: row.must_change_password === 1,
    isAdmin: row.role === 'admin',
    tokenHash: row.token_hash,
  };
}

export async function issueSession(c: AppContext, userId: number): Promise<void> {
  const rawToken = randomToken(32);
  const tokenHash = await sha256Hex(rawToken);
  const now = Date.now();
  const expiresAt = now + SESSION_TTL_MS;
  const userAgent = (c.req.header('user-agent') ?? '').slice(0, 200);

  await c.env.DB.batch([
    c.env.DB.prepare('DELETE FROM sessions WHERE expires_at <= ?').bind(now),
    c.env.DB.prepare(
      'INSERT INTO sessions (token_hash, user_id, expires_at, created_at, user_agent) VALUES (?, ?, ?, ?, ?)',
    ).bind(tokenHash, userId, expiresAt, new Date(now).toISOString(), userAgent),
  ]);

  const url = new URL(c.req.url);
  const secure = isSecureOrigin(url);
  setCookie(c, cookieNameForUrl(url), rawToken, {
    path: '/',
    httpOnly: true,
    sameSite: 'Lax',
    secure,
    maxAge: Math.floor(SESSION_TTL_MS / 1000),
  });
}

export async function clearSession(c: AppContext, tokenHash?: string): Promise<void> {
  if (tokenHash) {
    await c.env.DB.prepare('DELETE FROM sessions WHERE token_hash = ?').bind(tokenHash).run();
  }
  const url = new URL(c.req.url);
  deleteCookie(c, cookieNameForUrl(url), { path: '/', secure: isSecureOrigin(url), httpOnly: true, sameSite: 'Lax' });
}

export async function revokeUserSessions(db: D1Database, userId: number): Promise<void> {
  await db.prepare('DELETE FROM sessions WHERE user_id = ?').bind(userId).run();
}

export function stationAllowed(user: AuthUser, station: string | null | undefined): boolean {
  if (!station) return false;
  return user.isAdmin || user.station === station;
}

export async function authenticateUser(
  db: D1Database,
  username: string,
  password: string,
): Promise<{
  id: number;
  username: string;
  fullName: string;
  role: UserRole;
  station: Station | null;
  mustChangePassword: boolean;
} | null> {
  const row = await db
    .prepare(
      'SELECT id, username, full_name, role, station, password_salt, password_hash, must_change_password, active FROM users WHERE username = ? COLLATE NOCASE',
    )
    .bind(username.trim())
    .first<{
      id: number;
      username: string;
      full_name: string;
      role: UserRole;
      station: Station | null;
      password_salt: string;
      password_hash: string;
      must_change_password: number;
      active: number;
    }>();

  if (!row || row.active !== 1) return null;
  const ok = await verifyPassword(password, row.password_salt, row.password_hash);
  if (!ok) return null;

  return {
    id: row.id,
    username: row.username,
    fullName: row.full_name,
    role: row.role,
    station: row.station,
    mustChangePassword: row.must_change_password === 1,
  };
}

export async function verifyUserPassword(db: D1Database, userId: number, password: string): Promise<boolean> {
  const row = await db
    .prepare('SELECT password_salt, password_hash, active FROM users WHERE id = ?')
    .bind(userId)
    .first<{ password_salt: string; password_hash: string; active: number }>();
  if (!row || row.active !== 1) return false;
  return verifyPassword(password, row.password_salt, row.password_hash);
}

export async function createUserRecord(
  db: D1Database,
  params: {
    username: string;
    fullName: string;
    role: UserRole;
    station: Station | null;
    password: string;
    mustChangePassword?: boolean;
    createdBy?: number | null;
  },
): Promise<number> {
  const { salt, hash } = hashPassword(params.password);
  const now = new Date().toISOString();
  const res = await db
    .prepare(
      `INSERT INTO users (username, full_name, role, station, password_salt, password_hash, must_change_password, active, created_at, updated_at, created_by)
       VALUES (?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?)`,
    )
    .bind(
      params.username.trim(),
      params.fullName.trim(),
      params.role,
      params.role === 'admin' ? null : params.station,
      salt,
      hash,
      params.mustChangePassword ? 1 : 0,
      now,
      now,
      params.createdBy ?? null,
    )
    .run();

  return Number(res.meta.last_row_id);
}
