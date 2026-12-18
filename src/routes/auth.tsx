import { Hono } from 'hono';
import {
  authenticateUser,
  checkRateLimit,
  clearSession,
  countAdmins,
  createUserRecord,
  getClientIp,
  issueSession,
  verifyUserPassword,
  type AppVariables,
} from '../services/auth';
import { ensureSchema } from '../services/schema';
import { recordAudit } from '../services/audit';
import { hashPassword, randomToken, timingSafeEqualStr } from '../lib/crypto';
import { passwordSchema, usernameSchema } from '../lib/validation';
import { Layout } from '../views/layout';
import { Alert, Card, Field, PrimaryButton } from '../views/ui';

export const authRoutes = new Hono<{ Bindings: Env; Variables: AppVariables }>();

authRoutes.get('/setup', async (c) => {
  await ensureSchema(c.env.DB);
  if ((await countAdmins(c.env.DB)) > 0) {
    return c.redirect('/login');
  }
  return c.html(
    <Layout title="Initial Admin Setup" subtitle="Create the first administrator account for Flyvan Express.">
      <div class="mx-auto max-w-lg">
        <Card title="Create Administrator Account" subtitle="Requires the configured BOOTSTRAP_SECRET from your Cloudflare Worker secrets.">
          <form method="post" action="/setup" class="space-y-4">
            <Field label="Bootstrap Secret" required hint="Matches the BOOTSTRAP_SECRET environment secret.">
              <input name="bootstrap_secret" type="password" required autocomplete="off" />
            </Field>
            <Field label="Full Name" required>
              <input name="full_name" type="text" required maxlength={100} autocomplete="name" />
            </Field>
            <Field label="Username" required hint="3–40 characters (letters, numbers, ., _, -).">
              <input name="username" type="text" required minlength={3} maxlength={40} autocomplete="username" />
            </Field>
            <Field label="Password" required hint="Minimum 10 characters.">
              <input name="password" type="password" required minlength={10} maxlength={128} autocomplete="new-password" />
            </Field>
            <PrimaryButton label="Create Admin & Sign In" className="w-full" />
          </form>
        </Card>
      </div>
    </Layout>,
  );
});

authRoutes.post('/setup', async (c) => {
  await ensureSchema(c.env.DB);
  if ((await countAdmins(c.env.DB)) > 0) {
    return c.text('Setup already completed.', 403);
  }

  const ip = getClientIp(c);
  const limit = await checkRateLimit(c.env, 'setup', ip, 10, 60_000);
  if (!limit.allowed) {
    return c.html(
      <Layout title="Initial Admin Setup">
        <div class="mx-auto max-w-lg">
          <Alert message="Too many setup attempts. Please wait a minute before trying again." />
        </div>
      </Layout>,
      429,
    );
  }

  const body = await c.req.parseBody();
  const bootstrapSecret = String(body.bootstrap_secret ?? '');
  const fullName = String(body.full_name ?? '').trim();
  const rawUsername = String(body.username ?? '').trim();
  const password = String(body.password ?? '');

  const expectedSecret = c.env.BOOTSTRAP_SECRET;
  const renderError = (msg: string, status: 400 | 401 | 500 = 400) =>
    c.html(
      <Layout title="Initial Admin Setup">
        <div class="mx-auto max-w-lg">
          <Card title="Create Administrator Account">
            <Alert message={msg} />
            <form method="post" action="/setup" class="space-y-4">
              <Field label="Bootstrap Secret" required>
                <input name="bootstrap_secret" type="password" required autocomplete="off" />
              </Field>
              <Field label="Full Name" required>
                <input name="full_name" type="text" required maxlength={100} value={fullName} />
              </Field>
              <Field label="Username" required>
                <input name="username" type="text" required minlength={3} maxlength={40} value={rawUsername} />
              </Field>
              <Field label="Password" required hint="Minimum 10 characters.">
                <input name="password" type="password" required minlength={10} maxlength={128} />
              </Field>
              <PrimaryButton label="Create Admin & Sign In" className="w-full" />
            </form>
          </Card>
        </div>
      </Layout>,
      status,
    );

  if (!expectedSecret || expectedSecret.length < 12) {
    return renderError('BOOTSTRAP_SECRET is not configured (must be at least 12 characters).', 500);
  }
  if (!(await timingSafeEqualStr(bootstrapSecret, expectedSecret))) {
    return renderError('Incorrect bootstrap secret.', 401);
  }
  if (!fullName || fullName.length > 100) {
    return renderError('Enter your full name.');
  }

  const uRes = usernameSchema.safeParse(rawUsername);
  if (!uRes.success) return renderError(uRes.error.issues[0]?.message ?? 'Invalid username.');
  const pRes = passwordSchema.safeParse(password);
  if (!pRes.success) return renderError(pRes.error.issues[0]?.message ?? 'Invalid password.');

  const adminId = await createUserRecord(c.env.DB, {
    username: uRes.data,
    fullName,
    role: 'admin',
    station: null,
    password: pRes.data,
  });

  await recordAudit({
    db: c.env.DB,
    actorUserId: adminId,
    actorUsername: uRes.data,
    action: 'admin_bootstrap',
    targetType: 'user',
    targetId: adminId,
    ip,
    dataKey: c.env.DATA_KEY,
  });

  await issueSession(c, adminId);
  return c.redirect('/');
});

