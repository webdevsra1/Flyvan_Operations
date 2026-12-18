import { Hono } from 'hono';
import { STATIONS, dayNow, formatTorontoTimestamp, validDay, type Station } from '../lib/constants';
import { csvEscapeCell } from '../lib/validation';
import type { AppVariables } from '../services/auth';
import { Layout } from '../views/layout';
import { Badge, Card, DataTable, Field, PrimaryButton, SecondaryButton } from '../views/ui';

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

function buildAuditQuery(
  actionFilter: string,
  stationFilter: string,
  fromDay: string,
  toDay: string,
  limit: number,
): { sql: string; binds: unknown[] } {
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
  if (fromDay) {
    where.push('created_at >= ?');
    binds.push(`${fromDay}T00:00:00.000Z`);
  }
  if (toDay) {
    where.push('created_at <= ?');
    binds.push(`${toDay}T23:59:59.999Z`);
  }

  const sql = `SELECT id, actor_username, action, target_type, target_id, station, details_json, created_at
               FROM audit_logs
               ${where.length ? `WHERE ${where.join(' AND ')}` : ''}
               ORDER BY id DESC
               LIMIT ${limit}`;
  return { sql, binds };
}

auditRoutes.get('/audit.csv', async (c) => {
  const user = c.get('user');
  if (!user) return c.redirect('/login');
  if (!user.isAdmin) return c.text('Admin access required.', 403);

  const actionFilter = (c.req.query('action') ?? '').trim();
  const stationFilter = c.req.query('station') ?? 'All';
  const fromParam = c.req.query('from') ?? '';
  const toParam = c.req.query('to') ?? '';
  const fromDay = validDay(fromParam) ? fromParam : '';
  const toDay = validDay(toParam) ? toParam : '';

  const { sql, binds } = buildAuditQuery(actionFilter, stationFilter, fromDay, toDay, 1000);
  const logs = (await c.env.DB.prepare(sql).bind(...binds).all<AuditRow>()).results;

  const lines: Array<Array<string | number>> = [
    ['ID', 'When (Toronto)', 'Actor', 'Action', 'Target Type', 'Target ID', 'Station', 'Details'],
    ...logs.map((l) => [
      l.id,
      formatTorontoTimestamp(l.created_at),
      l.actor_username,
      l.action,
      l.target_type,
      l.target_id,
      l.station ?? '',
      l.details_json,
    ]),
  ];

  const csv = `\uFEFF${lines.map((row) => row.map(csvEscapeCell).join(',')).join('\r\n')}\r\n`;
  return new Response(csv, {
    headers: {
      'Content-Type': 'text/csv; charset=utf-8',
      'Content-Disposition': `attachment; filename="flyvan-audit-${dayNow()}.csv"`,
    },
  });
});

auditRoutes.get('/audit', async (c) => {
  const user = c.get('user');
  if (!user) return c.redirect('/login');
  if (!user.isAdmin) return c.text('Admin access required.', 403);

  const actionFilter = (c.req.query('action') ?? '').trim();
  const stationFilter = c.req.query('station') ?? 'All';
  const fromParam = c.req.query('from') ?? '';
  const toParam = c.req.query('to') ?? '';
  const fromDay = validDay(fromParam) ? fromParam : '';
  const toDay = validDay(toParam) ? toParam : '';

  const { sql, binds } = buildAuditQuery(actionFilter, stationFilter, fromDay, toDay, 200);
  const logs = (await c.env.DB.prepare(sql).bind(...binds).all<AuditRow>()).results;

  const csvParams = new URLSearchParams();
  if (actionFilter) csvParams.set('action', actionFilter);
  if (stationFilter && stationFilter !== 'All') csvParams.set('station', stationFilter);
  if (fromDay) csvParams.set('from', fromDay);
  if (toDay) csvParams.set('to', toDay);
  const csvHref = csvParams.toString() ? `/audit.csv?${csvParams.toString()}` : '/audit.csv';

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
        <form method="get" action="/audit" class="grid gap-3 sm:grid-cols-2 lg:grid-cols-12 lg:items-end">
          <Field label="Action Filter" className="lg:col-span-4">
            <input name="action" type="search" value={actionFilter} placeholder="e.g. sin_revealed, user_, invoice_" />
          </Field>
          <Field label="Station" className="lg:col-span-2">
            <select name="station">
              <option value="All" selected={stationFilter === 'All'}>All</option>
              {STATIONS.map((s) => (
                <option value={s} selected={stationFilter === s}>{s}</option>
              ))}
            </select>
          </Field>
          <Field label="From (UTC)" className="lg:col-span-2">
            <input name="from" type="date" value={fromDay} />
          </Field>
          <Field label="To (UTC)" className="lg:col-span-2">
            <input name="to" type="date" value={toDay} />
          </Field>
          <div class="flex flex-wrap gap-2 lg:col-span-2">
            <PrimaryButton label="Filter" className="flex-1" />
          </div>
        </form>
      </Card>

      <Card
        title={`Recent Events (${logs.length})`}
        actions={<SecondaryButton label="Export CSV" href={csvHref} className="!py-1.5 !text-xs" />}
      >
        {logs.length === 0 ? (
          <p class="text-sm text-slate-500">No audit events match your filters.</p>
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
