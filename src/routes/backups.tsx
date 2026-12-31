import { Hono } from 'hono';
import { deleteCookie, getCookie, setCookie } from 'hono/cookie';
import { dayNow, formatTorontoTimestamp } from '../lib/constants';
import { randomToken, sealText, timingSafeEqualStr, unsealText } from '../lib/crypto';
import { emailSchema } from '../lib/validation';
import { recordAudit } from '../services/audit';
import { getClientIp, isSecureOrigin, issueSession, type AppVariables } from '../services/auth';
import {
  clearAllOperationsData,
  clearGoogleDriveBackups,
  createBackupRunRecord,
  expireStaleRunningBackups,
  formatBackupBytes,
  isBackupConfigured,
  loadBackupSettings,
  runGoogleDriveBackup,
  saveAppSetting,
  type BackupRunRow,
} from '../services/backup';
import { buildGoogleOAuthUrl, exchangeGoogleOAuthCode } from '../services/gdrive';
import { Layout } from '../views/layout';
import { Alert, Badge, Card, DataTable, Field, PrimaryButton, SecondaryButton, StatCard } from '../views/ui';

export const backupRoutes = new Hono<{ Bindings: Env; Variables: AppVariables }>();

function oauthStateCookieName(url: URL): string {
  return isSecureOrigin(url) ? '__Host-flyvan-gdrive-state' : 'flyvan_gdrive_state';
}

function statusBadge(status: string) {
  if (status === 'success') return <Badge text="Success" tone="green" />;
  if (status === 'partial') {
    return (
      <div class="space-y-0.5">
        <Badge text="Partial" tone="amber" />
        <div class="text-[10px] font-medium text-amber-700">More left</div>
      </div>
    );
  }
  if (status === 'running') return <Badge text="Running" tone="blue" />;
  return <Badge text="Failed" tone="red" />;
}

function splitTorontoDateTime(ts: string): { date: string; time: string } {
  const full = formatTorontoTimestamp(ts);
  const parts = full.split(', ');
  if (parts.length >= 3) {
    return { date: `${parts[0]}, ${parts[1]}`, time: parts.slice(2).join(', ') };
  }
  return { date: full, time: '' };
}

function summarizeBackupError(msg: string): { summary: string; raw: string | null } {
  const trimmed = msg.trim();
  const jsonStart = trimmed.indexOf('{');
  if (jsonStart >= 0) {
    try {
      const parsed = JSON.parse(trimmed.slice(jsonStart)) as { error?: { message?: string } };
      const inner = parsed?.error?.message?.trim();
      if (inner) {
        const prefix = trimmed.slice(0, jsonStart).replace(/[:\s-]+$/, '').trim();
        const summary = prefix ? `${prefix}: ${inner}` : inner;
        return { summary, raw: trimmed };
      }
    } catch {
      // fall through to plain text fallback
    }
  }
  if (trimmed.length > 180) {
    return { summary: `${trimmed.slice(0, 177)}…`, raw: trimmed };
  }
  return { summary: trimmed, raw: null };
}

