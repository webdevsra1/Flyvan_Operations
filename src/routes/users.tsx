import { Hono } from 'hono';
import { STATIONS, type Station } from '../lib/constants';
import { hashPassword } from '../lib/crypto';
import { emailSchema, passwordSchema, usernameSchema } from '../lib/validation';
import {
  countAdmins,
  createUserRecord,
  getClientIp,
  revokeUserSessions,
  type AppVariables,
  type UserRole,
} from '../services/auth';
import { recordAudit } from '../services/audit';
import { isEmailConfigured, sendTestEmail } from '../services/email';
import { generateOneTimePassword } from './auth';
import { Layout } from '../views/layout';
import { Alert, Badge, Card, Field, PrimaryButton } from '../views/ui';

export const userRoutes = new Hono<{ Bindings: Env; Variables: AppVariables }>();

interface UserRow {
  id: number;
  username: string;
  full_name: string;
  role: UserRole;
  station: Station | null;
  must_change_password: number;
  active: number;
  created_at: string;
}

async function loadUsers(db: D1Database): Promise<UserRow[]> {
  const res = await db
    .prepare(
      'SELECT id, username, full_name, role, station, must_change_password, active, created_at FROM users ORDER BY role ASC, station ASC, username ASC',
    )
    .all<UserRow>();
  return res.results;
}

