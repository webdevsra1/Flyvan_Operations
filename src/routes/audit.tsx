import { Hono } from 'hono';
import { STATIONS, formatTorontoTimestamp, type Station } from '../lib/constants';
import type { AppVariables } from '../services/auth';
import { Layout } from '../views/layout';
import { Badge, Card, DataTable, Field, PrimaryButton } from '../views/ui';

export const auditRoutes = new Hono<{ Bindings: Env; Variables: AppVariables }>();

interface AuditRow {
  id: number;
  actor_username: string;
  action: string;
  target_type: string;
  target_id: string;
  station: string | null;
  details_json: string;
  created_at: string;
}

auditRoutes.get('/audit', async (c) => {
  const user = c.get('user');
  if (!user) return c.redirect('/login');
  if (!user.isAdmin) return c.text('Admin access required.', 403);

  const actionFilter = (c.req.query('action') ?? '').trim();
  const stationFilter = c.req.query('station') ?? 'All';

  const where: string[] = [];
  const binds: unknown[] = [];
  if (actionFilter) {
    where.push('action LIKE ?');
    binds.push(`%${actionFilter}%`);
  }
  if (STATIONS.includes(stationFilter as Station)) {
    where.push('station = ?');
    binds.push(stationFilter);
  }

  const sql = `SELECT id, actor_username, action, target_type, target_id, station, details_json, created_at
               FROM audit_logs
               ${where.length ? `WHERE ${where.join(' AND ')}` : ''}
               ORDER BY id DESC
               LIMIT 150`;

  const logs = (await c.env.DB.prepare(sql).bind(...binds).all<AuditRow>()).results;

  return c.html(
    <Layout
      title="Security & Operations Audit Log"
      subtitle="Tracks SIN reveals, user lifecycle changes, onboarding approvals, dispatch edits/splits, and invoice actions."
      user={user}
      activePath="/audit"
      pendingCount={c.get('pendingCount')}
      sundayMissingVans={c.get('sundayMissingVans')}
    >
      <Card>
        <form method="get" action="/audit" class="flex flex-wrap items-end gap-3">
          <Field label="Action Filter" className="min-w-[200px] flex-1">
            <input name="action" type="search" value={actionFilter} placeholder="e.g. sin_revealed, user_, invoice_" />
          </Field>
          <Field label="Station" className="w-40">
            <select name="station">
              <option value="All" selected={stationFilter === 'All'}>All</option>
              {STATIONS.map((s) => (
                <option value={s} selected={stationFilter === s}>{s}</option>
              ))}
            </select>
          </Field>
          <PrimaryButton label="Filter Logs" />
        </form>
      </Card>

      <Card title={`Recent Events (${logs.length})`}>
        {logs.length === 0 ? (
          <p class="text-sm text-slate-500">No audit events recorded yet.</p>
        ) : (
          <DataTable
            headers={['When (Toronto)', 'Actor', 'Action', 'Target', 'Station', 'Details']}
            rows={logs.map((l) => [
              formatTorontoTimestamp(l.created_at),
              l.actor_username,
              <Badge
                text={l.action}
                tone={l.action.includes('sin') || l.action.includes('failed') || l.action.includes('deleted') ? 'red' : 'purple'}
              />,
              `${l.target_type} #${l.target_id}`,
              l.station || '—',
              <span class="font-mono text-xs">{l.details_json}</span>,
            ])}
          />
        )}
      </Card>
    </Layout>,
  );
});