backupRoutes.get('/backups', async (c) => {
  const user = c.get('user');
  if (!user) return c.redirect('/login');
  if (!user.isAdmin) return c.text('Admin access required.', 403);

  await expireStaleRunningBackups(c.env.DB);
  const url = new URL(c.req.url);
  const redirectUri = `${url.origin}/backups/oauth/callback`;
  const settings = await loadBackupSettings(c.env.DB, c.env);
  const configured = isBackupConfigured(settings);

  const [fileCountRow, runsRes] = await c.env.DB.batch([
    c.env.DB.prepare('SELECT COUNT(*) AS n, COALESCE(SUM(size_bytes), 0) AS bytes FROM backup_files'),
    c.env.DB.prepare('SELECT * FROM backup_runs ORDER BY id DESC LIMIT 30'),
  ]);
  const fileStats = (fileCountRow.results[0] as { n: number; bytes: number } | undefined) ?? { n: 0, bytes: 0 };
  const runs = runsRes.results as BackupRunRow[];
  const lastRun = runs[0] ?? null;
  const activeRun = runs.find((r) => r.status === 'running') ?? null;

  const error = c.req.query('error');
  const success = c.req.query('success');

  const connLabel = configured
    ? settings.connectedEmail
      ? settings.connectedEmail
      : 'Connected'
    : settings.clientId && settings.hasClientSecret
      ? 'Ready to Connect'
      : 'Setup Required';

  const parseRunWarnings = (detailsJson: string): string[] => {
    try {
      const parsed = JSON.parse(detailsJson) as { warnings?: unknown };
      return Array.isArray(parsed.warnings) ? parsed.warnings.map(String) : [];
    } catch {
      return [];
    }
  };

  return c.html(
    <Layout
      title="Backups"
      subtitle="Automated nightly Google Drive backups at 00:00 (America/Toronto)."
      user={user}
      activePath="/backups"
      pendingCount={c.get('pendingCount')}
      sundayMissingVans={c.get('sundayMissingVans')}
    >
      {error && <Alert message={error} tone="error" />}
      {success && <Alert message={success} tone="success" />}

      <div class="mb-6 grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
        <StatCard
          label="Google Drive"
          value={configured ? 'Connected' : 'Pending'}
          hint={connLabel}
          tone={configured ? 'success' : 'warning'}
        />
        <StatCard
          label="Daily Backup Time"
          value="00:00"
          hint="Nightly America/Toronto"
          tone="brand"
        />
        <StatCard
          label="Synced Files"
          value={Number(fileStats.n)}
          hint={`${formatBackupBytes(Number(fileStats.bytes))} tracked`}
        />
        <StatCard
          label="Last Backup"
          value={lastRun ? lastRun.status.toUpperCase() : 'None'}
          hint={lastRun ? formatTorontoTimestamp(lastRun.started_at) : 'No backup run yet'}
          tone={
            lastRun?.status === 'success'
              ? 'success'
              : lastRun?.status === 'failed'
                ? 'danger'
                : lastRun?.status === 'partial' || lastRun?.status === 'running'
                  ? 'warning'
                  : 'default'
          }
        />
      </div>

      <Card
        title="Google Drive Backup"
        subtitle={`Daily automatic backup runs every night at 00:00 America/Toronto to ${
          settings.rootFolderId ? `Folder ID ${settings.rootFolderId}` : settings.folderName
        }.`}
        actions={
          configured ? (
            <form
              method="post"
              action="/backups/run"
              data-backup-run-form
              data-active-backup-run-id={activeRun ? String(activeRun.id) : ''}
            >
              <PrimaryButton label={activeRun ? 'Backup Running…' : 'Run Backup Now'} />
            </form>
          ) : settings.clientId && settings.hasClientSecret ? (
            <a
              href="/backups/oauth/start"
              class="inline-flex h-10 shrink-0 items-center justify-center whitespace-nowrap rounded-lg bg-brand-600 px-4 text-sm font-semibold text-white shadow-xs transition hover:bg-brand-700"
            >
              Connect Google Drive (connect@flyvanexpress.com)
            </a>
          ) : undefined
        }
      >
        <div class="flex flex-wrap items-center justify-between gap-3 text-xs text-slate-600">
          <span>
            Includes <strong>Drivers/</strong> (Profile, Licence, Vehicle, Contracts, Invoices by <code>Week __ - Date</code>),{' '}
            <strong>Fleet/</strong>, <strong>Operations_Reports/</strong>, and <strong>Database_Snapshots/</strong>.
          </span>
          <span class="text-slate-500">Alerts: <code>{settings.alertEmail}</code></span>
        </div>
      </Card>

      <Card title="Backup Logs" subtitle="Recent nightly and manual backup runs with full failure reasons and warnings." className="mt-6">
        {runs.length === 0 ? (
          <p class="text-sm text-slate-500">No backup runs recorded yet.</p>
        ) : (
          <DataTable
            compact
            tableClassName="min-w-[680px] lg:min-w-0 lg:w-full lg:table-fixed"
            colClasses={[
              'lg:w-14',
              'lg:w-28',
              'lg:w-20',
              'lg:w-24',
              'lg:w-34',
              'lg:w-22',
              'lg:w-auto [overflow-wrap:anywhere]',
            ]}
            headers={['Run', 'Started', 'Trigger', 'Status', 'Files', 'Size', 'Fail Reason / Details']}
            rows={runs.map((r) => {
              const warnings = parseRunWarnings(r.details_json);
              const started = splitTorontoDateTime(r.started_at);
              const errInfo = r.error_message ? summarizeBackupError(r.error_message) : null;
              return [
                <span class="whitespace-nowrap font-semibold text-slate-900">#{r.id}</span>,
                <div class="whitespace-nowrap">
                  <div class="font-medium text-slate-900">{started.date}</div>
                  {started.time && (
                    <div class="text-[11px] text-slate-500"> {started.time}</div>
                  )}
                </div>,
                <div class="whitespace-nowrap">
                  <div>{r.trigger_kind === 'cron' ? 'Nightly' : 'Manual'}</div>
                  {r.trigger_kind === 'cron' && <div class="text-[11px] text-slate-500"> 00:00</div>}
                </div>,
                statusBadge(r.status),
                <div class="whitespace-nowrap tabular-nums">
                  <div class="font-medium text-slate-900">{r.files_uploaded} uploaded</div>
                  <div class="text-[11px] text-slate-500">
                    {' '}
                    {r.files_skipped} skip · {r.pruned_count} pruned
                  </div>
                </div>,
                <span class="whitespace-nowrap tabular-nums font-medium">{formatBackupBytes(r.bytes_uploaded)}</span>,
                errInfo ? (
                  <div class="min-w-0 text-xs font-medium text-rose-700 [overflow-wrap:anywhere]">
                    <div>{errInfo.summary}</div>
                    {errInfo.raw && (
                      <details class="mt-1">
                        <summary class="cursor-pointer text-[11px] font-normal text-slate-500 underline hover:text-slate-700">
                          Raw details
                        </summary>
                        <div class="mt-1 rounded bg-slate-50 p-1.5 font-mono text-[11px] font-normal text-slate-700 [overflow-wrap:anywhere]">
                          {errInfo.raw}
                        </div>
                      </details>
                    )}
                  </div>
                ) : warnings.length > 0 ? (
                  <div class="min-w-0 text-xs text-amber-800 [overflow-wrap:anywhere]">{warnings.join(' · ')}</div>
                ) : (
                  '—'
                ),
              ];
            })}
          />
        )}
      </Card>

      <details open={!configured} class="mt-6 rounded-2xl border border-slate-200/90 bg-white p-5 shadow-xs sm:p-6">
        <summary class="cursor-pointer list-none text-sm font-bold text-slate-800 flex items-center justify-between gap-2">
          <span>Google Drive Connection &amp; Advanced Settings</span>
          <span class="text-xs font-medium text-slate-500">{configured ? 'Click to expand' : 'Setup required'}</span>
        </summary>

        <div class="mt-5 space-y-5 border-t border-slate-200 pt-5">
          <div class="rounded-xl border border-slate-200 bg-slate-50 p-3 text-xs text-slate-700 space-y-1">
            <p class="font-semibold text-slate-900">Authorized Redirect URI:</p>
            <div class="flex flex-wrap items-center gap-2">
              <code id="gdrive-redirect-uri" class="rounded bg-white px-2 py-1 text-[11px] border border-slate-200 select-all">
                {redirectUri}
              </code>
              <SecondaryButton label="Copy URI" dataCopy="gdrive-redirect-uri" />
            </div>
          </div>

          <form method="post" action="/backups/settings" class="grid gap-3 sm:grid-cols-2">
            <Field label="Google OAuth Client ID" required className="sm:col-span-2">
              <input
                name="client_id"
                value={settings.clientId}
                placeholder="1234567890-abc....apps.googleusercontent.com"
                required
              />
            </Field>
            <Field
              label={settings.hasClientSecret ? 'Google OAuth Client Secret (Saved — leave blank to keep)' : 'Google OAuth Client Secret'}
              required={!settings.hasClientSecret}
              className="sm:col-span-2"
            >
              <input
                type="password"
                name="client_secret"
                placeholder={settings.hasClientSecret ? '•••••••• (saved securely)' : 'GOCSPX-...'}
              />
            </Field>
            <Field label="Backup Root Folder Name">
              <input name="folder_name" value={settings.folderName} placeholder="Flyvan_Backups" />
            </Field>
            <Field label="Existing Drive Folder ID (Optional)">
              <input
                name="root_folder_id"
                value={settings.rootFolderId}
                placeholder="Leave blank to auto-create"
              />
            </Field>
            <Field label="Failure Alert Email" required className="sm:col-span-2">
              <input type="email" name="alert_email" value={settings.alertEmail} required />
            </Field>
            <div class="flex flex-wrap items-center gap-3 sm:col-span-2">
              <PrimaryButton label="Save Google Drive Settings" />
              {settings.clientId && settings.hasClientSecret && (
                <a
                  href="/backups/oauth/start"
                  class="inline-flex h-10 items-center justify-center rounded-lg border border-brand-300 bg-brand-50 px-4 text-sm font-semibold text-brand-700 transition hover:bg-brand-100"
                >
                  {configured ? 'Reconnect Google Drive' : 'Connect Google Drive (connect@flyvanexpress.com)'}
                </a>
              )}
            </div>
          </form>

          <div class="flex flex-wrap items-center gap-3 border-t border-slate-200 pt-4">
            <form method="post" action="/backups/cache/reset">
              <SecondaryButton label="Reset Sync Cache" type="submit" />
            </form>
            {configured && (
              <>
                <form
                  method="post"
                  action="/backups/drive/clear"
                  data-confirm-title="Clear Google Drive Backups?"
                  data-confirm-body="This will move all existing backup folders and files inside your Google Drive backup folder to Trash and clear local backup logs. Your Google Drive connection stays active."
                  data-confirm-label="Yes, Clear Drive Backups"
                >
                  <SecondaryButton
                    label="Clear Google Drive Backups"
                    type="submit"
                    className="border-rose-300 text-rose-700 hover:bg-rose-50"
                  />
                </form>
                <form method="post" action="/backups/disconnect">
                  <SecondaryButton label="Disconnect Google Drive Token" type="submit" />
                </form>
              </>
            )}
            <form
              method="post"
              action="/backups/data/clear"
              data-confirm-title="Clear All Operations & Test Data?"
              data-confirm-body="This permanently deletes all drivers, fleet vans, availability, dispatch routes/splits, invoices, signed contracts, audit logs, uploaded driver/fleet files, and existing Google Drive backups. User logins, Google Drive connection, commission rates, and active contract templates will be kept."
              data-confirm-label="Yes, Clear All Data"
            >
              <SecondaryButton
                label="Clear All Operations & Test Data"
                type="submit"
                className="border-rose-400 text-rose-800 hover:bg-rose-50"
              />
            </form>
          </div>
        </div>
      </details>
    </Layout>,
  );
});