userRoutes.get('/users', async (c) => {
  const actor = c.get('user');
  if (!actor) return c.redirect('/login');
  if (!actor.isAdmin) return c.text('Admin access required.', 403);

  const users = await loadUsers(c.env.DB);
  const error = c.req.query('error');
  const success = c.req.query('success');
  const emailReady = isEmailConfigured(c.env);
  const emailFrom = c.env.EMAIL_FROM?.trim() || '';

  return c.html(
    <Layout
      title="Users & Access Control"
      subtitle="Create and manage Administrator and station-scoped Supervisor accounts."
      user={actor}
      activePath="/users"
      pendingCount={c.get('pendingCount')}
      sundayMissingVans={c.get('sundayMissingVans')}
    >
      {error && <Alert message={error} tone="error" />}
      {success && <Alert message={success} tone="success" />}

      <Card
        title="Email Delivery (Resend)"
        subtitle="Used for onboarding invite links, signed contract copies on approval, and weekly invoice statements."
      >
        <div class="flex flex-wrap items-center justify-between gap-3">
          <div class="flex flex-wrap items-center gap-2 text-sm text-slate-700">
            <Badge
              text={emailReady ? 'Configured' : 'Missing Secrets'}
              tone={emailReady ? 'green' : 'amber'}
            />
            {emailReady ? (
              <span>
                Sending from <strong class="font-mono text-xs text-slate-900">{emailFrom}</strong>
              </span>
            ) : (
              <span>
                Set <code class="font-mono text-xs">RESEND_API_KEY</code> and{' '}
                <code class="font-mono text-xs">EMAIL_FROM</code> in Cloudflare Worker secrets.
              </span>
            )}
          </div>
          {emailReady && (
            <form method="post" action="/users/email-test" class="flex flex-wrap items-end gap-2">
              <Field label="Send Test To" className="w-60">
                <input name="to" type="email" required maxlength={160} placeholder="you@flyvanexpress.com" />
              </Field>
              <button
                type="submit"
                class="inline-flex h-10 shrink-0 items-center justify-center rounded-lg border border-brand-200 bg-brand-50 px-3.5 text-xs font-semibold text-brand-700 hover:bg-brand-100 cursor-pointer"
              >
                Send Test Email
              </button>
            </form>
          )}
        </div>
      </Card>

      <Card
        title="Create User Account"
        subtitle="Set a password directly or leave blank to auto-generate a strong one-time password."
      >
        <form method="post" action="/users" class="grid items-start gap-4 sm:grid-cols-2 lg:grid-cols-3">
          <Field label="Full Name" required>
            <input name="full_name" type="text" required maxlength={100} placeholder="e.g. Jordan Smith" />
          </Field>
          <Field label="Username" required hint="3–40 chars (letters, numbers, ., _, -)">
            <input name="username" type="text" required minlength={3} maxlength={40} autocomplete="off" />
          </Field>
          <Field label="Role" required>
            <select name="role" data-role-select>
              <option value="supervisor">Station Supervisor</option>
              <option value="admin">Administrator (All Stations)</option>
            </select>
          </Field>
          <div data-role-station>
            <Field label="Station" required>
              <select name="station" required>
                {STATIONS.map((s) => (
                  <option value={s}>{s}</option>
                ))}
              </select>
            </Field>
          </div>
          <div data-role-all-stations class="hidden">
            <div class="flex flex-col gap-1.5">
              <span class="block text-xs font-semibold uppercase tracking-wide leading-4 text-slate-700">Station Access</span>
              <div class="flex h-10 w-full items-center rounded-lg border border-brand-200 bg-brand-50 px-3 text-xs font-semibold text-brand-700">
                All stations (Ottawa &amp; Pembroke)
              </div>
            </div>
          </div>
          <Field label="Initial Password" hint="Optional: leave empty to auto-generate">
            <input name="password" type="password" minlength={10} maxlength={128} autocomplete="new-password" />
          </Field>
          <div class="flex flex-col justify-end space-y-2">
            <label class="flex items-center gap-2 text-sm text-slate-700">
              <input type="checkbox" name="must_change_password" value="yes" checked />
              <span>Require password change on first login</span>
            </label>
            <PrimaryButton label="Create Account" className="w-full" />
          </div>
        </form>
      </Card>

      <Card title={`Staff Accounts (${users.length})`}>
        <div class="space-y-3">
          {users.map((u) => (
            <div class="rounded-xl border border-slate-200 bg-slate-50/50 p-4">
              <div class="flex flex-wrap items-center justify-between gap-2 border-b border-slate-200 pb-3">
                <div class="flex flex-wrap items-center gap-2">
                  <strong class="text-base text-slate-900">{u.full_name}</strong>
                  <span class="text-sm font-mono text-brand-700">@{u.username}</span>
                  <Badge text={u.role === 'admin' ? 'Admin' : `Supervisor · ${u.station}`} tone={u.role === 'admin' ? 'purple' : 'blue'} />
                  <Badge text={u.active ? 'Active' : 'Disabled'} tone={u.active ? 'green' : 'red'} />
                  {u.must_change_password === 1 && <Badge text="Must change password" tone="amber" />}
                  {u.id === actor.id && <Badge text="You" tone="slate" />}
                </div>
                <span class="text-xs text-slate-500">Created {u.created_at.slice(0, 10)}</span>
              </div>

              <div class="mt-3 space-y-3">
                <form
                  method="post"
                  action={`/users/${u.id}/update`}
                  class="grid items-end gap-2.5 sm:grid-cols-2 lg:grid-cols-[minmax(0,1fr)_8.5rem_8rem_7rem_auto]"
                >
                  <Field label="Full Name">
                    <input name="full_name" type="text" required maxlength={100} value={u.full_name} />
                  </Field>
                  <Field label="Role">
                    <select name="role" data-role-select>
                      <option value="supervisor" selected={u.role === 'supervisor'}>Supervisor</option>
                      <option value="admin" selected={u.role === 'admin'}>Admin</option>
                    </select>
                  </Field>
                  <div data-role-station class={u.role === 'admin' ? 'hidden' : ''}>
                    <Field label="Station" required>
                      <select name="station" required={u.role !== 'admin'}>
                        {STATIONS.map((s) => (
                          <option value={s} selected={u.station === s}>{s}</option>
                        ))}
                      </select>
                    </Field>
                  </div>
                  <div data-role-all-stations class={u.role === 'admin' ? '' : 'hidden'}>
                    <div class="flex flex-col gap-1.5">
                      <span class="block text-xs font-semibold uppercase tracking-wide leading-4 text-slate-700">Station</span>
                      <div class="flex h-10 w-full items-center justify-center rounded-lg border border-brand-200 bg-brand-50 px-2.5 text-center text-xs font-semibold text-brand-700">
                        All stations
                      </div>
                    </div>
                  </div>
                  <Field label="Status">
                    <select name="active">
                      <option value="1" selected={u.active === 1}>Active</option>
                      <option value="0" selected={u.active === 0}>Disabled</option>
                    </select>
                  </Field>
                  <button
                    type="submit"
                    class="inline-flex h-10 shrink-0 items-center justify-center rounded-lg bg-slate-800 px-4 text-xs font-semibold text-white hover:bg-slate-900 cursor-pointer"
                  >
                    Save
                  </button>
                </form>

                <div class="flex flex-wrap items-end justify-between gap-2.5 border-t border-slate-200/80 pt-3">
                  <form method="post" action={`/users/${u.id}/reset-password`} class="flex flex-1 flex-wrap items-end gap-2 sm:max-w-md">
                    <Field label="New Password" className="min-w-[180px] flex-1">
                      <input
                        name="password"
                        type="password"
                        minlength={10}
                        maxlength={128}
                        autocomplete="new-password"
                        placeholder="Leave blank to auto-generate"
                      />
                    </Field>
                    <button
                      type="submit"
                      class="inline-flex h-10 shrink-0 items-center justify-center whitespace-nowrap rounded-lg border border-slate-300 bg-white px-3.5 text-xs font-semibold text-slate-700 hover:bg-slate-100 cursor-pointer"
                    >
                      Reset PW
                    </button>
                  </form>

                  {u.id !== actor.id && (
                    <form
                      method="post"
                      action={`/users/${u.id}/delete`}
                      data-confirm-title={`Remove @${u.username}?`}
                      data-confirm-body={`Are you sure you want to permanently remove "${u.full_name}" (@${u.username})? Their active sessions will be revoked immediately.`}
                      data-confirm-label="Yes, Remove User"
                    >
                      <button
                        type="submit"
                        class="inline-flex h-10 shrink-0 items-center justify-center whitespace-nowrap rounded-lg border border-rose-300 bg-rose-50 px-3.5 text-xs font-semibold text-rose-700 hover:bg-rose-100 cursor-pointer"
                      >
                        Remove
                      </button>
                    </form>
                  )}
                </div>
              </div>
            </div>
          ))}
        </div>
      </Card>
    </Layout>,
  );
});