authRoutes.get('/login', async (c) => {
  await ensureSchema(c.env.DB);
  if ((await countAdmins(c.env.DB)) === 0) {
    return c.redirect('/setup');
  }
  if (c.get('user')) {
    return c.redirect('/');
  }
  const msg = c.req.query('msg');
  return c.html(
    <Layout title="Sign in" subtitle="Sign in with your Flyvan administrator or station supervisor credentials.">
      <div class="mx-auto max-w-md">
        <Card title="Staff Sign-In">
          {msg && <Alert message={msg} tone="info" />}
          <form method="post" action="/login" class="space-y-4">
            <Field label="Username" required>
              <input name="username" type="text" required autocomplete="username" />
            </Field>
            <Field label="Password" required>
              <input name="password" type="password" required autocomplete="current-password" />
            </Field>
            <PrimaryButton label="Sign in" className="w-full" />
          </form>
        </Card>
      </div>
    </Layout>,
  );
});

authRoutes.post('/login', async (c) => {
  await ensureSchema(c.env.DB);
  if ((await countAdmins(c.env.DB)) === 0) {
    return c.redirect('/setup');
  }

  const ip = getClientIp(c);
  const limit = await checkRateLimit(c.env, 'login', ip, 10, 60_000);
  const body = await c.req.parseBody();
  const username = String(body.username ?? '').trim();
  const password = String(body.password ?? '');

  if (!limit.allowed) {
    return c.html(
      <Layout title="Sign in">
        <div class="mx-auto max-w-md">
          <Card title="Staff Sign-In">
            <Alert message="Too many login attempts. Please wait a minute and try again." />
          </Card>
        </div>
      </Layout>,
      429,
    );
  }

  const user = await authenticateUser(c.env.DB, username, password);
  if (!user) {
    await recordAudit({
      db: c.env.DB,
      actorUsername: username || 'unknown',
      action: 'login_failed',
      targetType: 'session',
      targetId: username || 'unknown',
      ip,
      dataKey: c.env.DATA_KEY,
    });
    return c.html(
      <Layout title="Sign in">
        <div class="mx-auto max-w-md">
          <Card title="Staff Sign-In">
            <Alert message="Invalid username or password, or account is disabled." />
            <form method="post" action="/login" class="space-y-4">
              <Field label="Username" required>
                <input name="username" type="text" required value={username} autocomplete="username" />
              </Field>
              <Field label="Password" required>
                <input name="password" type="password" required autocomplete="current-password" />
              </Field>
              <PrimaryButton label="Sign in" className="w-full" />
            </form>
          </Card>
        </div>
      </Layout>,
      401,
    );
  }

  await issueSession(c, user.id);
  await recordAudit({
    db: c.env.DB,
    actorUserId: user.id,
    actorUsername: user.username,
    action: 'login_success',
    targetType: 'session',
    targetId: user.id,
    station: user.station,
    ip,
    dataKey: c.env.DATA_KEY,
  });

  if (user.mustChangePassword) {
    return c.redirect('/account/password?forced=1');
  }
  return c.redirect('/');
});