backupRoutes.get('/backups/status', async (c) => {
  const user = c.get('user');
  if (!user) return c.json({ ok: false, error: 'Unauthorized' }, 401);
  if (!user.isAdmin) return c.json({ ok: false, error: 'Admin access required.' }, 403);

  await expireStaleRunningBackups(c.env.DB);
  const runIdParam = Number(c.req.query('runId'));
  const runQuery =
    Number.isInteger(runIdParam) && runIdParam > 0
      ? c.env.DB.prepare('SELECT * FROM backup_runs WHERE id = ?').bind(runIdParam)
      : c.env.DB.prepare('SELECT * FROM backup_runs ORDER BY id DESC LIMIT 1');

  const [runRes, fileCountRes] = await c.env.DB.batch([
    runQuery,
    c.env.DB.prepare('SELECT COUNT(*) AS n, COALESCE(SUM(size_bytes), 0) AS bytes FROM backup_files'),
  ]);
  const run = (runRes.results[0] as BackupRunRow | undefined) ?? null;
  const stats = (fileCountRes.results[0] as { n: number; bytes: number } | undefined) ?? { n: 0, bytes: 0 };

  return c.json({
    ok: true,
    trackedFiles: Number(stats.n),
    trackedBytesLabel: formatBackupBytes(Number(stats.bytes)),
    run: run
      ? {
          id: run.id,
          status: run.status,
          triggerKind: run.trigger_kind,
          startedAt: run.started_at,
          startedLabel: formatTorontoTimestamp(run.started_at),
          finishedAt: run.finished_at,
          filesUploaded: run.files_uploaded,
          filesSkipped: run.files_skipped,
          bytesUploaded: run.bytes_uploaded,
          bytesLabel: formatBackupBytes(run.bytes_uploaded),
          prunedCount: run.pruned_count,
          errorMessage: run.error_message,
          detailsJson: run.details_json,
        }
      : null,
  });
});