userRoutes.post('/users', async (c) => {
  const actor = c.get('user');
  if (!actor) return c.redirect('/login');
  if (!actor.isAdmin) return c.text('Admin access required.', 403);

  const body = await c.req.parseBody();
  const fullName = String(body.full_name ?? '').trim();
  const rawUsername = String(body.username ?? '').trim();
  const role = String(body.role ?? 'supervisor') as UserRole;
  const stationRaw = String(body.station ?? '') as Station;
  const customPassword = String(body.password ?? '');
  const mustChange = body.must_change_password === 'yes';

  if (!fullName || fullName.length > 100) {
    return c.redirect('/users?error=' + encodeURIComponent('Enter a valid full name.'));
  }
  const uRes = usernameSchema.safeParse(rawUsername);
  if (!uRes.success) {
    return c.redirect('/users?error=' + encodeURIComponent(uRes.error.issues[0]?.message ?? 'Invalid username.'));
  }
  if (!['admin', 'supervisor'].includes(role)) {
    return c.redirect('/users?error=' + encodeURIComponent('Invalid role selected.'));
  }
  if (role === 'supervisor' && !STATIONS.includes(stationRaw)) {
    return c.redirect('/users?error=' + encodeURIComponent('Select a valid station for supervisor.'));
  }

  const existing = await c.env.DB.prepare('SELECT id FROM users WHERE username = ? COLLATE NOCASE')
    .bind(uRes.data)
    .first();
  if (existing) {
    return c.redirect('/users?error=' + encodeURIComponent('A user with that username already exists.'));
  }

  const passwordToUse = customPassword ? customPassword : generateOneTimePassword();
  const pRes = passwordSchema.safeParse(passwordToUse);
  if (!pRes.success) {
    return c.redirect('/users?error=' + encodeURIComponent(pRes.error.issues[0]?.message ?? 'Invalid password.'));
  }

  const createdId = await createUserRecord(c.env.DB, {
    username: uRes.data,
    fullName,
    role,
    station: role === 'admin' ? null : stationRaw,
    password: pRes.data,
    mustChangePassword: mustChange,
    createdBy: actor.id,
  });

  await recordAudit({
    db: c.env.DB,
    actorUserId: actor.id,
    actorUsername: actor.username,
    action: 'user_created',
    targetType: 'user',
    targetId: createdId,
    station: role === 'supervisor' ? stationRaw : null,
    details: { username: uRes.data, role, station: role === 'supervisor' ? stationRaw : null },
    ip: getClientIp(c),
    dataKey: c.env.DATA_KEY,
  });

  if (!customPassword) {
    const origin = new URL(c.req.url).origin;
    return c.html(
      <Layout title="User Account Created" user={actor} activePath="/users">
        <Card title="Copy Temporary Credentials Now" subtitle="This generated password is shown once. Share it privately with the user.">
          <Alert tone="warning" message="Store or send these credentials securely. You cannot view this password again after leaving this page." />
          <dl class="grid gap-3 rounded-xl border border-slate-200 bg-slate-50 p-4 text-sm sm:grid-cols-2">
            <div>
              <dt class="text-xs font-semibold uppercase text-slate-500">Sign-In URL</dt>
              <dd class="font-mono font-semibold text-slate-900">{`${origin}/login`}</dd>
            </div>
            <div>
              <dt class="text-xs font-semibold uppercase text-slate-500">Role / Station</dt>
              <dd class="font-semibold text-slate-900">{role === 'admin' ? 'Administrator (All stations)' : `Supervisor · ${stationRaw}`}</dd>
            </div>
            <div>
              <dt class="text-xs font-semibold uppercase text-slate-500">Username</dt>
              <dd class="font-mono text-base font-bold text-brand-700">{uRes.data}</dd>
            </div>
            <div>
              <dt class="text-xs font-semibold uppercase text-slate-500">One-Time Password</dt>
              <dd class="font-mono text-base font-bold text-brand-700">{pRes.data}</dd>
            </div>
          </dl>
          <div class="mt-5">
            <a href="/users" class="inline-flex rounded-lg bg-brand-600 px-4 py-2 text-sm font-semibold text-white hover:bg-brand-700">
              Back to Users
            </a>
          </div>
        </Card>
      </Layout>,
    );
  }

  return c.redirect('/users?success=' + encodeURIComponent(`Created account for ${uRes.data}.`));
});

