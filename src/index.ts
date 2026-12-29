import { Hono } from 'hono';
import { dayNow, torontoHourNow, weekdayIndex } from './lib/constants';
import { assertValidDataKey } from './lib/crypto';
import { logJson } from './services/audit';
import { getSessionUser, isSecureOrigin, type AppVariables } from './services/auth';
import { hasCronBackupRunToday, isBackupConfigured, loadBackupSettings, runGoogleDriveBackup } from './services/backup';
import { ensureSchema } from './services/schema';
import { authRoutes } from './routes/auth';
import { userRoutes } from './routes/users';
import { contractRoutes } from './routes/contracts';
import { onboardingRoutes } from './routes/onboarding';
import { driverRoutes } from './routes/drivers';
import { fleetRoutes } from './routes/fleet';
import { availabilityRoutes } from './routes/availability';
import { dispatchRoutes } from './routes/dispatch';
import { financeRoutes } from './routes/finance';
import { auditRoutes } from './routes/audit';
import { backupRoutes } from './routes/backups';
import { dashboardRoutes } from './routes/dashboard';
import { ErrorPage } from './views/layout';

export { RateLimiter } from './durable/rate-limiter';

const app = new Hono<{ Bindings: Env; Variables: AppVariables }>();

// Global security headers + Origin CSRF guard + session/badge hydration
app.use('*', async (c, next) => {
  const url = new URL(c.req.url);
  const secure = isSecureOrigin(url);

  const isInlinePdf =
    /^\/onboard\/[^/]+\/contracts\/\d+$/.test(url.pathname) ||
    /^\/drivers\/\d+\/contracts\/\d+\/pdf$/.test(url.pathname);

  c.header('Cache-Control', isInlinePdf ? 'private, must-revalidate' : 'no-store');
  c.header('Referrer-Policy', 'strict-origin');
  c.header('X-Content-Type-Options', 'nosniff');
  c.header(
    'Content-Security-Policy',
    isInlinePdf
      ? "frame-ancestors 'none'"
      : "default-src 'none'; img-src 'self' data: blob:; style-src 'self'; script-src 'self'; worker-src 'self' blob:; connect-src 'self'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'",
  );
  if (secure) {
    c.header('Strict-Transport-Security', 'max-age=31536000');
  }

  if (c.req.method === 'GET' && url.pathname === '/healthz') {
    return next();
  }

  assertValidDataKey(c.env.DATA_KEY);

  if (c.req.method === 'POST') {
    const reqOrigin = c.req.header('origin');
    if (!reqOrigin || reqOrigin !== url.origin) {
      return c.html(
        ErrorPage({
          title: 'Request Blocked',
          message: 'Invalid request origin. Open Flyvan Express directly at its configured address.',
          showHome: false,
        }),
        403,
      );
    }
  }

  c.set('user', null);
  c.set('pendingCount', 0);
  c.set('sundayMissingVans', []);

  // Load authenticated staff context when visiting non-public routes
  const isPublic =
    url.pathname === '/login' ||
    url.pathname === '/setup' ||
    url.pathname === '/submitted' ||
    url.pathname.startsWith('/onboard/');

  if (!isPublic) {
    await ensureSchema(c.env.DB);
    const user = await getSessionUser(c);
    c.set('user', user);

    if (user && user.mustChangePassword && !['/account/password', '/logout'].includes(url.pathname)) {
      return c.redirect('/account/password?forced=1');
    }

    const skipBadges =
      url.pathname.startsWith('/api/') ||
      url.pathname === '/backups/status' ||
      url.pathname === '/logout' ||
      url.pathname.endsWith('.csv') ||
      url.pathname.endsWith('/pdf') ||
      url.pathname.includes('/licence/') ||
      url.pathname.includes('/registration') ||
      (c.req.method !== 'GET' && !url.pathname.endsWith('/sin') && url.pathname !== '/dispatch/import');

    if (user && !skipBadges) {
      const today = dayNow();
      const pendingStmt = user.isAdmin
        ? c.env.DB.prepare('SELECT COUNT(*) AS n FROM submissions')
        : c.env.DB.prepare(
            'SELECT COUNT(*) AS n FROM submissions s JOIN drivers d ON d.id = s.driver_id WHERE d.station = ?',
          ).bind(user.station);

      if (weekdayIndex(today) === 6) {
        const missingStmt = user.isAdmin
          ? c.env.DB.prepare(
              "SELECT name FROM fleet WHERE ownership = 'Company' AND active = 1 AND id NOT IN (SELECT van_id FROM fleet_mileage WHERE day = ?) ORDER BY station, name",
            ).bind(today)
          : c.env.DB.prepare(
              "SELECT name FROM fleet WHERE ownership = 'Company' AND active = 1 AND station = ? AND id NOT IN (SELECT van_id FROM fleet_mileage WHERE day = ?) ORDER BY name",
            ).bind(user.station, today);
        const [pendingRes, missingRes] = await c.env.DB.batch([pendingStmt, missingStmt]);
        c.set('pendingCount', Number((pendingRes.results[0] as { n: number } | undefined)?.n ?? 0));
        c.set('sundayMissingVans', (missingRes.results as { name: string }[]).map((r) => r.name));
      } else {
        const pendingRow = await pendingStmt.first<{ n: number }>();
        c.set('pendingCount', Number(pendingRow?.n ?? 0));
        c.set('sundayMissingVans', []);
      }
    }
  }

  return next();
});

app.get('/healthz', (c) => c.text('ok'));

app.route('/', authRoutes);
app.route('/', userRoutes);
app.route('/', contractRoutes);
app.route('/', onboardingRoutes);
app.route('/', driverRoutes);
app.route('/', fleetRoutes);
app.route('/', availabilityRoutes);
app.route('/', dispatchRoutes);
app.route('/', financeRoutes);
app.route('/', auditRoutes);
app.route('/', backupRoutes);
app.route('/', dashboardRoutes);

app.notFound((c) => {
  return c.html(
    ErrorPage({
      title: 'Page Not Found',
      message: 'The requested page could not be found.',
      user: c.get('user'),
    }),
    404,
  );
});

app.onError((err, c) => {
  const url = new URL(c.req.url);
  logJson('error', 'Unhandled Worker exception', {
    path: url.pathname,
    method: c.req.method,
    error: err instanceof Error ? err.message : String(err),
  });
  return c.html(
    ErrorPage({
      title: 'Request Error',
      message: 'The request could not be completed. Please try again.',
      user: c.get('user'),
    }),
    500,
  );
});

export default {
  fetch: app.fetch,
  async scheduled(_controller: ScheduledController, env: Env, ctx: ExecutionContext) {
    ctx.waitUntil(
      (async () => {
        await ensureSchema(env.DB);
        const res = await env.DB.prepare('DELETE FROM sessions WHERE expires_at <= ?')
          .bind(Date.now())
          .run();
        logJson('info', 'Scheduled expired-session cleanup complete', {
          deleted: Number(res.meta.changes ?? 0),
        });

        if (torontoHourNow() === 0) {
          const today = dayNow();
          const settings = await loadBackupSettings(env.DB, env);
          if (isBackupConfigured(settings) && !(await hasCronBackupRunToday(env.DB, today))) {
            await runGoogleDriveBackup(env, 'cron');
          }
        }
      })(),
    );
  },
};