backupRoutes.post('/backups/settings', async (c) => {
  const user = c.get('user');
  if (!user) return c.redirect('/login');
  if (!user.isAdmin) return c.text('Admin access required.', 403);

  const body = await c.req.parseBody();
  const clientId = String(body.client_id ?? '').trim();
  const clientSecret = String(body.client_secret ?? '').trim();
  const folderName = String(body.folder_name ?? 'Flyvan_Backups').trim() || 'Flyvan_Backups';
  const rootFolderId = String(body.root_folder_id ?? '').trim();
  const alertEmailRaw = String(body.alert_email ?? '').trim();

  if (!clientId) {
    return c.redirect('/backups?error=' + encodeURIComponent('Google OAuth Client ID is required.'));
  }
  const emailCheck = emailSchema.safeParse(alertEmailRaw);
  if (!emailCheck.success) {
    return c.redirect('/backups?error=' + encodeURIComponent('Enter a valid failure alert email address.'));
  }

  await saveAppSetting(c.env.DB, 'gdrive_client_id', clientId, c.env.DATA_KEY);
  if (clientSecret) {
    await saveAppSetting(c.env.DB, 'gdrive_client_secret', clientSecret, c.env.DATA_KEY);
  }
  await saveAppSetting(c.env.DB, 'gdrive_folder_name', folderName, c.env.DATA_KEY);
  await saveAppSetting(c.env.DB, 'gdrive_root_folder_id', rootFolderId, c.env.DATA_KEY);
  await saveAppSetting(c.env.DB, 'backup_alert_email', emailCheck.data, c.env.DATA_KEY);

  await recordAudit({
    db: c.env.DB,
    actorUserId: user.id,
    actorUsername: user.username,
    action: 'backup_settings_updated',
    targetType: 'backup',
    targetId: 'gdrive',
    details: { folderName, hasRootFolderId: Boolean(rootFolderId), alertEmail: emailCheck.data },
    ip: getClientIp(c),
    dataKey: c.env.DATA_KEY,
  });

  return c.redirect('/backups?success=' + encodeURIComponent('Saved Google Drive settings.'));
});