userRoutes.post('/users/:id/update', async (c) => {
  const actor = c.get('user');
  if (!actor) return c.redirect('/login');
  if (!actor.isAdmin) return c.text('Admin access required.', 403);

  const id = Number(c.req.param('id'));
  const target = await c.env.DB.prepare('SELECT id, username, role, active FROM users WHERE id = ?')
    .bind(id)
    .first<{ id: number; username: string; role: UserRole; active: number }>();
  if (!target) return c.redirect('/users?error=' + encodeURIComponent('User not found.'));

  const body = await c.req.parseBody();
  const fullName = String(body.full_name ?? '').trim();
  const role = String(body.role ?? 'supervisor') as UserRole;
  const stationRaw = String(body.station ?? '') as Station;
  const active = String(body.active ?? '1') === '1' ? 1 : 0;

  if (!fullName || fullName.length > 100 || !['admin', 'supervisor'].includes(role)) {
    return c.redirect('/users?error=' + encodeURIComponent('Invalid user update fields.'));
  }
  if (role === 'supervisor' && !STATIONS.includes(stationRaw)) {
    return c.redirect('/users?error=' + encodeURIComponent('Select a valid station.'));
  }

  // Prevent locking out the last active admin
  if (target.role === 'admin' && target.active === 1 && (role !== 'admin' || active === 0)) {
    const admins = await countAdmins(c.env.DB);
    if (admins <= 1) {
      return c.redirect('/users?error=' + encodeURIComponent('Cannot disable or demote the last active administrator.'));
    }
  }

  await c.env.DB.prepare(
    'UPDATE users SET full_name = ?, role = ?, station = ?, active = ?, updated_at = ? WHERE id = ?',
  )
    .bind(fullName, role, role === 'admin' ? null : stationRaw, active, new Date().toISOString(), id)
    .run();

  if (active === 0 || target.role !== role) {
    await revokeUserSessions(c.env.DB, id);
  }

  await recordAudit({
    db: c.env.DB,
    actorUserId: actor.id,
    actorUsername: actor.username,
    action: 'user_updated',
    targetType: 'user',
    targetId: id,
    station: role === 'supervisor' ? stationRaw : null,
    details: { role, station: role === 'supervisor' ? stationRaw : null, active: active === 1 },
    ip: getClientIp(c),
    dataKey: c.env.DATA_KEY,
  });

  return c.redirect('/users?success=' + encodeURIComponent(`Updated ${target.username}.`));
});