authRoutes.post('/logout', async (c) => {
  const user = c.get('user');
  await clearSession(c, user?.tokenHash);
  return c.redirect('/login');
});

authRoutes.get('/account/password', async (c) => {
  const user = c.get('user');
  if (!user) return c.redirect('/login');
  const forced = c.req.query('forced') === '1' || user.mustChangePassword;
  const saved = c.req.query('saved') === '1';

  return c.html(
    <Layout
      title="Change Password"
      user={user}
      activePath="/account/password"
      pendingCount={c.get('pendingCount')}
      sundayMissingVans={c.get('sundayMissingVans')}
    >
      <div class="mx-auto max-w-lg">
        <Card title="Update Your Password">
          {forced && (
            <Alert
              tone="warning"
              message="Your account requires a password change before continuing normal operations."
            />
          )}
          {saved && <Alert tone="success" message="Your password has been updated." />}
          <form method="post" action="/account/password" class="space-y-4">
            <Field label="Current Password" required>
              <input name="current_password" type="password" required autocomplete="current-password" />
            </Field>
            <Field label="New Password" required hint="Minimum 10 characters.">
              <input name="new_password" type="password" required minlength={10} maxlength={128} autocomplete="new-password" />
            </Field>
            <Field label="Confirm New Password" required>
              <input name="confirm_password" type="password" required minlength={10} maxlength={128} autocomplete="new-password" />
            </Field>
            <PrimaryButton label="Update Password" />
          </form>
        </Card>
      </div>
    </Layout>,
  );
});

authRoutes.post('/account/password', async (c) => {
  const user = c.get('user');
  if (!user) return c.redirect('/login');

  const body = await c.req.parseBody();
  const current = String(body.current_password ?? '');
  const nextPw = String(body.new_password ?? '');
  const confirm = String(body.confirm_password ?? '');

  const renderErr = (msg: string) =>
    c.html(
      <Layout title="Change Password" user={user} activePath="/account/password">
        <div class="mx-auto max-w-lg">
          <Card title="Update Your Password">
            <Alert message={msg} />
            <form method="post" action="/account/password" class="space-y-4">
              <Field label="Current Password" required>
                <input name="current_password" type="password" required autocomplete="current-password" />
              </Field>
              <Field label="New Password" required hint="Minimum 10 characters.">
                <input name="new_password" type="password" required minlength={10} maxlength={128} />
              </Field>
              <Field label="Confirm New Password" required>
                <input name="confirm_password" type="password" required minlength={10} maxlength={128} />
              </Field>
              <PrimaryButton label="Update Password" />
            </form>
          </Card>
        </div>
      </Layout>,
      400,
    );

  if (!(await verifyUserPassword(c.env.DB, user.id, current))) {
    return renderErr('Current password is incorrect.');
  }
  if (nextPw !== confirm) {
    return renderErr('New password and confirmation do not match.');
  }
  const parsed = passwordSchema.safeParse(nextPw);
  if (!parsed.success) {
    return renderErr(parsed.error.issues[0]?.message ?? 'Invalid new password.');
  }

  const { salt, hash } = hashPassword(parsed.data);
  await c.env.DB.prepare(
    'UPDATE users SET password_salt = ?, password_hash = ?, must_change_password = 0, updated_at = ? WHERE id = ?',
  )
    .bind(salt, hash, new Date().toISOString(), user.id)
    .run();

  // Revoke other sessions and issue a fresh session for current browser
  await c.env.DB.prepare('DELETE FROM sessions WHERE user_id = ? AND token_hash != ?')
    .bind(user.id, user.tokenHash)
    .run();

  await recordAudit({
    db: c.env.DB,
    actorUserId: user.id,
    actorUsername: user.username,
    action: 'user_password_changed',
    targetType: 'user',
    targetId: user.id,
    station: user.station,
    ip: getClientIp(c),
    dataKey: c.env.DATA_KEY,
  });

  return c.redirect('/account/password?saved=1');
});

export function generateOneTimePassword(): string {
  return `${randomToken(15)}Aa1!`;
}