backupRoutes.get('/backups/oauth/start', async (c) => {
  const user = c.get('user');
  if (!user) return c.redirect('/login');
  if (!user.isAdmin) return c.text('Admin access required.', 403);

  const settings = await loadBackupSettings(c.env.DB, c.env);
  if (!settings.clientId || !settings.hasClientSecret) {
    return c.redirect('/backups?error=' + encodeURIComponent('Save Google OAuth Client ID and Client Secret first.'));
  }

  const url = new URL(c.req.url);
  const state = randomToken(24);
  const sealedState = await sealText(
    JSON.stringify({ state, userId: user.id, exp: Date.now() + 600_000 }),
    'gdrive-oauth-state',
    c.env.DATA_KEY,
  );
  setCookie(c, oauthStateCookieName(url), sealedState, {
    httpOnly: true,
    secure: isSecureOrigin(url),
    sameSite: 'Lax',
    path: '/',
    maxAge: 600,
  });

  const authUrl = buildGoogleOAuthUrl({
    clientId: settings.clientId,
    redirectUri: `${url.origin}/backups/oauth/callback`,
    state,
    loginHint: 'connect@flyvanexpress.com',
  });
  return c.redirect(authUrl);
});

backupRoutes.get('/backups/oauth/callback', async (c) => {
  const url = new URL(c.req.url);
  const cookieName = oauthStateCookieName(url);
  const rawSealedState = getCookie(c, cookieName) ?? '';
  deleteCookie(c, cookieName, { path: '/', secure: isSecureOrigin(url), httpOnly: true, sameSite: 'Lax' });

  let parsedState: { state?: string; userId?: number; exp?: number } | null = null;
  if (rawSealedState) {
    try {
      parsedState = JSON.parse(await unsealText(rawSealedState, 'gdrive-oauth-state', c.env.DATA_KEY));
    } catch {
      parsedState = null;
    }
  }

  let actor = c.get('user');
  if (!actor && parsedState?.userId && parsedState.exp && parsedState.exp > Date.now()) {
    const adminRow = await c.env.DB.prepare(
      "SELECT id, username, full_name FROM users WHERE id = ? AND role = 'admin' AND active = 1",
    )
      .bind(parsedState.userId)
      .first<{ id: number; username: string; full_name: string }>();
    if (adminRow) {
      await issueSession(c, adminRow.id);
      actor = {
        id: adminRow.id,
        username: adminRow.username,
        fullName: adminRow.full_name,
        role: 'admin',
        station: null,
        mustChangePassword: false,
        isAdmin: true,
        tokenHash: '',
      };
    }
  }

  if (!actor) return c.redirect('/login');
  if (!actor.isAdmin) return c.text('Admin access required.', 403);

  const oauthError = c.req.query('error');
  if (oauthError) {
    return c.redirect('/backups?error=' + encodeURIComponent(`Google authorization canceled: ${oauthError}`));
  }

  const state = c.req.query('state') ?? '';
  const expectedState = parsedState?.state ?? '';
  const code = c.req.query('code') ?? '';
  if (
    !expectedState ||
    !parsedState?.exp ||
    parsedState.exp <= Date.now() ||
    !state ||
    !(await timingSafeEqualStr(expectedState, state))
  ) {
    return c.redirect('/backups?error=' + encodeURIComponent('Invalid or expired Google OAuth state. Please try again.'));
  }
  if (!code) {
    return c.redirect('/backups?error=' + encodeURIComponent('Missing Google authorization code.'));
  }

  const settings = await loadBackupSettings(c.env.DB, c.env);
  if (!settings.clientId || !settings.clientSecret) {
    return c.redirect('/backups?error=' + encodeURIComponent('Google OAuth Client ID and Secret are required.'));
  }

  try {
    const exchanged = await exchangeGoogleOAuthCode({
      code,
      clientId: settings.clientId,
      clientSecret: settings.clientSecret,
      redirectUri: `${url.origin}/backups/oauth/callback`,
    });
    await saveAppSetting(c.env.DB, 'gdrive_refresh_token', exchanged.refreshToken, c.env.DATA_KEY);
    if (exchanged.email) {
      await saveAppSetting(c.env.DB, 'gdrive_connected_email', exchanged.email, c.env.DATA_KEY);
    }

    await recordAudit({
      db: c.env.DB,
      actorUserId: actor.id,
      actorUsername: actor.username,
      action: 'backup_gdrive_connected',
      targetType: 'backup',
      targetId: exchanged.email || 'gdrive',
      details: { email: exchanged.email || 'unknown' },
      ip: getClientIp(c),
      dataKey: c.env.DATA_KEY,
    });

    const msg = exchanged.email
      ? `Connected Google Drive (${exchanged.email}). You can run a test backup now.`
      : 'Connected Google Drive. You can run a test backup now.';
    return c.redirect('/backups?success=' + encodeURIComponent(msg));
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    return c.redirect('/backups?error=' + encodeURIComponent(reason));
  }
});