userRoutes.post('/users/:id/reset-password', async (c) => {
  const actor = c.get('user');
  if (!actor) return c.redirect('/login');
  if (!actor.isAdmin) return c.text('Admin access required.', 403);

  const id = Number(c.req.param('id'));
  const target = await c.env.DB.prepare('SELECT id, username, role, station FROM users WHERE id = ?')
    .bind(id)
    .first<{ id: number; username: string; role: UserRole; station: Station | null }>();
  if (!target) return c.redirect('/users?error=' + encodeURIComponent('User not found.'));

  const body = await c.req.parseBody();
  const customPassword = String(body.password ?? '');
  const nextPw = customPassword ? customPassword : generateOneTimePassword();
  const pRes = passwordSchema.safeParse(nextPw);
  if (!pRes.success) {
    return c.redirect('/users?error=' + encodeURIComponent(pRes.error.issues[0]?.message ?? 'Invalid password.'));
  }

  const { salt, hash } = hashPassword(pRes.data);
  await c.env.DB.prepare(
    'UPDATE users SET password_salt = ?, password_hash = ?, must_change_password = 1, active = 1, updated_at = ? WHERE id = ?',
  )
    .bind(salt, hash, new Date().toISOString(), id)
    .run();

  await revokeUserSessions(c.env.DB, id);

  await recordAudit({
    db: c.env.DB,
    actorUserId: actor.id,
    actorUsername: actor.username,
    action: 'user_password_reset',
    targetType: 'user',
    targetId: id,
    station: target.station,
    ip: getClientIp(c),
    dataKey: c.env.DATA_KEY,
  });

  if (!customPassword) {
    return c.html(
      <Layout title="Password Reset" user={actor} activePath="/users">
        <Card title="Copy New One-Time Password" subtitle={`All prior sessions for @${target.username} have been revoked.`}>
          <dl class="grid gap-3 rounded-xl border border-slate-200 bg-slate-50 p-4 text-sm sm:grid-cols-2">
            <div>
              <dt class="text-xs font-semibold uppercase text-slate-500">Username</dt>
              <dd class="font-mono text-base font-bold text-brand-700">{target.username}</dd>
            </div>
            <div>
              <dt class="text-xs font-semibold uppercase text-slate-500">New Temporary Password</dt>
              <dd class="font-mono text-base font-bold text-brand-700">{pRes.data}</dd>
            </div>
          </dl>
          <div class="mt-5">
            <a href="/users" class="inline-flex rounded-lg bg-brand-600 px-4 py-2 text-sm font-semibold text-white hover:bg-brand-700">
              Back to Users
            </a>
          </div>
        </Card>
      </Layout>,
    );
  }

  return c.redirect('/users?success=' + encodeURIComponent(`Password reset for ${target.username}.`));
});

userRoutes.post('/users/:id/delete', async (c) => {
  const actor = c.get('user');
  if (!actor) return c.redirect('/login');
  if (!actor.isAdmin) return c.text('Admin access required.', 403);

  const id = Number(c.req.param('id'));
  if (id === actor.id) {
    return c.redirect('/users?error=' + encodeURIComponent('You cannot delete your own active account.'));
  }

  const target = await c.env.DB.prepare('SELECT id, username, role, station, active FROM users WHERE id = ?')
    .bind(id)
    .first<{ id: number; username: string; role: UserRole; station: Station | null; active: number }>();
  if (!target) return c.redirect('/users?error=' + encodeURIComponent('User not found.'));

  if (target.role === 'admin' && target.active === 1) {
    const admins = await countAdmins(c.env.DB);
    if (admins <= 1) {
      return c.redirect('/users?error=' + encodeURIComponent('Cannot delete the last active administrator.'));
    }
  }

  await revokeUserSessions(c.env.DB, id);
  await c.env.DB.prepare('DELETE FROM users WHERE id = ?').bind(id).run();

  await recordAudit({
    db: c.env.DB,
    actorUserId: actor.id,
    actorUsername: actor.username,
    action: 'user_deleted',
    targetType: 'user',
    targetId: id,
    station: target.station,
    details: { username: target.username, role: target.role },
    ip: getClientIp(c),
    dataKey: c.env.DATA_KEY,
  });

  return c.redirect('/users?success=' + encodeURIComponent(`Removed user ${target.username}.`));
});

userRoutes.post('/users/email-test', async (c) => {
  const actor = c.get('user');
  if (!actor) return c.redirect('/login');
  if (!actor.isAdmin) return c.text('Admin access required.', 403);

  const body = await c.req.parseBody();
  const parsed = emailSchema.safeParse(String(body.to ?? '').trim());
  if (!parsed.success) {
    return c.redirect('/users?error=' + encodeURIComponent('Enter a valid email address for the test email.'));
  }

  const result = await sendTestEmail({
    env: c.env,
    to: parsed.data,
    actorName: actor.fullName,
  });

  await recordAudit({
    db: c.env.DB,
    actorUserId: actor.id,
    actorUsername: actor.username,
    action: result.sent ? 'test_email_sent' : 'test_email_failed',
    targetType: 'system',
    targetId: 0,
    details: { to: parsed.data, reason: result.reason ?? null, resendId: result.id ?? null },
    ip: getClientIp(c),
    dataKey: c.env.DATA_KEY,
  });

  if (result.sent) {
    return c.redirect('/users?success=' + encodeURIComponent(`Test email sent to ${parsed.data}. Check your inbox.`));
  }
  return c.redirect('/users?error=' + encodeURIComponent(result.reason || 'Test email failed.'));
});