backupRoutes.post('/backups/disconnect', async (c) => {
  const user = c.get('user');
  if (!user) return c.redirect('/login');
  if (!user.isAdmin) return c.text('Admin access required.', 403);

  await c.env.DB.batch([
    c.env.DB.prepare("DELETE FROM app_settings WHERE key IN ('gdrive_refresh_token', 'gdrive_connected_email')"),
  ]);
  await recordAudit({
    db: c.env.DB,
    actorUserId: user.id,
    actorUsername: user.username,
    action: 'backup_gdrive_disconnected',
    targetType: 'backup',
    targetId: 'gdrive',
    details: {},
    ip: getClientIp(c),
    dataKey: c.env.DATA_KEY,
  });
  return c.redirect('/backups?success=' + encodeURIComponent('Disconnected Google Drive refresh token.'));
});

backupRoutes.post('/backups/cache/reset', async (c) => {
  const user = c.get('user');
  if (!user) return c.redirect('/login');
  if (!user.isAdmin) return c.text('Admin access required.', 403);

  await c.env.DB.batch([
    c.env.DB.prepare('DELETE FROM backup_folders'),
    c.env.DB.prepare('DELETE FROM backup_files'),
  ]);
  await recordAudit({
    db: c.env.DB,
    actorUserId: user.id,
    actorUsername: user.username,
    action: 'backup_cache_reset',
    targetType: 'backup',
    targetId: dayNow(),
    details: {},
    ip: getClientIp(c),
    dataKey: c.env.DATA_KEY,
  });
  return c.redirect('/backups?success=' + encodeURIComponent('Cleared backup sync cache. Next run will re-upload all folders and files.'));
});

backupRoutes.post('/backups/drive/clear', async (c) => {
  const user = c.get('user');
  if (!user) return c.redirect('/login');
  if (!user.isAdmin) return c.text('Admin access required.', 403);

  try {
    const { trashedCount, deletedR2Count } = await clearGoogleDriveBackups(c.env);
    await recordAudit({
      db: c.env.DB,
      actorUserId: user.id,
      actorUsername: user.username,
      action: 'backup_drive_cleared',
      targetType: 'backup',
      targetId: dayNow(),
      details: { trashedCount, deletedR2Count },
      ip: getClientIp(c),
      dataKey: c.env.DATA_KEY,
    });
    return c.redirect(
      '/backups?success=' +
        encodeURIComponent(
          `Moved ${trashedCount} backup folder(s)/file(s) to Google Drive Trash, deleted ${deletedR2Count} orphaned file(s), and cleared backup logs.`,
        ),
    );
  } catch (err) {
    const msg = err instanceof Error ? err.message : 'Failed to clear Google Drive backups.';
    return c.redirect('/backups?error=' + encodeURIComponent(msg));
  }
});

backupRoutes.post('/backups/data/clear', async (c) => {
  const user = c.get('user');
  if (!user) return c.redirect('/login');
  if (!user.isAdmin) return c.text('Admin access required.', 403);

  try {
    const { trashedDriveCount, deletedR2Count, driveWarning } = await clearAllOperationsData(c.env);
    await recordAudit({
      db: c.env.DB,
      actorUserId: user.id,
      actorUsername: user.username,
      action: 'operations_data_cleared',
      targetType: 'system',
      targetId: dayNow(),
      details: { trashedDriveCount, deletedR2Count, driveWarning: driveWarning ?? null },
      ip: getClientIp(c),
      dataKey: c.env.DATA_KEY,
    });
    const baseMsg = `Cleared all operations & test data (${deletedR2Count} stored file(s) removed, ${trashedDriveCount} Google Drive folder(s) trashed). User accounts, Drive connection, commissions, and contract templates were kept.`;
    if (driveWarning) {
      return c.redirect('/backups?error=' + encodeURIComponent(`${baseMsg} Google Drive warning: ${driveWarning}`));
    }
    return c.redirect('/backups?success=' + encodeURIComponent(baseMsg));
  } catch (err) {
    const msg = err instanceof Error ? err.message : 'Failed to clear operations data.';
    return c.redirect('/backups?error=' + encodeURIComponent(msg));
  }
});

backupRoutes.post('/backups/run', async (c) => {
  const user = c.get('user');
  if (!user) return c.redirect('/login');
  if (!user.isAdmin) return c.text('Admin access required.', 403);
  const isAsync = c.req.header('X-Flyvan-Async') === '1';

  await expireStaleRunningBackups(c.env.DB);
  const existingRunning = await c.env.DB.prepare(
    "SELECT id FROM backup_runs WHERE status = 'running' ORDER BY id DESC LIMIT 1",
  ).first<{ id: number }>();

  if (existingRunning) {
    if (isAsync) {
      return c.json({ ok: true, runId: existingRunning.id, status: 'running', alreadyRunning: true }, 202);
    }
    return c.redirect('/backups?success=' + encodeURIComponent(`Backup #${existingRunning.id} is already running in the background.`));
  }

  const runId = await createBackupRunRecord(c.env.DB, 'manual');
  const ip = getClientIp(c);
  const runAndAudit = async () => {
    const result = await runGoogleDriveBackup(c.env, 'manual', { existingRunId: runId });
    await recordAudit({
      db: c.env.DB,
      actorUserId: user.id,
      actorUsername: user.username,
      action: 'backup_manual_run',
      targetType: 'backup',
      targetId: result.runId,
      details: {
        status: result.status,
        filesUploaded: result.filesUploaded,
        filesSkipped: result.filesSkipped,
        prunedCount: result.prunedCount,
        hasMore: result.hasMore,
        errorMessage: result.errorMessage ?? null,
      },
      ip,
      dataKey: c.env.DATA_KEY,
    });
    return result;
  };

  if (isAsync) {
    try {
      c.executionCtx.waitUntil(runAndAudit());
    } catch {
      await runAndAudit();
    }
    return c.json({ ok: true, runId, status: 'running' }, 202);
  }

  const result = await runAndAudit();
  if (result.status === 'failed') {
    return c.redirect('/backups?error=' + encodeURIComponent(result.errorMessage || 'Backup failed.'));
  }
  const msg =
    `Backup ${result.status}: uploaded ${result.filesUploaded} file(s) (${formatBackupBytes(result.bytesUploaded)}), ` +
    `skipped ${result.filesSkipped} unchanged, pruned ${result.prunedCount}.` +
    (result.hasMore ? ' Click "Run Backup Now" again to finish remaining queued files.' : '');
  return c.redirect('/backups?success=' + encodeURIComponent(msg));
});
